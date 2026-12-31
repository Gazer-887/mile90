import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, vi } from 'vitest';
import { MemoryService } from '../../src/core/memory/memory-service.js';
import { memoryConflicts } from '../../src/core/memory/memory-governance.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { registerMemoryEntryHandlers } from '../../src/host/ipc/memory.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { MemoryPromotionService, PROMOTION_STATE_KEY } from '../../src/core/memory/memory-promotion.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { SkillRegistry } from '../../src/core/skills/skill-registry.js';
import { RuleRegistry } from '../../src/core/skills/rule-registry.js';
import { HookEngine } from '../../src/core/hooks/hook-engine.js';
import { systemClock } from '../../src/core/clock.js';
import { createIsolatedTestContext } from './test-helpers.js';

function setup() {
  const ctx = createIsolatedTestContext('jsll-governance-');
  const { dataDir, workspaceDir } = ctx;
  const storage = new SqliteStorage({ dataDir, workspaceRoots: [workspaceDir], requireTestMarker: true });
  const memory = new MemoryService({ storage });
  const skills = new SkillRegistry({ dataDir, homeDir: join(dataDir, 'home') });
  const promotion = new MemoryPromotionService({ storage, skillRegistry: skills, clock: systemClock,
    ruleRegistry: new RuleRegistry({ dataDir }), hookEngine: new HookEngine({ storage, dataDir }) });
  memory.attachPromotion(promotion);
  const save = (title: string, layer: 'fact' | 'playbook' | 'negative', tag = 'test') =>
    storage.saveMemoryEntryRecord({ title, layer, summary: title + ' SQLite migration', tags: [tag],
      triggerCondition: tag, touchedFiles: [tag + '/index.ts'], scope: 'global', extractorVersion: 'test' });
  const session = storage.createSession({ workspaceRoot: workspaceDir, title: 'test' });
  const mkProject = (name: string) => {
    const rootPath = join(ctx.rootDir, name);
    mkdirSync(rootPath, { recursive: true });
    return storage.createProject({ name, rootPath });
  };
  const projA = mkProject('pa');
  const projB = mkProject('pb');
  return { storage, memory, save, session, promotion, skills, dataDir, projA, projB, [Symbol.dispose]() {
    memory.dispose();
    storage.close();
    ctx.cleanup();
  } };
}

test('其他项目新增第 501 条例外不得恢复本项目禁用，超容量写入保留原记录', () => {
  using ctx = setup();
  const { storage, memory, save, projA, projB } = ctx;
  const first = save('本项目禁用', 'fact');
  const key = { projectId: projA.id, entryId: first.id };
  memory.setProjectOverride({ ...key, mode: 'disabled' });
  const records = memory.listProjectOverrides(key);
  const bucket = 'memory.projectOverrides.v1';
  storage.setAppState(bucket, [...records, ...Array.from({ length: 499 }, (_, i) =>
    ({ ...records[0], projectId: projB.id, entryId: 'old-' + i }))]);
  const other = { projectId: projB.id, entryId: save('另一项目', 'fact').id };
  memory.setProjectOverride({ ...other, mode: 'disabled' });
  expect(memory.listProjectOverrides(key)).toEqual(records);
  expect(memory.listProjectOverrides(other)).toHaveLength(500);
  const before = storage.getAppState(bucket);
  const expectedVersion = memory.listProjectOverrides(other).find(item => item.entryId === other.entryId)!.revision!;
  expect(() => memory.setProjectOverride({ ...other, expectedVersion, mode: 'override', body: 'x'.repeat(1048576) })).toThrow(/单键应用状态不能超过/);
  expect(storage.getAppState(bucket)).toEqual(before);
  memory.clearProjectOverride({ ...key, expectedVersion: records[0]!.revision! });
  expect(memory.listProjectOverrides(key)).toEqual([]);
  expect(memory.listProjectOverrides(other)).toHaveLength(500);
});

test('桌面运行时通过真实记忆通道转发，拒绝过期预览和越界参数', () => {
  const ctx = createIsolatedTestContext('jsll-memory-wire-');
  const runtime = createTestHostRuntime({ kind: 'desktop', explicitDataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir] });
  try {
    const handlers = new Map<string, (input: unknown) => unknown>();
    registerMemoryEntryHandlers((key, handler) => handlers.set(key, input => handler(null, input)),
      (schema, input) => schema.parse(input), () => runtime.memoryIpc);
    const invoke = (channel: string, input: unknown) => handlers.get(channel)!(input);
    const source = { title: '缓存', summary: '缓存 SQLite 版本', layer: 'fact' as const };
    const a = runtime.storage.saveMemoryEntryRecord(source);
    runtime.storage.saveMemoryEntryRecord(source);
    const channels = IPC_CHANNELS;
    const preview = () => invoke(channels.MEMORY_PREVIEW_MAINTENANCE, {}) as ReturnType<MemoryService['previewMaintenance']>;
    const ids = { clusterIds: preview().clusters.map(c => c.id) };
    expect(ids.clusterIds).toHaveLength(1);
    const dir = join(ctx.rootDir, 'pa');
    mkdirSync(dir, { recursive: true });
    const proj = runtime.storage.createProject({ name: 'pa', rootPath: dir });
    const key = { projectId: proj.id, entryId: a.id };
    expect(() => invoke(channels.MEMORY_SET_PROJECT_OVERRIDE, { ...key, mode: 'disabled' })).toThrow();
    invoke(channels.MEMORY_SET_PROJECT_OVERRIDE, { ...key, mode: 'disabled', expectedVersion: null, summary: '停用不应带摘要' });
    const list = invoke(channels.MEMORY_LIST_PROJECT_OVERRIDES, { projectId: key.projectId }) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ projectId: key.projectId, entryId: a.id, mode: 'disabled' });
    expect(list[0]?.summary).toBeUndefined();
    const guarded = { ...key, expectedVersion: list[0]!.revision };
    expect(guarded.expectedVersion).toBeTypeOf('string');
    expect(() => invoke(channels.MEMORY_SET_PROJECT_OVERRIDE, { ...guarded, projectId: 'ghost', mode: 'disabled' })).toThrow();
    expect(() => invoke(channels.MEMORY_SET_PROJECT_OVERRIDE, { ...guarded, mode: 'disabled', extra: 1 })).toThrow();
    expect(() => invoke(channels.MEMORY_SET_PROJECT_OVERRIDE, { ...guarded, mode: 'override', body: '   ' })).toThrow();
    expect(() => invoke(channels.MEMORY_SET_PROJECT_OVERRIDE, { ...key, mode: 'override', body: '旧窗口', expectedVersion: null })).toThrow(/刷新/);
    expect(() => invoke(channels.MEMORY_APPLY_MAINTENANCE_BATCH, ids)).toThrow(/刷新预览/);
    expect(runtime.storage.getMemoryEntry(a.id)?.status).toBe('active');
    invoke(channels.MEMORY_CLEAR_PROJECT_OVERRIDE, guarded);
    const later = invoke(channels.MEMORY_SET_PROJECT_OVERRIDE, { ...key, mode: 'disabled', expectedVersion: null }) as {revision: string};
    expect(later.revision).not.toBe(guarded.expectedVersion);
    expect(() => invoke(channels.MEMORY_CLEAR_PROJECT_OVERRIDE, guarded)).toThrow(/刷新/);
    expect(preview().clusters).toHaveLength(0);
    invoke(channels.MEMORY_CLEAR_PROJECT_OVERRIDE, { ...key, expectedVersion: later.revision });
    const scoped = { projectId: proj.id };
    const batch = invoke(channels.MEMORY_APPLY_MAINTENANCE_BATCH, { ...ids, ...scoped }) as ReturnType<MemoryService['applyMaintenanceBatch']>;
    const receiptId = batch.receipt.id;
    expect(preview().undoable).toEqual([]);
    expect(invoke(channels.MEMORY_PREVIEW_MAINTENANCE, scoped)).toMatchObject({
      undoable: [{ id: receiptId, createdAt: batch.receipt.createdAt }],
    });
    expect(() => invoke(channels.MEMORY_UNDO_MAINTENANCE_BATCH, { receiptId })).toThrow();
    expect(() => invoke(channels.MEMORY_UNDO_MAINTENANCE_BATCH, { receiptId, projectId: null })).toThrow();
    expect(runtime.storage.getMemoryEntry(a.id)?.status).toBe('superseded');
    invoke(channels.MEMORY_UNDO_MAINTENANCE_BATCH, { ...scoped, receiptId });
    expect(invoke(channels.MEMORY_PREVIEW_REVOKE_MEMORY, { id: a.id })).toEqual({
      revokedIds: [a.id], cascadedIds: [], linkedArtifacts: [],
    });
    expect(() => invoke(channels.MEMORY_REVOKE_ENTRY, { id: a.id, disableArtifactIds: [12] })).toThrow();
    invoke(channels.MEMORY_REVOKE_ENTRY, { id: a.id, disableArtifactIds: [] });
    expect(invoke(channels.MEMORY_LIST_RESTORE_LINKED_ARTIFACTS, { id: a.id })).toEqual([]);
    invoke(channels.MEMORY_RESTORE_ENTRY, { id: a.id, enableArtifactIds: [] });
    expect(runtime.storage.getMemoryEntry(a.id)?.status).toBe('active');
  } finally {
    runtime.dispose();
    ctx.cleanup();
  }
});

test('预览只读，按版本合并，整批撤销保留冲突', () => {
  using ctx = setup();
  const { memory, save, storage } = ctx;
  const a = save('升级流程', 'fact', 'first');
  const b = save('升级流程', 'fact', 'second');
  const c = save('默认配置', 'playbook');
  const d = save('默认配置', 'negative');
  const db = new DatabaseSync(join(ctx.dataDir, 'jiushililu.db'), { readOnly: true });
  try {
    expect(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version).toBe(22);
    const version = () => db.prepare('PRAGMA data_version').get()?.data_version;
    const before = version();
    const writes = vi.spyOn(storage, 'setAppState');
    const saves = vi.spyOn(storage, 'saveMemoryEntryRecord');
    const updates = vi.spyOn(storage, 'updateMemoryEntryFields');
    const { clusters } = memory.previewMaintenance({});
    expect(version()).toBe(before);
    expect(writes).not.toHaveBeenCalled();
    expect(saves).not.toHaveBeenCalled();
    expect(updates).not.toHaveBeenCalled();
    expect(clusters.map(g => g.kind).sort()).toEqual(['conflict', 'duplicate']);
    const dupId = clusters.find(g => g.kind === 'duplicate')!.id;
    expect(() => memory.applyMaintenanceBatch({ clusterIds: [] })).toThrow(/刷新预览/);
    expect(() => memory.applyMaintenanceBatch({ clusterIds: [dupId, '0'.repeat(64)] })).toThrow(/刷新预览/);
    expect(() => memory.applyMaintenanceBatch({ clusterIds: [clusters.find(g => g.kind === 'conflict')!.id] })).toThrow(/刷新预览/);
    expect(saves).not.toHaveBeenCalled();
    expect(updates).not.toHaveBeenCalled();
    expect(storage.getMemoryEntry(a.id)?.status).toBe('active');
    const { receipt } = memory.applyMaintenanceBatch({ clusterIds: clusters.map(g => g.id) });
    expect(storage.getAppState('memory.maintenanceReceipts.v1')).toEqual([receipt]);
    expect(receipt.mergedIds).toHaveLength(1);
    const merged = storage.getMemoryEntry(receipt.mergedIds[0]!)!;
    expect(merged.mergedFromIds.sort()).toEqual([a.id, b.id].sort());
    expect(merged.tags.sort()).toEqual(['first', 'second']);
    expect(merged.touchedFiles.sort()).toEqual(['first/index.ts', 'second/index.ts']);
    expect(merged.triggerCondition?.split('\n').sort()).toEqual(['first', 'second']);
    for (const e of [a, b]) expect(storage.getMemoryEntry(e.id)).toMatchObject({ status: 'superseded', supersededById: merged.id });
    for (const e of [c, d]) expect(storage.getMemoryEntry(e.id)).toEqual(e);
    expect(memory.undoMaintenanceBatch({ receiptId: receipt.id }).receipt.undone).toBe(true);
    updates.mockClear(); writes.mockClear();
    expect(memory.undoMaintenanceBatch({ receiptId: receipt.id }).receipt.undone).toBe(true);
    expect(updates).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    for (const e of [a, b]) expect(storage.getMemoryEntry(e.id)).toMatchObject({ status: 'active', supersededById: null });
    expect(storage.getMemoryEntry(merged.id)).toMatchObject({ status: 'revoked', revokedReason: 'maintenance_undo' });
  } finally { db.close(); }
});

test.each(['tag', 'tokens'])('不同标题按 %s 检出的冲突在实际召回也降权', match => {
  using ctx = setup();
  const { memory, session, storage } = ctx;
  const tags = match === 'tag' ? ['verify'] : [];
  const common = match === 'tokens' ? 'ledger report' : '';
  const recall = () => memory.buildDynamicTail({ session, userText: 'rarekey', isFirstTurn: false }) ?? '';
  const a = storage.saveMemoryEntryRecord({ title: '用例甲', layer: 'playbook', tags, summary: 'rarekey ' + common });
  expect(recall()).toContain('用例甲');
  const b = storage.saveMemoryEntryRecord({ title: '用例乙', layer: 'negative', tags, summary: 'stop ' + common });
  const conflicts = memory.previewMaintenance({}).clusters.filter(c => c.kind === 'conflict');
  expect(conflicts).toHaveLength(1);
  expect(conflicts[0]!.entries.map(e => e.id).sort()).toEqual([a.id, b.id].sort());
  expect(recall()).not.toContain('用例甲');
  storage.updateMemoryEntryFields(b.id, { status: 'revoked' });
  expect(recall()).toContain('用例甲');
});

test('项目投影隔离，撤回例外后静态与动态记忆恢复', () => {
  using ctx = setup();
  const { memory, save, session, storage, projA, projB } = ctx;
  for (const layer of ['fact', 'playbook'] as const) {
    const e = save('缓存策略' + layer, layer);
    const key = { projectId: projA.id, entryId: e.id };
    const recall = (projectId: string | null) => {
      const s = { ...session, projectId, id: session.id + projectId };
      return (layer === 'fact' ? memory.buildStaticPrefix(s) : memory.buildDynamicTail({
        session: s, isFirstTurn: false, userText: e.summary,
      })) ?? '';
    };
    expect(recall(projA.id)).toContain(e.summary);
    const b = memory.setProjectOverride({ ...key, projectId: projB.id, mode: 'disabled' });
    expect(recall(projB.id)).not.toContain(e.summary);
    expect(recall(projA.id)).toContain(e.summary);
    const a = memory.setProjectOverride({ ...key, mode: 'disabled' });
    expect(recall(projA.id)).not.toContain(e.summary);
    expect(recall(projB.id)).not.toContain(e.summary);
    memory.clearProjectOverride({ ...key, expectedVersion: a.revision! });
    expect(recall(projA.id)).toContain(e.summary);
    expect(recall(projB.id)).not.toContain(e.summary);
    expect(recall(null)).toContain(e.summary);
    const override = memory.setProjectOverride({ ...key, mode: 'override', summary: '本地 SQLite migration', body: '   ' });
    expect(recall(projA.id)).toContain('本地 SQLite migration');
    expect(storage.getMemoryEntry(e.id)?.summary).toBe(e.summary);
    memory.clearProjectOverride({ ...key, expectedVersion: override.revision! });
    expect(recall(projA.id)).toContain(e.summary);
    expect(recall(projB.id)).not.toContain(e.summary);
    memory.clearProjectOverride({ ...key, projectId: projB.id, expectedVersion: b.revision! });
    expect(recall(projB.id)).toContain(e.summary);
  }
});

test('原始条目在整理后被撤回，撤销拒绝部分恢复且不改写回执', () => {
  using ctx = setup();
  const { storage, memory, save } = ctx;
  const original = save('批量甲', 'fact', 't1');
  save('批量乙', 'fact', 't1');
  const { receipt } = memory.applyMaintenanceBatch({ clusterIds: memory.previewMaintenance().clusters.map(c => c.id) });
  storage.updateMemoryEntryFields(original.id, { status: 'revoked' });
  const before = storage.listAllMemoryEntries({ status: 'all' });
  expect(() => memory.undoMaintenanceBatch({ receiptId: receipt.id })).toThrow(/变更/);
  expect(memory.previewMaintenance().undoable).toEqual([]);
  expect(storage.listAllMemoryEntries({ status: 'all' })).toEqual(before);
  expect(storage.getAppState('memory.maintenanceReceipts.v1')).toEqual([receipt]);
});

test('重开后按项目恢复可撤销历史，依赖批次须逆序，旧回执只按可证明的来源展示', () => {
  using ctx = setup();
  const { save, memory, projA, projB, dataDir, storage } = ctx;
  const scope = { projectId: projA.id };
  const other = { projectId: projB.id };
  const apply = () => memory.applyMaintenanceBatch({ ...scope,
    clusterIds: memory.previewMaintenance(scope).clusters.map(c => c.id) }).receipt;
  save('批量甲', 'fact', 't1'); save('批量乙', 'fact', 't1');
  const first = apply();
  save('批量丙', 'fact', 't1');
  const second = apply();
  expect(second.supersededIds).toContain(first.mergedIds[0]);
  const reader = new SqliteStorage({ dataDir, workspaceRoots: [ctx.session.workspaceRoot], requireTestMarker: true });
  const reopened = new MemoryService({ storage: reader });
  try {
    expect(reopened.previewMaintenance(scope).undoable).toEqual([{ id: second.id, createdAt: second.createdAt }]);
    expect(reopened.previewMaintenance(other).undoable).toEqual([]);
    expect(() => reopened.undoMaintenanceBatch({ ...other, receiptId: second.id })).toThrow();
    expect(() => reopened.undoMaintenanceBatch({ ...scope, receiptId: first.id })).toThrow(/后续整理/);
    reopened.undoMaintenanceBatch({ ...scope, receiptId: second.id });
    expect(reopened.previewMaintenance(scope).undoable).toEqual([{ id: first.id, createdAt: first.createdAt }]);
    const legacy = { ...first };
    delete legacy.projectId;
    storage.setAppState('memory.maintenanceReceipts.v1', [legacy]);
    expect(reopened.previewMaintenance(scope).undoable).toEqual([]);
    expect(reopened.previewMaintenance({ projectId: null }).undoable).toEqual([{ id: first.id, createdAt: first.createdAt }]);
    reopened.undoMaintenanceBatch({ projectId: null, receiptId: first.id });
    expect(reopened.previewMaintenance({}).undoable).toEqual([]);
  } finally { reopened.dispose(); reader.close(); }
});

test.each(['整理', '撤销'] as const)('%s任一写入完成后中断，独立数据库连接只能看到操作前的完整状态', (action) => {
  using ctx = setup();
  const { memory, storage, save, dataDir } = ctx;
  save('批量甲', 'fact', 't1'); save('批量乙', 'fact', 't1');
  const input = { clusterIds: memory.previewMaintenance({}).clusters.map(c => c.id) };
  expect(input.clusterIds).toHaveLength(1);
  const previous = action === '撤销' ? memory.applyMaintenanceBatch(input).receipt : undefined;
  const execute = () => previous ? memory.undoMaintenanceBatch({ receiptId: previous.id }) : memory.applyMaintenanceBatch(input);
  const key = 'memory.maintenanceReceipts.v1';
  function snapshot() {
    const reader = new SqliteStorage({ dataDir, workspaceRoots: [ctx.session.workspaceRoot], requireTestMarker: true });
    try {
      return { receipts: reader.getAppState(key), entries: reader.listAllMemoryEntries({ status: 'all' }) };
    } finally { reader.close(); }
  }
  const before = snapshot();
  const writes: string[] = [];
  let stop = 0;
  const afterWrite = (name: string) => {
    writes.push(name);
    if (writes.length === stop) throw new Error('模拟写后中断');
  };
  const saveRecord = storage.saveMemoryEntryRecord.bind(storage);
  const change = storage.updateMemoryEntryFields.bind(storage);
  const persist = storage.setAppState.bind(storage);
  vi.spyOn(storage, 'saveMemoryEntryRecord').mockImplementation(input => {
    const result = saveRecord(input); afterWrite('merge'); return result;
  });
  vi.spyOn(storage, 'updateMemoryEntryFields').mockImplementation((...args) => {
    const result = change(...args); afterWrite('update'); return result;
  });
  vi.spyOn(storage, 'setAppState').mockImplementation((...args) => {
    const result = persist(...args); if (args[0] === key) afterWrite('receipt'); return result;
  });
  const expected = [previous ? 'update' : 'merge', 'update', 'update', 'receipt'];
  for (stop = 1; stop <= expected.length; stop++) {
    writes.length = 0;
    expect(execute).toThrow('模拟写后中断');
    expect(snapshot()).toEqual(before);
    expect(writes).toEqual(expected.slice(0, stop));
  }
  writes.length = 0;
  expect(execute().receipt.undone).toBe(!!previous);
  expect(writes).toEqual(expected);
  expect(snapshot().entries.filter(e => e.status === 'active')).toHaveLength(previous ? 2 : 1);
  if (previous) expect(execute().receipt.undone).toBe(true);
  else expect(execute).toThrow(/刷新预览/);
  expect(writes).toEqual(expected);
});

test('整理优先淘汰已撤销项，30 条或 1 MiB 全是有效回执时保留全部撤销权', () => {
  using ctx = setup();
  const { memory, save, storage } = ctx;
  const mk = (id: string, undone: boolean) => ({ id, createdAt: '2026-01-01', undone, mergedIds: [], supersededIds: [], priorSnapshots: [] });
  storage.setAppState('memory.maintenanceReceipts.v1', [mk('keep-old', false), ...Array.from({ length: 29 }, (_, i) => mk('done-' + i, true))]);
  save('批量甲', 'fact', 't1'); save('批量乙', 'fact', 't1');
  const first = memory.applyMaintenanceBatch({ clusterIds: memory.previewMaintenance({}).clusters.map(c => c.id) }).receipt;
  const history = storage.getAppState('memory.maintenanceReceipts.v1') as Array<{ id: string }>;
  expect(history).toHaveLength(30);
  expect(history.map(r => r.id)).toContain('keep-old');
  expect(history.map(r => r.id)).not.toContain('done-0');
  memory.undoMaintenanceBatch({ receiptId: first.id });
  storage.setAppState('memory.maintenanceReceipts.v1', Array.from({ length: 30 }, (_, i) => mk('u' + i, false)));
  const input = { clusterIds: memory.previewMaintenance({}).clusters.map(c => c.id) };
  const before = storage.listAllMemoryEntries({ status: 'all' });
  for (const limit of ['count', 'bytes']) {
    if (limit === 'bytes') storage.setAppState('memory.maintenanceReceipts.v1', [mk('x'.repeat(1_048_300), false)]);
    const historyBefore = storage.getAppState('memory.maintenanceReceipts.v1');
    expect(() => memory.applyMaintenanceBatch(input)).toThrow(/回执/);
    expect(storage.getAppState('memory.maintenanceReceipts.v1')).toEqual(historyBefore);
    expect(storage.listAllMemoryEntries({ status: 'all' })).toEqual(before);
  }
});

test('撤回预览递归覆盖派生项，未改过的旧版升格记录可按正文判定', () => {
  using ctx = setup();
  const { memory, storage, save, promotion, skills } = ctx;
  const a = save('原条', 'playbook');
  const child = (id: string) => storage.saveMemoryEntryRecord({
    title: '派生', layer: 'playbook', summary: '迁移前备份', mergedFromIds: [id], touchedFiles: ['db/schema.ts'],
  });
  const b = child(a.id);
  const c = child(b.id);
  for (let i = 0; i < 3; i++) storage.incrementMemoryHits([c.id], new Date().toISOString());
  for (let i = 0; i < 2; i++) memory.recordMemoryEffectiveness({ entryId: c.id, outcome: 'effective' });
  const rule = promotion.promote({ memoryId: c.id, kind: 'rule' });
  storage.setAppState('memory.promotion.v1', { handled: {
    [c.id]: { action: 'rule', at: c.createdAt, target: rule.filePath },
  } });
  const impact = memory.previewRevokeMemory({ id: a.id });
  expect(impact.cascadedIds).toEqual([b.id, c.id]);
  expect(impact.linkedArtifacts[0]).toMatchObject({ status: 'unmodified', artifactId: rule.id });
  expect(storage.getMemoryEntry(c.id)?.status).toBe('active');
  memory.revokeMemory({ id: a.id });
  expect(skills.getConfig().disabledRuleIds).not.toContain(rule.id);
  memory.restoreMemory({ id: a.id });
  memory.restoreMemory({ id: b.id });
  memory.restoreMemory({ id: c.id });
  expect(storage.getMemoryEntry(c.id)?.status).toBe('active');
  memory.revokeMemory({ id: a.id, disableArtifactIds: [rule.id] });
  expect(skills.getConfig().disabledRuleIds).toContain(rule.id);
  expect(memory.restoreMemory({ id: c.id, enableArtifactIds: [rule.id] }).blockedByUpstreamIds).toContain(a.id);
  expect(skills.getConfig().disabledRuleIds).toContain(rule.id);
});

test('关联产物区分用户修改，选择停用与显式恢复', () => {
  using ctx = setup();
  const { memory, storage, save, promotion, skills } = ctx;
  const ids = ['rule', 'skill', 'hook'] as const;
  for (const kind of ids) {
    const { id } = save('迁移备份' + kind, 'negative');
    for (let i = 0; i < 3; i++) storage.incrementMemoryHits([id], new Date().toISOString());
    for (let i = 0; i < 2; i++) memory.recordMemoryEffectiveness({ entryId: id, outcome: 'effective' });
    const artifact = promotion.promote({ memoryId: id, kind });
    const preview = () => memory.previewRevokeMemory({ id }).linkedArtifacts[0];
    const writes = vi.spyOn(storage, 'setAppState');
    writes.mockClear();
    expect(preview()).toMatchObject({ status: 'unmodified', enabled: true, artifactId: artifact.id });
    expect(writes).not.toHaveBeenCalled();
    if (kind === 'rule') {
      appendFileSync(artifact.filePath!, '\n用户改写');
      expect(preview()?.status).toBe('userModified');
      memory.revokeMemory({ id });
      expect(skills.getConfig().disabledRuleIds).not.toContain(artifact.id);
      memory.restoreMemory({ id });
    }
    memory.revokeMemory({ id, disableArtifactIds: [artifact.id] });
    expect(existsSync(artifact.filePath!)).toBe(true);
    expect(memory.listRestoreLinkedArtifacts({ id })[0]?.enabled).toBe(false);
    if (kind === 'rule') expect(readFileSync(artifact.filePath!, 'utf8')).toContain('用户改写');
    memory.restoreMemory({ id });
    expect(preview()?.enabled).toBe(false);
    memory.revokeMemory({ id, disableArtifactIds: [] });
    memory.restoreMemory({ id, enableArtifactIds: [artifact.id] });
    expect(preview()?.enabled).toBe(true);
    expect(memory.listRestoreLinkedArtifacts({ id })).toEqual([]);
  }
});

test('老记录技能与钩子回退对比草稿，跨条目停用隔离及同名启用冲突分级', () => {
  using ctx = setup();
  const { memory, storage, save, promotion, skills, dataDir } = ctx;
  for (const kind of ['skill', 'hook'] as const) {
    const { id } = save('老经验' + kind, 'negative');
    for (let i = 0; i < 3; i++) storage.incrementMemoryHits([id], new Date().toISOString());
    for (let i = 0; i < 2; i++) memory.recordMemoryEffectiveness({ entryId: id, outcome: 'effective' });
    const art = promotion.promote({ memoryId: id, kind });
    const raw = storage.getAppState(PROMOTION_STATE_KEY) as { handled: Record<string, Record<string, unknown>> };
    delete raw.handled[id]!.contentSha256;
    storage.setAppState(PROMOTION_STATE_KEY, raw);
    expect(memory.previewRevokeMemory({ id }).linkedArtifacts[0]).toMatchObject({ status: 'unmodified', artifactId: art.id });
    if (kind === 'skill') appendFileSync(art.filePath!, '\n用户新增改动');
    else {
      const hf = art.filePath!;
      const json = JSON.parse(readFileSync(hf, 'utf8'));
      json.hooks.find((h: { id: string }) => h.id === art.id)!.prompt = '用户改过提示词';
      writeFileSync(hf, JSON.stringify(json), 'utf8');
    }
    expect(memory.previewRevokeMemory({ id }).linkedArtifacts[0]?.status).toBe('userModified');
  }

  const { id } = save('规则冲突项', 'playbook');
  for (let i = 0; i < 3; i++) storage.incrementMemoryHits([id], new Date().toISOString());
  for (let i = 0; i < 2; i++) memory.recordMemoryEffectiveness({ entryId: id, outcome: 'effective' });
  const rule = promotion.promote({ memoryId: id, kind: 'rule' });
  const ruleRegistry = new RuleRegistry({ dataDir });
  const twin = ruleRegistry.saveRule({ name: rule.name, globs: ['other/**'], body: '另一条同名规则', scope: 'global', fileStem: 'other-same-name' });
  // 传入不属于本条记忆的关联 ID：本条规则不受影响，目标外部规则也不被越权停用
  memory.revokeMemory({ id, disableArtifactIds: [twin.id] });
  expect(skills.getConfig().disabledRuleIds).not.toContain(rule.id);
  expect(skills.getConfig().disabledRuleIds).not.toContain(twin.id);
  memory.restoreMemory({ id });
  memory.revokeMemory({ id, disableArtifactIds: [rule.id] });
  expect(skills.getConfig().disabledRuleIds).toContain(rule.id);
  memory.restoreMemory({ id, enableArtifactIds: [rule.id] });
  // 存在启用中的同名规则时不强行启用冲突项；同名项停用后再恢复即可启用并清 revokedLinks
  expect(skills.getConfig().disabledRuleIds).toContain(rule.id);
  memory.revokeMemory({ id, disableArtifactIds: [] });
  skills.updateConfig({ disabledRuleIds: [...skills.getConfig().disabledRuleIds, twin.id] });
  memory.restoreMemory({ id, enableArtifactIds: [rule.id] });
  expect(skills.getConfig().disabledRuleIds).not.toContain(rule.id);
  expect(memory.listRestoreLinkedArtifacts({ id })).toEqual([]);
  expect(existsSync(twin.filePath)).toBe(true);
});

test('同向双极性规则不互判冲突且可作重复合并撤销，反向规则仍检出，大集合索引查询无平方退化', () => {
  const mk = (id: string, title: string, layer: 'playbook' | 'negative' | 'fact', summary: string, tags: string[]) => ({
    id, title, summary, body: '', layer, scope: 'global' as const, projectId: null, status: 'active' as const,
    tags, createdAt: '2026-01-01', updatedAt: '2026-01-01',
  }) as Parameters<typeof memoryConflicts>[0][number];

  expect(memoryConflicts([mk('p1', '规则甲', 'playbook', '提交前必须运行测试，避免带病提交', ['git']),
    mk('p2', '规则乙', 'playbook', '提交前必须运行测试，避免带病提交', ['git'])]).size).toBe(0);
  expect(memoryConflicts([mk('n1', '禁推甲', 'negative', '不要直推 main，必须走 PR', ['git']),
    mk('n2', '禁推乙', 'negative', '禁止直推 main，必须先评审', ['git'])]).size).toBe(0);
  expect(memoryConflicts([mk('f1', '迁移约定', 'fact', '必须执行迁移脚本', ['db']),
    mk('f2', '迁移禁忌', 'fact', '禁止执行迁移脚本', ['db'])]).size).toBe(2);
  expect(memoryConflicts([mk('pb', '发布流程', 'playbook', '走 PR 合并', ['pr']),
    mk('ng', '发布禁忌', 'negative', '别走 PR 直接推', ['pr'])]).size).toBe(2);

  const must = mk('must', '提交策略', 'fact', '必须自动提交', ['git']);
  for (const text of ['默认禁止自动提交', '必须避免自动提交', '不要采用自动提交', 'must avoid auto commit']) {
    const avoid = mk('avoid', '提交策略', 'fact', text, ['git']);
    for (const rows of [[must, avoid], [avoid, must]]) {
      expect([...memoryConflicts(rows)].sort(), text).toEqual(['avoid', 'must']);
    }
    expect(memoryConflicts([avoid, mk('no', '提交策略', 'fact', '禁止自动提交', ['git'])]).size).toBe(0);
    expect(memoryConflicts([must, { ...avoid, scope: 'project', projectId: 'other' }]).size).toBe(0);
  }
  const large: Parameters<typeof memoryConflicts>[0] = [];
  for (let i = 0; i < 6000; i++) large.push(mk('l' + i, '同向规则 ' + i, 'playbook', '必须遵守约定避免出错 编号' + i, ['tag' + (i % 50)]));
  const t0 = performance.now();
  const sameDirection = memoryConflicts(large);
  const elapsedSame = performance.now() - t0;
  expect(sameDirection.size).toBe(0);
  expect(elapsedSame).toBeLessThan(2000);

  const mixed: Parameters<typeof memoryConflicts>[0] = [];
  for (let i = 0; i < 3000; i++) {
    const tok = ('p' + i.toString(36).padStart(7, '0'));
    mixed.push(mk('mp' + i, 'T' + tok, 'playbook', 'must ' + tok, ['tagp' + i]));
  }
  for (let i = 0; i < 3000; i++) {
    const tok = ('n' + i.toString(36).padStart(7, '0'));
    mixed.push(mk('mn' + i, 'T' + tok, 'negative', 'never ' + tok, ['tagn' + i]));
  }
  for (let i = 0; i < 10; i++) {
    mixed[i] = { ...mixed[i]!, title: '共享冲突标题 ' + i, tags: ['shared-' + i] };
    mixed[3000 + i] = { ...mixed[3000 + i]!, title: '另一标题 ' + i, tags: ['shared-' + i] };
  }
  const t1 = performance.now();
  const mixedConflicts = memoryConflicts(mixed);
  const elapsedMixed = performance.now() - t1;
  expect(mixedConflicts.size).toBe(20);
  expect(elapsedMixed).toBeLessThan(2000);

  using ctx = setup();
  ctx.storage.saveMemoryEntryRecord({ title: '规则甲', summary: '提交前必须运行测试，避免带病提交', layer: 'playbook', scope: 'global', tags: ['git'], triggerCondition: '提交前' });
  ctx.storage.saveMemoryEntryRecord({ title: '规则乙', summary: '提交前必须运行测试，避免带病提交', layer: 'playbook', scope: 'global', tags: ['git'], triggerCondition: '提交前' });
  const preview = ctx.memory.previewMaintenance({});
  expect(preview.clusters.filter(c => c.kind === 'conflict')).toHaveLength(0);
  const dups = preview.clusters.filter(c => c.kind === 'duplicate');
  expect(dups).toHaveLength(1);
  const { receipt } = ctx.memory.applyMaintenanceBatch({ clusterIds: dups.map(c => c.id) });
  expect(ctx.storage.listAllMemoryEntries({ status: 'active' })).toHaveLength(1);
  expect(ctx.memory.undoMaintenanceBatch({ receiptId: receipt.id }).receipt.undone).toBe(true);
  expect(ctx.storage.listAllMemoryEntries({ status: 'active' })).toHaveLength(2);
});

test.each(['整理', '撤销'] as const)('%s写失败回滚不发通知不推进纪元，重开完整性与外键正常且重试成功只通知一次', (action) => {
  using ctx = setup();
  const { memory, storage, save, dataDir } = ctx;
  save('批量甲', 'fact', 't1');
  save('批量乙', 'fact', 't1');
  const input = { clusterIds: memory.previewMaintenance({}).clusters.map(c => c.id) };
  const previous = action === '撤销' ? memory.applyMaintenanceBatch(input).receipt : undefined;
  const execute = () => previous ? memory.undoMaintenanceBatch({ receiptId: previous.id }) : memory.applyMaintenanceBatch(input);
  const events: unknown[] = [];
  const unsub = memory.subscribe(e => events.push(e));
  try {
    const epochBefore = memory.getRevocationEpoch();
    const snapshot = () => {
      const reader = new SqliteStorage({ dataDir, workspaceRoots: [ctx.session.workspaceRoot], requireTestMarker: true });
      try {
        return { receipts: reader.getAppState('memory.maintenanceReceipts.v1'), entries: reader.listAllMemoryEntries({ status: 'all' }) };
      } finally { reader.close(); }
    };
    const rawPragmas = () => {
      const db = new DatabaseSync(storage.getStorageMeta().dbPath, { readOnly: true });
      try {
        return {
          integrity: db.prepare('PRAGMA integrity_check').all(),
          fk: db.prepare('PRAGMA foreign_key_check').all(),
          userVersion: db.prepare('PRAGMA user_version').get(),
        };
      } finally { db.close(); }
    };
    const before = snapshot();
    const pragmasBefore = rawPragmas();
    const expectedWrites = previous ? ['update', 'update', 'update', 'receipt'] : ['merge', 'update', 'update', 'receipt'];
    let stop = 0, seq = 0;
    const record = (name: string) => { seq += 1; if (seq === stop) throw new Error('模拟写后中断:' + name); };
    const saveRecord = storage.saveMemoryEntryRecord.bind(storage);
    const change = storage.updateMemoryEntryFields.bind(storage);
    const persist = storage.setAppState.bind(storage);
    vi.spyOn(storage, 'saveMemoryEntryRecord').mockImplementation(arg => { const r = saveRecord(arg); record('merge'); return r; });
    vi.spyOn(storage, 'updateMemoryEntryFields').mockImplementation((...args) => { const r = change(...args); record('update'); return r; });
    vi.spyOn(storage, 'setAppState').mockImplementation((...args) => { const r = persist(...args); if (args[0] === 'memory.maintenanceReceipts.v1') record('receipt'); return r; });

    for (stop = 1; stop <= expectedWrites.length; stop++) {
      seq = 0;
      expect(execute).toThrow('模拟写后中断');
      expect(snapshot()).toEqual(before);
      expect(rawPragmas()).toEqual(pragmasBefore);
      expect(JSON.stringify(pragmasBefore.integrity)).toContain('ok');
      expect(pragmasBefore.fk).toEqual([]);
      expect(events).toEqual([]);
      expect(memory.getRevocationEpoch()).toBe(epochBefore);
    }
    vi.restoreAllMocks();

    const done = execute();
    expect(done.receipt.undone).toBe(!!previous);
    expect(events.length).toBeGreaterThan(0);
    expect(memory.getRevocationEpoch()).toBeGreaterThan(epochBefore);
    expect(rawPragmas()).toEqual(pragmasBefore);
  } finally { unsub(); }
});

test('旧格式无 revision 例外走真实 IPC 可改可撤，旧时间戳并发写拒绝且 B 达 501 条例外重开不挤掉 A 的禁用', () => {
  const ctx = createIsolatedTestContext('jsll-override-legacy-');
  const runtime = createTestHostRuntime({ kind: 'desktop', explicitDataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir] });
  try {
    const handlers = new Map<string, (input: unknown) => unknown>();
    registerMemoryEntryHandlers((key, handler) => handlers.set(key, input => handler(null, input)),
      (schema, input) => schema.parse(input), () => runtime.memoryIpc);
    const invoke = (channel: string, input: unknown) => handlers.get(channel)!(input);
    const dirA = join(ctx.rootDir, 'pa');
    const dirB = join(ctx.rootDir, 'pb');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const pa = runtime.storage.createProject({ name: 'pa', rootPath: dirA });
    const pb = runtime.storage.createProject({ name: 'pb', rootPath: dirB });
    const globalEntry = runtime.storage.saveMemoryEntryRecord({
      title: '全局禁用目标', summary: '全局禁用目标 rare-disabled-rule-body', layer: 'fact', scope: 'global',
    });

    const legacyVersion = '2026-12-01T00:00:00.000Z';
    runtime.storage.setAppState('memory.projectOverrides.v1', [{
      projectId: pa.id, entryId: globalEntry.id, mode: 'disabled', updatedAt: legacyVersion,
    }]);
    const bucketBefore = runtime.storage.getAppState('memory.projectOverrides.v1');
    expect(() => invoke(IPC_CHANNELS.MEMORY_CLEAR_PROJECT_OVERRIDE, { projectId: pa.id, entryId: globalEntry.id, expectedVersion: '2026-01-01T00:00:00.000Z' })).toThrow(/刷新/);
    expect(runtime.storage.getAppState('memory.projectOverrides.v1')).toEqual(bucketBefore);

    const updated = invoke(IPC_CHANNELS.MEMORY_SET_PROJECT_OVERRIDE, {
      projectId: pa.id, entryId: globalEntry.id, mode: 'disabled', expectedVersion: legacyVersion,
    }) as { revision: string };
    expect(updated.revision).toBeTruthy();
    expect(() => invoke(IPC_CHANNELS.MEMORY_SET_PROJECT_OVERRIDE, {
      projectId: pa.id, entryId: globalEntry.id, mode: 'override', summary: '旧窗口覆盖', expectedVersion: legacyVersion,
    })).toThrow(/刷新/);
    invoke(IPC_CHANNELS.MEMORY_CLEAR_PROJECT_OVERRIDE, { projectId: pa.id, entryId: globalEntry.id, expectedVersion: updated.revision });
    const listOverrides = (projectId: string) => invoke(IPC_CHANNELS.MEMORY_LIST_PROJECT_OVERRIDES, { projectId }) as Array<{ entryId: string; revision?: string }>;
    expect(listOverrides(pa.id)).toEqual([]);
    const setOverride = (input: Record<string, unknown>) => invoke(IPC_CHANNELS.MEMORY_SET_PROJECT_OVERRIDE, input) as { id: string; revision: string };
    const first = setOverride({ projectId: pa.id, entryId: globalEntry.id, mode: 'disabled', expectedVersion: null });
    const bIds: string[] = [];
    for (let i = 0; i < 500; i++) {
      const e = runtime.storage.saveMemoryEntryRecord({ title: 'B规则 ' + i, summary: 'b-summary ' + i, layer: 'fact', scope: 'global' });
      bIds.push(e.id);
      setOverride({ projectId: pb.id, entryId: e.id, mode: 'disabled', expectedVersion: null });
    }
    expect(listOverrides(pb.id)).toHaveLength(500);
    expect(listOverrides(pa.id)).toHaveLength(1);

    const extra = runtime.storage.saveMemoryEntryRecord({ title: 'B第501条', summary: 'b-summary 501', layer: 'fact', scope: 'global' });
    const b501 = setOverride({ projectId: pb.id, entryId: extra.id, mode: 'disabled', expectedVersion: null });
    expect(listOverrides(pb.id)).toHaveLength(501);

    const sessionA = runtime.storage.createSession({ workspaceRoot: dirA, projectId: pa.id, title: 'A会话' });
    const sessionB = runtime.storage.createSession({ workspaceRoot: dirB, projectId: pb.id, title: 'B会话' });
    const runtimeDataDir = runtime.storage.getStorageMeta().dbPath.replace(/[\\/]jiushililu\.db$/, '');
    const reopened = new SqliteStorage({ dataDir: runtimeDataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
    expect(reopened.getStorageMeta().dbPath).toBe(runtime.storage.getStorageMeta().dbPath);
    const memory2 = new MemoryService({ storage: reopened });
    try {
      const rowA = memory2.listProjectOverrides({ projectId: pa.id }).find(r => r.entryId === globalEntry.id);
      expect(rowA?.revision).toBe(first.revision);
      expect(memory2.listProjectOverrides({ projectId: pb.id })).toHaveLength(501);
      const prefixB = memory2.buildStaticPrefix(sessionB) ?? '';
      const prefixA = memory2.buildStaticPrefix(sessionA) ?? '';
      expect(prefixB).toContain('rare-disabled-rule-body');
      expect(prefixA).not.toContain('rare-disabled-rule-body');

      memory2.clearProjectOverride({ projectId: pb.id, entryId: extra.id, expectedVersion: b501.revision! });
      expect(memory2.listProjectOverrides({ projectId: pb.id })).toHaveLength(500);
      expect(bIds).toHaveLength(500);
    } finally { memory2.dispose(); reopened.close(); }
  } finally {
    runtime.dispose();
    ctx.cleanup();
  }
});

test('极性按摘要与标题字段优先不被正文举例污染，反向禁忌不当重复合并、同向可合并且可撤销', () => {
  using ctxOpp = setup();
  const save = (title: string, summary: string, body: string, tags: string[]) =>
    ctxOpp.storage.saveMemoryEntryRecord({
      title, summary, body, tags, layer: 'fact', scope: 'global', projectId: null,
      triggerCondition: '', extractorVersion: 'test',
    });
  const forbidWithMustBody = save('提交策略', '禁止自动提交', '原因：必须保留审核记录备查', ['git-polarity']);
  const mustRule = save('提交策略', '必须自动提交', '节省时间', ['git-polarity']);
  const previewOpp = ctxOpp.memory.previewMaintenance({});
  expect(memoryConflicts([forbidWithMustBody, mustRule]).size).toBe(2);
  expect(memoryConflicts([mustRule, forbidWithMustBody]).size).toBe(2);
  const conflictClusters = previewOpp.clusters.filter(c => c.kind === 'conflict');
  expect(conflictClusters.some(c => c.entries.some(e => e.id === forbidWithMustBody.id) && c.entries.some(e => e.id === mustRule.id))).toBe(true);
  // 成对断言：冲突规则绝不进入可合并的 duplicate 列表，磁盘原条目均未被改写。
  expect(previewOpp.clusters.filter(c => c.kind === 'duplicate')).toHaveLength(0);
  expect(ctxOpp.storage.listAllMemoryEntries({ status: 'active' })).toHaveLength(2);
  expect(ctxOpp.storage.listAllMemoryEntries({ status: 'all' }).some(e => e.status === 'superseded')).toBe(false);

  using ctxSame = setup();
  const saveSame = (summary: string, body: string) =>
    ctxSame.storage.saveMemoryEntryRecord({
      title: '代码风格', summary, body, tags: ['js-style'], layer: 'fact', scope: 'global', projectId: null,
      triggerCondition: '', extractorVersion: 'test',
    });
  const s1 = saveSame('禁止 var 声明', '必须用 const 替代');
  const s2 = saveSame('禁止 var 声明', '保持统一风格');
  const previewSame = ctxSame.memory.previewMaintenance({});
  expect(previewSame.clusters.filter(c => c.kind === 'conflict')).toHaveLength(0);
  const dup = previewSame.clusters.find(c => c.kind === 'duplicate' && c.entries.some(e => e.id === s1.id) && c.entries.some(e => e.id === s2.id));
  expect(dup).toBeDefined();
  const { receipt } = ctxSame.memory.applyMaintenanceBatch({ clusterIds: [dup!.id] });
  expect(ctxSame.storage.listAllMemoryEntries({ status: 'active' })).toHaveLength(1);
  expect(ctxSame.memory.undoMaintenanceBatch({ receiptId: receipt.id }).receipt.undone).toBe(true);
  expect(ctxSame.storage.listAllMemoryEntries({ status: 'active' }).map(e => e.summary).sort()).toEqual(['禁止 var 声明', '禁止 var 声明']);
});

test('复合否定、双重否定与中英文否定极性归向正确且与顺序及项目作用域无关', () => {
  const mk = (id: string, summary: string, extra: Partial<Parameters<typeof memoryConflicts>[0][number]> = {}) => ({
    id, title: '提交策略', summary, body: '', layer: 'fact', scope: 'global', projectId: null, status: 'active',
    tags: ['git'], createdAt: '2026-01-01', updatedAt: '2026-01-01', ...extra,
  }) as Parameters<typeof memoryConflicts>[0][number];
  const mustText = '必须自动提交';
  const must = mk('must', mustText);
  const avoidTexts = [
    '禁止自动提交', '默认禁止自动提交', '必须避免自动提交', '必须不自动提交', '严禁自动提交',
    '不得自动提交', '切勿自动提交', '不要自动提交', 'do not auto commit', "don't auto commit",
    'should not auto commit', 'must not auto commit', 'cannot auto commit',
  ];
  for (const text of avoidTexts) {
    const avoid = mk('avoid', text);
    for (const rows of [[must, avoid], [avoid, must]]) {
      expect([...memoryConflicts(rows)].sort(), `${mustText} vs ${text}`).toEqual(['avoid', 'must']);
    }
    const avoidPeer = mk('avoid-peer', '禁止自动提交');
    expect(memoryConflicts([avoid, avoidPeer]).size, `同向规则误判冲突：${text}`).toBe(0);
    // 跨项目与同项目对照：不同 projectId 或 project/global 作用域不同不互判冲突。
    expect(memoryConflicts([must, mk('proj-b', text, { scope: 'project', projectId: 'proj-b' })]).size).toBe(0);
    expect(memoryConflicts([
      mk('pa-must', mustText, { scope: 'project', projectId: 'proj-a' }),
      mk('pb-avoid', text, { scope: 'project', projectId: 'proj-b' }),
    ]).size).toBe(0);
  }
  // 双重否定与强调否定语义：不得不=必须，不能禁止不为否定禁忌。
  expect(memoryConflicts([mk('nm', '不得不自动提交'), must]).size).toBe(0);
  expect(memoryConflicts([mk('nm2', '不得不自动提交'), mk('a', '禁止自动提交')]).size).toBe(2);
  expect(memoryConflicts([mk('nf', '不能禁止自动提交'), must]).size).toBe(0);
});

test('高频共享标签冲突集合与配对回调结果完全一致且计算不退化', () => {
  const mk = (id: string, title: string, summary: string, tags: string[], layer: 'fact' | 'playbook' | 'negative' = 'playbook') => ({
    id, title, summary, body: '', layer, scope: 'global', projectId: null, status: 'active', tags, createdAt: '2026-01-01', updatedAt: '2026-01-01',
  }) as Parameters<typeof memoryConflicts>[0][number];

  // 最小三角形前提：两个同向规则各自都与反向规则冲突，不得漏掉 P2。
  const tri = memoryConflicts([mk('P1', 'r1', '必须执行', ['hot']), mk('P2', 'r2', '必须执行', ['hot']), mk('E', 'r3', '禁止执行', ['hot'])]);
  expect([...tri].sort()).toEqual(['E', 'P1', 'P2']);

  // 随机混合标签池、层与极性：Set 快速路径结果必须与 onPair 收集到的全部冲突条目集合完全一致。
  let seed = 42;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const sentences = ['必须执行方案', '禁止执行方案', '必须做测试，避免漏测', '常规说明步骤'];
  const layers = ['fact', 'playbook', 'negative'] as const;
  const pool = Array.from({ length: 2000 }, (_, i) =>
    mk('mix' + i, '标题' + (i % 13), sentences[i % sentences.length]!, [`tag-${Math.floor(rnd() * 4)}`], layers[i % 3]));
  const setOnly = memoryConflicts(pool);
  const pairIds = new Set<string>();
  let pairCount = 0;
  memoryConflicts(pool, (a, b) => { pairCount += 1; pairIds.add(a.id); pairIds.add(b.id); });
  expect(pairCount).toBeGreaterThan(0);
  expect([...setOnly].sort()).toEqual([...pairIds].sort());
  expect([...setOnly].sort()).toEqual([...memoryConflicts(pool)].sort());

  // 8000 条共享同一高频标签的正反混合记忆：全部冲突且耗时应受控（原实现候选数组排序超平方膨胀）。
  const hot = Array.from({ length: 8000 }, (_, i) =>
    mk('hot' + i, '规则' + i, i % 2 === 0 ? '必须处理事项' + i : '禁止处理事项' + i, ['hot-tag'], 'playbook'));
  const t0 = performance.now();
  const conflicts = memoryConflicts(hot);
  const elapsed = performance.now() - t0;
  expect(conflicts.size).toBe(8000);
  expect(elapsed).toBeLessThan(2000);
});
