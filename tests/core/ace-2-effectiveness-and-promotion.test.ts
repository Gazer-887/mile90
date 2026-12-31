import { expect, test, vi } from 'vitest';
import { systemClock } from '../../src/core/clock.js';
import {
  ACE_RELIABILITY_MODE_KEY, computeEffectivenessAdjustment, EFFECTIVENESS_STATE_KEY,
  MAX_EFFECTIVENESS_BYTES, MemoryEffectivenessStore, readAceReliabilityMode, shouldSuppressHarmfulRecall,
} from '../../src/core/memory/ace-effectiveness.js';
import type { MemoryEffectivenessRecord } from '../../src/shared/contracts.js';
import { MemoryPromotionService, PROMOTION_STATE_KEY } from '../../src/core/memory/memory-promotion.js';
import { MemoryService } from '../../src/core/memory/memory-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createIsolatedTestContext } from './test-helpers.js';

function setup() {
  const ctx = createIsolatedTestContext('jsll-effectiveness-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const memory = new MemoryService({ storage });
  const promotion = new MemoryPromotionService({ storage, clock: systemClock });
  memory.attachPromotion(promotion);
  const session = storage.createSession({ workspaceRoot: ctx.workspaceDir, title: '召回' });
  const save = (title: string, mergedFromIds: string[] = []) => storage.saveMemoryEntryRecord({
    title, layer: 'playbook', summary: 'migration SQLite', tags: ['migration', 'SQLite'],
    touchedFiles: [title + '.ts'], mergedFromIds, scope: 'global',
  });
  const recall = (turnId?: string) => memory.buildDynamicTail({
    session, turnId, userText: 'migration SQLite', isFirstTurn: false,
  });
  const verify = (entryId: string) => memory.recordMemoryEffectiveness({ entryId, outcome: 'effective' });
  return { workspaceDir: ctx.workspaceDir, storage, memory, promotion, session, save, recall, verify, [Symbol.dispose]() {
    memory.dispose();
    storage.close();
    ctx.cleanup();
  } };
}

test('五次命中和三条归并仍无成效，降权且只有显式旧模式可升格', () => {
  using ctx = setup();
  const { storage, memory, promotion, recall, save } = ctx;
  const old = save('旧配方', ['a', 'b', 'c']);
  for (let i = 0; i < 5; i++) expect(recall()).toContain(old.title);
  expect(memory.getMemoryEffectiveness(old.id)).toMatchObject({ recalled: 5, effective: 0 });
  expect(memory.getEntry(old.id)?.hitCount).toBe(5);
  const fresh = save('新配方');
  const text = recall()!;
  expect(text.indexOf(fresh.title)).toBeGreaterThanOrEqual(0);
  expect(text.indexOf(old.title)).toBeGreaterThan(text.indexOf(fresh.title));
  for (const mode of [undefined, 'enhanced', true]) {
    if (mode !== undefined) storage.setAppState(ACE_RELIABILITY_MODE_KEY, mode);
    expect(readAceReliabilityMode(storage)).toBe('enhanced');
    expect(promotion.listCandidates()).toEqual([]);
    expect(promotion.takeNewNotice().totalCount).toBe(0);
    expect(() => promotion.promote({ memoryId: old.id, kind: 'skill' })).toThrow(/门槛/);
  }
  storage.setAppState(ACE_RELIABILITY_MODE_KEY, 'legacy');
  expect(promotion.listCandidates().map(c => c.memoryId)).toEqual([old.id]);
});

test('两次有效或用户确认可升格，来源不混淆次数，纠正及有害证据阻断', () => {
  using ctx = setup();
  const { memory, promotion, save, verify } = ctx;
  const { id } = save('有效');
  verify(id);
  expect(promotion.listCandidates()).toEqual([]);
  verify(id);
  const candidate = promotion.listCandidates()[0]!;
  expect(candidate.effectiveness?.effective).toBe(2);
  expect(candidate.drafts[0]?.body).toContain('已验证有效 2 次，召回 0 次，归并 0 条');
  memory.recordMemoryEffectiveness({ entryId: id, outcome: 'unobserved', userCorrected: true });
  expect(promotion.listCandidates()).toEqual([]);
  const confirmed = save('确认');
  memory.recordMemoryEffectiveness({ entryId: confirmed.id, outcome: 'adopted', userConfirmed: true });
  expect(promotion.listCandidates()[0]?.drafts[0]?.body).toContain('用户已确认');
  memory.recordMemoryEffectiveness({ entryId: confirmed.id, outcome: 'harmful' });
  expect(promotion.listCandidates()).toEqual([]);
});

test('点赞不归功，重复有害直接隔离，冲突和过期各自降权', () => {
  using ctx = setup();
  const { save, memory, recall, promotion } = ctx;
  const pair = [save('甲'), save('乙')];
  const text = recall();
  expect(memory.recordMessageLikeFeedback()).toBe(false);
  for (const { id, title } of pair) {
    expect(text).toContain(title);
    expect(memory.getMemoryEffectiveness(id)?.effective).toBe(0);
    for (let i = 0; i < 2; i++) memory.recordMemoryEffectiveness({ entryId: id, outcome: 'harmful' });
    const r = memory.getMemoryEffectiveness(id)!;
    expect(shouldSuppressHarmfulRecall(r)).toBe(true);
    expect(computeEffectivenessAdjustment(r, { conflicted: true })).toBeLessThan(computeEffectivenessAdjustment(r));
    expect(computeEffectivenessAdjustment({ ...r, lastVerifiedAt: '2000-01-01' })).toBeLessThan(computeEffectivenessAdjustment(r));
  }
  expect(recall()).toBeNull();
  expect(promotion.listCandidates()).toEqual([]);
});

test('传递上游撤回阻断仍活跃的候选，级联清通知保留已处理记录', () => {
  using ctx = setup();
  const { save, memory, storage, promotion, verify } = ctx;
  const a = save('上游');
  const b = save('中间', [a.id]);
  const c = save('下游', [b.id]);
  verify(c.id);
  verify(c.id);
  promotion.dismiss(b.id);
  expect(promotion.takeNewNotice().newCount).toBe(1);
  storage.updateMemoryEntryFields(a.id, { status: 'revoked' });
  expect(memory.getEntry(c.id)?.status).toBe('active');
  expect(promotion.listCandidates()).toEqual([]);
  expect(promotion.takeNewNotice().totalCount).toBe(0);
  expect(() => promotion.promote({ memoryId: c.id, kind: 'skill' })).toThrow(/门槛/);
  storage.updateMemoryEntryFields(a.id, { status: 'active' });
  expect(memory.revokeMemory({ id: a.id }).cascadedIds).toContain(c.id);
  expect(storage.getAppState(PROMOTION_STATE_KEY)).toMatchObject({
    notified: [], handled: { [b.id]: { action: 'dismissed' } },
  });
  expect(promotion.takeNewNotice().totalCount).toBe(0);
});

test('同源同内容不重复恢复，其他项目的有效记忆不注入', () => {
  using ctx = setup();
  const { memory, storage, recall, verify } = ctx;
  const turn = storage.createTurn({ id: 'origin', sessionId: ctx.session.id, providerId: null, modelId: null });
  const same = () => storage.saveMemoryEntryRecord({ title: '相同', summary: 'migration SQLite',
    layer: 'playbook', scope: 'global', sourceSessionId: ctx.session.id, sourceTurnId: turn.id });
  const a = same();
  memory.revokeMemory({ id: a.id });
  const live = same();
  expect(memory.restoreMemory({ id: a.id })).toMatchObject({ restoredIds: [], message: expect.stringContaining('同源') });
  expect(memory.getEntry(a.id)?.status).toBe('revoked');
  expect(memory.getEntry(live.id)?.status).toBe('active');
  const project = storage.createProject({ name: '别处', rootPath: ctx.workspaceDir });
  const other = storage.saveMemoryEntryRecord({ projectId: project.id, scope: 'project', title: '私有',
    layer: 'playbook', summary: 'migration SQLite', tags: ['migration'] });
  verify(other.id);
  verify(other.id);
  expect(recall()).not.toContain('私有');
  expect(memory.getMemoryEffectiveness(other.id)?.recalled).toBe(0);
});

test('账本超过两千条先保留有害和确认记录，同时间按写入顺序裁剪', () => {
  using ctx = setup();
  const store = new MemoryEffectivenessStore(ctx.storage);
  store.recordMany(Array.from({ length: 2001 }, (_, i) => ({
    entryId: String(i), outcome: i === 0 ? 'harmful' : 'recalled', userConfirmed: i === 1,
  })));
  expect(ctx.storage.getAppState(EFFECTIVENESS_STATE_KEY)).toHaveLength(2000);
  const records = store.read();
  expect(records.get('0')?.harmful).toBe(1);
  expect(records.get('1')?.userConfirmed).toBe(true);
  expect(records.has('2')).toBe(false);
  expect(records.has('2000')).toBe(true);
});

test('真实收尾仅给同目标复验记功，无轮次号也能结算且不重复', () => {
  using ctx = setup();
  const { storage, memory, session, save, recall } = ctx;
  const a = save('alpha');
  const b = save('beta');
  for (const id of ['direct', 'pending', 'none', 'contradiction', 'failed']) {
    const turn = storage.createTurn({ id, sessionId: session.id, providerId: null, modelId: null });
    expect(recall(id === 'pending' ? undefined : id)).toContain('beta');
    const statuses = id === 'none' ? [] : id === 'failed' ? ['failed'] as const : ['failed', 'completed'] as const;
    for (const status of statuses) {
      if (status === 'completed') {
        storage.upsertMessage({ id: id + '-fix', sessionId: session.id, turnId: id, role: 'tool',
          toolName: 'edit_file', status: 'completed', content: JSON.stringify({ input: { path: 'alpha.ts' } }) });
      }
      storage.upsertMessage({ id: id + status, sessionId: session.id, turnId: id, role: 'tool', status,
        toolName: 'run_command', content: JSON.stringify({ input: { command: 'vitest alpha.ts' },
          output: id === 'contradiction' ? { exitCode: 1 } : 'beta.ts' }) });
    }
    const finish = () => memory.handleTurnCompleted({ session, turn, userText: 'migration SQLite',
      hadToolCalls: !!statuses.length, hadErrorRecovery: statuses.length === 2 });
    finish();
    finish();
  }
  expect(memory.getMemoryEffectiveness(a.id)).toMatchObject({
    recalled: 5, unattributable: 1, adopted: 2, effective: 2, unobserved: 2, sourceSessionId: session.id, sourceTurnId: 'failed',
  });
  expect(memory.getMemoryEffectiveness(a.id)?.learningCostTokens).toBeGreaterThan(0);
  expect(memory.getMemoryEffectiveness(b.id)).toMatchObject({ recalled: 5, effective: 0, unobserved: 5 });
});

test('不可归因的失败恢复记 unattributable，无恢复过程记 unobserved（六态分别计量）', () => {
  using ctx = setup();
  const { storage, memory, session, recall } = ctx;
  const a = storage.saveMemoryEntryRecord({
    title: 'alpha', layer: 'playbook', summary: 'migration SQLite', tags: ['migration', 'SQLite'],
    touchedFiles: ['alpha.ts'], scope: 'global',
  });
  const putTool = (id: string, turnId: string, command: string, status: 'failed' | 'completed', exitCode: number) =>
    storage.upsertMessage({
      id, sessionId: session.id, turnId, role: 'tool', status, toolName: 'run_command',
      content: JSON.stringify({ input: { command }, output: { exitCode, stdout: exitCode === 0 ? 'passed' : 'failed' } }),
    });
  const t1 = storage.createTurn({ id: 't-unrel', sessionId: session.id, providerId: null, modelId: null });
  expect(recall(t1.id)).toContain('alpha');
  putTool('m1', t1.id, 'vitest alpha.ts', 'failed', 1);
  putTool('m2', t1.id, 'vitest unrelated.ts', 'completed', 0);
  const t2 = storage.createTurn({ id: 't-none', sessionId: session.id, providerId: null, modelId: null });
  expect(recall(t2.id)).toContain('alpha');
  for (const turn of [t1, t2]) {
    memory.handleTurnCompleted({ session, turn, userText: 'migration SQLite', hadToolCalls: true, hadErrorRecovery: false });
  }
  expect(memory.getMemoryEffectiveness(a.id)).toMatchObject({
    recalled: 2, effective: 0, harmful: 0, unattributable: 1, unobserved: 1,
  });
});

test('单次有害与未伴随有害的纠正各自显著降权（不误触有害拦截，两分支均可被变异证伪）', () => {
  using ctx = setup();
  const { memory, save, recall } = ctx;
  const harmfulOne = save('一次有害');
  const correctedOnly = save('仅被纠正');
  const baseline = save('正常对照');
  memory.recordMemoryEffectiveness({ entryId: baseline.id, outcome: 'unobserved' });
  memory.recordMemoryEffectiveness({ entryId: harmfulOne.id, outcome: 'unobserved' });
  memory.recordMemoryEffectiveness({ entryId: harmfulOne.id, outcome: 'harmful' });
  const harmRec = memory.getMemoryEffectiveness(harmfulOne.id)!;
  expect(shouldSuppressHarmfulRecall(harmRec)).toBe(false);
  const baseScore = computeEffectivenessAdjustment(memory.getMemoryEffectiveness(baseline.id)!);
  expect(computeEffectivenessAdjustment(harmRec)).toBe(baseScore - 8);

  memory.recordMemoryEffectiveness({ entryId: correctedOnly.id, outcome: 'unobserved', userCorrected: true });
  const corrRec = memory.getMemoryEffectiveness(correctedOnly.id)!;
  expect(shouldSuppressHarmfulRecall(corrRec)).toBe(false);
  expect(computeEffectivenessAdjustment(corrRec)).toBe(baseScore - 8);

  const text = recall()!;
  expect(text).toContain(harmfulOne.title);
  expect(text).toContain(correctedOnly.title);
  expect(text.indexOf(baseline.title)).toBeLessThan(text.indexOf(harmfulOne.title));
  expect(text.indexOf(baseline.title)).toBeLessThan(text.indexOf(correctedOnly.title));
});

test('账本未超两千条但体积超预算时按优先级裁剪，优先保留有害与确认记录', () => {
  using ctx = setup();
  const store = new MemoryEffectivenessStore(ctx.storage);
  const pad = (prefix: string) => prefix + '_'.repeat(Math.max(0, 20_000 - prefix.length));
  const harmfulId = pad('keep-harmful');
  const confirmedId = pad('keep-confirmed');
  store.recordMany([
    { entryId: harmfulId, outcome: 'harmful' },
    { entryId: confirmedId, outcome: 'recalled', userConfirmed: true },
    ...Array.from({ length: 58 }, (_, i) => ({ entryId: pad(`drop-${i}`), outcome: 'recalled' as const })),
  ]);
  const raw = ctx.storage.getAppState(EFFECTIVENESS_STATE_KEY) as MemoryEffectivenessRecord[];
  expect(Array.isArray(raw)).toBe(true);
  expect(raw.length).toBeGreaterThan(2);
  expect(raw.length).toBeLessThan(60);
  const bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  expect(bytes).toBeLessThanOrEqual(MAX_EFFECTIVENESS_BYTES);
  expect(bytes).toBeLessThan(1_048_576);
  const records = store.read();
  expect(records.get(harmfulId)?.harmful).toBe(1);
  expect(records.get(confirmedId)?.userConfirmed).toBe(true);
  expect(records.has(pad('drop-0'))).toBe(false);
});

test('未传来源字段时保留既有来源会话与轮次，非有限成本不污染有害标记', () => {
  using ctx = setup();
  const store = new MemoryEffectivenessStore(ctx.storage);
  store.record({ entryId: 'm-src', outcome: 'recalled', sourceSessionId: 'sess-src', sourceTurnId: 'turn-src', learningCostTokens: 40 });
  store.record({ entryId: 'm-src', outcome: 'harmful' });
  store.record({ entryId: 'm-src', outcome: 'adopted', userConfirmed: true, learningCostTokens: Number.NaN });
  expect(ctx.storage.getAppState(EFFECTIVENESS_STATE_KEY)).toHaveLength(1);
  expect(store.read().get('m-src')).toMatchObject({
    sourceSessionId: 'sess-src', sourceTurnId: 'turn-src',
    harmful: 1, userConfirmed: true, learningCostTokens: 40,
  });
});

test('注入后收尾前被单独撤回的条目不再累计有效证据，同轮未撤回对照正常记功', () => {
  using ctx = setup();
  const { storage, memory, session } = ctx;
  const mk = (title: string) => storage.saveMemoryEntryRecord({
    title, layer: 'playbook', summary: 'migration SQLite', tags: ['migration', 'SQLite'],
    touchedFiles: ['shared-target.ts'], scope: 'global',
  });
  const keep = mk('对照未撤回');
  const gone = mk('轮中被撤回');
  const turn = storage.createTurn({ id: 't-mid-revoke', sessionId: session.id, providerId: null, modelId: null });
  const text = memory.buildDynamicTail({ session, turnId: turn.id, userText: 'migration SQLite', isFirstTurn: false });
  expect(text).toContain(keep.title);
  expect(text).toContain(gone.title);

  memory.revokeMemory({ id: gone.id });
  expect(memory.getEntry(gone.id)?.status).toBe('revoked');
  expect(memory.isTurnOrSessionRevoked(session.id, turn.id)).toBe(false);

  storage.upsertMessage({ id: 'f1', sessionId: session.id, turnId: turn.id, role: 'tool', status: 'failed',
    toolName: 'run_command', content: JSON.stringify({ input: { command: 'vitest shared-target.ts' }, output: { exitCode: 1 } }) });
  storage.upsertMessage({ id: 'fix', sessionId: session.id, turnId: turn.id, role: 'tool', status: 'completed',
    toolName: 'edit_file', content: JSON.stringify({ input: { path: 'shared-target.ts' } }) });
  storage.upsertMessage({ id: 'f2', sessionId: session.id, turnId: turn.id, role: 'tool', status: 'completed',
    toolName: 'run_command', content: JSON.stringify({ input: { command: 'vitest shared-target.ts' }, output: { exitCode: 0 } }) });
  memory.handleTurnCompleted({ session, turn, userText: 'migration SQLite', hadToolCalls: true, hadErrorRecovery: true });

  expect(memory.getMemoryEffectiveness(keep.id)).toMatchObject({ recalled: 1, effective: 1, adopted: 1 });
  expect(memory.getMemoryEffectiveness(gone.id)).toMatchObject({ recalled: 1, effective: 0, adopted: 0 });
  expect(memory.restoreMemory({ id: gone.id }).restoredIds).toEqual([gone.id]);
  expect(memory.getMemoryEffectiveness(gone.id)?.effective).toBe(0);
});

test('账本存储写盘异常被隔离，不阻断召回注入与轮次收尾主流程', () => {
  using ctx = setup();
  const { storage, memory, session, save, recall } = ctx;
  const entry = save('容错经验');
  expect(recall('t-normal')).toContain(entry.title);
  expect(memory.getMemoryEffectiveness(entry.id)).toMatchObject({ recalled: 1, effective: 0 });

  let faultWrites = 0;
  const originalSet = storage.setAppState.bind(storage);
  const setSpy = vi.spyOn(storage, 'setAppState').mockImplementation((key, value) => {
    if (key === EFFECTIVENESS_STATE_KEY) {
      faultWrites += 1;
      throw new Error('模拟账本写盘失败');
    }
    originalSet(key, value);
  });
  const cfgSpy = vi.spyOn(storage, 'getMemoryConfig');
  try {
    const turn = storage.createTurn({ id: 't-fault-finish', sessionId: session.id, providerId: null, modelId: null });
    const text = recall(turn.id);
    expect(text).toContain(entry.title);
    expect(memory.getEntry(entry.id)?.hitCount).toBe(2);
    expect(faultWrites).toBe(1);

    expect(() => memory.handleTurnCompleted({
      session, turn, userText: 'migration SQLite', hadToolCalls: false, hadErrorRecovery: false,
    })).not.toThrow();
    expect(faultWrites).toBe(2);
    expect(cfgSpy).toHaveBeenCalled();
    expect(memory.getMemoryEffectiveness(entry.id)).toMatchObject({ recalled: 1, effective: 0 });
  } finally {
    setSpy.mockRestore();
    cfgSpy.mockRestore();
  }
});
