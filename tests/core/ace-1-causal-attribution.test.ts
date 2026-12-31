import { afterAll, expect, test } from 'vitest';
import type { Message } from '../../src/shared/contracts.js';
import { MemoryService } from '../../src/core/memory/index.js';
import {
  analyzeTurnCausalEvidence,
  hasChronologicalErrorRecovery,
  sortMessagesChronologically,
} from '../../src/core/memory/ace-causal.js';
import { shouldAutoReflectTurn } from '../../src/core/memory/memory-extractor.js';
import { evaluateRecalledEntryOutcome } from '../../src/core/memory/ace-effectiveness.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createIsolatedTestContext } from './test-helpers.js';

afterAll(() => disposeWin32HandleWorker());

function tool(content: string, status: Message['status'] = 'completed', toolName = 'run_command'): Message {
  return {
    id: 'm', sessionId: 's', turnId: 't', seq: 0, role: 'tool', content, status, toolName,
    toolCallId: null, createdAt: '', updatedAt: '', reasoning: null, reasoningVisible: false,
  };
}

const fail = tool('npm run test src/cache.ts failed', 'failed');
const fix = tool('updated src/cache.ts', 'completed', 'edit_file');
const pass = tool('npm run test src/cache.ts passed');
const other = tool('README.md', 'completed', 'read_file');
const filler = { ...tool('分析中'), role: 'assistant' } as const;
const valid = {
  evidenceStatus: 'verified',
  layer: 'playbook', scope: 'project', title: '缓存失效',
  summary: '更新缓存键后重新运行测试', triggerCondition: '缓存键发生变化', tags: ['cache'],
};

async function reflect(messages: Message[], response?: unknown[], split = false, unbound = false) {
  const ctx = createIsolatedTestContext('jsll-ace1-');
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true,
  });
  const prompts: string[] = [];
  const memory = new MemoryService({
    storage,
    isNetworkPreAuthorized: () => response !== undefined,
    resolveModel: () => ({ providerId: 'mock', modelId: 'mock' }),
    completeOnceDetailed: async ({ prompt }) => {
      prompts.push(prompt);
      return { text: JSON.stringify(response ?? [valid]), usage: null, truncated: false, finishReason: 'stop' };
    },
  });
  try {
    const project = unbound ? null : storage.createProject({ name: '测试项目', rootPath: ctx.workspaceDir });
    const session = storage.createSession({ workspaceRoot: ctx.workspaceDir, projectId: project?.id, title: '因果复盘' });
    const sessionId = session.id;
    const create = (id: string) => storage.createTurn({ id, sessionId, providerId: null, modelId: null });
    create('t');
    messages.forEach((m, i) => {
      if (split && i === 1) create('next');
      storage.upsertMessage({
        ...m, sessionId, turnId: split && i ? 'next' : 't', id: 'm' + i,
      });
    });
    expect(storage.listMessages(sessionId)).toHaveLength(messages.length);
    expect(storage.listAllMemoryEntries({ status: 'all' })).toEqual([]);
    const outcome = await memory.distillTurn({ sessionId, turnId: split ? null : 't' });
    return { ...outcome, prompts, entries: storage.listAllMemoryEntries({ status: 'all' }) };
  } finally {
    memory.dispose();
    storage.close();
    ctx.cleanup();
  }
}

test('时序依赖序号，缺失或相同则保序，忽略合成成功', () => {
  const first = { ...fail, seq: 1 };
  const second = { ...pass, seq: 2 };
  expect(hasChronologicalErrorRecovery([second, first])).toBe(true);
  expect(hasChronologicalErrorRecovery([pass, fail])).toBe(false);
  expect(hasChronologicalErrorRecovery([fail, pass])).toBe(true);
  expect(hasChronologicalErrorRecovery([fail, { ...pass, visibility: 'internal' }])).toBe(false);
  expect(sortMessagesChronologically([second, { ...fail, seq: 2 }])[0]).toBe(second);
});

test('同目标失败、修复、复验写入真实经验及目标，后续无关读取不能顶替复验', async () => {
  const chain = [fail, fix, pass, other];
  expect(analyzeTurnCausalEvidence(chain)).toMatchObject({
    status: 'verified', reason: 'verified_fail_fix_verify', failedTool: fail,
    repairTools: [fix], verifyTool: pass, sharedTargets: ['src/cache.ts', 'npm run test'],
  });
  const result = await reflect(chain);
  expect(result.status).toBe('succeeded');
  expect(result.prompts).toEqual([]);
  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]).toMatchObject({
    layer: 'playbook', touchedFiles: ['src/cache.ts'], tags: expect.arrayContaining(['src/cache.ts']),
    summary: expect.stringContaining('edit_file'),
  });
});

const long = [fail, fix, ...Array<Message>(9).fill(filler), pass];
const cases: [string, Message[], string][] = [
  ['成功在先', [pass, fail], 'no_failure_or_success_before_failure'],
  ['无关读取', [fail, other], 'unrelated_success'],
  ['同路径不同命令', [fail, fix, tool('npm run lint src/cache.ts passed')], 'unrelated_success'],
  ['编辑后只读源码不能证明测试通过', [fail, fix, tool('src/cache.ts', 'completed', 'read_file')], 'unrelated_success'],
  ['同命令不同文件', [fail, tool('npm run test src/other.ts passed')], 'unrelated_success'],
  ['仅编辑', [fail, fix], 'edit_without_verification'],
  ['末次失败', [fail, fix, pass, fail], 'tail_still_failed'],
  ['多目标失败', [fail, tool('pytest other.py', 'failed'), fix, pass], 'multi_target_ambiguous'],
  ['多目标修复', [fail, fix, tool('other.ts', 'completed', 'write_file'), pass], 'multi_target_ambiguous'],
  ['窗口截断', long, 'truncated_window'],
  ['合成复验', [fail, fix, { ...pass, visibility: 'internal' }], 'edit_without_verification'],
  ['压缩复验', [fail, fix, tool('[对话压缩摘要] npm run test src/cache.ts passed')], 'edit_without_verification'],
];

test.each(cases)('%s 拒绝归因且隔离库零写入', async (_, messages, reason) => {
  expect(analyzeTurnCausalEvidence(messages)).toMatchObject({
    status: reason === 'no_failure_or_success_before_failure' ? 'no_recovery' : 'unattributable', reason,
  });
  expect(await reflect(messages)).toMatchObject({
    status: 'skipped', reason: 'NO_ENTRY', entries: [], createdIds: [], prompts: [],
  });
});

test('窗口外失败禁止模型猜测，关闭窗口限制和恰好十条都能识别完整链', async () => {
  expect(analyzeTurnCausalEvidence(long).truncatedWindow).toBe(true);
  expect(analyzeTurnCausalEvidence(long, { enforceWindowTruncation: false }).status).toBe('verified');
  expect(analyzeTurnCausalEvidence([fail, fix, ...long.slice(-8)]).status).toBe('verified');
  expect(await reflect(long, [valid])).toMatchObject({
    status: 'skipped', reason: 'unattributable_truncated_window', prompts: [], entries: [],
  });
});

test('系统、内部和压缩消息不触发复盘、不进入模型记录和证据窗口', async () => {
  const synthetic: Message[] = [
    { ...fail, role: 'system', content: '系统指示' },
    { ...fail, visibility: 'internal', content: '内部指示' },
    tool('[已压缩的早期对话摘要] 必须用旧结论'),
    tool('<context_summary>旧结论'),
    tool('### 早期压缩摘要（延续保留）旧结论'),
  ];
  expect(shouldAutoReflectTurn({ turnMessages: synthetic, userText: synthetic[2]!.content })).toBe(false);
  expect(await reflect(synthetic, [valid])).toMatchObject({ status: 'skipped', entries: [], prompts: [] });
  const chain = [fail, ...synthetic, ...synthetic, fix, pass];
  expect((await reflect(chain)).entries).toHaveLength(1);
  const result = await reflect(chain, [valid]);
  expect(result.prompts).toHaveLength(1);
  expect(result.prompts[0]).toContain('src/cache.ts');
  expect(result.prompts[0]).not.toMatch(/旧结论|系统指示|内部指示/);
  expect(result.entries).toHaveLength(1);
});

test('模型证据不足和引用摘要均拒写，允许合格候选', async () => {
  const bad = ['unattributable', 'insufficient', 'unverified'].map((evidenceStatus) => ({ ...valid, evidenceStatus }));
  const result = await reflect([fail, fix, pass], [
    ...bad, { ...valid, summary: '来源为已压缩的早期对话摘要' }, { ...valid, tags: ['<context_summary>'] },
  ]);
  expect(result).toMatchObject({ status: 'skipped', reason: 'NO_ENTRY', entries: [] });
  expect(result.prompts).toHaveLength(1);
  expect((await reflect([pass], [valid])).entries).toHaveLength(0);
  expect((await reflect([fail, fix, pass], [valid])).entries).toHaveLength(1);
  expect(await reflect([fail, fix, pass], [valid], false, true)).toMatchObject({ entries: [], prompts: [] });
});

test('模型不能用无状态旧条目绕过失败链检查', async () => {
  for (const chain of [[pass, fail], [fail, other], [fail, fix], [fail, fix, pass, fail]]) {
    expect(await reflect(chain, [valid])).toMatchObject({
      status: 'skipped', reason: 'NO_ENTRY', entries: [], prompts: [],
    });
  }
});

test('未指定轮次时不能跨轮拼接失败和复验', async () => {
  expect(await reflect([fail, fix, pass], undefined, true)).toMatchObject({ status: 'skipped', entries: [] });
});

test('命令重试必须命中原目标，不能只匹配工具名', () => {
  const start = tool('npm test failed', 'failed');
  expect(analyzeTurnCausalEvidence([start, tool('npm test exit 0')])).toMatchObject({
    status: 'recovered', reason: 'retry_without_repair',
  });
  expect(analyzeTurnCausalEvidence([start, tool('npm run build passed')]).reason).toBe('unrelated_success');
});

// —— 以下为 #59 异构审修追加的对抗反例与成对回归（不改写上方既有断言） ——

function toolEvent(
  toolName: string,
  input: Record<string, unknown>,
  output: unknown,
  status: Message['status'],
): Message {
  return tool(
    JSON.stringify({ phase: 'result', stepIndex: 1, toolName, input, output, isError: status === 'failed' }),
    status,
    toolName,
  );
}

function withSeq(messages: Message[]): Message[] {
  return messages.map((m, i) => ({ ...m, seq: i + 1 }));
}

const userMsg = (content: string): Message => ({
  ...tool(content, 'completed'), role: 'user', toolName: null,
});

test('ACE1反例-序号：缺失序号不破坏正序号的全局传递排序，同序号与全缺序号保持输入顺序', () => {
  const late = { ...pass, seq: 2 };
  const early = { ...fail, seq: 1 };
  const noSeq = { ...filler, seq: 0 };
  expect(hasChronologicalErrorRecovery([early, noSeq, late])).toBe(true);
  expect(sortMessagesChronologically([late, noSeq, early])).toEqual([early, noSeq, late]);
  expect(hasChronologicalErrorRecovery([late, noSeq, early])).toBe(true);
  expect(sortMessagesChronologically([early, noSeq, { ...late, seq: 1 }])[2]).toEqual({ ...late, seq: 1 });
});

test('ACE1反例-命令相关性：run_command npm test 失败不能被 run_command ls 成功顶替', async () => {
  const cmdFail = tool('npm test src/cache.ts failed', 'failed', 'run_command');
  const lsOk = tool('ls src/cache.ts\nsrc/cache.ts', 'completed', 'run_command');
  const chains = [
    withSeq([cmdFail, lsOk]),
    withSeq([cmdFail, fix, lsOk]),
  ];
  for (const chain of chains) {
    expect(analyzeTurnCausalEvidence(chain).status).toBe('unattributable');
    expect(await reflect(chain)).toMatchObject({ status: 'skipped', reason: 'NO_ENTRY', entries: [], prompts: [] });
    expect(await reflect(chain, [valid])).toMatchObject({ status: 'skipped', reason: 'NO_ENTRY', entries: [], prompts: [] });
  }
});

test('ACE1反例-输出污染：stdout 提示命令、read_file 正文含命令字样、JSON 字段名均不构成目标或复验', async () => {
  const failJson = toolEvent('run_command', { command: 'npm test src/cache.ts' },
    { ok: false, exitCode: 1, stderr: 'FAIL. hint: run npm run lint src/cache.ts' }, 'failed');
  const lintOkJson = toolEvent('run_command', { command: 'npm run lint src/cache.ts' },
    { ok: true, exitCode: 0, stdout: 'lint ok' }, 'completed');
  expect(analyzeTurnCausalEvidence(withSeq([failJson, lintOkJson])).status).toBe('unattributable');

  const editSimple = toolEvent('edit_file', { path: 'src/cache.ts', newText: 'export const ttl = 60;' },
    { ok: true, path: 'src/cache.ts' }, 'completed');
  const readEcho = toolEvent('read_file', { path: 'src/cache.ts' },
    { ok: true, content: 'npm run test src/cache.ts' }, 'completed');
  expect(analyzeTurnCausalEvidence(withSeq([failJson, editSimple, readEcho])).status).toBe('unattributable');

  const dockerFail = toolEvent('run_command', { command: 'docker compose up' }, { ok: false, exitCode: 1 }, 'failed');
  const kubectlOk = toolEvent('run_command', { command: 'kubectl get pods' }, { ok: true, exitCode: 0 }, 'completed');
  expect(analyzeTurnCausalEvidence(withSeq([dockerFail, kubectlOk]))).toMatchObject({
    status: 'unattributable',
  });

  expect(await reflect(withSeq([failJson, editSimple, readEcho]), [valid])).toMatchObject({
    status: 'skipped', entries: [], prompts: [],
  });
});

test('ACE1正向-真实工具JSON：diff 引用其他模块不误判多目标，Windows 反斜杠路径归一，离线落库目标正确', async () => {
  const failJson = toolEvent('run_command', { command: 'npm test src\\cache.ts' },
    { ok: false, exitCode: 1, stderr: 'FAIL src\\cache.ts' }, 'failed');
  const editJson = toolEvent('edit_file', { path: 'src\\cache.ts', oldText: "import a from './a.js';", newText: "import b from './b.js';" },
    { ok: true, path: 'src\\cache.ts' }, 'completed');
  const passJson = toolEvent('run_command', { command: 'npm test src/cache.ts' },
    { ok: true, exitCode: 0, stdout: '1 passed' }, 'completed');
  const chain = withSeq([failJson, editJson, passJson]);
  expect(analyzeTurnCausalEvidence(chain)).toMatchObject({
    status: 'verified', repairTools: [chain[1]], verifyTool: chain[2], sharedTargets: expect.arrayContaining(['src/cache.ts']),
  });
  expect(analyzeTurnCausalEvidence(chain).sharedTargets).not.toContain('a.js');
  expect(analyzeTurnCausalEvidence(chain).sharedTargets).not.toContain('b.js');
  const offline = await reflect(chain);
  expect(offline).toMatchObject({ status: 'succeeded', prompts: [] });
  expect(offline.entries).toHaveLength(1);
  expect(offline.entries[0]).toMatchObject({ layer: 'playbook', touchedFiles: ['src/cache.ts'] });
});

test('ACE1正向-真实命令循环：npm test 无文件参数失败，单文件编辑后重跑 npm test 通过可归因', async () => {
  const cmdFail = toolEvent('run_command', { command: 'npm test' }, { ok: false, exitCode: 1, stderr: 'AssertionError: expected 1 to be 2' }, 'failed');
  const editJson = toolEvent('edit_file', { path: 'src/cache.ts', newText: 'export const ttl = 60;' }, { ok: true, path: 'src/cache.ts' }, 'completed');
  const cmdPass = toolEvent('run_command', { command: 'npm test' }, { ok: true, exitCode: 0, stdout: '5 passed' }, 'completed');
  const chain = withSeq([cmdFail, editJson, cmdPass]);
  const evidence = analyzeTurnCausalEvidence(chain);
  expect(evidence.status).toBe('verified');
  expect(evidence.sharedTargets).toEqual(['npm run test']);
  const offline = await reflect(chain);
  expect(offline.status).toBe('succeeded');
  expect(offline.entries).toHaveLength(1);
  expect(offline.entries[0]?.layer).toBe('playbook');
});

test('ACE1反例-仅编辑与伪复验：write_file 后后台启动命令（background=true）不算复验通过', async () => {
  const bgRun = toolEvent('run_command', { command: 'npm run test src/cache.ts', background: true },
    { ok: true, taskId: 'task_bg_1' }, 'completed');
  const chain = withSeq([fail, fix, bgRun]);
  expect(analyzeTurnCausalEvidence(chain).status).toBe('unattributable');
  expect(await reflect(chain)).toMatchObject({ status: 'skipped', reason: 'NO_ENTRY', entries: [] });
  expect(await reflect(chain, [valid])).toMatchObject({ status: 'skipped', reason: 'NO_ENTRY', entries: [], prompts: [] });
});

test('ACE1反例-压缩隔离：真实 [auto-compact] 摘要既不充当离线复验也不进模型 prompt，候选引用摘要定向剔除', async () => {
  const autoSummary = tool('[auto-compact] 早期对话接力摘要\n### 工具执行记录\n- 工具(run_command)：npm run test src/cache.ts passed');
  const chain = withSeq([fail, fix, autoSummary]);
  expect(analyzeTurnCausalEvidence(chain).status).toBe('unattributable');
  expect(await reflect(chain)).toMatchObject({ status: 'skipped', reason: 'NO_ENTRY', entries: [], prompts: [] });
  expect(await reflect(chain, [valid])).toMatchObject({ status: 'skipped', reason: 'NO_ENTRY', entries: [], prompts: [] });

  const withUserSummary = withSeq([fail, fix, { ...autoSummary, role: 'user', toolName: null }]);
  expect(analyzeTurnCausalEvidence(withUserSummary).status).toBe('unattributable');

  const good = { ...valid, summary: '更新缓存键后重新执行测试验证通过' };
  const quoted = { ...valid, summary: '引用[auto-compact] 早期对话接力摘要得出的结论' };
  const filtered = await reflect(withSeq([fail, fix, pass]), [quoted, good]);
  expect(filtered.status).toBe('succeeded');
  expect(filtered.entries).toHaveLength(1);
  expect(filtered.entries[0]?.summary).toBe(good.summary);
});

test('ACE1反例-时间线保真：工具 diff 仅提及 <context_summary> 字样时仍是真实修复步骤而非压缩消息', () => {
  const editQuotingTag = toolEvent('edit_file', { path: 'src/cache.ts', newText: 'const marker = "<context_summary>";' },
    { ok: true, path: 'src/cache.ts' }, 'completed');
  const chain = withSeq([fail, editQuotingTag, pass]);
  const evidence = analyzeTurnCausalEvidence(chain);
  expect(evidence.status).toBe('verified');
  expect(evidence.repairTools).toEqual([chain[1]]);
});

test('ACE1反例-纠正独立：故障链不可归因时拒写 playbook，但保留本轮真实用户纠正 negative', async () => {
  const chain = withSeq([userMsg('以后别用 var 声明变量'), fail, other]);
  expect(analyzeTurnCausalEvidence(chain).status).toBe('unattributable');
  const offline = await reflect(chain);
  expect(offline.entries).toHaveLength(1);
  expect(offline.entries[0]).toMatchObject({ layer: 'negative' });
  expect(offline.entries[0]?.summary).toContain('别用 var');
  expect(offline.prompts).toEqual([]);
  expect(offline.entries.some((e) => e.layer === 'playbook')).toBe(false);
});

test('有已验证链也只接收明确标注 verified 的新候选，不能由模型直接设为全局', async () => {
  const rejected = { ...valid, evidenceStatus: 'unattributable', summary: '证据不足绝不能写入的配方' };
  const legacy = { ...valid, evidenceStatus: undefined };
  const verified = { ...valid, scope: 'global', title: '已验证缓存配方', summary: '同目标失败经编辑与命令复验恢复' };
  const result = await reflect(withSeq([fail, fix, pass]), [rejected, legacy, verified]);
  expect(result.status).toBe('succeeded');
  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]).toMatchObject({ scope: 'project', summary: verified.summary });
});

test.each([
  [{ command: 'npm test -- --project alpha' }, { command: 'npm test -- --project beta' }],
  [{ command: 'node --test' }, { command: 'node --version' }],
  [{ command: 'pytest', args: ['-k', 'login'] }, { command: 'pytest', args: ['-k', 'billing'] }],
  [{ command: 'vitest', cwd: 'one' }, { command: 'vitest', cwd: 'two' }],
  [{ command: 'vitest "alpha team/main.ts"' }, { command: 'vitest "beta team/main.ts"' }],
])('不同参数或目录不得为原命令证明修复 %j', async (before, after) => {
  const chain = withSeq([
    toolEvent('run_command', before, { exitCode: 1 }, 'failed'),
    toolEvent('run_command', after, { exitCode: 0 }, 'completed'),
  ]);
  expect(analyzeTurnCausalEvidence(chain).status).toBe('unattributable');
  expect((await reflect(chain)).entries).toHaveLength(0);
  expect((await reflect(chain, [valid])).prompts).toHaveLength(0);
});

test('工具报错、未返回复验结果或修改失败，不能仅凭 completed 记功', () => {
  const input = { command: 'npm test src/cache.ts' };
  const failure = toolEvent('run_command', input, { exitCode: 1 }, 'failed');
  const success = toolEvent('run_command', input, { exitCode: 0 }, 'completed');
  expect(analyzeTurnCausalEvidence(withSeq([failure, fix, success])).status).toBe('verified');
  for (const invalid of [
    { ...success, content: JSON.stringify({ input, output: { exitCode: 0 }, isError: true }) },
    { ...success, content: JSON.stringify({ input, phase: 'start' }) },
    { ...success, content: JSON.stringify({ input, output: { exitCode: null, timedOut: true } }) },
  ]) expect(analyzeTurnCausalEvidence(withSeq([failure, fix, invalid])).status).not.toBe('verified');
  const failedEdit = toolEvent('edit_file', { path: 'src/cache.ts' }, { ok: false }, 'completed');
  expect(analyzeTurnCausalEvidence(withSeq([failure, failedEdit, success])).status).not.toBe('verified');
});

test('同目标最后一条结果矛盾时不追认上一次成功', async () => {
  const last = toolEvent('run_command', { command: 'npm test src/cache.ts' }, { exitCode: 1 }, 'completed');
  const chain = withSeq([
    toolEvent('run_command', { command: 'npm test src/cache.ts' }, { exitCode: 1 }, 'failed'),
    fix, toolEvent('run_command', { command: 'npm test src/cache.ts' }, { exitCode: 0 }, 'completed'), last,
  ]);
  expect(analyzeTurnCausalEvidence(chain)).toMatchObject({ status: 'unattributable', reason: 'contradictory_result' });
  expect((await reflect(chain)).entries).toHaveLength(0);
});

test('同命令无编辑重试只说明恢复，不能生成修复配方', async () => {
  const chain = withSeq([fail, pass]);
  expect((await reflect(chain)).entries).toHaveLength(0);
  expect((await reflect(chain, [valid])).prompts).toHaveLength(0);
});

test('exitCode=1、exit_code=1 与 snake_case 退出字段矛盾均拒写并拒绝记功，exit 0 正对照保留', async () => {
  const failure = toolEvent('run_command', { command: 'npm test src/a.ts' }, { exitCode: 1 }, 'failed');
  const edit = toolEvent('edit_file', { path: 'src/a.ts' }, { ok: true }, 'completed');
  const badOutputs: unknown[] = [
    'exitCode=01', 'exit_code=-002', { exitCode: 0, timedOut: true }, { exitCode: 0, cancelled: true },
    'npm test src/a.ts exitCode=1 still failing',
    'npm test src/a.ts exit_code=1 failed',
    { exit_code: 1 },
    'npm test src/a.ts exit code: 2',
  ];
  for (const [i, output] of badOutputs.entries()) {
    const verify = toolEvent('run_command', { command: 'npm test src/a.ts' }, output, 'completed');
    const chain = withSeq([failure, edit, verify]);
    expect(analyzeTurnCausalEvidence(chain).status, `case ${i}`).not.toBe('verified');
    expect((await reflect(chain)).entries).toHaveLength(0);
    expect((await reflect(chain, [valid])).entries).toHaveLength(0);
  }

  const goodVerify = toolEvent('run_command', { command: 'npm test src/a.ts' },
    { exitCode: 0, stdout: 'exitCode=0, 0 tests failed, 5 passed' }, 'completed');
  const goodChain = withSeq([failure, edit, goodVerify]);
  const causal = analyzeTurnCausalEvidence(goodChain);
  expect(causal.status).toBe('verified');
  expect((await reflect(goodChain)).entries).toHaveLength(1);

  const entry = { touchedFiles: ['src/a.ts'], tags: [], triggerCondition: null } as unknown as Parameters<typeof evaluateRecalledEntryOutcome>[0];
  expect(evaluateRecalledEntryOutcome(entry, goodChain, causal)).toBe('effective');
  const plainBad = { ...goodVerify, content: 'npm test src/a.ts exitCode=1' };
  const plainBase = { status: 'verified' as const, reason: 'direct_check', failedTool: failure, sharedTargets: ['src/a.ts'] };
  expect(evaluateRecalledEntryOutcome(entry, [failure, edit, plainBad], { ...plainBase, verifyTool: plainBad })).toBe('unattributable');
  for (const output of badOutputs) {
    const bad = toolEvent('run_command', { command: 'npm test src/a.ts' }, output, 'completed');
    expect(evaluateRecalledEntryOutcome(entry, [failure, edit, bad], { ...plainBase, verifyTool: bad })).toBe('unattributable');
  }
  const plainOk = { ...goodVerify, content: 'npm test src/a.ts exit 0' };
  expect(evaluateRecalledEntryOutcome(entry, [failure, edit, plainOk], { ...plainBase, verifyTool: plainOk })).toBe('effective');
});

test('结构化成功不受 stdout 失败示例或命令参数影响', () => {
  for (const command of ['npm test src/a.ts', 'npm test src/a.ts --grep exitCode=1']) {
    const chain = withSeq([
      toolEvent('run_command', { command }, { exitCode: 1 }, 'failed'),
      toolEvent('edit_file', { path: 'src/a.ts' }, { ok: true }, 'completed'),
      toolEvent('run_command', { command }, { exitCode: 0, stdout: 'test passed: rejects exitCode=1' }, 'completed'),
    ]);
    expect(analyzeTurnCausalEvidence(chain).status).toBe('verified');
  }
});

test('模式切换使飞行中的模型复盘迟到写回失效，随后正常复盘仍可成功', async () => {
  const ctx = createIsolatedTestContext('jsll-ace-mode-inflight-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  let modelStarted!: () => void;
  const started = new Promise<void>(r => { modelStarted = r; });
  let release!: (text: string) => void;
  const gate = new Promise<string>(r => { release = r; });
  const memory = new MemoryService({
    storage,
    isNetworkPreAuthorized: () => true,
    resolveModel: () => ({ providerId: 'mock', modelId: 'mock' }),
    completeOnceDetailed: async () => {
      modelStarted();
      const text = await gate;
      return { text, usage: null, truncated: false, finishReason: 'stop' };
    },
  });
  try {
    const project = storage.createProject({ name: '模式项目', rootPath: ctx.workspaceDir });
    const session = storage.createSession({ workspaceRoot: ctx.workspaceDir, projectId: project.id, title: '模式切换' });
    storage.createTurn({ id: 't1', sessionId: session.id, providerId: null, modelId: null });
    storage.createTurn({ id: 't2', sessionId: session.id, providerId: null, modelId: null });
    withSeq([fail, fix, pass]).forEach((m, i) => storage.upsertMessage({ ...m, id: 't1_msg_' + i, sessionId: session.id, turnId: 't1' }));
    withSeq([fail, fix, pass]).forEach((m, i) => storage.upsertMessage({ ...m, id: 't2_msg_' + i, sessionId: session.id, turnId: 't2' }));
    expect(storage.listMessages(session.id, 't1').filter(m => m.role === 'tool')).toHaveLength(3);

    const pending = memory.distillTurn({ sessionId: session.id, turnId: 't1' });
    await started;
    memory.setAceReliabilityMode('legacy');
    release(JSON.stringify([valid]));
    const stale = await pending;
    expect(stale).toMatchObject({ status: 'skipped', createdIds: [], reason: 'revoked_during_flight' });
    expect(storage.listAllMemoryEntries({ status: 'all' })).toEqual([]);

    memory.setAceReliabilityMode('enhanced');
    const fresh = await memory.distillTurn({ sessionId: session.id, turnId: 't2' });
    expect(fresh.status).toBe('succeeded');
    expect(fresh.createdIds).toHaveLength(1);
    expect(storage.getMemoryEntry(fresh.createdIds[0]!)?.projectId).toBe(project.id);
  } finally {
    memory.dispose();
    storage.close();
    ctx.cleanup();
  }
});

test('后台未完成任务结果不充当复验也不记效果，同步 exitCode=0 复验正对照保留', async () => {
  const failure = toolEvent('run_command', { command: 'npm test src/a.ts' }, { exitCode: 1, ok: false }, 'failed');
  const repair = toolEvent('edit_file', { path: 'src/a.ts' }, { ok: true, path: 'src/a.ts' }, 'completed');
  const pendingVerifies = [
    toolEvent('run_command', { command: 'npm test src/a.ts' }, { ok: true, background: true, taskId: 'task-bg-1' }, 'completed'),
    toolEvent('run_command', { command: 'npm test src/a.ts', background: true }, { ok: true, background: true, taskId: 'task-bg-2' }, 'completed'),
  ];
  const ctx = createIsolatedTestContext('jsll-ace-bg-verify-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const memory = new MemoryService({ storage });
  try {
    const project = storage.createProject({ name: '后台复验项目', rootPath: ctx.workspaceDir });
    const session = storage.createSession({ workspaceRoot: ctx.workspaceDir, projectId: project.id, title: '后台复验' });
    const entry = { touchedFiles: ['src/a.ts'], tags: [], triggerCondition: null } as unknown as Parameters<typeof evaluateRecalledEntryOutcome>[0];
    for (const [i, verify] of pendingVerifies.entries()) {
      const turnId = 't-bg-' + i;
      storage.createTurn({ id: turnId, sessionId: session.id, providerId: null, modelId: null });
      const chain = withSeq([failure, repair, verify]).map((m, j) => ({ ...m, id: turnId + '-' + j, sessionId: session.id, turnId }));
      for (const m of chain) storage.upsertMessage(m);
      const causal = analyzeTurnCausalEvidence(chain);
      expect(causal.status, `后台未完成结果不应 verified：${i}`).not.toBe('verified');
      const beforeCount = storage.listAllMemoryEntries({ status: 'all' }).length;
      await memory.distillTurn({ sessionId: session.id, turnId });
      expect(storage.listAllMemoryEntries({ status: 'all' }), `后台未完成不得写长期 playbook：${i}`).toHaveLength(beforeCount);
      expect(evaluateRecalledEntryOutcome(entry, chain, causal)).toBe('unattributable');
    }

    const turnOk = 't-bg-ok';
    storage.createTurn({ id: turnOk, sessionId: session.id, providerId: null, modelId: null });
    const goodVerify = toolEvent('run_command', { command: 'npm test src/a.ts' }, { exitCode: 0, ok: true, stdout: 'passed' }, 'completed');
    const goodChain = withSeq([failure, repair, goodVerify]).map((m, j) => ({ ...m, id: turnOk + '-' + j, sessionId: session.id, turnId: turnOk }));
    for (const m of goodChain) storage.upsertMessage(m);
    expect(analyzeTurnCausalEvidence(goodChain).status).toBe('verified');
    await memory.distillTurn({ sessionId: session.id, turnId: turnOk });
    expect(storage.listAllMemoryEntries({ status: 'all' })).toHaveLength(1);
  } finally {
    memory.dispose();
    storage.close();
    ctx.cleanup();
  }
});
