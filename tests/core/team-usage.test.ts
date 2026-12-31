import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { TeamService, sumTeamUsage } from '../../src/core/team-service.js';
import type { MemberUsage, UsageRecord } from '../../src/shared/contracts.js';
import { aggregateUsageTotals } from '../../src/shared/usage.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

/**
 * 团队用量聚合与「无金额」口径单测（M4 切片 4）。
 *
 * 口径：团队用量视图仅展示真实 token 数
 * （输入 / 输出 / 缓存命中分列），不做金额换算、不设费用软阈值或费用提醒。
 *
 * 这里测三件事：
 * 1. 聚合正确性：按 `team_members.session_id` join `usage_records`，成员单列与团队合计能对上账；
 * 2. 口径正确性：缓存命中/未命中该怎么算，重复调用（同一 callId）只算一次；
 * 3. 源码门禁：契约与界面都**不许**出现金额字段/货币符号（防止后来者「顺手加个费用」把裁决推翻）。
 */

afterAll(() => {
  disposeWin32HandleWorker();
});

interface Harness {
  storage: SqliteStorage;
  service: TeamService;
  teamId: string;
  coordinatorSessionId: string;
  workspaceDir: string;
  cleanup(): void;
}

function setup(): Harness {
  const ctx = createIsolatedTestContext('jsll-team-usage-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  // 用量聚合不需要真跑模型：不接运行器，addMember 的唤醒会如实报「宿主未接入」但不影响入册。
  const service = new TeamService({ storage, clock, runner: undefined });
  const coordinator = storage.createSession({ title: '协调会话', workspaceRoot: ctx.workspaceDir });
  const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '用量队' });
  return {
    storage,
    service,
    teamId: team.id,
    coordinatorSessionId: coordinator.id,
    workspaceDir: ctx.workspaceDir,
    cleanup: () => {
      storage.close();
      ctx.cleanup();
    },
  };
}

/** 一条用量记录（默认口径：输入含缓存，缓存读 60、未命中 40、输出 20）。 */
function usage(sessionId: string, turnId: string, overrides: Partial<UsageRecord> = {}): UsageRecord {
  const inputTokens = overrides.inputTokens ?? 100;
  const cacheReadTokens = overrides.cacheReadTokens ?? 60;
  return {
    id: `usage_${sessionId}_${Math.random().toString(16).slice(2)}`,
    callId: overrides.callId ?? `call_${Math.random().toString(16).slice(2)}`,
    sessionId,
    turnId,
    role: 'main',
    providerId: 'p1',
    modelId: 'm1',
    status: 'completed',
    inputTokens,
    // 未命中与缓存读取必须自洽：真实记录里 uncached = input − cacheRead（含缓存口径），
    // 若默认值写死不跟着变，测试算出的「未命中」就跟聚合结果对不上，等于测了个假数。
    uncachedInputTokens: Math.max(0, inputTokens - cacheReadTokens),
    outputTokens: overrides.outputTokens ?? 20,
    cacheReadTokens,
    cacheWriteTokens: 5,
    reasoningTokens: 3,
    totalTokens: overrides.totalTokens ?? inputTokens + (overrides.outputTokens ?? 20),
    cacheInclusion: 'inclusive',
    outputDurationMs: null,
    totalDurationMs: null,
    contextInputTokens: null,
    contextWindowTokens: null,
    createdAt: '2026-11-13T10:00:00.000Z',
    ...overrides,
  };
}

/** 记账必须在真轮次上（存储层校验轮次归属）。 */
function record(storage: SqliteStorage, sessionId: string, records: UsageRecord[]): void {
  const turn = storage.createTurn({
    id: `turn_${Math.random().toString(16).slice(2)}`,
    sessionId,
    providerId: 'p1',
    modelId: 'm1',
  });
  for (const item of records) {
    storage.upsertUsageRecord({ ...item, turnId: turn.id });
  }
}

function memberUsageOf(usageList: MemberUsage[], memberId: string): MemberUsage {
  const found = usageList.find((item) => item.memberId === memberId);
  assert.ok(found, `找不到成员用量：${memberId}`);
  return found;
}

// ---------------------------------------------------------------- 1. 聚合正确性

test('按成员聚合：输入/输出/缓存分列，成员单列相加 = 团队合计（含协调员）', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: '干活' });
    const bob = await h.service.addMember({ teamId: h.teamId, name: 'bob', brief: '干活' });

    record(h.storage, alice.sessionId, [usage(alice.sessionId, 't1')]);
    record(h.storage, alice.sessionId, [usage(alice.sessionId, 't2')]);
    record(h.storage, bob.sessionId, [usage(bob.sessionId, 't1', { inputTokens: 200, cacheReadTokens: 150, outputTokens: 50, totalTokens: 250, uncachedInputTokens: 50 })]);
    record(h.storage, h.coordinatorSessionId, [usage(h.coordinatorSessionId, 't1', { inputTokens: 10, cacheReadTokens: 0, outputTokens: 5, totalTokens: 15, uncachedInputTokens: 10 })]);

    const status = h.service.getStatus(h.teamId);
    const aliceUsage = memberUsageOf(status.memberUsage, alice.id);
    // 两轮 ×（输入 100 / 缓存读 60 / 未命中 40 / 输出 20）
    expect(aliceUsage.callCount).toBe(2);
    expect(aliceUsage.inputTokens).toBe(200);
    expect(aliceUsage.cacheReadTokens).toBe(120);
    expect(aliceUsage.uncachedInputTokens).toBe(80);
    expect(aliceUsage.outputTokens).toBe(40);
    expect(aliceUsage.totalTokens).toBe(240);

    const bobUsage = memberUsageOf(status.memberUsage, bob.id);
    expect(bobUsage.totalTokens).toBe(250);

    // 团队合计必须能和各人对上账：成员单列相加
    const handSum = status.memberUsage.reduce(
      (acc, item) => ({
        input: acc.input + item.inputTokens,
        output: acc.output + item.outputTokens,
        cache: acc.cache + item.cacheReadTokens,
        total: acc.total + item.totalTokens,
        calls: acc.calls + item.callCount,
      }),
      { input: 0, output: 0, cache: 0, total: 0, calls: 0 },
    );
    expect(status.totalUsage.inputTokens).toBe(handSum.input);
    expect(status.totalUsage.outputTokens).toBe(handSum.output);
    expect(status.totalUsage.cacheReadTokens).toBe(handSum.cache);
    expect(status.totalUsage.totalTokens).toBe(handSum.total);
    expect(status.totalUsage.callCount).toBe(handSum.calls);

    // 纯函数 sumTeamUsage 与服务聚合同口径（界面/工具层复用时不会算出两套数）
    const summed = sumTeamUsage(status.memberUsage);
    expect(summed.totalTokens).toBe(status.totalUsage.totalTokens);
    expect(summed.inputTokens).toBe(status.totalUsage.inputTokens);
  } finally {
    h.cleanup();
  }
});

test('缓存命中口径：命中率 = 缓存读取 / 总输入，只认能对上的记录（缓存读取 > 输入不算命中）', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: '干活' });
    record(h.storage, alice.sessionId, [
      usage(alice.sessionId, 't1', { callId: 'c1', inputTokens: 100, cacheReadTokens: 60, outputTokens: 20 }),
      // 同一成员第二轮：输入 200、缓存读 100
      usage(alice.sessionId, 't2', { callId: 'c2', inputTokens: 200, cacheReadTokens: 100, outputTokens: 30 }),
    ]);

    const status = h.service.getStatus(h.teamId);
    const aliceUsage = memberUsageOf(status.memberUsage, alice.id);
    expect(aliceUsage.inputTokens).toBe(300);
    expect(aliceUsage.cacheReadTokens).toBe(160);
    // 未命中 = 输入 − 缓存读取（口径与界面 usageComposition 一致）：300 − 160 = 140
    expect(aliceUsage.inputTokens! - aliceUsage.cacheReadTokens!).toBe(aliceUsage.uncachedInputTokens);
    expect(aliceUsage.uncachedInputTokens).toBe(140);

    // 命中率走既有 aggregateUsageTotals：160 / 300
    expect(status.totalUsage.cacheHitRate).toBeCloseTo(160 / 300, 6);

    // 缓存读取大于输入（不同调用去重口径）时，该记录不参与命中率分母，也不产生负数
    const weird = aggregateUsageTotals([
      usage('s', 't', { callId: 'weird', inputTokens: 10, cacheReadTokens: 50 }),
    ]);
    expect(weird.cacheHitRate).toBeNull();
    expect(aggregateUsageTotals([])).toMatchObject({ callCount: 0, inputTokens: null, totalTokens: null });
  } finally {
    h.cleanup();
  }
});

test('重复记账按 callId 去重：同一调用重试不会把用量算两遍', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: '干活' });
    const turn = h.storage.createTurn({
      id: 'turn_dedupe',
      sessionId: alice.sessionId,
      providerId: 'p1',
      modelId: 'm1',
    });
    // 同一 callId 写两次：存储层以最后一次为准，聚合也只算一次
    h.storage.upsertUsageRecord(usage(alice.sessionId, turn.id, { callId: 'same', totalTokens: 120 }));
    h.storage.upsertUsageRecord(usage(alice.sessionId, turn.id, { callId: 'same', totalTokens: 120 }));

    const status = h.service.getStatus(h.teamId);
    const aliceUsage = memberUsageOf(status.memberUsage, alice.id);
    expect(aliceUsage.callCount).toBe(1);
    expect(aliceUsage.totalTokens).toBe(120);
  } finally {
    h.cleanup();
  }
});

test('不属于本队的会话用量不参与聚合（按 team_members.session_id join，不是全库扫）', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: '干活' });
    const outsider = h.storage.createSession({ title: '别的会话', workspaceRoot: h.workspaceDir });
    record(h.storage, outsider.id, [usage(outsider.id, 't1', { totalTokens: 9999 })]);
    record(h.storage, alice.sessionId, [usage(alice.sessionId, 't1')]);

    const status = h.service.getStatus(h.teamId);
    expect(status.totalUsage.totalTokens).toBe(120);
    expect(status.memberUsage.some((item) => item.sessionId === outsider.id)).toBe(false);
  } finally {
    h.cleanup();
  }
});

test('空队：成员用量是 0（契约字段非空），团队合计仍是 null（未知 ≠ 零）', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: '干活' });
    const status = h.service.getStatus(h.teamId);
    const aliceUsage = memberUsageOf(status.memberUsage, alice.id);
    // MemberUsage 的 token 字段在契约里是 number（不可空）：成员维度「没有调用」就是 0 次 0 token，
    // 这是确定事实，不是未知。真正的「未知」在团队合计（UsageTotals 可空）上体现——两者不能混为一谈。
    expect(aliceUsage.callCount).toBe(0);
    expect(aliceUsage.inputTokens).toBe(0);
    expect(aliceUsage.outputTokens).toBe(0);
    expect(aliceUsage.totalTokens).toBe(0);
    expect(status.totalUsage.totalTokens).toBeNull();
    expect(status.totalUsage.callCount).toBe(0);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 2. 无金额口径（数据层）

function readUsageFieldNames(file: string, interfaceName: string): string[] {
  const contracts = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', '..', 'src', 'shared', 'contracts', file),
    'utf8',
  );
  const pattern = new RegExp(String.raw`^export interface ${interfaceName} \{([\s\S]*?)\n\}`, 'm');
  const declaration = pattern.exec(contracts)?.[1] ?? '';
  const fields = [...declaration.matchAll(/^\s{2}(\w+)\??:/gm)].map((match) => match[1]!);
  expect(fields.length, interfaceName).toBeGreaterThan(5);
  return fields;
}

test('契约无金额：MemberUsage / UsageTotals 只有 token 字段，不存在价格类键', () => {
  const h = setup();
  try {
    const status = h.service.getStatus(h.teamId);
    const forbidden = /^(cost|costUsd|price|priceUsd|amount|money|fee|billing|currency|usd|rmb|cny)$/i;
    // 递归扫全对象：只因为有「将来顺手加个 costUsd」这种退化才需要全扫，
    // 白名单式断言（只查几个已知字段）挡不住新增字段。
    const offenders: string[] = [];
    const visit = (node: unknown, trail: string): void => {
      if (node === null || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        const here = `${trail}.${key}`;
        if (forbidden.test(key)) offenders.push(here);
        visit(value, here);
      }
    };
    visit(status.totalUsage, 'totalUsage');
    visit(status.memberUsage, 'memberUsage');
    expect(offenders).toEqual([]);
    expect(readUsageFieldNames('agent.ts', 'MemberUsage').filter((field) => forbidden.test(field))).toEqual([]);
    expect(readUsageFieldNames('session.ts', 'UsageTotals').filter((field) => forbidden.test(field))).toEqual([]);
  } finally {
    h.cleanup();
  }
});

test('源码门禁：用量组件不出现货币符号与费用字样（契约只查字段，注释里的裁决说明不算违规）', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const usageBarPath = path.join(repoRoot, 'src', 'renderer', 'src', 'components', 'chat', 'UsageBar.tsx');

  // 界面文案必须干净：货币符号与费用字样一个都不许有。
  // 先剥注释：注释里写「不换算金额、无费用提醒」是裁决留痕（说明我们**没**做这件事），
  // 用户看不到它；真正该禁的是出现在 JSX 文案/字符串里的字样。
  const stripComments = (text: string): string =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const uiText = stripComments(fs.readFileSync(usageBarPath, 'utf8'));
  const bannedSymbols = [/¥/, /￥/, /\bUSD\b/, /美元/, /人民币/];
  const bannedWords = [/费用/, /成本/, /计价/, /账单/, /计费/];
  for (const re of [...bannedSymbols, ...bannedWords]) {
    expect(re.test(uiText), `UsageBar.tsx 命中禁用词 ${re}`).toBe(false);
  }
  // `$` 货币写法（模板串 `${}` 合法，只查裸 `$` 紧跟数字/字母的金额位）
  expect(/(?<![`{\\])\$\s?\d/.test(uiText), 'UsageBar 不应出现 $ 金额写法').toBe(false);

  // 契约：注释里说明「放弃计价、没有费用字段」是裁决留痕，允许出现这些词；
  // 但**类型字段名**必须干净——只查 interface 花括号内的 key，不扫注释。
  const moneyKey = /^(cost|costUsd|price|priceUsd|amount|money|fee|billing|currency|usd|rmb|cny)/i;
  expect(readUsageFieldNames('agent.ts', 'MemberUsage').filter((name) => moneyKey.test(name))).toEqual([]);
  expect(readUsageFieldNames('session.ts', 'UsageTotals').filter((name) => moneyKey.test(name))).toEqual([]);
});

test('界面结构门禁：UsageBar 按成员展开（map memberUsage）、合计由各人之和算出、复用既有 token 格式化', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const source = fs.readFileSync(
    path.join(repoRoot, 'src', 'renderer', 'src', 'components', 'chat', 'UsageBar.tsx'),
    'utf8',
  );

  // ① 按成员展开：没有 map 就只是一句总额，等于没做「按成员明细」
  expect(source).toContain('team.memberUsage.map');
  expect(source).toContain('member.memberName');
  // ② 合计必须由各人之和算出（summarizeTeamUsage 是唯一来源）：直接显示 team.totalUsage
  //    会出现「合计 ≠ 各人之和」，用户把几个人一加就发现对不上。
  expect(source).toContain('summarizeTeamUsage');
  expect(source).toMatch(/totalTokens \+= toCount\(member\.totalTokens\)/);
  // 浮层与入口按钮共用同一个函数，不允许两处各算一套
  expect(source.match(/summarizeTeamUsage\(/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  // ③ 复用既有格式化，不另造一套（四舍五入口径漂移会让界面与浮层对不上）
  expect(source).toContain('formatCompactCount(member.totalTokens)');
  expect(source).toContain('formatCount(summary.totalTokens)');
  // ④ 分列：输入 / 缓存读取 / 输出三项都在成员行里出现
  expect(source).toContain('formatCompactCount(member.inputTokens)');
  expect(source).toContain('formatCompactCount(member.cacheReadTokens)');
  expect(source).toContain('formatCompactCount(member.outputTokens)');
  // ⑤ 空团队不显示入口（避免一个永远 0 的按钮占位）
  expect(source).toMatch(/team\.memberUsage\.length\s*>\s*0/);
});