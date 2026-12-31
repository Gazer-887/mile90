import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SessionService } from '../../src/core/session-service.js';
import { expect, test, vi } from 'vitest';
import { EFFECTIVENESS_STATE_KEY, MemoryEffectivenessStore } from '../../src/core/memory/ace-effectiveness.js';
import { MemoryService } from '../../src/core/memory/memory-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createIsolatedTestContext } from './test-helpers.js';

function setup() {
  const ctx = createIsolatedTestContext('jsll-dream-integrity-');
  const open = () => new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true,
  });
  let storage = open();
  const prompts: string[] = [];
  const start = () => new MemoryService({
    storage,
    resolveModel: () => ({ providerId: 'fake', modelId: 'fake' }),
    isNetworkPreAuthorized: () => true,
    completeOnceDetailed: async ({ prompt }) => {
      prompts.push(prompt);
      return { text: '{}', usage: null, truncated: false, finishReason: 'stop' };
    },
  });
  let memory = start();
  const project = (name: string) => {
    const rootPath = join(ctx.rootDir, name);
    mkdirSync(rootPath);
    const id = storage.createProject({ name, rootPath }).id;
    return storage.createSession({ projectId: id, workspaceRoot: rootPath, title: name });
  };
  const a = project('Alpha'), b = project('Beta');
  function add(summary: string, projectId?: string) {
    return storage.saveMemoryEntryRecord({
      projectId: projectId ?? null, scope: projectId ? 'project' : 'global',
      layer: 'playbook', title: 'SQLite migration', summary, body: summary,
      tags: ['migration', 'sqlite'], extractorVersion: 'test',
    });
  }
  const recall = (session = a) => memory.buildDynamicTail({
    session, userText: 'SQLite migration', isFirstTurn: false,
  }) ?? '';
  return {
    get memory() { return memory; }, get storage() { return storage; }, prompts, a, b, add, recall,
    reopen() { memory.dispose(); storage.close(); storage = open(); memory = start(); },
    [Symbol.dispose]() { memory.dispose(); storage.close(); ctx.cleanup(); },
  };
}

test.each(['memory.projectOverrides.v1', EFFECTIVENESS_STATE_KEY])('损坏原文 %s 重开后不能当成缺键或被自动改写', async key => {
  using ctx = setup();
  const e = ctx.add('SECRET_RECIPE');
  ctx.add('NORMAL');
  ctx.storage.saveMemoryEntryRecord({ layer: 'fact', scope: 'global', title: 'SQLite', summary: 'STATIC_FACT' });
  expect(ctx.storage.getAppState(key)).toBeUndefined();
  expect(ctx.recall()).toContain('SECRET_RECIPE');
  const local = key === 'memory.projectOverrides.v1';
  const req = { projectId: ctx.a.projectId!, entryId: e.id, mode: 'disabled' as const };
  if (local) ctx.memory.setProjectOverride(req);
  else ctx.memory.recordMemoryEffectiveness({ entryId: e.id, outcome: 'harmful', userCorrected: true });
  expect(ctx.recall()).not.toContain('SECRET_RECIPE');
  expect(ctx.memory.buildStaticPrefix(ctx.a)).toContain('STATIC_FACT');
  const original = ctx.storage.getAppState(key);
  expect(original).toBeInstanceOf(Array);
  const db = new DatabaseSync(ctx.storage.getStorageMeta().dbPath);
  try {
    ctx.storage.setAppState('test.unrelated', []);
    const breakRow = db.prepare('UPDATE app_state SET value_json = ? WHERE key = ?');
    expect(breakRow.run('[', key).changes).toBe(1);
    expect(breakRow.run('[', 'test.unrelated').changes).toBe(1);
    expect(ctx.memory.buildStaticPrefix(ctx.a)).toBeNull();
    ctx.reopen();
    expect(ctx.memory.buildStaticPrefix(ctx.a)).toBeNull();
    expect(ctx.recall()).toBe('');
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(true);
    expect(ctx.storage.getAppState('test.unrelated')).toBeUndefined();
    expect(ctx.storage.getAppState(key)).not.toBeUndefined();
    expect(() => ctx.memory.previewMaintenance()).toThrow(/损坏/);
    expect((await ctx.memory.runDream()).status).toBe('failed');
    expect(ctx.prompts).toEqual([]);
    if (local) expect(() => ctx.memory.setProjectOverride(req)).toThrow(/损坏/);
    else expect(() => ctx.memory.recordMemoryEffectiveness({ entryId: e.id, outcome: 'effective' })).toThrow(/损坏/);
    expect(db.prepare('SELECT value_json FROM app_state WHERE key=?').get(key)?.value_json).toBe('[');
    ctx.storage.setAppState(key, original);
    expect(ctx.memory.buildStaticPrefix(ctx.a)).toContain('STATIC_FACT');
    expect(ctx.recall()).toContain('NORMAL');
    expect(ctx.recall()).not.toContain('SECRET_RECIPE');
    ctx.reopen();
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBeFalsy();
    expect(ctx.recall()).toContain('NORMAL');
    expect(ctx.recall()).not.toContain('SECRET_RECIPE');
    expect(ctx.memory.buildStaticPrefix(ctx.a)).toContain('STATIC_FACT');
  } finally { db.close(); }
});

test.each(['disabled', 'override'] as const)('项目 %s 不进入整固请求，其他项目仍能整固和召回', async mode => {
  using ctx = setup();
  const source = ctx.add('ORIGINAL_ONLY');
  ctx.add('KEEP_GLOBAL');
  const local = [ctx.add('LOCAL_ONE', ctx.b.projectId!), ctx.add('LOCAL_TWO', ctx.b.projectId!)];
  expect(ctx.recall()).toContain('ORIGINAL_ONLY');
  ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: source.id, mode, summary: 'ONLY_A' });
  expect(ctx.recall()).not.toContain('ORIGINAL_ONLY');
  expect(ctx.memory.previewMaintenance().clusters).toHaveLength(0);
  const result = await ctx.memory.runDream();
  expect(result.status).toBe('succeeded');
  expect(ctx.prompts.join(' ')).toContain('LOCAL_ONE');
  expect(ctx.prompts.join(' ')).not.toContain('ORIGINAL_ONLY');
  expect(result.supersededIds.sort()).toEqual(local.map(e => e.id).sort());
  for (const restart of [false, true]) {
    if (restart) ctx.reopen();
    const text = ctx.recall();
    expect(text).toContain('KEEP_GLOBAL');
    expect(text).not.toContain('ORIGINAL_ONLY');
    expect(text.includes('ONLY_A')).toBe(mode === 'override');
    expect(ctx.recall(ctx.b)).toContain('ORIGINAL_ONLY');
  }
});

test.each(['必须', '始终'])('相反的约束不能交给模型归并：%s', async term => {
  using ctx = setup();
  ctx.add(term + '自动提交'); ctx.add('禁止自动提交');
  expect((await ctx.memory.runDream()).status).toBe('skipped');
  expect(ctx.prompts).toEqual([]);
  expect(ctx.memory.previewMaintenance().clusters.map(c => c.kind)).toEqual(['conflict']);
});

test.each(['edit', 'revoke', 'disable', 'cancel'] as const)('整固等待期间 %s 不能被旧结果覆盖', async action => {
  using ctx = setup();
  const e = ctx.add('ONE'); const other = ctx.add('TWO');
  const result = ctx.memory.runDream();
  expect(ctx.prompts).toHaveLength(1);
  if (action === 'edit') ctx.memory.updateEntry({ id: e.id, summary: 'CHANGED' });
  if (action === 'revoke') ctx.memory.revokeMemory({ id: e.id });
  if (action === 'disable') ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: e.id, mode: 'disabled' });
  if (action === 'cancel') ctx.memory.cancelDream();
  expect((await result).status).toBe(action === 'cancel' ? 'aborted' : 'skipped');
  ctx.reopen();
  expect(ctx.memory.getEntry(other.id)?.status).toBe('active');
  expect(ctx.memory.getEntry(e.id)?.status).toBe(action === 'revoke' ? 'revoked' : 'active');
  if (action === 'edit') expect(ctx.memory.getEntry(e.id)?.summary).toBe('CHANGED');
  expect(ctx.storage.listAllMemoryEntries()).toHaveLength(2);
  expect(ctx.memory.listJournal().some(j => j.action === 'dream_merge')).toBe(false);
});

test('第二组第二条写入失败时整次整固和日志回滚，重开后可重试', async () => {
  using ctx = setup();
  const before = [ctx.add('ONE'), ctx.add('TWO'), ctx.add('THREE', ctx.b.projectId!), ctx.add('FOUR', ctx.b.projectId!)];
  const changes: string[] = [];
  ctx.memory.subscribe(e => { if (e.type === 'entry.changed') changes.push(...e.entryIds); });
  const update = ctx.storage.updateMemoryEntryFields.bind(ctx.storage);
  let calls = 0;
  vi.spyOn(ctx.storage, 'updateMemoryEntryFields').mockImplementation((id, patch) => {
    if (++calls === 4) throw new Error('write fault');
    return update(id, patch);
  });
  expect(await ctx.memory.runDream()).toMatchObject({ status: 'failed', mergedGroups: 0, createdIds: [] });
  expect(calls).toBe(4);
  expect(changes).toEqual([]);
  ctx.reopen();
  expect(ctx.storage.listAllMemoryEntries()).toHaveLength(before.length);
  for (const e of before) expect(ctx.memory.getEntry(e.id)?.status).toBe('active');
  expect(ctx.memory.listJournal().some(j => j.action === 'dream_merge')).toBe(false);
  expect(await ctx.memory.runDream()).toMatchObject({ status: 'succeeded', mergedGroups: 2 });
  expect(ctx.memory.listJournal().filter(j => j.action === 'dream_merge')).toHaveLength(2);
});

test('空闲触发与手动使用相同的项目保护，排除后不发起模型请求', async () => {
  using ctx = setup();
  const e = ctx.add('PROTECTED'); ctx.add('KEEP');
  ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: e.id, mode: 'disabled' });
  vi.useFakeTimers();
  try {
    ctx.memory.updateConfig({ dreamEnabled: true, dreamIdleMinutes: 15 });
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(ctx.memory.getConfig().lastDreamStatus).toBe('skipped');
    expect(ctx.prompts).toEqual([]);
    expect(ctx.recall()).not.toContain('PROTECTED');
  } finally { vi.useRealTimers(); }
});

test('等待首组时新增的项目例外也不能进入下一组模型请求', async () => {
  using ctx = setup();
  const globals = [ctx.add('GLOBAL_X'), ctx.add('GLOBAL_Y')];
  const locals = [ctx.add('LOCAL_X', ctx.b.projectId!), ctx.add('LOCAL_Y', ctx.b.projectId!)];
  const run = ctx.memory.runDream();
  const firstGlobal = ctx.prompts[0]!.includes('GLOBAL_X');
  if (firstGlobal) ctx.memory.revokeMemory({ id: locals[0]!.id });
  else ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: globals[0]!.id, mode: 'disabled' });
  expect((await run).status).toBe('skipped');
  expect(ctx.prompts).toHaveLength(1);
  expect(ctx.storage.listAllMemoryEntries()).toHaveLength(4);
});

test('旧库中原件已有项目例外，派生内容不能绕过例外再次注入或归并', async () => {
  using ctx = setup();
  const orig = ctx.add('HIDDEN_SOURCE');
  ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: orig.id, mode: 'disabled' });
  const derived = ctx.storage.saveMemoryEntryRecord({
    title: 'SQLite migration', layer: 'playbook', scope: 'global', summary: 'HIDDEN_SOURCE',
    tags: ['migration', 'sqlite'], mergedFromIds: [orig.id], extractorVersion: 'old',
  });
  ctx.storage.updateMemoryEntryFields(orig.id, { status: 'superseded', supersededById: derived.id });
  ctx.add('SAFE');
  ctx.reopen();
  expect(ctx.recall()).not.toContain('HIDDEN_SOURCE');
  expect(ctx.recall(ctx.b)).toContain('HIDDEN_SOURCE');
  expect((await ctx.memory.runDream()).status).toBe('skipped');
  expect(ctx.prompts).toHaveLength(0);
});

test.each(['original', 'derived'])('从 %s 还原时保护派生条目的项目例外，日志异常不得半撤销', async via => {
  using ctx = setup();
  const orig = ctx.add('ONE'); const other = ctx.add('TWO');
  const id = (await ctx.memory.runDream()).createdIds[0]!;
  expect(ctx.memory.getEntry(id)?.status).toBe('active');
  const key = { projectId: ctx.a.projectId!, entryId: id };
  const override = ctx.memory.setProjectOverride({ ...key, mode: 'disabled' });
  const restore = () => ctx.memory.restoreMemory({ id: via === 'original' ? orig.id : id });
  expect(() => restore()).toThrow(/例外|变更/);
  expect(ctx.recall()).not.toContain('ONE');
  ctx.memory.clearProjectOverride({ ...key, expectedVersion: override.revision! });
  vi.spyOn(ctx.storage, 'appendMemoryJournal').mockImplementationOnce(() => { throw new Error('journal fault'); });
  expect(() => restore()).toThrow('journal fault');
  ctx.reopen();
  expect(ctx.memory.getEntry(id)?.status).toBe('active');
  for (const e of [orig, other]) expect(ctx.memory.getEntry(e.id)?.status).toBe('superseded');
  expect(restore().restoredIds.sort()).toEqual([orig.id, other.id].sort());
  expect(ctx.memory.getEntry(id)?.status).toBe('revoked');
  expect(ctx.memory.restoreMemory({ id }).restoredIds).toEqual([]);
});

test.each(['count', 'bytes'] as const)('保护记录达到 %s 上限时明确拒绝溢出，不挤掉旧选择', async limit => {
  using ctx = setup();
  const e = ctx.add('RISK');
  ctx.add('SAFE');
  const store = new MemoryEffectivenessStore(ctx.storage);
  store.record({ entryId: e.id, outcome: 'harmful', userCorrected: true });
  expect(ctx.recall()).not.toContain('RISK');
  const records = (size: number) => Array.from({ length: size }, (_, i) => ({
    entryId: 'protected_' + i, outcome: 'harmful' as const,
    environmentFingerprint: limit === 'bytes' ? '字'.repeat(350) : undefined,
  }));
  if (limit === 'count') store.recordMany(records(1999));
  const before = ctx.storage.getAppState(EFFECTIVENESS_STATE_KEY);
  expect(() => store.recordMany(limit === 'count' ? [{ entryId: 'extra', outcome: 'harmful' }] : records(720)))
    .toThrow(/容量/);
  ctx.reopen();
  expect(ctx.storage.getAppState(EFFECTIVENESS_STATE_KEY)).toEqual(before);
  expect(ctx.recall()).not.toContain('RISK');
  expect(ctx.recall()).toContain('SAFE');
  expect((await ctx.memory.runDream()).status).toBe('skipped');
  expect(ctx.prompts).toHaveLength(0);
});

test('纠正不跟随统计淘汰，旧快照写回不覆盖新决定', () => {
  using ctx = setup();
  const e = ctx.add('CORRECTED');
  const store = new MemoryEffectivenessStore(ctx.storage);
  const previous = store.read();
  store.record({ entryId: e.id, outcome: 'unobserved', userCorrected: true });
  expect(previous.has(e.id)).toBe(false);
  store.recordMany([{ entryId: 'other', outcome: 'recalled' }]);
  expect(store.read().get(e.id)?.userCorrected).toBe(true);
  store.recordMany(Array.from({ length: 2000 }, (_, i) => ({ entryId: String(i), outcome: 'recalled' as const })));
  ctx.reopen();
  expect(ctx.memory.getMemoryEffectiveness(e.id)?.userCorrected).toBe(true);
});

test('效果账本损坏时保护原值，暂停注入和整固，恢复后重新允许正常条目', async () => {
  using ctx = setup();
  const e = ctx.add('RISK'); ctx.add('SAFE');
  const store = new MemoryEffectivenessStore(ctx.storage);
  const row = store.record({ entryId: e.id, outcome: 'harmful', userCorrected: true })!;
  expect(ctx.recall()).toContain('SAFE');
  for (const bad of [[{ ...row, recalled: 'bad' }], [row, row], { bad: true }]) {
    ctx.storage.setAppState(EFFECTIVENESS_STATE_KEY, bad);
    ctx.reopen();
    expect(ctx.recall()).not.toContain('RISK');
    expect(ctx.storage.getAppState(EFFECTIVENESS_STATE_KEY)).toEqual(bad);
    expect(() => ctx.memory.recordMemoryEffectiveness({ entryId: 'new', outcome: 'recalled' })).toThrow(/损坏/);
    expect(await ctx.memory.runDream()).toMatchObject({ status: 'failed', message: expect.stringContaining('损坏') });
  }
  ctx.storage.setAppState(EFFECTIVENESS_STATE_KEY, [row]);
  expect(ctx.recall()).toContain('SAFE');
  expect(ctx.recall()).not.toContain('RISK');
});

test('已标有害的稳定事实不能从常驻前缀或整固绕过保护', async () => {
  using ctx = setup();
  const save = (summary: string) => ctx.storage.saveMemoryEntryRecord({
    title: 'SQLite migration', layer: 'fact', summary, scope: 'global', tags: ['sqlite', 'migration'],
  });
  const item = save('RISK_FACT'); save('NORMAL_FACT');
  expect(ctx.memory.buildStaticPrefix(ctx.a)).toContain('RISK_FACT');
  ctx.memory.recordMemoryEffectiveness({ entryId: item.id, outcome: 'harmful', userCorrected: true });
  const prefix = ctx.memory.buildStaticPrefix(ctx.a);
  expect(prefix).toContain('NORMAL_FACT');
  expect(prefix).not.toContain('RISK_FACT');
  expect((await ctx.memory.runDream()).status).toBe('skipped');
  expect(ctx.memory.previewMaintenance().clusters).toHaveLength(0);
});

test('撤回整固结果后还原旧来源要显式告知阻断，不能复活已撤回内容', async () => {
  using ctx = setup();
  const source = ctx.add('FIRST'); ctx.add('SECOND');
  const id = (await ctx.memory.runDream()).createdIds[0]!;
  expect(ctx.memory.revokeMemory({ id }).revokedIds).toEqual([id]);
  expect(ctx.memory.restoreMemory({ id: source.id })).toMatchObject({ restoredIds: [], blockedByUpstreamIds: [id] });
  ctx.reopen();
  expect(ctx.memory.getEntry(id)?.status).toBe('revoked');
  expect(ctx.memory.getEntry(source.id)?.status).toBe('superseded');
  expect(ctx.recall()).not.toContain('FIRST');
});

test('保存整固状态失败时整组回滚，不能在已提交后报零', async () => {
  using ctx = setup();
  ctx.add('FIRST'); ctx.add('SECOND');
  const update = ctx.storage.updateMemoryConfig.bind(ctx.storage);
  vi.spyOn(ctx.storage, 'updateMemoryConfig').mockImplementation(patch => {
    if (patch.lastDreamStatus === 'succeeded') throw new Error('config failure');
    return update(patch);
  });
  expect(await ctx.memory.runDream()).toMatchObject({ status: 'failed', createdIds: [], message: 'config failure' });
  ctx.reopen();
  expect(ctx.storage.listAllMemoryEntries({ status: 'active' })).toHaveLength(2);
  expect(ctx.memory.listJournal().some(j => j.action === 'dream_merge')).toBe(false);
  expect(ctx.memory.getConfig().lastDreamStatus).toBe('failed');
});

test('仅覆盖正文时 A 不沿用原摘要，例外损坏不按空列表回写', async () => {
  using ctx = setup();
  const entry = ctx.add('ORIGINAL_ONLY');
  ctx.add('SAFE');
  const key = { projectId: ctx.a.projectId!, entryId: entry.id };
  const local = ctx.memory.setProjectOverride({ ...key, mode: 'override', body: 'BODY_ONLY' });
  expect(ctx.recall()).toContain('BODY_ONLY');
  expect(ctx.recall()).not.toContain('ORIGINAL_ONLY');
  expect(ctx.recall(ctx.b)).toContain('ORIGINAL_ONLY');
  const corrupt = [local, { ...local, mode: 'disabled' }];
  ctx.storage.setAppState('memory.projectOverrides.v1', corrupt);
  expect(ctx.recall()).toBe('');
  expect(await ctx.memory.runDream()).toMatchObject({ status: 'failed', message: expect.stringContaining('损坏') });
  expect(() => ctx.memory.clearProjectOverride({ ...key, expectedVersion: local.revision! })).toThrow(/损坏/);
  expect(ctx.storage.getAppState('memory.projectOverrides.v1')).toEqual(corrupt);
});

const OVERRIDES_KEY = 'memory.projectOverrides.v1';
const EFFECT_KEY = EFFECTIVENESS_STATE_KEY;

function rawAppStateJson(dbPath: string, key: string): string | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare('SELECT value_json FROM app_state WHERE key=?').get(key)?.value_json as string | undefined; }
  finally { db.close(); }
}

test.each([OVERRIDES_KEY, EFFECT_KEY])(
  '保护键读取异常（%s）暂停条目注入但保留对话/状态/撤回，读取恢复后同会话立即复原',
  async key => {
    using ctx = setup();
    const suppressed = ctx.add('SUPPRESSED_TOKEN');
    const keep = ctx.add('KEEP_TOKEN');
    ctx.storage.saveMemoryEntryRecord({ layer: 'fact', scope: 'global', title: 'BaselineFact', summary: 'STATIC_BASELINE', body: 'STATIC_BASELINE' });
    if (key === OVERRIDES_KEY) {
      ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: suppressed.id, mode: 'disabled' });
    } else {
      ctx.memory.recordMemoryEffectiveness({ entryId: suppressed.id, outcome: 'harmful' });
      ctx.memory.recordMemoryEffectiveness({ entryId: suppressed.id, outcome: 'harmful' });
    }
    // 正向对照：正常时保护已生效、普通条目在两个项目中均可召回、静态事实在静态前缀
    expect(ctx.recall()).toContain('KEEP_TOKEN');
    expect(ctx.recall()).not.toContain('SUPPRESSED_TOKEN');
    expect(ctx.memory.buildStaticPrefix(ctx.a)).toContain('STATIC_BASELINE');
    expect(ctx.recall(ctx.b)).toContain('KEEP_TOKEN');
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(false);

    const dbPath = ctx.storage.getStorageMeta().dbPath;
    const overridesBefore = rawAppStateJson(dbPath, OVERRIDES_KEY);
    const effectBefore = rawAppStateJson(dbPath, EFFECT_KEY);
    expect(typeof effectBefore).toBe('string');
    if (key === OVERRIDES_KEY) expect(typeof overridesBefore).toBe('string');

    const origGet = ctx.storage.getAppState.bind(ctx.storage);
    const fault = vi.spyOn(ctx.storage, 'getAppState').mockImplementation((k: string) => {
      if (k === key) throw new Error('SYNTHETIC_READ_FAULT');
      return origGet(k);
    });
    const faultStats = { keyHits: 0 };
    try {
      // 前提校准：只有目标保护键读取异常，其余键与 SQLite 读写完全正常
      ctx.storage.setAppState('test.unrelated', { ok: 7 });
      expect(ctx.storage.getAppState('test.unrelated')).toEqual({ ok: 7 });

      // 对话入口不抛错、不注入任何记忆条目（静态与动态一致 fail-closed）
      expect(ctx.memory.buildStaticPrefix(ctx.a) ?? '').not.toContain('STATIC_BASELINE');
      expect(ctx.recall()).not.toContain('KEEP_TOKEN');
      expect(ctx.recall()).not.toContain('SUPPRESSED_TOKEN');
      expect(ctx.recall(ctx.b)).not.toContain('KEEP_TOKEN');

      // 状态查询不抛错且报告保护不可用，使设置页恢复横幅可正常渲染
      expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(true);

      // 整理预览/梦境拒绝且不发出模型请求，保护写入拒绝且原值不被覆盖
      expect(() => ctx.memory.previewMaintenance()).toThrow(/损坏/);
      expect((await ctx.memory.runDream()).status).toBe('failed');
      expect(ctx.prompts).toEqual([]);
      if (key === OVERRIDES_KEY) {
        expect(() => ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: keep.id, mode: 'disabled' })).toThrow(/损坏/);
      } else {
        expect(() => ctx.memory.recordMemoryEffectiveness({ entryId: keep.id, outcome: 'harmful' })).toThrow(/损坏/);
      }

      // 用户主动管理入口仍可用：撤回预览与撤回不被保护故障剥夺
      expect(ctx.memory.previewRevokeMemory({ id: keep.id })).toMatchObject({ revokedIds: [keep.id] });
      expect(ctx.memory.revokeMemory({ id: keep.id }).revokedIds).toContain(keep.id);
      expect(ctx.storage.getMemoryEntry(keep.id)?.status).toBe('revoked');
      expect(ctx.storage.getMemoryEntry(suppressed.id)?.status).toBe('active');

      // 两个保护键原字节均未被触碰
      expect(rawAppStateJson(dbPath, OVERRIDES_KEY)).toBe(overridesBefore);
      expect(rawAppStateJson(dbPath, EFFECT_KEY)).toBe(effectBefore);
      faultStats.keyHits = fault.mock.calls.filter(c => c[0] === key).length;
    } finally {
      fault.mockRestore();
    }
    // 前提校准：异常确实命中过保护键读取（非空桩假通过）
    expect(faultStats.keyHits).toBeGreaterThan(0);

    // 同一实例、同一会话不重启立即恢复；降级结果未固化进静态缓存；原停用/有害压制与异常中撤回均保持
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(false);
    expect(ctx.memory.buildStaticPrefix(ctx.a)).toContain('STATIC_BASELINE');
    expect(ctx.recall()).not.toContain('SUPPRESSED_TOKEN');
    expect(ctx.recall()).not.toContain('KEEP_TOKEN');

    ctx.reopen();
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(false);
    expect(ctx.recall()).not.toContain('SUPPRESSED_TOKEN');
    expect(ctx.recall()).not.toContain('KEEP_TOKEN');
    expect(ctx.memory.buildStaticPrefix(ctx.a)).toContain('STATIC_BASELINE');

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(checkDb.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' });
      expect(checkDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(checkDb.prepare('SELECT value_json FROM app_state WHERE key = ?').get(key)?.value_json).toBe(
        key === OVERRIDES_KEY ? overridesBefore : effectBefore,
      );
    } finally { checkDb.close(); }
  },
);

test.each([OVERRIDES_KEY, EFFECT_KEY])(
  '合法 JSON 但结构/类型错误与部分记录损坏（%s）均按保护不可核实处理，不部分采信、不覆盖原件',
  key => {
    using ctx = setup();
    const protectedEntry = ctx.add('PROTECTED_MARKER');
    ctx.add('NORMAL_MARKER');
    if (key === OVERRIDES_KEY) {
      ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: protectedEntry.id, mode: 'disabled' });
    } else {
      ctx.memory.recordMemoryEffectiveness({ entryId: protectedEntry.id, outcome: 'harmful' });
      ctx.memory.recordMemoryEffectiveness({ entryId: protectedEntry.id, outcome: 'harmful' });
    }
    expect(ctx.recall()).not.toContain('PROTECTED_MARKER');
    expect(ctx.recall()).toContain('NORMAL_MARKER');
    const good = ctx.storage.getAppState(key) as unknown[];
    const goodJson = JSON.stringify(good);
    const brokenJsonList = [
      'null', '{}', '123', '"text"', 'true', '[null]', '[{}]',
      JSON.stringify([...good, null]),
      JSON.stringify(key === OVERRIDES_KEY
        ? [...good, { projectId: (good[0] as { projectId: string }).projectId, entryId: protectedEntry.id, mode: 'disabled' }]
        : [...good, { ...(good[0] as Record<string, unknown>), entryId: '' }]),
    ];
    const dbPath = ctx.storage.getStorageMeta().dbPath;
    for (const broken of brokenJsonList) {
      const db = new DatabaseSync(dbPath);
      try { db.prepare('UPDATE app_state SET value_json=? WHERE key=?').run(broken, key); }
      finally { db.close(); }
      // 前提校准：存储的是合法 JSON（非解析失败、非缺键），是业务结构/语义非法
      expect(ctx.storage.getAppState(key)).not.toBeUndefined();
      expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(true);
      expect(ctx.recall()).not.toContain('NORMAL_MARKER');
      expect(ctx.recall()).not.toContain('PROTECTED_MARKER');
      expect(ctx.memory.buildStaticPrefix(ctx.a) ?? '').not.toContain('PROTECTED_MARKER');
      expect(() => ctx.memory.previewMaintenance()).toThrow(/损坏/);
      if (key === EFFECT_KEY) {
        // 召回后的自动效果写入尝试（即使被调用）也不能覆盖损坏原件
        try { ctx.memory.recordMemoryEffectiveness({ entryId: protectedEntry.id, outcome: 'effective' }); } catch { /* 预期拒写 */ }
      }
      expect(rawAppStateJson(dbPath, key)).toBe(broken);
    }
    // 恢复合法原记录后同会话立即复原
    ctx.storage.setAppState(key, good);
    expect(rawAppStateJson(dbPath, key)).toBe(goodJson);
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(false);
    expect(ctx.recall()).toContain('NORMAL_MARKER');
    expect(ctx.recall()).not.toContain('PROTECTED_MARKER');
  },
);

test('两个保护键同时损坏时全停注入且互不覆盖，单独恢复一个仍保持暂停，全部恢复后立即复原', () => {
  using ctx = setup();
  const sup = ctx.add('DUAL_SUP');
  ctx.add('DUAL_KEEP');
  ctx.storage.saveMemoryEntryRecord({ layer: 'fact', scope: 'global', title: 'F', summary: 'DUAL_FACT', body: 'DUAL_FACT' });
  ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: sup.id, mode: 'disabled' });
  ctx.memory.recordMemoryEffectiveness({ entryId: sup.id, outcome: 'harmful', userCorrected: true });
  expect(ctx.recall()).not.toContain('DUAL_SUP');
  expect(ctx.recall()).toContain('DUAL_KEEP');
  expect(ctx.memory.buildStaticPrefix(ctx.a)).toContain('DUAL_FACT');

  const dbPath = ctx.storage.getStorageMeta().dbPath;
  const oBefore = rawAppStateJson(dbPath, OVERRIDES_KEY)!;
  const eBefore = rawAppStateJson(dbPath, EFFECT_KEY)!;
  const writeRaw = (k: string, raw: string) => {
    const db = new DatabaseSync(dbPath);
    try { db.prepare('UPDATE app_state SET value_json=? WHERE key=?').run(raw, k); }
    finally { db.close(); }
  };

  for (const firstRecover of [OVERRIDES_KEY, EFFECT_KEY]) {
    writeRaw(OVERRIDES_KEY, '{broken-o');
    writeRaw(EFFECT_KEY, '{broken-e');
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(true);
    expect(ctx.memory.buildStaticPrefix(ctx.a) ?? '').not.toContain('DUAL_FACT');
    expect(ctx.recall()).toBe('');

    ctx.storage.setAppState(firstRecover, JSON.parse(firstRecover === OVERRIDES_KEY ? oBefore : eBefore));
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(true);
    expect(ctx.recall()).toBe('');
    expect(ctx.memory.buildStaticPrefix(ctx.a) ?? '').not.toContain('DUAL_FACT');
    const other = firstRecover === OVERRIDES_KEY ? EFFECT_KEY : OVERRIDES_KEY;
    expect(rawAppStateJson(dbPath, other)).toBe(other === OVERRIDES_KEY ? '{broken-o' : '{broken-e');

    ctx.storage.setAppState(other, JSON.parse(other === OVERRIDES_KEY ? oBefore : eBefore));
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(false);
    expect(ctx.recall()).toContain('DUAL_KEEP');
    expect(ctx.recall()).not.toContain('DUAL_SUP');
    expect(ctx.memory.buildStaticPrefix(ctx.a)).toContain('DUAL_FACT');
  }
});

test('容量淘汰优先保护 harmful/userCorrected/userConfirmed（即使时间戳最旧），普通统计超限先淘汰', () => {
  using ctx = setup();
  let tick = 0;
  const store = new MemoryEffectivenessStore(ctx.storage, () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString());
  store.recordMany([
    { entryId: 'protect-harmful-oldest', outcome: 'harmful' },
    { entryId: 'protect-corrected-oldest', outcome: 'unobserved', userCorrected: true },
    { entryId: 'protect-confirmed-oldest', outcome: 'adopted', userConfirmed: true },
  ]);
  store.recordMany(Array.from({ length: 2000 }, (_, i) => ({ entryId: `stat-${String(i).padStart(4, '0')}`, outcome: 'recalled' as const })));
  const records = store.read();
  expect(records.size).toBe(2000);
  expect(records.get('protect-harmful-oldest')?.harmful).toBe(1);
  expect(records.get('protect-corrected-oldest')?.userCorrected).toBe(true);
  expect(records.get('protect-confirmed-oldest')?.userConfirmed).toBe(true);
  expect([...records.keys()].filter(k => k.startsWith('stat-'))).toHaveLength(1997);
  expect(records.has('stat-0000')).toBe(false);
  expect(records.has('stat-0002')).toBe(false);
  expect(records.has('stat-0003')).toBe(true);
  expect(records.has('stat-1999')).toBe(true);
});

test('多字节 UTF-8 字节预算优先淘汰普通统计；全保护超软上限时拒写保原件且不误报保护损坏', () => {
  using ctx = setup();
  const normalEntry = ctx.add('NORMAL_AFTER_CAPACITY');
  expect(normalEntry.id).toBeTruthy();
  const pad = (prefix: string) => prefix + '测🚀'.repeat(2500); // 每轮 7 UTF-8 字节，远超 JS length 估算差异
  const p1 = pad('keep-harmful-中文');
  const p2 = pad('keep-corrected-中文');
  const p3 = pad('keep-confirmed-中文');
  const bulky = Array.from({ length: 50 }, (_, i) => ({ entryId: pad(`drop-${String(i).padStart(2, '0')}-`), outcome: 'recalled' as const }));
  ctx.storage.setAppState(EFFECT_KEY, [
    { entryId: p1, recalled: 0, adopted: 0, effective: 0, harmful: 1, unobserved: 0, unattributable: 0, userConfirmed: false, userCorrected: false, learningCostTokens: 0, updatedAt: '2026-01-01T00:00:00.000Z' },
    { entryId: p2, recalled: 0, adopted: 0, effective: 0, harmful: 0, unobserved: 0, unattributable: 0, userConfirmed: false, userCorrected: true, learningCostTokens: 0, updatedAt: '2026-01-01T00:00:01.000Z' },
    { entryId: p3, recalled: 0, adopted: 0, effective: 0, harmful: 0, unobserved: 0, unattributable: 0, userConfirmed: true, userCorrected: false, learningCostTokens: 0, updatedAt: '2026-01-01T00:00:02.000Z' },
    ...bulky.map((b, i) => ({ ...b, recalled: 1, adopted: 0, effective: 0, harmful: 0, unobserved: 0, unattributable: 0, userConfirmed: false, userCorrected: false, learningCostTokens: 0, updatedAt: new Date(Date.UTC(2026, 0, 1, 1, 0, i)).toISOString() })),
  ]);
  expect(Buffer.byteLength(rawAppStateJson(ctx.storage.getStorageMeta().dbPath, EFFECT_KEY)!, 'utf8')).toBeGreaterThan(900_000);

  // 触发一次普通记账：先保留全部保护项并裁剪到软预算以内
  new MemoryEffectivenessStore(ctx.storage).record({ entryId: 'new-stat', outcome: 'recalled' });
  const after = ctx.storage.getAppState(EFFECT_KEY) as Array<{ entryId: string }>;
  const bytes = Buffer.byteLength(JSON.stringify(after), 'utf8');
  expect(bytes).toBeLessThanOrEqual(900_000);
  expect(after.length).toBeLessThan(53);
  const ids = new Set(after.map(r => r.entryId));
  expect(ids.has(p1)).toBe(true);
  expect(ids.has(p2)).toBe(true);
  expect(ids.has(p3)).toBe(true);
  expect(ids.has(bulky[0]!.entryId)).toBe(false);

  // 逐步加入全保护大记录直至保护项自身超软上限：必须拒写且不改写原字节、不报损坏
  const extraProtected = Array.from({ length: 60 }, (_, i) => ({
    entryId: pad(`extra-protected-${i}-`), outcome: 'harmful' as const,
  }));
  let rejected = false;
  for (let n = 1; n <= extraProtected.length; n++) {
    const beforeRaw = rawAppStateJson(ctx.storage.getStorageMeta().dbPath, EFFECT_KEY);
    try {
      new MemoryEffectivenessStore(ctx.storage).record(extraProtected[n - 1]!);
    } catch (err) {
      expect(String((err as Error).message)).toMatch(/容量不足/);
      expect(rawAppStateJson(ctx.storage.getStorageMeta().dbPath, EFFECT_KEY)).toBe(beforeRaw);
      rejected = true;
      break;
    }
  }
  expect(rejected).toBe(true);
  expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(false);
  expect(new MemoryEffectivenessStore(ctx.storage).read().get(p1)?.harmful).toBe(1);
  expect(new MemoryEffectivenessStore(ctx.storage).read().get(p2)?.userCorrected).toBe(true);
  expect(new MemoryEffectivenessStore(ctx.storage).read().get(p3)?.userConfirmed).toBe(true);
});

test.each([OVERRIDES_KEY, EFFECT_KEY])('保护键写入异常（%s）不假报成功、不改旧值，旧保护与轮次收尾不受影响', key => {
  using ctx = setup();
  const e1 = ctx.add('WRITE_FAULT_ONE');
  const e2 = ctx.add('WRITE_FAULT_TWO');
  if (key === OVERRIDES_KEY) ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: e1.id, mode: 'disabled' });
  else {
    ctx.memory.recordMemoryEffectiveness({ entryId: e1.id, outcome: 'harmful' });
    ctx.memory.recordMemoryEffectiveness({ entryId: e1.id, outcome: 'harmful' });
  }
  expect(ctx.recall()).not.toContain('WRITE_FAULT_ONE');
  expect(ctx.recall()).toContain('WRITE_FAULT_TWO');

  const dbPath = ctx.storage.getStorageMeta().dbPath;
  const beforeTarget = rawAppStateJson(dbPath, key);
  const e2RecalledBefore = ctx.memory.getMemoryEffectiveness(e2.id)?.recalled ?? 0;
  const origSet = ctx.storage.setAppState.bind(ctx.storage);
  const spy = vi.spyOn(ctx.storage, 'setAppState').mockImplementation((k: string, value: unknown) => {
    if (k === key) throw new Error('SYNTHETIC_WRITE_FAULT');
    return origSet(k, value);
  });
  try {
    if (key === OVERRIDES_KEY) {
      const existing = ctx.memory.listProjectOverrides({ projectId: ctx.a.projectId! })[0]!;
      expect(() => ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: e2.id, mode: 'disabled' })).toThrow('SYNTHETIC_WRITE_FAULT');
      expect(() => ctx.memory.clearProjectOverride({ projectId: ctx.a.projectId!, entryId: e1.id, expectedVersion: existing.revision ?? existing.updatedAt })).toThrow('SYNTHETIC_WRITE_FAULT');
      expect(ctx.memory.listProjectOverrides({ projectId: ctx.a.projectId! })).toHaveLength(1);
    } else {
      expect(() => ctx.memory.recordMemoryEffectiveness({ entryId: e2.id, outcome: 'harmful', userCorrected: true })).toThrow('SYNTHETIC_WRITE_FAULT');
      expect(ctx.memory.getMemoryEffectiveness(e2.id)).toMatchObject({ userCorrected: false, harmful: 0, recalled: e2RecalledBefore });
      const turn = ctx.storage.createTurn({ id: 'wf-turn', sessionId: ctx.a.id, providerId: null, modelId: null });
      expect(ctx.memory.buildDynamicTail({ session: ctx.a, turnId: turn.id, userText: 'SQLite migration', isFirstTurn: false })).toContain('WRITE_FAULT_TWO');
      expect(() => ctx.memory.handleTurnCompleted({ session: ctx.a, turn, userText: 'SQLite migration', hadToolCalls: false, hadErrorRecovery: false })).not.toThrow();
      // 前提校准：本轮确有召回且自动收尾确实尝试过写效果账本（被 spy 拦截），并非未走到写入
      expect(spy.mock.calls.some(c => c[0] === EFFECT_KEY)).toBe(true);
    }
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(false);
    expect(ctx.recall()).not.toContain('WRITE_FAULT_ONE');
    expect(rawAppStateJson(dbPath, key)).toBe(beforeTarget);
    expect(ctx.memory.getMemoryEffectiveness(e2.id)?.userCorrected ?? false).toBe(false);
  } finally { spy.mockRestore(); }

  if (key === OVERRIDES_KEY) {
    ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: e2.id, mode: 'disabled' });
    expect(ctx.recall()).not.toContain('WRITE_FAULT_TWO');
  } else {
    ctx.memory.recordMemoryEffectiveness({ entryId: e2.id, outcome: 'harmful', userCorrected: true });
    expect(ctx.memory.getMemoryEffectiveness(e2.id)?.userCorrected).toBe(true);
  }
});

test('效果时间字段非法时保留原文，真实对话继续，恢复后同会话再次召回', async () => {
  using ctx = setup();
  const keep = ctx.add('KEEP_DATE');
  const hidden = ctx.add('DISABLED_DATE');
  ctx.storage.saveMemoryEntryRecord({ layer: 'fact', scope: 'global', title: '事实', summary: 'STATIC_DATE' });
  ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: hidden.id, mode: 'disabled' });
  const messages: string[] = [];
  const service = new SessionService({
    storage: ctx.storage, memory: ctx.memory.asTurnHooks(),
    providerPort: { name: 'test', async *streamTurn(req) {
      messages.push(JSON.stringify(req.messages));
      yield { type: 'text-delta', delta: '已收到' };
    } },
  });
  const send = async (enabled: boolean) => {
    const n = messages.length;
    const response = await service.send({ sessionId: ctx.a.id, text: 'SQLite migration 核对' });
    expect(response.turn.status).toBe('completed');
    expect(messages).toHaveLength(n + 1);
    expect(messages[n]!.includes('STATIC_DATE')).toBe(enabled);
    expect(messages[n]!.includes('KEEP_DATE')).toBe(enabled);
    expect(messages[n]).not.toContain('DISABLED_DATE');
    expect(ctx.storage.getSessionLease(ctx.a.id)).toBeNull();
  };
  await send(true);
  const original = ctx.storage.getAppState(EFFECT_KEY) as Array<Record<string, unknown>>;
  expect(original.some(r => r.entryId === keep.id)).toBe(true);
  for (const patch of [
    { lastVerifiedAt: { toString: null } }, { lastVerifiedAt: {} }, { lastRecalledAt: [] },
    { updatedAt: 'not-a-date' }, { lastVerifiedAt: ' ' }, { lastRecalledAt: 0 },
  ]) {
    const bad = original.map(row => row.entryId === keep.id ? { ...row, ...patch } : row);
    ctx.storage.setAppState(EFFECT_KEY, bad);
    const path = ctx.storage.getStorageMeta().dbPath;
    expect(rawAppStateJson(path, EFFECT_KEY)).toBe(JSON.stringify(bad));
    await send(false);
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(true);
    expect(() => ctx.memory.previewMaintenance()).toThrow(/损坏/);
    expect(rawAppStateJson(path, EFFECT_KEY)).toBe(JSON.stringify(bad));
  }
  ctx.storage.setAppState(EFFECT_KEY, original);
  expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(false);
  await send(true);
});

test.each(['static', 'dynamic'] as const)('准备上下文 %s 发生意外错误时轮次结束并释放租约', async stage => {
  using ctx = setup();
  let calls = 0;
  let faults = 0;
  const fail = () => { faults++; throw new Error('context fixture'); };
  const service = new SessionService({
    storage: ctx.storage,
    memory: { buildStaticPrefix: () => stage === 'static' ? fail() : null, buildDynamicTail: fail },
    providerPort: { name: 'test', async *streamTurn() {
      calls++;
      yield { type: 'text-delta', delta: '已收到' };
    } },
  });
  const send = () => service.send({ sessionId: ctx.a.id, text: '继续' });
  await expect(send()).rejects.toThrow();
  expect(faults).toBe(1);
  expect(calls).toBe(0);
  const turns = ctx.storage.listTurns(ctx.a.id);
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ status: 'failed', endedAt: expect.any(String) });
  expect(ctx.storage.getSession(ctx.a.id)).toMatchObject({ status: 'failed', activeTurnId: null });
  expect(ctx.storage.getSessionLease(ctx.a.id)).toBeNull();
  service.attachMemoryHooks(null);
  expect((await send()).turn.status).toBe('completed');
  expect(calls).toBe(1);
});

test('合法旧时间版本可撤回，版本损坏不能冒充不存在的项目例外', () => {
  using ctx = setup();
  const e = ctx.add('LOCKED_OVERRIDE');
  const key = { projectId: ctx.a.projectId!, entryId: e.id };
  const disable = () => ctx.memory.setProjectOverride({ ...key, mode: 'disabled', expectedVersion: null });
  const current = disable();
  expect(() => disable()).toThrow(/已变化/);
  const legacy = { ...key, mode: 'disabled', updatedAt: current.updatedAt };
  ctx.storage.setAppState(OVERRIDES_KEY, [legacy]);
  expect(ctx.recall()).not.toContain('LOCKED_OVERRIDE');
  expect(ctx.recall(ctx.b)).toContain('LOCKED_OVERRIDE');
  ctx.memory.clearProjectOverride({ ...key, expectedVersion: legacy.updatedAt });
  expect(ctx.recall()).toContain('LOCKED_OVERRIDE');
  for (const patch of [
    { updatedAt: null }, { updatedAt: undefined }, { updatedAt: 'wrong' }, { revision: null },
    { revision: 1 }, { revision: '' }, { revision: ' ' }, { revision: ' x' }, { revision: 'x'.repeat(129) },
  ]) {
    const raw = JSON.stringify([{ ...legacy, ...patch }]);
    ctx.storage.setAppState(OVERRIDES_KEY, JSON.parse(raw));
    expect(() => ctx.memory.setProjectOverride({ ...key, expectedVersion: null, mode: 'override', summary: 'REPLACE' })).toThrow(/损坏/);
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(true);
    expect(() => ctx.memory.listProjectOverrides(key)).toThrow(/损坏/);
    expect(() => ctx.memory.clearProjectOverride({ ...key, expectedVersion: legacy.updatedAt })).toThrow(/损坏/);
    expect(ctx.recall(ctx.b)).toBe('');
    expect(rawAppStateJson(ctx.storage.getStorageMeta().dbPath, OVERRIDES_KEY)).toBe(raw);
  }
  ctx.storage.setAppState(OVERRIDES_KEY, [current]);
  ctx.memory.clearProjectOverride({ ...key, expectedVersion: current.revision! });
  expect(ctx.recall()).toContain('LOCKED_OVERRIDE');
  expect(disable().revision).not.toBe(current.revision);
});


test.each(['enhanced', 'legacy'] as const)('效果时间边界在 %s 模式下静态动态同判据且真实 SessionService 对话不中断', async mode => {
  using ctx = setup();
  ctx.memory.setAceReliabilityMode(mode);
  const keep = ctx.add('KEEP_TS_OK');
  const hidden = ctx.add('HIDE_TS_OK');
  ctx.storage.saveMemoryEntryRecord({ layer: 'fact', scope: 'global', title: 'TsFact', summary: 'STATIC_TS_OK', body: 'STATIC_TS_OK' });
  ctx.memory.setProjectOverride({ projectId: ctx.a.projectId!, entryId: hidden.id, mode: 'disabled' });
  const sent: string[] = [];
  const service = new SessionService({
    storage: ctx.storage, memory: ctx.memory.asTurnHooks(),
    providerPort: { name: 'r8-time', async *streamTurn(req) {
      sent.push(JSON.stringify(req.messages));
      yield { type: 'text-delta', delta: '时间校验回复OK' };
    } },
  });
  const send = async (hasNormal: boolean) => {
    const n = sent.length;
    const res = await service.send({ sessionId: ctx.a.id, text: 'SQLite migration 时间核对 ' + n });
    expect(res.turn.status).toBe('completed');
    expect(sent).toHaveLength(n + 1);
    expect(sent[n]!.includes('SQLite migration')).toBe(true);
    expect(sent[n]!.includes('STATIC_TS_OK')).toBe(hasNormal);
    expect(sent[n]!.includes('KEEP_TS_OK')).toBe(hasNormal);
    expect(sent[n]!).not.toContain('HIDE_TS_OK');
    expect(ctx.storage.getSessionLease(ctx.a.id)).toBeNull();
    expect(ctx.storage.getSession(ctx.a.id)?.activeTurnId).toBeNull();
  };
  await send(true);
  // legacy 模式召回不自动写账本，先显式播种一条合法效果记录作前置保护数据
  ctx.memory.recordMemoryEffectiveness({ entryId: keep.id, outcome: 'unobserved' });
  const original = ctx.storage.getAppState(EFFECT_KEY) as Array<Record<string, unknown>>;
  expect(Array.isArray(original)).toBe(true);
  expect(original.some(r => r.entryId === keep.id)).toBe(true);
  expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(false);

  const badPatches: Array<Record<string, unknown>> = [
    { updatedAt: '2026-01-01T24:00:00Z' },
    { lastVerifiedAt: '2025-02-29' },
    { lastRecalledAt: '' },
    { lastVerifiedAt: 123456 },
    { updatedAt: '2026-12-29T08:05:05' },
    { lastVerifiedAt: { valueOf: null } },
    { lastVerifiedAt: { toString: null } },
  ];
  for (const patch of badPatches) {
    const bad = original.map(r => r.entryId === keep.id ? { ...r, ...patch } : r);
    ctx.storage.setAppState(EFFECT_KEY, bad);
    const raw = rawAppStateJson(ctx.storage.getStorageMeta().dbPath, EFFECT_KEY);
    await send(false);
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(true);
    expect(() => ctx.memory.previewMaintenance()).toThrow(/损坏/);
    expect(rawAppStateJson(ctx.storage.getStorageMeta().dbPath, EFFECT_KEY)).toBe(raw);
  }
  for (const validPatch of [
    { lastVerifiedAt: null, lastRecalledAt: null },
    { updatedAt: '2024-02-29' },
    { updatedAt: '2024-02-29T12:30:00+08:00' },
  ]) {
    ctx.storage.setAppState(EFFECT_KEY, original.map(r => r.entryId === keep.id ? { ...r, ...validPatch } : r));
    expect(ctx.memory.getStatus().memoryProtectionUnavailable).toBe(false);
    await send(true);
  }
  ctx.storage.setAppState(EFFECT_KEY, original);
  await send(true);
});

test('上下文失败轮次错误码/事件/钩子/收尾一致且不触发模型与完成记账', async () => {
  using ctx = setup();
  const turnEndOutcomes: string[] = [];
  const hookStub = {
    trigger: async (input: { event: string; payload?: { outcome?: string } }) => {
      if (input.event === 'TurnEnd') turnEndOutcomes.push(input.payload?.outcome ?? 'missing');
      return { blocked: false, additionalContext: undefined };
    },
  };
  let streamCalls = 0;
  let completedCredits = 0;
  const hooks = {
    ...ctx.memory.asTurnHooks(),
    buildStaticPrefix: () => { throw new Error('R8_STATIC_CTX_BOOM'); },
    onTurnCompleted: () => { completedCredits += 1; },
  };
  const service = new SessionService({
    storage: ctx.storage,
    memory: hooks,
    providerPort: { name: 'r8-ctx', async *streamTurn() {
      streamCalls += 1;
      yield { type: 'text-delta', delta: '不应调用' };
    } },
  });
  service.attachHookEngine(hookStub as never);
  const seenEvents: Array<{ type: string; payload?: unknown }> = [];
  const unsub = service.subscribe(ctx.a.id, e => seenEvents.push(e as unknown as { type: string }));
  try {
    const res = await service.send({ sessionId: ctx.a.id, text: 'R8 context fail 消息' })
      .then(r => ({ ok: true as const, r }), e => ({ ok: false as const, e: e as { code?: string; message: string; recoverable?: boolean } }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.e.code).toBe('INTERNAL_ERROR');
      expect(res.e.recoverable).toBe(true);
    }
    await new Promise(r => setTimeout(r, 30));
    const turns = ctx.storage.listTurns(ctx.a.id);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ status: 'failed', endedAt: expect.any(String) });
    expect(turns[0]!.error?.code).toBe('INTERNAL_ERROR');
    expect(turns[0]!.error?.message).toContain('R8_STATIC_CTX_BOOM');
    expect(ctx.storage.getSession(ctx.a.id)).toMatchObject({ status: 'failed', activeTurnId: null });
    expect(ctx.storage.getSessionLease(ctx.a.id)).toBeNull();
    expect(streamCalls).toBe(0);
    expect(completedCredits).toBe(0);
    expect(turnEndOutcomes).toEqual(['failed']);
    const failEvents = service.listEvents(ctx.a.id).filter(e => e.type === 'turn.failed');
    expect(failEvents).toHaveLength(1);
    expect((failEvents[0]!.payload as { error?: { code?: string } }).error?.code).toBe('INTERNAL_ERROR');
    expect(seenEvents.filter(e => e.type === 'turn.failed')).toHaveLength(1);

    // 正向对照：撤掉故障后下一轮正常调用模型并 completed
    service.attachMemoryHooks(ctx.memory.asTurnHooks());
    service.attachMemoryHooks({
      ...ctx.memory.asTurnHooks(),
      onTurnCompleted: () => { completedCredits += 1; },
    });
    const next = await service.send({ sessionId: ctx.a.id, text: '恢复后正常发一条' });
    expect(next.turn.status).toBe('completed');
    expect(streamCalls).toBe(1);
    expect(ctx.storage.getSessionLease(ctx.a.id)).toBeNull();
  } finally { unsub(); }
});

test('上下文构建期间用户主动停止优先按 stopped 收尾且租约释放、后续可发', async () => {
  using ctx = setup();
  let onCtx: (() => void) | null = null;
  let streamCalls = 0;
  const hooks = {
    ...ctx.memory.asTurnHooks(),
    buildStaticPrefix: (s: Parameters<typeof ctx.memory.buildStaticPrefix>[0]) => {
      onCtx?.();
      if (onCtx) throw new Error('AFTER_USER_STOP_CTX_THROW');
      return ctx.memory.buildStaticPrefix(s);
    },
  };
  const service = new SessionService({
    storage: ctx.storage, memory: hooks,
    providerPort: { name: 'r8-stop', async *streamTurn() {
      streamCalls += 1;
      yield { type: 'text-delta', delta: '恢复回复' };
    } },
  });
  onCtx = () => { service.stop(ctx.a.id); };
  const first = await service.send({ sessionId: ctx.a.id, text: '停止与上下文异常并发' })
    .then(r => ({ ok: true as const, r }), e => ({ ok: false as const, e }));
  void first;
  await new Promise(r => setTimeout(r, 30));
  const t1 = ctx.storage.listTurns(ctx.a.id)[0]!;
  expect(t1.status).toBe('stopped');
  expect(t1.endedAt).toEqual(expect.any(String));
  expect(ctx.storage.getSession(ctx.a.id)?.activeTurnId).toBeNull();
  expect(ctx.storage.getSessionLease(ctx.a.id)).toBeNull();
  expect(streamCalls).toBe(0);

  onCtx = null;
  const second = await service.send({ sessionId: ctx.a.id, text: '停止后下一轮' });
  expect(second.turn.status).toBe('completed');
  expect(streamCalls).toBe(1);
});

test('自动出队轮上下文失败暂停队列、不吞后续排队项也不重复执行，恢复队列后正常完成', async () => {
  using ctx = setup();
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(r => { releaseFirst = r; });
  let streamCalls = 0;
  let armedFault = false;
  const hooks = {
    ...ctx.memory.asTurnHooks(),
    buildStaticPrefix: (s: Parameters<typeof ctx.memory.buildStaticPrefix>[0]) => {
      if (armedFault) throw new Error('R8_QUEUED_CTX_FAIL');
      return ctx.memory.buildStaticPrefix(s);
    },
  };
  const service = new SessionService({
    storage: ctx.storage, memory: hooks,
    providerPort: { name: 'r8-q', async *streamTurn() {
      streamCalls += 1;
      const mine = streamCalls;
      if (mine === 1) await firstGate;
      yield { type: 'text-delta', delta: '队列回复' + mine };
    } },
  });
  try {
    const firstP = service.send({ sessionId: ctx.a.id, text: 'first normal' });
    for (let i = 0; i < 100 && streamCalls < 1; i++) await new Promise(r => setTimeout(r, 10));
    expect(streamCalls).toBe(1); // 前提校准：首轮已进入模型流（已过上下文构造）
    const qa = await service.send({ sessionId: ctx.a.id, text: 'queued A', sendMode: 'queue' });
    const qb = await service.send({ sessionId: ctx.a.id, text: 'queued B', sendMode: 'queue' });
    expect(qa.queued?.id).toBeTruthy();
    expect(qb.queued?.id).toBeTruthy();
    expect(ctx.storage.listQueuedMessages(ctx.a.id)).toHaveLength(2);

    armedFault = true;
    releaseFirst();
    const firstRes = await firstP;
    expect(firstRes.turn.status).toBe('completed');
    for (let i = 0; i < 150; i++) {
      if (service.isQueuePaused(ctx.a.id) && ctx.storage.listTurns(ctx.a.id).length >= 2) break;
      await new Promise(r => setTimeout(r, 20));
    }
    await new Promise(r => setTimeout(r, 60));

    const turns = ctx.storage.listTurns(ctx.a.id);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.status).toBe('completed');
    expect(turns[1]).toMatchObject({ status: 'failed', endedAt: expect.any(String) });
    expect(turns[1]!.error?.message).toContain('R8_QUEUED_CTX_FAIL');
    const msgs = ctx.storage.listMessages(ctx.a.id).filter(m => m.role === 'user');
    expect(msgs.filter(m => m.content === 'queued A')).toHaveLength(1);
    expect(msgs.filter(m => m.content === 'queued B')).toHaveLength(0);
    const remainingQ = ctx.storage.listQueuedMessages(ctx.a.id);
    expect(remainingQ.map(q => q.text)).toEqual(['queued B']);
    expect(service.isQueuePaused(ctx.a.id)).toBe(true);
    expect(service.getQueueSnapshot(ctx.a.id).queuePaused).toMatchObject({ reason: 'error', pendingCount: 1 });
    expect(streamCalls).toBe(1);
    expect(ctx.storage.getSession(ctx.a.id)?.activeTurnId).toBeNull();
    expect(ctx.storage.getSessionLease(ctx.a.id)).toBeNull();

    // 解除故障并恢复队列：B 正常出队发模型并落库回复，不重复执行 A
    armedFault = false;
    service.resumeQueue(ctx.a.id);
    for (let i = 0; i < 200; i++) {
      const allTurns = ctx.storage.listTurns(ctx.a.id);
      const lastDone = allTurns.length >= 3 && allTurns[allTurns.length - 1]!.status === 'completed'
        && ctx.storage.getSession(ctx.a.id)?.activeTurnId === null && !ctx.storage.getSessionLease(ctx.a.id)
        && ctx.storage.listQueuedMessages(ctx.a.id).length === 0;
      if (lastDone) break;
      await new Promise(r => setTimeout(r, 20));
    }
    await new Promise(r => setTimeout(r, 50));
    expect(ctx.storage.listQueuedMessages(ctx.a.id)).toHaveLength(0);
    expect(service.isQueuePaused(ctx.a.id)).toBe(false);
    expect(ctx.storage.listMessages(ctx.a.id).filter(m => m.role === 'user' && m.content === 'queued B')).toHaveLength(1);
    expect(ctx.storage.listMessages(ctx.a.id).filter(m => m.role === 'user' && m.content === 'queued A')).toHaveLength(1);
    expect(streamCalls).toBe(2);
    expect(ctx.storage.getSessionLease(ctx.a.id)).toBeNull();
    expect(ctx.storage.getSession(ctx.a.id)?.activeTurnId).toBeNull();
  } finally { releaseFirst(); }
});

test('真 IPC 与 Zod 输入约束下的版本竞争、过期非空版本拒绝与双项目隔离', async () => {
  const { createTestHostRuntime } = await import('../../src/host/app-runtime.js');
  const { registerDesktopIpcHandlers } = await import('../../src/host/ipc-router.js');
  const { IPC_CHANNELS } = await import('../../src/host/ipc-channels.js');
  const { disposeWin32HandleWorker } = await import('../../src/core/security/index.js');
  const { pathToFileURL } = await import('node:url');
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');

  const tmp = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'jsll-r8-ov-ipc-'));
  const dataDir = pathMod.join(tmp, 'data');
  const ws1 = pathMod.join(tmp, 'ws1');
  const ws2 = pathMod.join(tmp, 'ws2');
  fsMod.mkdirSync(dataDir, { recursive: true });
  fsMod.mkdirSync(ws1, { recursive: true });
  fsMod.mkdirSync(ws2, { recursive: true });
  fsMod.writeFileSync(pathMod.join(dataDir, '.jiushililu-test-dir'), 'ok\n');
  const rendererHtmlPath = pathMod.join(tmp, 'renderer', 'index.html');
  const rendererFileUrl = pathToFileURL(rendererHtmlPath).href;
  const handlers = new Map<string, (ev: unknown, ...args: unknown[]) => unknown>();
  const mainFrame = { url: rendererFileUrl };
  const winA = { id: 901, mainFrame, getURL: () => rendererFileUrl, send() {}, isDestroyed: () => false };
  const winB = { id: 902, mainFrame, getURL: () => rendererFileUrl, send() {}, isDestroyed: () => false };
  const ipcMain = { handle(ch: string, fn: never) { handlers.set(ch, fn); }, removeHandler(ch: string) { handlers.delete(ch); } };
  const providerPort = { name: 'r8-ipc', async *streamTurn() { yield { type: 'text-delta', delta: 'ok' }; } };
  const runtime = createTestHostRuntime({ kind: 'desktop', explicitDataDir: dataDir, workspaceRoots: [ws1, ws2], providerPort: providerPort as never });
  const router = registerDesktopIpcHandlers({
    ipcMain: ipcMain as never,
    service: runtime.service,
    team: runtime.teamIpc,
    memory: undefined,
    getWindowWebContents: () => [winA, winB] as never,
    allowedOriginConfig: { rendererHtmlPath },
    hostActions: {
      getAppInfo: () => runtime.getAppInfo(), pickDirectory: async () => ({ canceled: true, path: null }),
      getSettings: () => runtime.getSettings(), updateSettings: (p: never) => runtime.updateSettings(p),
    } as never,
  });
  const invoke = async (ch: string, arg: unknown, sender: unknown = winA) => {
    const fn = handlers.get(ch)!;
    expect(fn, ch).toBeDefined();
    return fn({ sender, senderFrame: mainFrame }, arg) as Promise<{ ok: boolean; data?: unknown; error?: { code?: string; message?: string } }>;
  };
  try {
    const p1 = runtime.storage.createProject({ name: 'P1', rootPath: ws1 }).id;
    const p2 = runtime.storage.createProject({ name: 'P2', rootPath: ws2 }).id;
    const e = runtime.storage.saveMemoryEntryRecord({ scope: 'global', layer: 'playbook', title: '共享全局经验', summary: 'shared version token', tags: ['v'] });
    const CH = IPC_CHANNELS as unknown as Record<string, string>;

    const bInitialList = await invoke(CH.MEMORY_LIST_PROJECT_OVERRIDES!, { projectId: p1 }, winB);
    expect(bInitialList.ok).toBe(true);
    // A 先基于空版本创建停用，B 仍持有旧的“不存在”视图发起 expectedVersion:null 创建
    const aCreate = await invoke(CH.MEMORY_SET_PROJECT_OVERRIDE!, { projectId: p1, entryId: e.id, mode: 'disabled', expectedVersion: null }, winA);
    expect(aCreate.ok).toBe(true);
    const revA = (aCreate.data as { revision: string }).revision;
    const bStaleCreate = await invoke(CH.MEMORY_SET_PROJECT_OVERRIDE!, { projectId: p1, entryId: e.id, mode: 'override', summary: 'B_STALE', expectedVersion: null }, winB);
    expect(bStaleCreate.ok).toBe(false);
    expect(runtime.storage.getAppState(OVERRIDES_KEY)).toHaveLength(1);
    expect((runtime.storage.getAppState(OVERRIDES_KEY) as Array<{ revision: string }>)[0]!.revision).toBe(revA);

    // 并发同版本竞争：两调用方同时基于 revA 写不同覆盖，必须恰有一个成功且落库恰为成功方版本
    const [race1, race2] = await Promise.all([
      invoke(CH.MEMORY_SET_PROJECT_OVERRIDE!, { projectId: p1, entryId: e.id, mode: 'override', summary: 'RACE_WIN_1', expectedVersion: revA }, winA),
      invoke(CH.MEMORY_SET_PROJECT_OVERRIDE!, { projectId: p1, entryId: e.id, mode: 'override', summary: 'RACE_WIN_2', expectedVersion: revA }, winB),
    ]);
    expect([race1.ok, race2.ok].sort()).toEqual([false, true]);
    const afterRace = runtime.storage.getAppState(OVERRIDES_KEY) as Array<{ revision: string; summary?: string }>;
    expect(afterRace).toHaveLength(1);
    const winnerRow = race1.ok ? (race1.data as { summary?: string }) : (race2.data as { summary?: string });
    expect(afterRace[0]!.summary).toBe(winnerRow.summary);
    expect(afterRace[0]!.revision).not.toBe(revA);

    // 过期非空版本（不是 null）撤回与修改都拒绝且持久化不变
    const rawBeforeStale = rawAppStateJson(runtime.storage.getStorageMeta().dbPath, OVERRIDES_KEY);
    const staleClear = await invoke(CH.MEMORY_CLEAR_PROJECT_OVERRIDE!, { projectId: p1, entryId: e.id, expectedVersion: revA }, winB);
    const staleUpdate = await invoke(CH.MEMORY_SET_PROJECT_OVERRIDE!, { projectId: p1, entryId: e.id, mode: 'disabled', expectedVersion: revA }, winB);
    expect(staleClear.ok).toBe(false);
    expect(staleUpdate.ok).toBe(false);
    expect(rawAppStateJson(runtime.storage.getStorageMeta().dbPath, OVERRIDES_KEY)).toBe(rawBeforeStale);

    // Zod 输入约束：数字、空串、纯空白（trim 后空）、超长 129 全部拒且原字节不变
    for (const badVer of [123, '', '   ', 'x'.repeat(129), true, {}]) {
      const r = await invoke(CH.MEMORY_SET_PROJECT_OVERRIDE!, { projectId: p1, entryId: e.id, mode: 'disabled', expectedVersion: badVer }, winA);
      expect(r.ok, JSON.stringify(badVer)).toBe(false);
    }
    expect(rawAppStateJson(runtime.storage.getStorageMeta().dbPath, OVERRIDES_KEY)).toBe(rawBeforeStale);

    // 损坏版本记录不能冒充“不存在”允许 null 版本覆盖，也不能撤回；status 与 list 如实反映
    const curRow = (runtime.storage.getAppState(OVERRIDES_KEY) as Array<Record<string, unknown>>)[0]!;
    const corruptRaw = JSON.stringify([{ ...curRow, updatedAt: null }]);
    runtime.storage.setAppState(OVERRIDES_KEY, JSON.parse(corruptRaw));
    const setOnBroken = await invoke(CH.MEMORY_SET_PROJECT_OVERRIDE!, { projectId: p1, entryId: e.id, mode: 'override', summary: 'HACK', expectedVersion: null }, winA);
    const clearOnBroken = await invoke(CH.MEMORY_CLEAR_PROJECT_OVERRIDE!, { projectId: p1, entryId: e.id, expectedVersion: curRow.updatedAt }, winA);
    expect(setOnBroken.ok).toBe(false);
    expect(clearOnBroken.ok).toBe(false);
    expect(rawAppStateJson(runtime.storage.getStorageMeta().dbPath, OVERRIDES_KEY)).toBe(corruptRaw);
    const stBroken = await invoke(CH.MEMORY_GET_STATUS!, { projectId: p1 }, winA);
    expect(stBroken.ok && (stBroken.data as { memoryProtectionUnavailable: boolean }).memoryProtectionUnavailable).toBe(true);

    // 恢复 P1 停用后，在 P2 对同一全局条目设置不同例外互不影响
    runtime.storage.setAppState(OVERRIDES_KEY, JSON.parse(rawBeforeStale!));
    const p2Set = await invoke(CH.MEMORY_SET_PROJECT_OVERRIDE!, { projectId: p2, entryId: e.id, mode: 'override', summary: 'P2_ONLY_TEXT', expectedVersion: null }, winB);
    expect(p2Set.ok).toBe(true);
    const p1Rows = runtime.storage.getAppState(OVERRIDES_KEY) as Array<{ projectId: string }>;
    expect(p1Rows.filter(x => x.projectId === p1)).toHaveLength(1);
    expect(p1Rows.filter(x => x.projectId === p2)).toHaveLength(1);
  } finally {
    try { router.dispose(); } catch { /* ignore */ }
    try { runtime.dispose(); } catch { /* ignore */ }
    disposeWin32HandleWorker();
    fsMod.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
