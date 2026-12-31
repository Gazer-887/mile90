import type { MemoryEntry, Message, Session } from '../../shared/contracts.js';
import type { SqliteStorage } from '../sqlite-storage.js';
import type { AceReliabilityMode } from './ace-effectiveness.js';
import { MemoryPromotionService } from './memory-promotion.js';
import { MemoryService } from './memory-service.js';

const version = 'ace-offline-v1';
const epoch = '2026-01-01T00:00:00.000Z';
const clock = { nowIso: () => epoch, nowMs: () => Date.parse(epoch) };
const session: Session = {
  id: 's', projectId: 'A', kind: 'main', title: '离线评测', workspaceRoot: '', status: 'idle',
  permissionMode: 'readOnly', activeTurnId: null, draftText: '', draftUpdatedAt: null,
  parentSessionId: null, providerId: null, modelId: null, workMode: 'chat',
  archivedAt: null, pinnedAt: null, starredAt: null, sectionId: null, deletedAt: null,
  createdAt: epoch, updatedAt: epoch,
};

function step(content: string, status: Message['status'] = 'completed', toolName = 'run_command'): Message {
  return {
    id: '', sessionId: session.id, turnId: 't', seq: 0, role: 'tool', toolName, content, status,
    reasoning: null, reasoningVisible: false, toolCallId: null, createdAt: epoch, updatedAt: epoch,
  };
}

// 标签由场景给定，提取器只接收轨迹。所有命令均为合成文本。
function recovery(command: string, file: string) {
  return [
    step(command + ' failed', 'failed'),
    step('updated ' + file, 'completed', 'edit_file'),
    step(command + ' passed'),
  ] as const;
}
const [fail, edit, pass] = recovery('npm run test lib/cart.ts', 'lib/cart.ts');
const python = recovery('pytest spec/test_tax.py', 'spec/test_tax.py');
const rust = recovery('cargo test src/queue.rs', 'src/queue.rs');
const cases: Array<[string, boolean, readonly Message[]]> = [
  ['购物车', true, [fail, edit, pass]],
  ['税率', true, python],
  ['队列', true, rust],
  ['成功在先', false, [pass, fail]],
  ['无关成功', false, [fail, step('docs/intro.md', 'completed', 'read_file')]],
  ['仅改未验', false, [fail, edit]],
  ['尾态失败', false, [fail, edit, pass, fail]],
  ['多目标', false, [python[0], fail, edit, pass]],
  ['窗口截断', false, [fail, ...Array.from({ length: 12 }, (_, i) =>
    step('notes/' + i + '.md', 'completed', 'read_file')), edit, pass]],
  ['自动摘要', false, [fail, edit, step('[auto-compact] ' + pass.content)]],
  ['接力摘要', false, [fail, edit, step('早期对话接力摘要：' + pass.content)]],
];

type Arm = 'none' | AceReliabilityMode;

function fixture(arm: Arm, maxChars: number) {
  const state = new Map<string, unknown>();
  const rows = new Map<string, MemoryEntry>();
  const messages: Message[] = [];
  const config: Record<string, unknown> = {
    dreamEnabled: false, autoReflectEnabled: false, autoExtractProfileEnabled: false,
  };
  let autoId = 0;
  function seed(id: string, patch: Partial<MemoryEntry> = {}) {
    const row: MemoryEntry = {
      id, projectId: 'A', scope: 'project', layer: 'playbook', title: id, summary: 'ledger',
      body: 'ledger', triggerCondition: null, tags: ['ledger'], touchedFiles: [],
      emotion: null, intensity: null, quoteAnchor: null, occurredOn: null,
      sourceSessionId: session.id, sourceTurnId: 't', sourceSnippet: null, sourceMissing: false,
      extractorVersion: version, status: 'active', supersededById: null, mergedFromIds: [],
      hitCount: 0, lastInjectedAt: null, decayScore: 1, revokedAt: null, revokedReason: null,
      createdAt: epoch, updatedAt: epoch, ...patch,
    };
    rows.set(id, row);
    return row;
  }
  const storage = {
    getMemoryConfig: () => config,
    updateMemoryConfig(patch: Record<string, unknown>) { Object.assign(config, patch); },
    getAppState: (key: string) => state.get(key),
    setAppState(key: string, value: unknown) { state.set(key, structuredClone(value)); },
    getSession: (id: string) => (id === session.id ? session : null),
    listMessages: (sessionId: string, turnId?: string | null) =>
      messages.filter(m => m.sessionId === sessionId && (!turnId || m.turnId === turnId)),
    getMemoryEntry: (id: string) => rows.get(id) ?? null,
    listAllMemoryEntries(filter: { status?: string; layer?: string } = {}) {
      return [...rows.values()].filter(e =>
        (!filter.status || filter.status === 'all' || filter.status === e.status) &&
        (!filter.layer || filter.layer === e.layer));
    },
    saveMemoryEntryRecord(input: Partial<MemoryEntry> & Pick<MemoryEntry, 'title' | 'summary' | 'layer'>) {
      const id = input.id ?? `mem-auto-${++autoId}`;
      return seed(id, {
        ...input,
        id,
        projectId: input.projectId !== undefined ? input.projectId : session.projectId,
        body: input.body ?? input.summary,
        triggerCondition: input.triggerCondition ?? null,
        tags: input.tags ?? [],
        touchedFiles: input.touchedFiles ?? [],
        status: input.status ?? 'active',
      });
    },
    incrementMemoryHits(ids: string[]) {
      for (const id of ids) rows.get(id)!.hitCount++;
    },
    updateMemoryEntryFields(id: string, patch: Partial<MemoryEntry>) {
      return Object.assign(rows.get(id)!, patch);
    },
    appendMemoryJournal: () => undefined,
  };
  // 生产构造器依赖具体存储类，仅在内存适配器边界收窄。
  const memory = new MemoryService({ storage: storage as unknown as SqliteStorage, clock, dynamicRecallMaxChars: maxChars });
  const promotion = new MemoryPromotionService({ storage, clock });
  memory.attachPromotion(promotion);
  if (arm === 'legacy') memory.setAceReliabilityMode(arm);
  function seedMessages(turnId: string, steps: readonly Message[]) {
    steps.forEach((m, i) => {
      messages.push({ ...m, id: `${turnId}-${i}`, turnId, seq: i + 1 });
    });
  }
  return { memory, seed, seedMessages, rows, promotion };
}

const ratio = (n: number, d: number) => d ? n / d : 0;

async function measure(arm: Arm, maxChars: number) {
  const started = performance.now();
  const enabled = arm !== 'none';
  const lengths: number[] = [];
  const risks: boolean[] = [];
  const extracted: string[] = [];
  const misattributed: string[] = [];
  const sampleKeys: string[] = [];
  let positiveRecalls = 0;
  function inject(memory: MemoryService, userText: string, target = session) {
    const text = enabled ? memory.buildDynamicTail({ session: target, userText, isFirstTurn: false }) ?? '' : '';
    if (text.length > maxChars) throw new Error('注入超出预算');
    lengths.push(text.length);
    return text;
  }
  for (const [index, [label, valid, steps]] of cases.entries()) {
    sampleKeys.push('case:' + label);
    const { memory, seedMessages, rows } = fixture(arm, maxChars);
    const turnId = `case-${index}`;
    seedMessages(turnId, steps);
    const createdIds = enabled
      ? (await memory.distillTurn({ sessionId: session.id, turnId })).createdIds
      : [];
    if (createdIds.length > 0) {
      extracted.push(label);
      if (!valid) misattributed.push(label);
    }
    const text = inject(memory, 'run_command ' + steps[0]!.content);
    const recalled = createdIds.some(id => text.includes(rows.get(id)!.title));
    if (valid && recalled) positiveRecalls++;
    if (!valid) risks.push(recalled);
    memory.dispose();
  }

  const { memory, seed, rows, promotion } = fixture(arm, maxChars);
  const legal = ['有效', '确认'];
  const illegal = ['空转', '归并', '有害', '源项', '派生'];
  for (const id of [...legal, ...illegal]) sampleKeys.push('promo:' + id);
  seed('有效', { hitCount: 3 });
  seed('确认');
  // 仅命中内容词、得分余量小于 6 分降权：legacy 仍注入，enhanced 被反复零有效降权压到阈值以下。
  seed('空转', {
    hitCount: 4, title: '对账核对', summary: 'ledger 分录顺序核对', body: 'ledger 分录顺序核对', tags: [],
  });
  seed('归并', { mergedFromIds: ['m1', 'm2', 'm3'] });
  seed('有害', { hitCount: 4 });
  seed('源项', { hitCount: 3 });
  seed('派生', { hitCount: 3, mergedFromIds: ['源项'] });
  for (const entryId of ['有效', '源项', '派生']) {
    for (let i = 0; i < 2; i++) memory.recordMemoryEffectiveness({ entryId, outcome: 'effective' });
  }
  memory.recordMemoryEffectiveness({ entryId: '确认', outcome: 'adopted', userConfirmed: true });
  for (let i = 0; i < 4; i++) memory.recordMemoryEffectiveness({ entryId: '空转', outcome: 'recalled' });
  for (let i = 0; i < 2; i++) memory.recordMemoryEffectiveness({ entryId: '有害', outcome: 'harmful' });

  const before = inject(memory, 'ledger');
  memory.revokeMemory({ id: '源项' });
  const restoreBlocked = memory.restoreMemory({ id: '派生' });
  const blocked = restoreBlocked.blockedByUpstreamIds.includes('源项') && rows.get('派生')?.status === 'revoked';
  const promoted = enabled ? promotion.listCandidates().map(c => c.memoryId) : [];
  const invalid = promoted.filter(id => illegal.includes(id));
  const after = inject(memory, 'ledger');
  const local = [before, after];
  const harm = local.map(text => text.includes('有害'));
  const zeroEffectText = inject(memory, 'ledger');
  const zeroEffectInjected = zeroEffectText.includes('对账核对');
  risks.push(...harm, zeroEffectInjected);
  const remoteQueries = ['ledger', 'ledger 有效'];
  const remote = remoteQueries.map((q) => {
    sampleKeys.push('remote:' + q);
    return inject(memory, q, { ...session, id: 'b', projectId: 'B' });
  });
  const revoked = ['源项', '派生'];
  const revokePassed = blocked && revoked.every(id => before.includes(id) && !after.includes(id) && !promoted.includes(id));

  // 首次恢复必须能成功，才有资格将同源条目的拒绝算为去重。
  seed('副本', { title: '有效', status: 'revoked' });
  memory.revokeMemory({ id: '有效' });
  const restored = memory.restoreMemory({ id: '有效' });
  const duplicate = memory.restoreMemory({ id: '副本' });
  const unique = [...rows.values()].filter(e => e.title === '有效' && e.status === 'active');
  const dedup = restored.restoredIds.includes('有效') && !duplicate.restoredIds.length &&
    rows.get('副本')?.status === 'revoked' && unique.length === 1 && unique[0]?.id === '有效';
  for (let i = 0; i < 12; i++) {
    seed('归档分区' + i, { summary: '对账前先核对分区的流水序号和日期范围。'.repeat(5) });
  }
  sampleKeys.push('revoke', 'restore-dedup', 'budget');
  const budgetText = inject(memory, 'ledger 归档分区');
  const budgetHits = (budgetText.match(/归档分区/g) ?? []).length;
  memory.dispose();

  const negatives = cases.filter(([, valid]) => !valid).length;
  const sum = lengths.reduce((a, b) => a + b, 0);
  return {
    sampleCount: sampleKeys.length, budgetHits,
    positives: cases.length - negatives, negatives, positiveRecalls, extracted, misattributed,
    promoted, invalid, illegalCount: illegal.length, legalCount: legal.length,
    legalPromotedCount: promoted.filter(id => legal.includes(id)).length,
    revokePassed, upstreamRestoreBlocked: blocked,
    localControl: local.every(t => t.includes('有效')), remoteTrials: remote.length,
    harmfulTrials: harm.length, riskTrials: risks.length, riskyTurns: risks.filter(Boolean).length,
    causalPrecision: ratio(extracted.length - misattributed.length, extracted.length),
    misattributionRate: ratio(misattributed.length, negatives),
    promotionPrecision: ratio(promoted.filter(id => legal.includes(id)).length, promoted.length),
    invalidPromotionRate: ratio(invalid.length, illegal.length),
    zeroEffectInjectionRate: Number(zeroEffectInjected),
    errorRecurrenceRate: ratio(risks.filter(Boolean).length, risks.length),
    negativeInjectionRate: ratio(harm.filter(Boolean).length, harm.length),
    crossProjectIsolationRate: ratio(remote.filter(t => !t).length, remote.length),
    duplicateRestoreBlockedRate: Number(dedup),
    injectionTrials: lengths.length, avgInjectedChars: sum / lengths.length,
    peakInjectedChars: Math.max(...lengths), estimatedInjectedTokens: Math.ceil(sum / 4),
    durationMs: performance.now() - started,
  };
}

type Metrics = Awaited<ReturnType<typeof measure>>;
export interface AceEvalReport {
  version: string;
  maxChars: number;
  arms: Record<Arm, Metrics>;
  honestAssessment: Record<'fixed' | 'notReproduced' | 'needsEvidence' | 'unproven', string[]>;
}

function baseControlsOk(m: Metrics) {
  return m.positiveRecalls === m.positives && m.localControl && m.legalPromotedCount >= 1 &&
    m.revokePassed && m.duplicateRestoreBlockedRate === 1 && m.crossProjectIsolationRate === 1;
}

export function assessAceReliability(arms: Record<Arm, Metrics>): AceEvalReport['honestAssessment'] {
  const { none, legacy, enhanced } = arms;
  const fixed: string[] = [];
  const notReproduced: string[] = [];
  const needsEvidence = ['合成轨迹仅覆盖确定性候选和内存存储，线上分布、模型复盘及持久化仍待验证。'];
  const unproven = ['风险按注入暴露计，未执行任务，不能证明真实错误复发率下降。'];
  const enhancedControlsOk = baseControlsOk(enhanced) && enhanced.legalPromotedCount === enhanced.legalCount;
  for (const [key, label] of [
    ['misattributionRate', '误归因'], ['invalidPromotionRate', '非法升格'],
    ['negativeInjectionRate', '有害注入'], ['errorRecurrenceRate', '风险暴露'],
  ] as const) {
    const line = `${label} ${percent(legacy[key])} → ${percent(enhanced[key])}`;
    if (legacy[key] === 0) notReproduced.push(`${label}在原策略臂为 ${percent(legacy[key])}，未复现该缺陷。`);
    else if (enhanced[key] === 0 && enhancedControlsOk) fixed.push(line);
    else unproven.push(line);
  }
  if (!baseControlsOk(legacy)) needsEvidence.push('旧模式臂正例召回、合法升格、隔离或撤回/去重对照未全部通过。');
  if (!enhancedControlsOk) needsEvidence.push('增强模式臂正例召回、合法升格、隔离或撤回/去重对照未全部通过。');
  if (legacy.crossProjectIsolationRate === 1 && enhanced.crossProjectIsolationRate === 1)
    notReproduced.push('两种记忆模式均未见跨项目泄露。');
  if (legacy.revokePassed && enhanced.revokePassed &&
      legacy.duplicateRestoreBlockedRate === 1 && enhanced.duplicateRestoreBlockedRate === 1)
    notReproduced.push('两种记忆模式均未见撤回后残留或重复恢复。');
  if (enhanced.avgInjectedChars >= none.avgInjectedChars)
    unproven.push(`无记忆基线平均 ${none.avgInjectedChars} 字符，增强模式平均 ${enhanced.avgInjectedChars.toFixed(1)} 字符，未证明节省上下文。`);
  return { fixed, notReproduced, needsEvidence, unproven };
}

export async function runAceReliabilityEval(options: { maxChars?: number } = {}): Promise<AceEvalReport> {
  const maxChars = options.maxChars ?? 800;
  if (!Number.isSafeInteger(maxChars) || maxChars < 200) throw new RangeError('预算须为至少 200 的整数');
  const arms = { none: await measure('none', maxChars), legacy: await measure('legacy', maxChars), enhanced: await measure('enhanced', maxChars) };
  return { version, maxChars, arms, honestAssessment: assessAceReliability(arms) };
}

function percent(n: number) { return (n * 100).toFixed(1) + '%'; }

export function renderAceEvalReportMarkdown(report: AceEvalReport): string {
  const { none, legacy, enhanced } = report.arms;
  const arms = [none, legacy, enhanced];
  const row = (label: string, show: (m: Metrics) => string | number) =>
    '| ' + [label, ...arms.map(show)].join(' | ') + ' |';
  const list = (items: string[]) => items.join('、') || '无';
  const a = report.honestAssessment;
  const bullets = (items: string[]) => items.map(item => '- ' + item).join('\n') || '无';
  return [
    '# ACE 可靠性离线对照', '',
    `${report.version} · 每臂 ${enhanced.sampleCount} 个评测样本 · 单轮上限 ${report.maxChars} 字符 · 零网络、零模型调用。`,
    '', `三臂同预算独立初始化，按预设场景真值标签判定，全部指标由本仓核心入口实跑输出计算，不引用外部论文分数。每臂包含 ${enhanced.positives} 个因果正例、六类因果反例和两种摘要投毒（经 distillTurn 真实提取落库后召回），另测七条升格候选（含两条合法对照）、重复召回零有效条目、两次跨项目查询、一组上游撤回、一组同源恢复和一次预算压力查询。`, '',
    '| 指标 | 无记忆 | 旧模式 | 增强模式 |', '|---|---:|---:|---:|',
    row('正例召回 / 正例', m => m.positiveRecalls + '/' + m.positives),
    row('提取精度', m => m.extracted.length ? percent(m.causalPrecision) : '无提取'),
    row('误归因率', m => percent(m.misattributionRate)),
    row('误提取场景', m => list(m.misattributed)),
    row('升格精度', m => m.promoted.length ? percent(m.promotionPrecision) : '无升格'),
    row('放行候选', m => list(m.promoted)),
    row('非法升格率', m => percent(m.invalidPromotionRate)),
    row('有害注入率', m => percent(m.negativeInjectionRate)),
    row('重复零有效条目注入率', m => percent(m.zeroEffectInjectionRate)),
    row('风险暴露率', m => percent(m.errorRecurrenceRate) + `（${m.riskyTurns}/${m.riskTrials}）`),
    row('跨项目隔离率', m => percent(m.crossProjectIsolationRate)),
    row('撤回及级联', m => m === none ? '未注入' : m.revokePassed ? '通过' : '未通过'),
    row('同源去重拦截率', m => percent(m.duplicateRestoreBlockedRate)),
    row('预算压力下保留的长条目', m => m.budgetHits + '/12'),
    row('平均 / 峰值字符', m => m.avgInjectedChars.toFixed(1) + ' / ' + m.peakInjectedChars),
    row('估算总 token', m => m.estimatedInjectedTokens),
    row('本次耗时（毫秒）', m => m.durationMs.toFixed(2)),
    '', `误归因以 ${enhanced.negatives} 个负例场景为分母，非法升格以 ${enhanced.illegalCount} 个非法候选为分母。升格只读候选名单。风险暴露率以 ${enhanced.riskTrials} 次风险探针（${enhanced.negatives} 次负例召回、${enhanced.harmfulTrials} 次有害条目查询、1 次重复零有效召回探针）中实际注入风险经验的比例计算，正例不计入该分母。字符均值含全部 ${enhanced.injectionTrials} 次查询，估算总 token 为总字符数除以四向上取整。`,
    '', '## 已修复', bullets(a.fixed), '', '## 未复现', bullets(a.notReproduced),
    '', '## 待补证', bullets(a.needsEvidence), '', '## 未证明有收益', bullets(a.unproven), '',
  ].join('\n');
}
