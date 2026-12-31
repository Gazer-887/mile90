import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { ExecutionGate, disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

/**
 * 队内互读豁免（裁决 A+C，#216）。
 *
 * 三条必须成对验证（缺任一条都能被绕过而绿）：
 * 1. **队内**：读队友副本 → `approvalCalls === 0` **且真的读到内容**。
 *    只验「没弹审批」不够——「根本没读」也会是 0 次。
 * 2. **队外**：读队外目录 → `approvalCalls > 0`（该弹的还弹）。
 *    只验 ① 的话，有人把「所有跨区读」都做成免审批也能通过——那是安全倒退。
 * 3. **队内写他人副本仍拒**：读豁免不蔓延到写。
 *
 * 判据是**按域不按角色**：执行员读队友产物同样免审批。
 */
function approvingPort(clock: MutableClock, calls: ApprovalRequest[]): {
  requestApproval(request: ApprovalRequest): Promise<{
    approvalId: string;
    sessionId: string;
    actionDigest: string;
    decision: 'approved';
    decidedByProcessId: string;
    reason: string;
    decidedAt: string;
  }>;
} {
  return {
    async requestApproval(request) {
      calls.push(request);
      return {
        approvalId: request.id,
        sessionId: request.sessionId,
        actionDigest: request.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_peer',
        reason: 'test-approve',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

test('队内互读免审批；队外读仍弹审批；队内写他人副本仍拒', async () => {
  const ctx = createIsolatedTestContext('jsll-team-peer-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    // 模拟两个成员副本根（切片 5 的 team-workspace 产物）+ 一个队外目录。
    const aliceRoot = path.join(ctx.rootDir, 'team-ws', 'alice');
    const bobRoot = path.join(ctx.rootDir, 'team-ws', 'bob');
    const outsideRoot = path.join(ctx.rootDir, 'outside');
    fs.mkdirSync(aliceRoot, { recursive: true });
    fs.mkdirSync(bobRoot, { recursive: true });
    fs.mkdirSync(outsideRoot, { recursive: true });
    // 队内副本里的受保护内容（验证受保护优先级不被队内豁免绕过）。
    fs.mkdirSync(path.join(bobRoot, '.git'), { recursive: true });

    const bobArtifact = path.join(bobRoot, 'feature.ts');
    fs.writeFileSync(bobArtifact, 'export const feature = 1;\n', 'utf8');
    const outsideFile = path.join(outsideRoot, 'secret.txt');
    fs.writeFileSync(outsideFile, 'outside\n', 'utf8');
    const bobGitConfig = path.join(bobRoot, '.git', 'config');
    fs.writeFileSync(bobGitConfig, '[core]\n', 'utf8');

    const approvalCalls: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_peer',
      approvalPort: approvingPort(clock, approvalCalls),
    });

    // 协调 + 两名成员；成员会话的 workspaceRoot 指向各自的「副本」。
    const coordinator = service.createSession({
      title: '协调',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const alice = await service.createSession({
      title: 'alice',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    // 把 alice 会话的工作区改造成「副本根」：直接用 createSession 的 workspaceRoot 即可，
    // 但 storage 会做隔离断言（副本在 dataDir 外，成立）。
    void alice;

    // 队内根集合：本队所有成员副本 + 协调工作区。按域不按角色——所有会话都拿到同一份。
    const teamRoots = [ctx.workspaceDir, aliceRoot, bobRoot];
    const gate = new ExecutionGate({
      service,
      clock,
      teamPeerRoots: () => teamRoots,
    });

    const turn = storage.createTurn({
      id: 'turn_peer_1',
      sessionId: coordinator.id,
      providerId: 'p1',
      modelId: 'm1',
    });

    // ① 队内读队友副本：零审批，且内容真的读到了。
    const peerRead = await gate.authorizeRead({
      sessionId: coordinator.id,
      turnId: turn.id,
      callId: 'call_peer_read',
      rawPath: bobArtifact,
    });
    assert.equal(approvalCalls.length, 0, '队内互读不该弹审批');
    assert.equal(peerRead.approvalOutcome, null);
    assert.equal(
      fs.readFileSync(peerRead.evaluation.canonicalRealPath!, 'utf8'),
      'export const feature = 1;\n',
      '放行的前提是「真的能读到」，不是「没弹审批」',
    );
    // 事实字段仍如实：路径确实越出了当前会话工作区。
    assert.equal(peerRead.evaluation.isCrossWorkspace, true, '队内豁免不改写位置事实');

    // ② 队外读：必须弹审批（只验 ① 会让「全免」的实现也通过）。
    const outsideRead = await gate.authorizeRead({
      sessionId: coordinator.id,
      turnId: turn.id,
      callId: 'call_outside_read',
      rawPath: outsideFile,
    });
    assert.equal(approvalCalls.length, 1, '队外读必须弹一次审批');
    assert.ok(outsideRead.approvalOutcome, '审批结果应随上下文返回');

    // ③ 队内副本里的受保护路径（.git）：受保护优先级不变——**绝不静默放行**。
    //    注意：`authorizeRead` 对 `isProtectedPath`（非 vault）的策略是「走人工确认」而非硬拒，
    //    所以这里正确的断言是「必须弹审批」，不是「必须抛错」——写成 assert.rejects 会是错的预期。
    const beforeProtectedCalls = approvalCalls.length;
    const protectedRead = await gate.authorizeRead({
      sessionId: coordinator.id,
      turnId: turn.id,
      callId: 'call_git_read',
      rawPath: bobGitConfig,
    });
    assert.equal(
      approvalCalls.length,
      beforeProtectedCalls + 1,
      '队内副本里的 .git 必须仍走人工确认（队内豁免不能越过受保护判定）',
    );
    assert.equal(
      protectedRead.evaluation.isProtectedPath,
      true,
      '判定层要如实标记它是受保护路径（便于审计与提示）',
    );

    // ④ 队内写他人副本：读豁免不蔓延到写。写路径本就走自己的规则，
    //    这里断言「写队友副本会走到审批/crossWorkspace 判定」——即不被当成本地写自动放行。
    const beforeWriteCalls = approvalCalls.length;
    const writeResult = await gate
      .authorizeWrite({
        sessionId: coordinator.id,
        turnId: turn.id,
        callId: 'call_peer_write',
        toolName: 'write_file',
        rawPath: bobArtifact,
        beforeContentHash: null,
        afterContentHash: null,
        newSizeBytes: 10,
        currentSizeBytes: 26,
        summary: '写队友副本',
        consequence: '覆盖 feature.ts',
      })
      .then(
        (result) => ({ ok: true as const, result }),
        (err: unknown) => ({ ok: false as const, err }),
      );
    if (writeResult.ok) {
      // 放行也必须是「过了审批」，不能是免审批静默通过（读豁免不得蔓延）。
      assert.ok(
        approvalCalls.length > beforeWriteCalls,
        '写队友副本若被放行，必须是审批过的，不能像读那样免审批',
      );
    } else {
      assert.ok(isCoreError(writeResult.err));
    }

    // ⑤ 钩子缺失/抛错时 fail-closed：读回到「该弹就弹」。
    const fallbackCalls: ApprovalRequest[] = [];
    const fallbackService = new SessionService({
      storage,
      clock,
      processId: 'proc_peer_fallback',
      approvalPort: approvingPort(clock, fallbackCalls),
    });
    const noHookGate = new ExecutionGate({
      service: fallbackService,
      clock,
      teamPeerRoots: () => {
        throw new Error('查询队属失败');
      },
    });
    await noHookGate.authorizeRead({
      sessionId: coordinator.id,
      turnId: turn.id,
      callId: 'call_peer_failclosed',
      rawPath: bobArtifact,
    });
    assert.equal(fallbackCalls.length, 1, '钩子抛错时不得放行（fail-closed）');

    // ⑥ P2-b（verifier #262 / #287 P2①）：钉死「豁免按规范化真实路径判定」的前提。
    //    构造一个「词法上以队内根开头、归一后落在队外」的路径。
    //    ⚠️ 必须用字符串拼接而不是 path.join：join 会先把 '..' 词法归一掉，
    //    产物不再以 bobRoot 开头——那样「拿 rawPath 直接词法比对」的缺陷实现也会绿，
    //    判别器失效（verifier node 实测抓出，#288 P2①）。拼接保留 '..'，
    //    evaluatePath 归一后落在 outside → 必须弹审批。
    const beforeTraversal = approvalCalls.length;
    const traversalRaw = `${bobRoot}/../../outside/secret.txt`;
    // 前提校准：构造出来的 raw 必须真的「词法上像队内」，否则这条用例验不到反绕过。
    assert.ok(
      traversalRaw.toLowerCase().startsWith(bobRoot.toLowerCase()),
      '构造前提：raw 词法上必须以队内根开头（path.join 会吃掉 ..，不可用）',
    );
    const traversalRead = await gate.authorizeRead({
      sessionId: coordinator.id,
      turnId: turn.id,
      callId: 'call_peer_traversal',
      rawPath: traversalRaw,
    });
    assert.equal(
      approvalCalls.length,
      beforeTraversal + 1,
      '词法上像队内、归一后在队外的路径不得混进豁免',
    );
    assert.equal(
      traversalRead.evaluation.canonicalRealPath,
      fs.realpathSync.native(outsideFile),
      '判定必须基于归一后的真实路径',
    );
    assert.equal(traversalRead.evaluation.isCrossWorkspace, true);

    // ⑦ isTeamPeerPath 公开查询缝（#267 供 read-tools 第二道地板复用）：
    //    与 authorizeRead 的豁免同一真源——队内 true / 队外 false / 钩子抛错 false。
    assert.equal(
      gate.isTeamPeerPath(coordinator.id, fs.realpathSync.native(bobArtifact)),
      true,
      '队友副本内的规范化路径应判为队内',
    );
    assert.equal(
      gate.isTeamPeerPath(coordinator.id, fs.realpathSync.native(outsideFile)),
      false,
      '队外路径不得判为队内',
    );
    assert.equal(
      noHookGate.isTeamPeerPath(coordinator.id, fs.realpathSync.native(bobArtifact)),
      false,
      '钩子抛错时公开查询同样 fail-closed',
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('P1-a 检索族与工作台：队内零审批且真拿到结果；队外仍弹/仍拒（#263）', async () => {
  /**
   * 复核员真实动作序列是 list_dir → search_code → read_file。只豁免 read_file
   * 等于没修（verifier #262 / e2e #265 真机复现 list_dir 第一步就挂起）。
   * 本例逐入口成对断言：队内「零审批 + 真拿到结果」，队外「该弹就弹 / 该拒就拒」。
   * 检索族四工具共用 authorizeSearch；workbench 两入口是同步硬拒语义（无审批缝），
   * 队外断言按真实策略写「拒绝」而不是「弹审批」。
   */
  const ctx = createIsolatedTestContext('jsll-peer-search-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    const bobRoot = path.join(ctx.rootDir, 'team-ws', 'bob');
    const outsideRoot = path.join(ctx.rootDir, 'outside');
    fs.mkdirSync(path.join(bobRoot, 'src'), { recursive: true });
    fs.mkdirSync(outsideRoot, { recursive: true });
    fs.mkdirSync(path.join(bobRoot, '.git'), { recursive: true });
    const bobArtifact = path.join(bobRoot, 'src', 'feature.ts');
    fs.writeFileSync(bobArtifact, 'export const featureToken = 42;\n', 'utf8');
    fs.writeFileSync(path.join(bobRoot, 'README.md'), '# bob copy\n', 'utf8');
    fs.writeFileSync(path.join(bobRoot, '.git', 'config'), '[core]\n', 'utf8');
    const outsideFile = path.join(outsideRoot, 'secret.txt');
    fs.writeFileSync(outsideFile, 'outside\n', 'utf8');

    const approvalCalls: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_peer_search',
      approvalPort: approvingPort(clock, approvalCalls),
    });
    const coordinator = service.createSession({
      title: '协调',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const teamRoots = [ctx.workspaceDir, bobRoot];
    const gate = new ExecutionGate({
      service,
      clock,
      teamPeerRoots: () => teamRoots,
    });
    const turn = storage.createTurn({
      id: 'turn_peer_search',
      sessionId: coordinator.id,
      providerId: 'p1',
      modelId: 'm1',
    });
    const callCtx = (callId: string) => ({
      sessionId: coordinator.id,
      turnId: turn.id,
      callId,
    });

    // ① 检索族四入口：队内零审批（共用 authorizeSearch，逐工具名钉审计可分辨）。
    for (const toolName of ['search_code', 'list_dir', 'find_files', 'file_history']) {
      const before = approvalCalls.length;
      const auth = await gate.authorizeSearch({
        ...callCtx(`call_peer_${toolName}`),
        rawPath: toolName === 'file_history' ? bobArtifact : bobRoot,
        toolName,
      });
      assert.equal(approvalCalls.length, before, `${toolName} 队内检索不该弹审批`);
      assert.equal(auth.approvalOutcome, null);
      assert.equal(auth.evaluation.isCrossWorkspace, true, '队内豁免不改写位置事实');
    }

    // ② 检索族队外：必须弹审批（只验 ① 会放过「全免」实现）。
    const beforeOutside = approvalCalls.length;
    await gate.authorizeSearch({
      ...callCtx('call_outside_search'),
      rawPath: outsideRoot,
      toolName: 'search_code',
    });
    assert.equal(approvalCalls.length, beforeOutside + 1, '队外检索必须弹一次审批');

    // ③ 队内副本里的受保护目录（.git）：检索同样不豁免，走人工确认。
    const beforeProtected = approvalCalls.length;
    await gate.authorizeSearch({
      ...callCtx('call_peer_git_search'),
      rawPath: path.join(bobRoot, '.git'),
      toolName: 'list_dir',
    });
    assert.equal(
      approvalCalls.length,
      beforeProtected + 1,
      '队内 .git 检索必须仍走人工确认（受保护优先）',
    );

    // ④ workbench 预览：队内放行且真读到内容；队外硬拒（工作台无审批缝，语义是拒不是弹）。
    const wbRead = gate.authorizeWorkbenchRead({
      sessionId: coordinator.id,
      rawPath: bobArtifact,
    });
    assert.equal(
      fs.readFileSync(wbRead.evaluation.canonicalRealPath!, 'utf8'),
      'export const featureToken = 42;\n',
      '工作台队内预览放行的前提是「真的能读到」',
    );
    assert.throws(
      () => gate.authorizeWorkbenchRead({ sessionId: coordinator.id, rawPath: outsideFile }),
      /未授权跨工作区/,
      '工作台队外预览仍拒',
    );
    // 受保护优先：队内副本里的 .git 照样拒（豁免不能解锁）。
    assert.throws(
      () =>
        gate.authorizeWorkbenchRead({
          sessionId: coordinator.id,
          rawPath: path.join(bobRoot, '.git', 'config'),
        }),
      /受保护|敏感/,
      '工作台队内受保护路径仍拒',
    );

    // ⑤ workbench 目录树：队内放行且目标真是队友副本根；队外硬拒。
    const wbTree = gate.authorizeWorkbenchTree({
      sessionId: coordinator.id,
      rawRootPath: bobRoot,
    });
    assert.equal(wbTree.evaluation.canonicalRealPath, fs.realpathSync.native(bobRoot));
    assert.throws(
      () => gate.authorizeWorkbenchTree({ sessionId: coordinator.id, rawRootPath: outsideRoot }),
      /未授权的跨工作区/,
      '工作台队外目录树仍拒',
    );

    // ⑥ 钩子抛错 fail-closed：检索族回到「该弹就弹」，workbench 回到硬拒。
    const fallbackCalls: ApprovalRequest[] = [];
    const fallbackService = new SessionService({
      storage,
      clock,
      processId: 'proc_peer_search_fallback',
      approvalPort: approvingPort(clock, fallbackCalls),
    });
    const brokenGate = new ExecutionGate({
      service: fallbackService,
      clock,
      teamPeerRoots: () => {
        throw new Error('查询队属失败');
      },
    });
    await brokenGate.authorizeSearch({
      sessionId: coordinator.id,
      turnId: turn.id,
      callId: 'call_failclosed_search',
      rawPath: bobRoot,
      toolName: 'list_dir',
    });
    assert.equal(fallbackCalls.length, 1, '钩子抛错时检索不得放行（fail-closed）');
    assert.throws(
      () => brokenGate.authorizeWorkbenchRead({ sessionId: coordinator.id, rawPath: bobArtifact }),
      /未授权跨工作区/,
      '钩子抛错时工作台队内读回到硬拒（fail-closed）',
    );
    void outsideFile;
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('P1-a 真工具入口：检索族队内零审批且结果非空；find_files 第二层地板修复后此用例必须转绿（#263/#267）', async () => {
  /**
   * gate 放行只是第一层：find_files 拿到 ripgrep/fs-walk 结果后还有一道逐条
   * `evaluatePath` 复核，其中 `isCrossWorkspace → null` 会把队友副本里的命中全部丢掉——
   * 「审批 0 次但结果为空」正是必须成对验证的假绿形态。本例走 createToolExecutor 真入口。
   *
   * 历史状态（#267 分工）：read-tools.ts 第二层地板曾把 gate 已豁免的队内命中过滤成空，
   * 本用例当时有意留红作基线；tools-provider 接线 gate.isTeamPeerPath 后已转绿。
   * list_dir/search_code 无逐条跨区过滤，两层都钉才算封死。
   */
  const ctx = createIsolatedTestContext('jsll-peer-find-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const bobRoot = path.join(ctx.rootDir, 'team-ws', 'bob');
    const outsideRoot = path.join(ctx.rootDir, 'outside');
    fs.mkdirSync(path.join(bobRoot, 'src'), { recursive: true });
    fs.mkdirSync(outsideRoot, { recursive: true });
    fs.writeFileSync(path.join(bobRoot, 'src', 'feature.ts'), 'export const featureToken = 42;\n', 'utf8');
    fs.writeFileSync(path.join(bobRoot, 'notes.md'), '# notes\n', 'utf8');
    fs.writeFileSync(path.join(outsideRoot, 'leak.md'), '# outside\n', 'utf8');

    const approvalCalls: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_peer_find',
      approvalPort: approvingPort(clock, approvalCalls),
    });
    const coordinator = service.createSession({
      title: '协调',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
    const gate = new ExecutionGate({
      service,
      clock,
      policy,
      teamPeerRoots: () => [ctx.workspaceDir, bobRoot],
    });
    const exec = createToolExecutor({ service, policy, clock, gate });
    const turn = storage.createTurn({
      id: 'turn_peer_find',
      sessionId: coordinator.id,
      providerId: 'p1',
      modelId: 'm1',
    });
    const callCtx = (callId: string) => ({
      sessionId: coordinator.id,
      turnId: turn.id,
      callId,
    });

    // ① 队内 find_files：零审批，且命中真的返回（不是空数组假绿）。
    const findRes = (await exec.executeTool(
      'find_files',
      { pattern: '**/*.ts', path: bobRoot },
      callCtx('call_peer_find'),
    )) as Record<string, unknown>;
    assert.equal(findRes.ok, true, `find_files 失败：${JSON.stringify(findRes)}`);
    assert.equal(approvalCalls.length, 0, '队内 find_files 不该弹审批');
    const files = (findRes.files as Array<{ path: string }>).map((f) => f.path);
    assert.ok(
      files.some((p) => p.includes('feature.ts')),
      `队友副本里的命中必须真返回，实际 ${JSON.stringify(files)}`,
    );

    // ② 队内 list_dir：零审批且条目非空（复核员动作序列第一步）。
    const listRes = (await exec.executeTool(
      'list_dir',
      { path: bobRoot },
      callCtx('call_peer_list'),
    )) as Record<string, unknown>;
    assert.equal(listRes.ok, true, `list_dir 失败：${JSON.stringify(listRes)}`);
    assert.equal(approvalCalls.length, 0, '队内 list_dir 不该弹审批');
    const entries = listRes.entries as Array<{ name: string }>;
    assert.ok(entries.some((e) => e.name === 'src'), '队友副本目录条目必须真返回');
    assert.ok(entries.some((e) => e.name === 'notes.md'));

    // ③ 队内 search_code：零审批且命中内容真返回（ripgrep 与 fs-walk 两条路都过 gate 豁免）。
    const searchRes = (await exec.executeTool(
      'search_code',
      { query: 'featureToken', path: bobRoot },
      callCtx('call_peer_search'),
    )) as Record<string, unknown>;
    assert.equal(searchRes.ok, true, `search_code 失败：${JSON.stringify(searchRes)}`);
    assert.equal(approvalCalls.length, 0, '队内 search_code 不该弹审批');
    const matches = searchRes.matches as Array<{ snippet: string }>;
    assert.ok(matches.length > 0, '队内搜索命中必须真返回（不是空结果假绿）');
    assert.ok(matches.some((m) => m.snippet.includes('featureToken')));

    // ④ 队外 find_files：审批真的弹了（自动批准桩），且结果不含队外文件之外的越界内容。
    const beforeOutside = approvalCalls.length;
    const outsideRes = (await exec.executeTool(
      'find_files',
      { pattern: '**/*.md', path: outsideRoot },
      callCtx('call_outside_find'),
    )) as Record<string, unknown>;
    assert.equal(outsideRes.ok, true);
    assert.equal(approvalCalls.length, beforeOutside + 1, '队外 find_files 必须弹审批');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});