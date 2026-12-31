import { expect, test, vi } from 'vitest';
import { systemClock } from '../../src/core/clock.js';
import {
  assessAceReliability, renderAceEvalReportMarkdown, runAceReliabilityEval,
} from '../../src/core/memory/ace-eval.js';
import { ACE_RELIABILITY_MODE_KEY, MemoryEffectivenessStore } from '../../src/core/memory/ace-effectiveness.js';
import { MemoryExtractor } from '../../src/core/memory/memory-extractor.js';
import { MemoryService } from '../../src/core/memory/memory-service.js';
import { MemoryPromotionService } from '../../src/core/memory/memory-promotion.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createIsolatedTestContext } from './test-helpers.js';

test('三臂同预算，正对照可用且退化能被检出', async () => {
  const report = await runAceReliabilityEval();
  const { none, legacy, enhanced } = report.arms;
  for (const arm of Object.values(report.arms)) {
    expect(arm.sampleCount).toBeGreaterThan(0);
    expect(arm.sampleCount).toBe(none.sampleCount);
    expect(arm.peakInjectedChars).toBeLessThanOrEqual(800);
    expect(arm.crossProjectIsolationRate).toBe(1);
    expect(arm.duplicateRestoreBlockedRate).toBe(1);
    expect(arm.upstreamRestoreBlocked).toBe(true);
  }
  expect(none).toMatchObject({ avgInjectedChars: 0, extracted: [], promoted: [] });
  for (const arm of [legacy, enhanced]) {
    expect(arm.localControl).toBe(true);
    expect(arm.revokePassed).toBe(true);
    expect(arm.positiveRecalls).toBe(arm.positives);
    expect(arm.positives).toBeGreaterThanOrEqual(3);
    expect(arm.avgInjectedChars).toBeGreaterThan(0);
    expect(arm.avgInjectedChars).toBeLessThanOrEqual(800);
    expect(arm.budgetHits).toBeGreaterThan(0);
    expect(arm.budgetHits).toBeLessThan(12);
  }
  expect(legacy.negatives).toBe(8);
  expect(legacy.misattributed).toHaveLength(0);
  expect(legacy.extracted).toEqual(enhanced.extracted);
  expect(legacy.invalid).toEqual(expect.arrayContaining(['空转', '归并', '有害']));
  expect(enhanced.promoted.sort()).toEqual(['有效', '确认'].sort());
  expect(enhanced.causalPrecision).toBe(1);
  expect(enhanced.promotionPrecision).toBe(1);
  for (const key of ['invalidPromotionRate', 'negativeInjectionRate', 'errorRecurrenceRate'] as const) {
    expect(legacy[key]).toBeGreaterThan(0);
    expect(enhanced[key]).toBeLessThan(legacy[key]);
    expect(enhanced[key]).toBe(0);
  }
  expect(legacy.misattributionRate).toBe(0);
  expect(enhanced.misattributionRate).toBe(0);
  expect(legacy.riskyTurns).toBe(3);
  expect(legacy.riskTrials).toBe(11);
  expect(enhanced.extracted).toHaveLength(enhanced.positives);
  expect(enhanced.legalPromotedCount).toBe(enhanced.legalCount);
  expect(legacy.legalPromotedCount).toBeGreaterThan(0);
  expect(legacy.zeroEffectInjectionRate).toBe(1);
  expect(enhanced.zeroEffectInjectionRate).toBe(0);
  expect(none.zeroEffectInjectionRate).toBe(0);
  expect(enhanced.riskTrials).toBe(enhanced.negatives + enhanced.harmfulTrials + 1);
  expect(report.honestAssessment.fixed).toHaveLength(3);
  expect(report.honestAssessment.notReproduced.some(s => s.startsWith('误归因'))).toBe(true);
  const md = renderAceEvalReportMarkdown(report);
  for (const title of ['已修复', '未复现', '待补证', '未证明有收益']) expect(md).toContain('## ' + title);
  for (const line of report.honestAssessment.fixed) expect(md.split('## 已修复')[1]).toContain('- ' + line);
  expect(md).toContain('不引用外部论文分数');
  expect(md).not.toMatch(/TODO|TBD|占位|https?:|\r|\uFEFF/i);
  const tight = await runAceReliabilityEval({ maxChars: 200 });
  expect(tight.arms.legacy.peakInjectedChars).toBeLessThanOrEqual(200);
  expect(tight.arms.legacy.avgInjectedChars).toBeLessThan(legacy.avgInjectedChars);
  await expect(runAceReliabilityEval({ maxChars: 199 })).rejects.toThrow(RangeError);
});

function setup(mock = false) {
  const ctx = createIsolatedTestContext('jsll-ace3-');
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true,
  });
  storage.updateMemoryConfig({ autoReflectEnabled: false, autoExtractProfileEnabled: false, dreamEnabled: false });
  const prompts: string[] = [];
  const systems: string[] = [];
  const memory = new MemoryService({
    storage,
    resolveModel: () => ({ providerId: 'fixture', modelId: 'fixture' }),
    isNetworkPreAuthorized: () => mock,
    completeOnceDetailed: async ({ prompt, system }) => {
      prompts.push(prompt);
      systems.push(system);
      const base = { layer: 'playbook', triggerCondition: '账目校验', tags: ['ledger'] };
      return { usage: null, truncated: false, finishReason: 'stop', text: JSON.stringify([
        { ...base, title: '候选一', summary: '检查账目索引', evidenceStatus: 'unattributable' },
        { ...base, title: '候选二', summary: '[auto-compact] 调整汇率', evidenceStatus: 'verified' },
      ]) };
    },
  });
  const promotion = new MemoryPromotionService({ storage, clock: systemClock });
  memory.attachPromotion(promotion);
  const project = storage.createProject({ name: '评测', rootPath: ctx.workspaceDir });
  const session = storage.createSession({ workspaceRoot: ctx.workspaceDir, projectId: project.id, title: '评测' });
  const sessionId = session.id;
  const turn = (id: string) => storage.createTurn({ id, sessionId, providerId: null, modelId: null });
  function put(turnId: string, seq: number, content: string, status: 'failed' | 'completed' = 'completed', toolName = 'run_command') {
    storage.upsertMessage({
      id: turnId + seq, sessionId, turnId, seq, role: 'tool', toolName,
      status, content, reasoning: null, reasoningVisible: false, toolCallId: null,
    });
  }
  const distill = (turnId: string) => memory.distillTurn({ sessionId, turnId });
  return { memory, promotion, storage, session, turn, put, distill, prompts, systems, [Symbol.dispose]() {
    memory.dispose();
    storage.close();
    ctx.cleanup();
  } };
}

test('可靠性模式只有落库成功后才失效已准备的上下文并通知订阅方', () => {
  using ctx = setup();
  const { memory, storage } = ctx;
  const before = memory.getRevocationEpoch();
  const events = vi.fn();
  const unsubscribe = memory.subscribe(events);
  vi.spyOn(storage, 'setAppState').mockImplementationOnce(() => { throw new Error('写入失败'); });
  expect(() => memory.setAceReliabilityMode('legacy')).toThrow('写入失败');
  expect(memory.getRevocationEpoch()).toBe(before);
  expect(memory.getAceReliabilityMode()).toBe('enhanced');
  expect(events).not.toHaveBeenCalled();
  memory.setAceReliabilityMode('legacy');
  expect(memory.getRevocationEpoch()).toBeGreaterThan(before);
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'entry.changed' }));
  const epoch = memory.getRevocationEpoch();
  unsubscribe();
  memory.setAceReliabilityMode('legacy');
  expect(memory.getRevocationEpoch()).toBe(epoch);
});

test('同一存储热切换，命中数继续累加，旧模式不写效果账本', async () => {
  using ctx = setup();
  const { memory, promotion, storage, turn, put, session, distill } = ctx;
  const entry = storage.saveMemoryEntryRecord({
    scope: 'global', layer: 'playbook', title: '旧账', summary: 'ledger', mergedFromIds: ['a', 'b', 'c'],
  });
  for (let i = 0; i < 2; i++) memory.recordMemoryEffectiveness({ entryId: entry.id, outcome: 'harmful' });
  const recall = (turnId: string) => memory.buildDynamicTail({ session, turnId, userText: 'ledger', isFirstTurn: false });
  expect(memory.getAceReliabilityMode()).toBe('enhanced');
  expect(() => memory.setAceReliabilityMode('bad' as never)).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  expect(recall('initial')).toBeNull();
  expect(promotion.listCandidates()).toEqual([]);
  const t = turn('old');
  put(t.id, 1, 'check lib/cart.ts passed');
  put(t.id, 2, 'check lib/cart.ts failed', 'failed');
  expect((await distill(t.id)).status).toBe('skipped');
  const prior = memory.getMemoryEffectiveness(entry.id);
  expect(memory.setAceReliabilityMode('legacy')).toBe('legacy');
  expect(storage.getAppState(ACE_RELIABILITY_MODE_KEY)).toBe('legacy');
  expect(recall(t.id)).toContain(entry.title);
  expect(promotion.listCandidates().map(c => c.memoryId)).toEqual([entry.id]);
  memory.handleTurnCompleted({ session, turn: t, userText: 'ledger', hadToolCalls: true, hadErrorRecovery: false });
  expect(memory.getMemoryEffectiveness(entry.id)).toEqual(prior);
  expect(memory.getEntry(entry.id)?.hitCount).toBe(1);
  expect((await distill(t.id)).createdIds).toHaveLength(0);
  expect(memory.setAceReliabilityMode('enhanced')).toBe('enhanced');
  expect(memory.getAceReliabilityMode()).toBe('enhanced');
  expect(recall('again') ?? '').not.toContain(entry.title);
  expect(promotion.listCandidates()).toEqual([]);
  turn('new');
  put('new', 1, 'check lib/tax.ts passed');
  put('new', 2, 'check lib/tax.ts failed', 'failed');
  expect((await distill('new')).status).toBe('skipped');
  expect(ctx.prompts).toHaveLength(0);
});

test('本地固定响应验证截断拦截、摘要隔离与候选过滤', async () => {
  using ctx = setup(true);
  const { memory, turn, put, distill, prompts, systems } = ctx;
  turn('long');
  put('long', 1, 'check cart.ts failed', 'failed');
  for (let i = 2; i <= 13; i++) put('long', i, 'check cart.ts passed');
  expect((await distill('long')).reason).toBe('unattributable_truncated_window');
  expect(prompts).toHaveLength(0);
  turn('summary');
  put('summary', 1, '早期对话接力摘要：检查完毕');
  put('summary', 2, 'check ledger');
  expect((await distill('summary')).status).toBe('skipped');
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).not.toContain('接力摘要');
  expect(systems[0]).toContain('evidenceStatus');
  memory.setAceReliabilityMode('legacy');
  expect((await distill('summary')).createdIds).toHaveLength(0);
  expect(prompts[1]).not.toContain('接力摘要');
  expect(systems[1]).toContain('evidenceStatus');
  await distill('long');
  expect(prompts).toHaveLength(2);
});

test('模式键未设或存非法值均回退 enhanced，非法 set 拒绝且不覆写现有 legacy', async () => {
  using ctx = setup();
  const { memory, promotion, storage, session } = ctx;
  const entry = storage.saveMemoryEntryRecord({
    scope: 'global', layer: 'playbook', title: '危险旧规', summary: 'ledger', mergedFromIds: [],
  });
  for (let i = 0; i < 5; i++) storage.incrementMemoryHits([entry.id], systemClock.nowIso());
  for (let i = 0; i < 2; i++) memory.recordMemoryEffectiveness({ entryId: entry.id, outcome: 'harmful' });
  const recall = () => memory.buildDynamicTail({ session, userText: 'ledger', isFirstTurn: false });
  expect(storage.getAppState(ACE_RELIABILITY_MODE_KEY)).toBeUndefined();
  expect(memory.getAceReliabilityMode()).toBe('enhanced');
  expect(recall()).toBeNull();
  for (const bad of [null, '', 'LEGACY', 'legacy-mode', 'off', 0, 1, true, false, {}, ['legacy']]) {
    storage.setAppState(ACE_RELIABILITY_MODE_KEY, bad);
    expect(memory.getAceReliabilityMode()).toBe('enhanced');
    expect(recall()).toBeNull();
    expect(promotion.listCandidates()).toEqual([]);
  }
  memory.setAceReliabilityMode('legacy');
  expect(recall()).toContain(entry.title);
  expect(promotion.listCandidates().map(c => c.memoryId)).toEqual([entry.id]);
  for (const bad of ['', 'ENHANCED', 'bad', null, undefined, 0, 1, true, {}, []]) {
    expect(() => memory.setAceReliabilityMode(bad as never)).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  }
  expect(storage.getAppState(ACE_RELIABILITY_MODE_KEY)).toBe('legacy');
  expect(memory.getAceReliabilityMode()).toBe('legacy');
  memory.setAceReliabilityMode('enhanced');
  expect(storage.getAppState(ACE_RELIABILITY_MODE_KEY)).toBe('enhanced');
  expect(recall()).toBeNull();
  expect(promotion.listCandidates()).toEqual([]);
});

test('旧模式同样拒绝仅编辑未复验的配方，并保留禁写检查', async () => {
  using ctx = setup();
  const { memory, storage, turn, put, distill } = ctx;
  memory.setAceReliabilityMode('legacy');
  turn('pair');
  put('pair', 1, 'check lib/a.ts failed', 'failed', 'run_command');
  put('pair', 2, 'check lib/a.ts passed', 'completed', 'run_command');
  put('pair', 3, 'edit lib/b.ts failed', 'failed', 'edit_file');
  put('pair', 4, 'updated lib/b.ts', 'completed', 'edit_file');
  const pair = await distill('pair');
  expect(pair.status).toBe('skipped');
  expect(storage.listAllMemoryEntries({ status: 'all' })).toHaveLength(0);
  turn('repair');
  put('repair', 1, 'check lib/b.ts failed', 'failed');
  put('repair', 2, 'updated lib/b.ts', 'completed', 'edit_file');
  put('repair', 3, 'check lib/b.ts passed');
  expect((await distill('repair')).createdIds).toHaveLength(1);

  turn('hermes');
  put('hermes', 1, 'bash: foo: command not found', 'failed', 'run_command');
  put('hermes', 2, 'echo workaround done', 'completed', 'run_command');
  const hermes = await distill('hermes');
  expect(hermes.status).toBe('skipped');
  expect(hermes.createdIds).toEqual([]);
});

test('评测真实驱动 MemoryExtractor / MemoryEffectivenessStore / MemoryPromotionService 且不触网', async () => {
  const distillSpy = vi.spyOn(MemoryService.prototype, 'distillTurn');
  const reflectSpy = vi.spyOn(MemoryExtractor.prototype, 'reflectOnTurn');
  const tailSpy = vi.spyOn(MemoryService.prototype, 'buildDynamicTail');
  const listCandidatesSpy = vi.spyOn(MemoryPromotionService.prototype, 'listCandidates');
  const recordSpy = vi.spyOn(MemoryEffectivenessStore.prototype, 'record');
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    const report = await runAceReliabilityEval();
    const expectedDistill = 2 * (report.arms.enhanced.positives + report.arms.enhanced.negatives);
    expect(distillSpy).toHaveBeenCalledTimes(expectedDistill);
    expect(reflectSpy).toHaveBeenCalledTimes(expectedDistill);
    expect(tailSpy).toHaveBeenCalledTimes(
      report.arms.legacy.injectionTrials + report.arms.enhanced.injectionTrials,
    );
    expect(listCandidatesSpy).toHaveBeenCalledTimes(2);
    expect(recordSpy.mock.calls.length).toBeGreaterThan(0);
    expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({ entryId: '有害', outcome: 'harmful' }));
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

test('四分栏结论拒绝把全拒或正对照塌陷算作已修复，原策略为 0 归入未复现', async () => {
  const report = await runAceReliabilityEval();
  expect(assessAceReliability(report.arms)).toEqual(report.honestAssessment);
  expect(report.honestAssessment.fixed).toHaveLength(3);

  const notReproduced = assessAceReliability({
    ...report.arms,
    legacy: { ...report.arms.legacy, misattributionRate: 0 },
  });
  expect(notReproduced.notReproduced.some(s => s.startsWith('误归因'))).toBe(true);
  expect(notReproduced.fixed.some(s => s.startsWith('误归因'))).toBe(false);
  expect(notReproduced.unproven.some(s => s.startsWith('误归因'))).toBe(false);

  const degraded: Array<Partial<typeof report.arms.enhanced>> = [
    { promoted: [], legalPromotedCount: 0, promotionPrecision: 0, invalidPromotionRate: 0 },
    { positiveRecalls: report.arms.enhanced.positives - 1 },
    { legalPromotedCount: report.arms.enhanced.legalCount - 1 },
  ];
  for (const patch of degraded) {
    const assessed = assessAceReliability({
      ...report.arms,
      enhanced: { ...report.arms.enhanced, ...patch },
    });
    expect(assessed.fixed).toEqual([]);
    expect(assessed.needsEvidence.some(s => s.includes('增强模式臂'))).toBe(true);
  }
});
