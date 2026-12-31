import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import {
  computeBoundedLineDiff,
  createToolExecutor,
  createWorkbenchFsPort,
  getToolSchemas,
} from '../../src/core/tools/index.js';
import type { ApprovalRequest, RunEvent } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function cleanupRoot(rootDir: string): void {
  fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

test('executeTool: 未批准零写入、批准精确改目标、hash 变动作废、真实 Diff 脱敏与事件发射', async () => {
  const ctx = createIsolatedTestContext('jsll-tools-rw-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const srcDir = path.join(ctx.workspaceDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const appFile = path.join(srcDir, 'app.ts');
    const synthEnvKey = 'sk' + '-syntheticenv9876543210';
    fs.writeFileSync(appFile, 'export const count = 1;\nexport const label = "init";\n', 'utf8');
    fs.writeFileSync(
      path.join(ctx.workspaceDir, '.env'),
      `DEEPSEEK_API_KEY=${synthEnvKey}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(srcDir, 'logo.bin'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]),
    );

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = {
      storageDir: ctx.dataDir,
      dbPath: storage.getStorageMeta().dbPath,
    };

    // 1. FailClosed 审批器下：未批准时磁盘零变动
    const fcService = new SessionService({ storage, clock, processId: 'proc_fc' });
    const session = fcService.createSession({
      title: '文件工具测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn1 = storage.createTurn({
      id: 'turn_1',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    const fcExec = createToolExecutor({ service: fcService, policy, clock });
    const schemas = fcExec.getSchemas();
    assert.equal(schemas.some((s) => (s.name as string) === 'pty_write'), false);
    assert.equal(getToolSchemas().find((s) => s.name === 'run_command')?.supported, true);

    // 正常 read_file 返回 root-relative 路径
    const readRes = (await fcExec.executeTool(
      'read_file',
      { path: 'src/app.ts' },
      { sessionId: session.id, turnId: turn1.id, callId: 'call_r1' },
    )) as Record<string, unknown>;
    assert.equal(readRes.ok, true);
    assert.equal(readRes.path, 'src/app.ts');
    assert.equal(String(readRes.content).includes('export const count = 1;'), true);

    // 二进制文件被拒绝
    const binRes = (await fcExec.executeTool(
      'read_file',
      { path: 'src/logo.bin' },
      { sessionId: session.id, turnId: turn1.id, callId: 'call_r_bin' },
    )) as Record<string, unknown>;
    assert.equal(binRes.ok, false);
    assert.equal(binRes.isBinary, true);

    // run_command 已解禁：fail-closed 环境无审批器，按 APPROVAL_DENIED 拒绝且不执行。
    // 用独立轮次：审批拒绝会把该轮次收敛为终态，避免污染后续写入用例。
    const turnExec = storage.createTurn({
      id: 'turn_exec_deny',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        fcExec.executeTool(
          'run_command',
          { command: 'node', args: ['-v'] },
          { sessionId: session.id, turnId: turnExec.id, callId: 'call_cmd' },
        ),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
    );

    // 未批准 write_file / edit_file 抛出 APPROVAL_DENIED 且磁盘零修改
    await assert.rejects(
      () =>
        fcExec.executeTool(
          'write_file',
          { path: 'src/new.ts', content: 'export const x = 1;\n' },
          { sessionId: session.id, turnId: turn1.id, callId: 'call_w_deny' },
        ),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(fs.existsSync(path.join(srcDir, 'new.ts')), false);
    assert.equal(storage.listFileChanges(session.id).length, 0);

    // 2. 注入批准审批器：批准修改 app.ts 并记录 fileChange 与事件
    const observedRequests: ApprovalRequest[] = [];
    const approvePort: ApprovalPort = {
      async requestApproval(req) {
        observedRequests.push(req);
        return {
          approvalId: req.id,
          sessionId: req.sessionId,
          actionDigest: req.action.actionDigest,
          decision: 'approved',
          decidedByProcessId: 'proc_ok',
          reason: 'approved',
          decidedAt: clock.nowIso(),
        };
      },
    };
    const okService = new SessionService({
      storage,
      approvalPort: approvePort,
      clock,
      processId: 'proc_ok',
    });
    const turn2 = storage.createTurn({
      id: 'turn_2',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const events: RunEvent[] = [];
    okService.subscribe(session.id, (e) => events.push(e));
    const okExec = createToolExecutor({ service: okService, policy, clock });

    const editRes = (await okExec.executeTool(
      'edit_file',
      { path: 'src/app.ts', oldText: 'count = 1', newText: 'count = 2' },
      { sessionId: session.id, turnId: turn2.id, callId: 'call_e1' },
    )) as Record<string, unknown>;
    assert.equal(editRes.ok, true);
    assert.equal(editRes.path, 'src/app.ts');
    assert.equal(editRes.addedLines, 1);
    assert.equal(editRes.removedLines, 1);
    assert.equal(
      fs.readFileSync(appFile, 'utf8'),
      'export const count = 2;\nexport const label = "init";\n',
    );
    const changes = storage.listFileChanges(session.id, turn2.id);
    assert.equal(changes.length, 1);
    assert.equal(changes[0]?.addedLines, 1);
    assert.equal(changes[0]?.removedLines, 1);
    assert.equal(changes[0]?.patch?.includes('-export const count = 1;'), true);
    assert.equal(changes[0]?.patch?.includes('+export const count = 2;'), true);
    assert.equal(events.some((e) => e.type === 'file.changed'), true);

    // 3. 批准受保护文件读取（.env）时：sendsToModel=true 且返回给模型的内容已脱敏
    const envRes = (await okExec.executeTool(
      'read_file',
      { path: '.env' },
      { sessionId: session.id, turnId: turn2.id, callId: 'call_env' },
    )) as Record<string, unknown>;
    assert.equal(envRes.ok, true);
    assert.equal(envRes.redacted, true);
    assert.equal(String(envRes.content).includes(synthEnvKey), false);
    assert.equal(String(envRes.content).includes('DEEPSEEK_API_KEY='), true);
    const envReq = observedRequests.find((r) => r.callId === 'call_env');
    assert.equal(envReq?.sendsToModel, true);
    assert.equal(envReq?.isProtectedPath, true);

    // 4. 审批期间磁盘文件被外部修改 -> beforeHash 变动作废，拒绝写入且不覆盖外部修改
    const raceApprover: ApprovalPort = {
      async requestApproval(req) {
        fs.writeFileSync(appFile, 'export const count = 999;\n', 'utf8');
        return {
          approvalId: req.id,
          sessionId: req.sessionId,
          actionDigest: req.action.actionDigest,
          decision: 'approved',
          decidedByProcessId: 'proc_race',
          reason: 'ok',
          decidedAt: clock.nowIso(),
        };
      },
    };
    const raceService = new SessionService({
      storage,
      approvalPort: raceApprover,
      clock,
      processId: 'proc_race',
    });
    const raceExec = createToolExecutor({ service: raceService, policy, clock });
    await assert.rejects(
      () =>
        raceExec.executeTool(
          'edit_file',
          { path: 'src/app.ts', oldText: 'count = 2', newText: 'count = 3' },
          { sessionId: session.id, turnId: turn2.id, callId: 'call_race' },
        ),
      (err) => isCoreError(err) && err.code === 'APPROVAL_MISMATCH',
    );
    assert.equal(fs.readFileSync(appFile, 'utf8'), 'export const count = 999;\n');

    // 5. 超大文本 Diff 有界降级不 O(n^2) 崩溃且 patch 脱敏
    const hugeBefore = Array.from({ length: 2000 }, (_, i) => `line_${i}`).join('\n');
    const hugeAfter = Array.from({ length: 2000 }, (_, i) =>
      i % 2 === 0 ? `changed_${i}` : `line_${i}`,
    ).join('\n');
    const hugeDiff = computeBoundedLineDiff('big.txt', hugeBefore, hugeAfter);
    assert.equal(hugeDiff.truncated, true);
    assert.equal(hugeDiff.addedLines, 1000);
    assert.equal(hugeDiff.removedLines, 1000);

    const synthDiffKey = 'sk' + '-syntheticdiff12345678';
    const secretDiff = computeBoundedLineDiff(
      'cfg.ts',
      'const k = "old";\n',
      `const k = "${synthDiffKey}";\n`,
    );
    assert.equal(secretDiff.patch.includes(synthDiffKey), false);
  } finally {
    storage?.close();
    cleanupRoot(ctx.rootDir);
  }
});

test('search_code: 真实 ripgrep 与 fs-walk 均排除受保护路径（含假密钥）、不跟 Junction 且二次过滤零泄露', async () => {
  const ctx = createIsolatedTestContext('jsll-tools-search-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const ws = ctx.workspaceDir;
    const vaultDir = path.join(ctx.rootDir, 'vault');
    const outsideDir = path.join(ctx.rootDir, 'outside');
    const logsDir = path.join(ctx.rootDir, 'logs');

    fs.mkdirSync(path.join(ws, 'src', 'deep', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    const marker = 'SYNTHETIC_FAKE_KEY_MARKER_7741';
    fs.writeFileSync(path.join(ws, 'src', 'index.ts'), `// ok match ${marker}\n`, 'utf8');
    fs.writeFileSync(
      path.join(ws, 'src', 'deep', 'nested', 'mod.ts'),
      `export const tag = "${marker}";\n`,
      'utf8',
    );
    // 受保护文件内全埋入同一 marker，必须全部被排除与二次过滤掉
    fs.writeFileSync(path.join(ws, '.env'), `API_KEY=${marker}\n`, 'utf8');
    fs.writeFileSync(path.join(ws, '.env.local'), `TOKEN=${marker}\n`, 'utf8');
    fs.writeFileSync(path.join(ws, '.git', 'config'), `url=${marker}\n`, 'utf8');
    fs.writeFileSync(path.join(ws, 'cert.pem'), `${marker}\n`, 'utf8');
    fs.writeFileSync(path.join(ws, 'local.db'), `${marker}\n`, 'utf8');
    fs.writeFileSync(path.join(vaultDir, 'vault.env'), `${marker}\n`, 'utf8');
    fs.writeFileSync(path.join(logsDir, 'app.log'), `${marker}\n`, 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'ext.txt'), `${marker}\n`, 'utf8');
    fs.symlinkSync(outsideDir, path.join(ws, 'src', 'junc-outside'), 'junction');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ws],
      requireTestMarker: true,
      clock,
    });
    const policy = {
      storageDir: ctx.dataDir,
      dbPath: storage.getStorageMeta().dbPath,
      logsDir,
      vaultPaths: [vaultDir],
    };
    const service = new SessionService({ storage, clock });
    const session = service.createSession({
      title: '搜索测试',
      workspaceRoot: ws,
      permissionMode: 'readOnly',
    });
    const turn = storage.createTurn({
      id: 'turn_search',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    // 1. 真实 @vscode/ripgrep 搜索
    const rgExec = createToolExecutor({ service, policy, clock });
    const rgRes = (await rgExec.executeTool(
      'search_code',
      { query: marker },
      { sessionId: session.id, turnId: turn.id, callId: 'call_s_rg' },
    )) as {
      ok: boolean;
      engine: string;
      matches: Array<{ path: string; line: number; snippet: string }>;
    };
    assert.equal(rgRes.ok, true);
    assert.equal(rgRes.engine, 'ripgrep');
    const rgPaths = rgRes.matches.map((m) => m.path).sort();
    assert.deepEqual(rgPaths, ['src/deep/nested/mod.ts', 'src/index.ts']);

    // 2. fs-walk fallback 搜索同样过滤干净
    const walkExec = createToolExecutor({
      service,
      policy,
      clock,
      rgPath: path.join(ctx.rootDir, 'nonexistent-rg.exe'),
    });
    const walkRes = (await walkExec.executeTool(
      'search_code',
      { query: marker },
      { sessionId: session.id, turnId: turn.id, callId: 'call_s_walk' },
    )) as {
      ok: boolean;
      engine: string;
      matches: Array<{ path: string; line: number; snippet: string }>;
    };
    assert.equal(walkRes.ok, true);
    assert.equal(walkRes.engine, 'fs-walk');
    const walkPaths = walkRes.matches.map((m) => m.path).sort();
    assert.deepEqual(walkPaths, ['src/deep/nested/mod.ts', 'src/index.ts']);

    // 3. 绕过搜索路径指向 C:\Users\... 或 vault 必须被拒，且错误信息不泄露私有路径
    await assert.rejects(
      () =>
        rgExec.executeTool(
          'search_code',
          { query: 'x', path: vaultDir },
          { sessionId: session.id, turnId: turn.id, callId: 'call_s_vault' },
        ),
      (err) =>
        isCoreError(err) &&
        err.code === 'APPROVAL_DENIED' &&
        !err.message.includes(os.homedir()),
    );
  } finally {
    storage?.close();
    cleanupRoot(ctx.rootDir);
  }
});

test('createWorkbenchFsPort: 复用 ExecutionGate 护栏，普通读/树/差异可用，敏感/越界路径不伪造 turn 绕过', async () => {
  const ctx = createIsolatedTestContext('jsll-workbench-fs-');
  const clock = new MutableClock();
  try {
    const ws = ctx.workspaceDir;
    const outside = path.join(ctx.rootDir, 'outside');
    fs.mkdirSync(path.join(ws, 'src', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'hello.ts'), 'export const hi = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'sub', 'deep.ts'), 'export const d = 2;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'img.bin'), Buffer.from([0x00, 0x01, 0x02]));
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=xyz\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/master\n', 'utf8');
    fs.writeFileSync(path.join(outside, 'ext.txt'), 'outside\n', 'utf8');
    // 符号链接环（指向工作区内部）
    fs.symlinkSync(path.join(ws, 'src'), path.join(ws, 'src', 'sub', 'loop-link'), 'junction');

    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ws],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({ storage, clock });
    const session = service.createSession({
      title: 'Workbench 测试',
      workspaceRoot: ws,
    });
    const turn = storage.createTurn({
      id: 'turn_wb',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const wbSynthKey = 'sk' + '-syntheticwb1234567890';
    service.recordFileChange({
      id: 'chg_wb_1',
      sessionId: session.id,
      turnId: turn.id,
      callId: 'c1',
      path: path.join(ws, 'src', 'hello.ts'),
      previousPath: null,
      operation: 'modify',
      addedLines: 1,
      removedLines: 0,
      patch: `+export const hi = 1;\n+DEEPSEEK_API_KEY=${wbSynthKey}`,
      beforeHash: 'h0',
      afterHash: 'h1',
      isBinary: false,
      createdAt: clock.nowIso(),
    });

    const wb = createWorkbenchFsPort({
      storage,
      policy: { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath },
    });

    // 普通工作区文件读成功
    const fileRes = await wb.readFile({ sessionId: session.id, path: 'src/hello.ts' });
    assert.equal(fileRes.encoding, 'utf-8');
    assert.equal(fileRes.content, 'export const hi = 1;\n');

    // 二进制文件安全标识
    const binRes = await wb.readFile({ sessionId: session.id, path: 'src/img.bin' });
    assert.equal(binRes.encoding, 'binary');
    assert.equal(binRes.content, '');

    // 敏感路径、.git、跨工作区、Junction 均拒绝，且不创建任何伪造 turn/audit
    await assert.rejects(
      () => wb.readFile({ sessionId: session.id, path: '.env' }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    await assert.rejects(
      () => wb.readFile({ sessionId: session.id, path: '.git/HEAD' }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    await assert.rejects(
      () => wb.readFile({ sessionId: session.id, path: path.join(outside, 'ext.txt') }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    await assert.rejects(
      () => wb.readFile({ sessionId: session.id, path: 'src/sub/loop-link/hello.ts' }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.equal(storage.listTurns(session.id).length, 1);
    assert.equal(storage.listApprovalAudits(session.id).length, 0);

    // readTree 跳过 .git 与 loop-link，且按 maxDepth 懒加载
    const tree = await wb.readTree({ sessionId: session.id, maxDepth: 2 });
    assert.equal(tree.some((n) => n.name === '.git'), false);
    const srcNode = tree.find((n) => n.name === 'src');
    assert.ok(srcNode);
    assert.equal(srcNode.childrenLoaded, true);
    const subNode = srcNode.children.find((n) => n.name === 'sub');
    assert.ok(subNode);
    assert.equal(subNode.childrenLoaded, false); // depth 2 停止展开以便懒加载

    // getDiff 读取真实持久化差异并脱敏
    const diffs = await wb.getDiff({ sessionId: session.id, path: 'src/hello.ts' });
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0]?.patch?.includes(wbSynthKey), false);

    storage.close();
  } finally {
    cleanupRoot(ctx.rootDir);
  }
});

test('createWorkbenchFsPort: 原文读取不脱敏，保存走 before-hash 乐观锁并落审计记录', async () => {
  const ctx = createIsolatedTestContext('jsll-wb-write-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const ws = ctx.workspaceDir;
    const synthKey = 'sk' + '-writeTestKey1234567890';
    const target = path.join(ws, 'config.ts');
    fs.writeFileSync(target, `export const apiKey = "${synthKey}";\n`, 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ws],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({ storage, clock });
    const session = service.createSession({ title: '编辑器保存测试', workspaceRoot: ws });
    const wb = createWorkbenchFsPort({
      storage,
      policy: { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath },
    });

    // 默认读取脱敏；原文读取保留真实内容——否则保存会把密钥覆盖成占位符。
    const redactedRead = await wb.readFile({ sessionId: session.id, path: 'config.ts' });
    assert.equal(redactedRead.redacted, true);
    assert.equal(redactedRead.content.includes(synthKey), false);
    assert.equal(redactedRead.content.includes('[REDACTED'), true);

    const rawRead = await wb.readFileRaw({ sessionId: session.id, path: 'config.ts' });
    assert.equal(rawRead.redacted, false);
    assert.equal(rawRead.content.includes(synthKey), true);
    assert.equal(typeof rawRead.sha256, 'string');

    // 保存：内容变化 + 正确 before-hash 成功，并返回可入库的 FileChange
    const nextContent = `export const apiKey = "${synthKey}";\nexport const timeout = 30;\n`;
    const change = await wb.writeFile({
      sessionId: session.id,
      path: 'config.ts',
      content: nextContent,
      expectedBeforeHash: rawRead.sha256,
    });
    assert.equal(change.operation, 'modify');
    assert.equal(change.callId?.startsWith('manual:'), true);
    assert.equal(change.turnId.startsWith('manual_'), true);
    assert.equal(fs.readFileSync(target, 'utf8'), nextContent);

    // 入库后 Changes 能查到（桌面 IPC 与 CLI 桥都必须走这一步，否则界面看不到手工编辑）
    service.recordManualFileChange(change);
    const listed = storage.listFileChanges(session.id).filter((c) => c.callId === change.callId);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.afterHash, change.afterHash);

    // 过期 before-hash 被拒（乐观锁），磁盘不变
    await assert.rejects(
      async () =>
        wb.writeFile({
          sessionId: session.id,
          path: 'config.ts',
          content: 'tampered\n',
          expectedBeforeHash: rawRead.sha256,
        }),
      (err: unknown) => isCoreError(err),
    );
    assert.equal(fs.readFileSync(target, 'utf8'), nextContent);
  } finally {
    storage?.close();
    fs.rmSync(ctx.rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('孤儿运行态：手工载体轮次不留 running，启动巡检与停止键都能收敛陈旧轮次', async () => {
  const ctx = createIsolatedTestContext('jsll-orphan-runs-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const ws = ctx.workspaceDir;
    const target = path.join(ws, 'note.md');
    fs.writeFileSync(target, 'line1\n', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ws],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({ storage, clock });
    const session = service.createSession({ title: '孤儿运行态测试', workspaceRoot: ws });
    const wb = createWorkbenchFsPort({
      storage,
      policy: { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath },
    });

    const raw = await wb.readFileRaw({ sessionId: session.id, path: 'note.md' });
    const change = await wb.writeFile({
      sessionId: session.id,
      path: 'note.md',
      content: 'line1\nline2\n',
      expectedBeforeHash: raw.sha256,
    });
    service.recordManualFileChange(change);

    // 关键不变量：手工编辑的载体轮次必须是终态，否则界面会显示「正在执行 N 分钟」。
    const carrier = storage.listTurns(session.id).find((t) => t.id === change.turnId);
    assert.ok(carrier, '载体轮次应存在');
    assert.equal(carrier!.status, 'completed');
    assert.notEqual(carrier!.endedAt, null);

    // 模拟历史脏数据：一条真实轮次停在 running 且没有活租约。
    storage.createTurn({
      id: 'turn_stuck',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    storage.updateSessionStatus(session.id, 'running', 'turn_stuck');

    // 启动巡检应把它收敛为终态，而不是等下一次发消息。
    const swept = storage.reconcileOrphanRunsOnStartup();
    assert.equal(swept.turns >= 1, true, `应至少收敛 1 条，实际 ${JSON.stringify(swept)}`);
    assert.equal(storage.getTurn('turn_stuck')?.status, 'failed');
    assert.equal(storage.getSession(session.id)?.status, 'failed');
    assert.equal(storage.getSession(session.id)?.activeTurnId, null);

    // 停止键在「库里 running 但内存无 run」时必须给出结果，不能空转返回 false。
    storage.createTurn({
      id: 'turn_stuck_2',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const stopRes = service.stop(session.id);
    assert.equal(stopRes.stopped, true);
    assert.equal(storage.getTurn('turn_stuck_2')?.status, 'failed');
  } finally {
    storage?.close();
    fs.rmSync(ctx.rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('run_command 支持 shell: bash 并在授权后执行', async () => {
  const ctx = createIsolatedTestContext('jsll-bash-tool-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const approvePort: ApprovalPort = {
      async requestApproval(req) {
        return {
          approvalId: req.id,
          sessionId: req.sessionId,
          actionDigest: req.action.actionDigest,
          decision: 'approved',
          decidedByProcessId: 'proc_bash',
          reason: 'approved',
          decidedAt: clock.nowIso(),
        };
      },
    };
    const service = new SessionService({
      storage,
      approvalPort: approvePort,
      clock,
      processId: 'proc_bash',
    });
    const session = service.createSession({
      title: 'Bash 工具测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    const turn = storage.createTurn({
      id: 'turn_bash',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const exec = createToolExecutor({
      service,
      policy: { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath },
      clock,
    });

    const res = (await exec.executeTool(
      'run_command',
      { command: 'echo hello-bash', shell: 'bash' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_bash_1' },
    )) as Record<string, unknown>;
    assert.equal(res.ok, true);
    assert.equal(res.shell, 'bash');
    assert.match(String(res.stdout), /hello-bash/);
  } finally {
    storage?.close();
    cleanupRoot(ctx.rootDir);
  }
});
