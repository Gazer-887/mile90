import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import {
  ExecutionGate,
  computeContentSha256,
  disposeWin32HandleWorker,
  redactSensitiveText,
} from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { scrubPrivatePathsFromMessage } from '../../src/core/tools/file-tools.js';
import type { ApprovalDecision, ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function createControlledApprover(
  handler: (req: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>,
): ApprovalPort {
  return {
    async requestApproval(request) {
      return await handler(request);
    },
  };
}

function cleanupIsolated(
  ctx: ReturnType<typeof createIsolatedTestContext>,
  storage: SqliteStorage | null,
): void {
  storage?.close();
  fs.rmSync(ctx.rootDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
}

test('ExecutionGate 权限矩阵：readOnly / ask / autoEdit（含大小与轮次上限）、vault 阻断与 exec UNSUPPORTED', async () => {
  const ctx = createIsolatedTestContext('jsll-gate-matrix-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const vaultDir = path.join(ctx.rootDir, 'vault');
    const outsideDir = path.join(ctx.rootDir, 'outside');
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(ctx.workspaceDir, 'normal.txt'), 'hello\n', 'utf8');
    const fakeEnvToken = 'FAKE_TOKEN=' + 'synth_token_123456\n';
    fs.writeFileSync(path.join(ctx.workspaceDir, '.env'), fakeEnvToken, 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'ext.txt'), 'ext\n', 'utf8');
    fs.writeFileSync(path.join(vaultDir, 'keys.env'), 'VAULT_KEY=abc\n', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    const policy = {
      storageDir: ctx.dataDir,
      dbPath: storage.getStorageMeta().dbPath,
      vaultPaths: [vaultDir],
    };

    // 1. Fail-closed 审批器下：ask 与 readOnly 与 autoEdit 越界行为验证
    const fcService = new SessionService({ storage, clock, processId: 'proc_fc' });
    const fcGate = new ExecutionGate({
      service: fcService,
      policy,
      maxAutoEditFileBytes: 64,
      maxAutoEditPerTurn: 2,
      clock,
    });

    const session = fcService.createSession({
      title: '矩阵测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'readOnly',
    });
    const turn = storage.createTurn({
      id: 'turn_matrix_1',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    // readOnly: 普通读与搜索放行
    const roRead = await fcGate.authorizeRead({
      sessionId: session.id,
      turnId: turn.id,
      callId: 'c1',
      rawPath: 'normal.txt',
    });
    assert.equal(roRead.approvalOutcome, null);

    const roSearch = await fcGate.authorizeSearch({
      sessionId: session.id,
      turnId: turn.id,
      callId: 'c2',
    });
    assert.equal(roSearch.approvalOutcome, null);

    // readOnly: 写直接拒绝（不发起审批）
    await assert.rejects(
      () =>
        fcGate.authorizeWrite({
          sessionId: session.id,
          turnId: turn.id,
          callId: 'c3',
          toolName: 'write_file',
          rawPath: 'normal.txt',
          beforeContentHash: computeContentSha256('hello\n'),
          afterContentHash: computeContentSha256('x'),
          newSizeBytes: 1,
          summary: '写',
          consequence: '写',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(storage.listApprovalAudits(session.id).length, 0);

    // readOnly: 受保护路径读与跨目录读走审批并在无应答器时 fail-closed 拒绝
    const turnCross = storage.createTurn({
      id: 'turn_matrix_cross',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        fcGate.authorizeRead({
          sessionId: session.id,
          turnId: turn.id,
          callId: 'c4',
          rawPath: '.env',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    await assert.rejects(
      () =>
        fcGate.authorizeRead({
          sessionId: session.id,
          turnId: turnCross.id,
          callId: 'c5',
          rawPath: path.join(outsideDir, 'ext.txt'),
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // 高敏 Vault 必须经过审批；无人工应答时拒绝。
    const vaultTurn = storage.createTurn({ id: 'turn_matrix_vault', sessionId: session.id, providerId: 'p', modelId: 'm' });
    await assert.rejects(
      () =>
        fcGate.authorizeRead({
          sessionId: session.id,
          turnId: vaultTurn.id,
          callId: 'c6',
          rawPath: path.join(vaultDir, 'keys.env'),
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // exec 已解禁：fail-closed 环境（无审批器）仍按 APPROVAL_DENIED 拒绝
    await assert.rejects(
      () =>
        fcGate.authorizeExec({
          sessionId: session.id,
          turnId: turnCross.id,
          callId: 'c6-exec',
          command: 'echo hi',
          cwd: ctx.workspaceDir,
          isCrossWorkspace: false,
          summary: '测试命令',
          consequence: '测试',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // 2. ask 模式：写需要审批，未批准拒绝
    storage.setPermissionMode(session.id, 'ask');
    const turnAsk = storage.createTurn({
      id: 'turn_matrix_ask',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        fcGate.authorizeWrite({
          sessionId: session.id,
          turnId: turnAsk.id,
          callId: 'c7',
          toolName: 'write_file',
          rawPath: 'new.txt',
          beforeContentHash: null,
          afterContentHash: computeContentSha256('a'),
          newSizeBytes: 1,
          summary: '新建',
          consequence: '新建',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // 3. autoEdit 模式：root 内普通小文件在轮次上限内自动放行；超大小/超轮次/受保护/跨目录仍需审批
    storage.setPermissionMode(session.id, 'autoEdit');
    const turn2 = storage.createTurn({
      id: 'turn_matrix_2',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    const auto1 = await fcGate.authorizeWrite({
      sessionId: session.id,
      turnId: turn2.id,
      callId: 'a1',
      toolName: 'write_file',
      rawPath: 'auto1.txt',
      beforeContentHash: null,
      afterContentHash: computeContentSha256('ok'),
      newSizeBytes: 2,
      summary: 's',
      consequence: 'c',
    });
    assert.equal(auto1.autoApproved, true);
    fcGate.recordAutoEditUsed(session.id, turn2.id);

    // 超过单文件大小上限（64 字节） -> 必须降级为请求审批并在 fail-closed 下拒绝
    const turnSize = storage.createTurn({
      id: 'turn_matrix_size',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        fcGate.authorizeWrite({
          sessionId: session.id,
          turnId: turnSize.id,
          callId: 'a2',
          toolName: 'write_file',
          rawPath: 'large.txt',
          beforeContentHash: null,
          afterContentHash: computeContentSha256('x'.repeat(100)),
          newSizeBytes: 100,
          summary: 's',
          consequence: 'c',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // 再用掉第 2 次自动编辑额度
    const auto2 = await fcGate.authorizeWrite({
      sessionId: session.id,
      turnId: turn2.id,
      callId: 'a3',
      toolName: 'write_file',
      rawPath: 'auto2.txt',
      beforeContentHash: null,
      afterContentHash: computeContentSha256('ok2'),
      newSizeBytes: 3,
      summary: 's',
      consequence: 'c',
    });
    assert.equal(auto2.autoApproved, true);
    fcGate.recordAutoEditUsed(session.id, turn2.id);

    // 第 3 次超出 maxAutoEditPerTurn=2 -> 必须降级审批
    await assert.rejects(
      () =>
        fcGate.authorizeWrite({
          sessionId: session.id,
          turnId: turn2.id,
          callId: 'a4',
          toolName: 'write_file',
          rawPath: 'auto3.txt',
          beforeContentHash: null,
          afterContentHash: computeContentSha256('ok3'),
          newSizeBytes: 3,
          summary: 's',
          consequence: 'c',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // autoEdit 下写受保护文件（.env）或跨目录仍需审批
    const turnEnv = storage.createTurn({
      id: 'turn_matrix_env',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        fcGate.authorizeWrite({
          sessionId: session.id,
          turnId: turnEnv.id,
          callId: 'a5',
          toolName: 'write_file',
          rawPath: '.env',
          beforeContentHash: computeContentSha256(fakeEnvToken),
          afterContentHash: computeContentSha256('FAKE_TOKEN=2'),
          newSizeBytes: 12,
          summary: 's',
          consequence: 'c',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
  } finally {
    cleanupIsolated(ctx, storage);
  }
});

test('数据库伪造 approved 记录无效；审批期间路径被替换为 Junction 立即作废；敏感信息脱敏有效', async () => {
  const ctx = createIsolatedTestContext('jsll-gate-tamper-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const outsideDir = path.join(ctx.rootDir, 'outside');
    const subDir = path.join(ctx.workspaceDir, 'mutable');
    const vaultDir = path.join(ctx.rootDir, 'my-vault');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'target.txt'), 'OUTSIDE', 'utf8');
    fs.writeFileSync(path.join(subDir, 'target.txt'), 'INSIDE', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = { storageDir: ctx.dataDir, vaultPaths: [vaultDir] };

    // 1. 直接向 SQLite 写入伪造的 approved 审计记录
    const fcService = new SessionService({ storage, clock, processId: 'proc_fc' });
    const session = fcService.createSession({
      title: '篡改与脱敏测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_db_forge',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    storage.recordApprovalAudit({
      id: 'audit_forged',
      approvalId: 'appr_forged',
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_forged',
      actionDigest: 'forged_digest',
      toolName: 'write_file',
      actionType: 'write',
      normalizedPath: path.join(subDir, 'target.txt'),
      summary: '伪造审批',
      decision: 'approved',
      decidedByProcessId: 'attacker_proc',
      reason: 'forged',
      auditOnly: true,
      requestedAt: clock.nowIso(),
      decidedAt: clock.nowIso(),
    });

    // 即使数据库已有 approved 记录，无同进程交互应答器仍必须拒绝
    const fcGate = new ExecutionGate({ service: fcService, policy, clock });
    await assert.rejects(
      () =>
        fcGate.authorizeWrite({
          sessionId: session.id,
          turnId: turn.id,
          callId: 'call_forged',
          toolName: 'write_file',
          rawPath: 'mutable/target.txt',
          beforeContentHash: computeContentSha256('INSIDE'),
          afterContentHash: computeContentSha256('MODIFIED'),
          newSizeBytes: 8,
          summary: '写',
          consequence: '写',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(fs.readFileSync(path.join(subDir, 'target.txt'), 'utf8'), 'INSIDE');

    // 2. 审批窗口期内 mutable 目录被替换为指向 outsideDir 的 Junction -> 审批返回后重查立即报 APPROVAL_MISMATCH
    const swapApprover = createControlledApprover((req) => {
      fs.rmSync(subDir, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, subDir, 'junction');
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved',
        decidedByProcessId: 'proc_ui',
        reason: 'ok',
        decidedAt: clock.nowIso(),
      };
    });
    const swapService = new SessionService({
      storage,
      approvalPort: swapApprover,
      clock,
      processId: 'proc_ui',
    });
    const swapTurn = storage.createTurn({
      id: 'turn_swap',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const swapGate = new ExecutionGate({ service: swapService, policy, clock });
    await assert.rejects(
      () =>
        swapGate.authorizeWrite({
          sessionId: session.id,
          turnId: swapTurn.id,
          callId: 'call_swap',
          toolName: 'write_file',
          rawPath: 'mutable/target.txt',
          beforeContentHash: computeContentSha256('INSIDE'),
          afterContentHash: computeContentSha256('PWNED'),
          newSizeBytes: 5,
          summary: '写',
          consequence: '写',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_MISMATCH',
    );
    assert.equal(fs.readFileSync(path.join(outsideDir, 'target.txt'), 'utf8'), 'OUTSIDE');

    // 3. 敏感模式与路径脱敏检查
    const synthSk = 'sk' + '-1234567890abcdef123456';
    const synthGh = 'ghp' + '_1234567890abcdefghijklmnop';
    const synthPem = '-----BEGIN RSA PRIVATE ' + 'KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE ' + 'KEY-----';
    const rawSecretText = [
      `DEEPSEEK_API_KEY=${synthSk}`,
      `GITHUB_TOKEN=${synthGh}`,
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456',
      synthPem,
    ].join('\n');
    const redacted = redactSensitiveText(rawSecretText, { redactEnvAssignments: true });
    assert.equal(redacted.text.includes(synthSk), false);
    assert.equal(redacted.text.includes(synthGh), false);
    assert.equal(redacted.text.includes('abcdefghijklmnopqrstuvwxyz'), false);
    assert.equal(redacted.text.includes('MIIEowIBAAKCAQEA'), false);
    assert.equal(redacted.text.includes('DEEPSEEK_API_KEY='), true);

    const scrubbed = scrubPrivatePathsFromMessage(
      `Failed at ${path.join(os.homedir(), '.ssh', 'id_rsa')} and ${path.join(vaultDir, 'secret.env')} with ${synthSk}`,
      ctx.workspaceDir,
      policy,
    );
    assert.equal(scrubbed.includes(os.homedir()), false);
    assert.equal(scrubbed.includes(vaultDir), false);
    assert.equal(scrubbed.includes(synthSk), false);
  } finally {
    cleanupIsolated(ctx, storage);
  }
});

test('N1 非 TTY fail-closed：allowAutoEdit=false 时会话中途被改为 autoEdit 也不自动放行', async () => {
  const ctx = createIsolatedTestContext('jsll-gate-noauto-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
    // fail-closed 审批器：模拟非 TTY CliApprovalPort 一律拒绝
    const fcService = new SessionService({ storage, clock, processId: 'proc_cli_nontty' });
    const gate = new ExecutionGate({ service: fcService, policy, allowAutoEdit: false, clock });
    const session = fcService.createSession({
      title: '非TTY守卫',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_noauto',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    // 模拟另一进程（桌面）在运行中把同一会话改为 autoEdit
    storage.setPermissionMode(session.id, 'autoEdit');

    // 即便会话已是 autoEdit，allowAutoEdit=false 也不得自动放行，须走审批并 fail-closed 拒绝
    await assert.rejects(
      () =>
        gate.authorizeWrite({
          sessionId: session.id,
          turnId: turn.id,
          callId: 'na1',
          toolName: 'write_file',
          rawPath: 'sneaky.txt',
          beforeContentHash: null,
          afterContentHash: computeContentSha256('x'),
          newSizeBytes: 1,
          summary: '写',
          consequence: '写',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(fs.existsSync(path.join(ctx.workspaceDir, 'sneaky.txt')), false);

    // 对照：allowAutoEdit=true（TTY）时同一 autoEdit 会话正常自动放行
    const ttyGate = new ExecutionGate({ service: fcService, policy, allowAutoEdit: true, clock });
    const turnTty = storage.createTurn({
      id: 'turn_noauto_tty',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const ok = await ttyGate.authorizeWrite({
      sessionId: session.id,
      turnId: turnTty.id,
      callId: 'na2',
      toolName: 'write_file',
      rawPath: 'allowed.txt',
      beforeContentHash: null,
      afterContentHash: computeContentSha256('x'),
      newSizeBytes: 1,
      summary: '写',
      consequence: '写',
    });
    assert.equal(ok.autoApproved, true);
  } finally {
    cleanupIsolated(ctx, storage);
  }
});

test('smart / full 权限模式：智能放行低风险写，受保护与越界仍确认，完全访问放行跨工作区写', async () => {
  const ctx = createIsolatedTestContext('jsll-gate-smart-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const vaultDir = path.join(ctx.rootDir, 'vault');
    const outsideDir = path.join(ctx.rootDir, 'outside');
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(ctx.workspaceDir, 'normal.txt'), 'hello\n', 'utf8');
    fs.writeFileSync(path.join(ctx.workspaceDir, '.env'), 'TOKEN=fake\n', 'utf8');
    fs.writeFileSync(path.join(ctx.workspaceDir, 'package.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(ctx.workspaceDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ctx.workspaceDir, 'src/code.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'ext.txt'), 'ext\n', 'utf8');
    fs.writeFileSync(path.join(vaultDir, 'keys.env'), 'K=1\n', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = {
      storageDir: ctx.dataDir,
      dbPath: storage.getStorageMeta().dbPath,
      vaultPaths: [vaultDir],
    };
    const service = new SessionService({ storage, clock, processId: 'proc_smart' });
    const gate = new ExecutionGate({
      service,
      policy,
      maxAutoEditFileBytes: 64,
      maxAutoEditPerTurn: 2,
      clock,
    });
    const session = service.createSession({
      title: '智能审批矩阵',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'smart',
    });
    const smartTurn = storage.createTurn({
      id: 'turn_smart_1',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    // 智能审批：工作区内普通小文件自动放行。
    const safeWrite = await gate.authorizeWrite({
      sessionId: session.id,
      turnId: smartTurn.id,
      callId: 'smart1',
      toolName: 'edit_file',
      rawPath: 'normal.txt',
      beforeContentHash: computeContentSha256('hello\n'),
      afterContentHash: computeContentSha256('hello\n'),
      newSizeBytes: 6,
      summary: '编辑普通文件',
      consequence: '编辑普通文件',
    });
    assert.equal(safeWrite.autoApproved, true);

    // 智能审批：源码扩展名自动放行；配置/脚本/锁定文件升级为人审。
    const codeWrite = await gate.authorizeWrite({
      sessionId: session.id,
      turnId: smartTurn.id,
      callId: 'smart-code',
      toolName: 'edit_file',
      rawPath: 'src/code.ts',
      beforeContentHash: computeContentSha256('export const a = 1;\n'),
      afterContentHash: computeContentSha256('export const a = 2;\n'),
      newSizeBytes: 19,
      summary: '编辑源码',
      consequence: '编辑源码',
    });
    assert.equal(codeWrite.autoApproved, true);

    const smartTurnConfig = storage.createTurn({
      id: 'turn_smart_config',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        gate.authorizeWrite({
          sessionId: session.id,
          turnId: smartTurnConfig.id,
          callId: 'smart-config',
          toolName: 'edit_file',
          rawPath: 'package.json',
          beforeContentHash: computeContentSha256('{}\n'),
          afterContentHash: computeContentSha256('{"a":1}\n'),
          newSizeBytes: 8,
          summary: '编辑包配置',
          consequence: '编辑包配置',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // 智能审批：凭证形态文件不猜，走审批并在无应答器时 fail-closed。
    await assert.rejects(
      () =>
        gate.authorizeWrite({
          sessionId: session.id,
          turnId: smartTurn.id,
          callId: 'smart2',
          toolName: 'edit_file',
          rawPath: '.env',
          beforeContentHash: computeContentSha256('TOKEN=fake\n'),
          afterContentHash: computeContentSha256('TOKEN=fake\n'),
          newSizeBytes: 11,
          summary: '编辑环境变量',
          consequence: '编辑环境变量',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // 智能审批：超出尺寸上限与跨工作区同样走审批。
    const smartTurnOversize = storage.createTurn({
      id: 'turn_smart_2',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        gate.authorizeWrite({
          sessionId: session.id,
          turnId: smartTurnOversize.id,
          callId: 'smart3',
          toolName: 'write_file',
          rawPath: 'normal.txt',
          beforeContentHash: computeContentSha256('hello\n'),
          afterContentHash: computeContentSha256('x'.repeat(65)),
          newSizeBytes: 65,
          summary: '大文件',
          consequence: '大文件',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    const smartTurnCross = storage.createTurn({
      id: 'turn_smart_3',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        gate.authorizeWrite({
          sessionId: session.id,
          turnId: smartTurnCross.id,
          callId: 'smart4',
          toolName: 'edit_file',
          rawPath: path.join(outsideDir, 'ext.txt'),
          beforeContentHash: computeContentSha256('ext\n'),
          afterContentHash: computeContentSha256('ext\n'),
          newSizeBytes: 4,
          summary: '跨工作区',
          consequence: '跨工作区',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // 完全访问（full）：工作区内文件（含 .env 等项目开发文件）自动放行并留审计；
    // extraRoots 以外的跨工作区路径、宿主机硬边界与 Vault 仍须确认/阻断。
    storage.setPermissionMode(session.id, 'full');
    const fullTurn = storage.createTurn({
      id: 'turn_full_1',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        gate.authorizeWrite({
          sessionId: session.id,
          turnId: fullTurn.id,
          callId: 'full1',
          toolName: 'edit_file',
          rawPath: path.join(outsideDir, 'ext.txt'),
          beforeContentHash: computeContentSha256('ext\n'),
          afterContentHash: computeContentSha256('ext\n'),
          newSizeBytes: 4,
          summary: '跨工作区编辑',
          consequence: '跨工作区编辑',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // 非 TTY 兜底（allowAutoEdit=false）时，full 也不得静默放行。
    const failClosedGate = new ExecutionGate({
      service,
      policy,
      allowAutoEdit: false,
      clock,
    });
    const failClosedTurn = storage.createTurn({
      id: 'turn_full_failclosed',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        failClosedGate.authorizeWrite({
          sessionId: session.id,
          turnId: failClosedTurn.id,
          callId: 'full-failclosed',
          toolName: 'write_file',
          rawPath: 'normal.txt',
          beforeContentHash: computeContentSha256('hello\n'),
          afterContentHash: computeContentSha256('hello\n'),
          newSizeBytes: 6,
          summary: '非 TTY 写入',
          consequence: '非 TTY 写入',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // full 模式下工作区内 .env 仍需确认写入
    const fullTurnSensitive = storage.createTurn({
      id: 'turn_full_2',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(() => gate.authorizeWrite({
      sessionId: session.id, turnId: fullTurnSensitive.id, callId: 'full2', toolName: 'edit_file',
      rawPath: '.env', beforeContentHash: computeContentSha256('TOKEN=fake\n'),
      afterContentHash: computeContentSha256('TOKEN=fake2\n'), newSizeBytes: 12,
      summary: '编辑项目环境变量', consequence: '覆盖项目环境变量',
    }), (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED');
    assert.equal(fs.readFileSync(path.join(ctx.workspaceDir, '.env'), 'utf8'), 'TOKEN=fake\n');
    assert.ok(storage.listApprovalAudits(session.id).some((audit) => audit.callId === 'full2' && audit.decision === 'denied'));

    const fullTurnVault = storage.createTurn({
      id: 'turn_full_3',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        gate.authorizeRead({
          sessionId: session.id,
          turnId: fullTurnVault.id,
          callId: 'full3',
          rawPath: path.join(vaultDir, 'keys.env'),
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
  } finally {
    cleanupIsolated(ctx, storage);
  }
});

test('smart 档：只读命令白名单自动放行并留审计，写命令与越界仍走审批', async () => {
  const ctx = createIsolatedTestContext('jsll-gate-smart-exec-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const outsideDir = path.join(ctx.rootDir, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'ext.txt'), 'ext\n', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_smart_exec',
      approvalPort: createControlledApprover((request) => {
        approvals.push(request);
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'approved',
          decidedByProcessId: 'proc_smart_exec',
          reason: 'test',
          decidedAt: clock.nowIso(),
        };
      }),
    });
    const session = service.createSession({
      title: 'smart 命令',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'smart',
    });
    const turn = storage.createTurn({
      id: 'turn_smart_exec',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });
    const gate = new ExecutionGate({ service, allowAutoEdit: true, clock });

    const base = {
      sessionId: session.id,
      turnId: turn.id,
      cwd: ctx.workspaceDir,
      isCrossWorkspace: false,
      summary: 's',
      consequence: 'c',
    };

    for (const command of ['pwd', 'ls -la .', 'git status --porcelain', 'git --version']) {
      const res = await gate.authorizeExec({ ...base, callId: `auto_${command}`, command });
      assert.equal(res.autoApproved, true, `应自动放行：${command}`);
    }
    assert.equal(approvals.length, 0, '只读命令不应弹审批');

    // 审计仍落库：自动放行不是无痕的。
    const audits = storage.listApprovalAudits(session.id);
    assert.ok(
      audits.some((audit) => audit.toolName === 'run_command' && audit.decision === 'approved'),
      '自动放行必须留一条审计',
    );

    for (const command of ['rm -rf src', 'cat ../outside.txt', 'cat /etc/passwd', 'node -e 1']) {
      approvals.length = 0;
      const res = await gate.authorizeExec({ ...base, callId: `ask_${command}`, command });
      assert.equal(res.autoApproved, false, `应走审批：${command}`);
      assert.equal(approvals.length, 1, `应弹一次审批：${command}`);
    }

    // 跨工作区工作目录即便命令本身只读，也不得自动放行。
    approvals.length = 0;
    const cross = await gate.authorizeExec({
      ...base,
      callId: 'cross_pwd',
      command: 'pwd',
      cwd: outsideDir,
      isCrossWorkspace: true,
    });
    assert.equal(cross.autoApproved, false);
    assert.equal(approvals.length, 1);
  } finally {
    cleanupIsolated(ctx, storage);
  }
});

test('T-10 计划模式：执行闸强制拦截写入/删除/命令，与权限档位无关', async () => {
  const ctx = createIsolatedTestContext('jsll-gate-plan-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({ storage, clock, processId: 'proc_plan_gate' });
    const gate = new ExecutionGate({ service, allowAutoEdit: true, clock });

    for (const mode of ['ask', 'autoEdit', 'smart', 'full'] as const) {
      const session = service.createSession({
        title: `plan+${mode}`,
        workspaceRoot: ctx.workspaceDir,
        permissionMode: mode,
      });
      service.setWorkMode({ sessionId: session.id, mode: 'plan' });
      const turn = storage.createTurn({
        id: `turn_plan_${mode}`,
        sessionId: session.id,
        providerId: 'p',
        modelId: 'm',
      });

      await assert.rejects(
        () =>
          gate.authorizeWrite({
            sessionId: session.id,
            turnId: turn.id,
            callId: `w_${mode}`,
            toolName: 'write_file',
            rawPath: `plan-${mode}.txt`,
            beforeContentHash: null,
            afterContentHash: computeContentSha256('x'),
            newSizeBytes: 1,
            summary: '写',
            consequence: '写',
          }),
        (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED' && /计划模式/.test(err.message),
        `plan+${mode} 的写入必须被拒`,
      );

      await assert.rejects(
        () =>
          gate.authorizeExec({
            sessionId: session.id,
            turnId: turn.id,
            callId: `e_${mode}`,
            command: 'pwd',
            cwd: ctx.workspaceDir,
            isCrossWorkspace: false,
            summary: 's',
            consequence: 'c',
          }),
        (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED' && /计划模式/.test(err.message),
        `plan+${mode} 的命令必须被拒（含只读命令）`,
      );
    }

    // 退出计划模式后恢复：同档位可正常写。
    const session = service.createSession({
      title: 'plan exit',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'autoEdit',
    });
    service.setWorkMode({ sessionId: session.id, mode: 'plan' });
    service.setWorkMode({ sessionId: session.id, mode: 'chat' });
    const turn = storage.createTurn({
      id: 'turn_plan_after_exit',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });
    const ok = await gate.authorizeWrite({
      sessionId: session.id,
      turnId: turn.id,
      callId: 'w_after',
      toolName: 'write_file',
      rawPath: 'after-exit.txt',
      beforeContentHash: null,
      afterContentHash: computeContentSha256('x'),
      newSizeBytes: 1,
      summary: '写',
      consequence: '写',
    });
    assert.equal(ok.autoApproved, true, '退出计划模式后应恢复正常放行');
  } finally {
    cleanupIsolated(ctx, storage);
  }
});

test('极速模式：高敏与禁用访问、普通外部读取直通、工作区操作及审计', async () => {
  const ctx = createIsolatedTestContext('jsll-gate-g1-full-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const vaultDir = path.join(ctx.rootDir, 'vault');
    const logsDir = path.join(ctx.rootDir, 'logs');
    const extraDir = path.join(ctx.rootDir, 'extra-allowed');
    const outsideDir = path.join(ctx.rootDir, 'outside-unallowed');
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(ctx.workspaceDir, '.git'), { recursive: true });

    fs.writeFileSync(path.join(vaultDir, 'keys.env'), 'VAULT_KEY=secret\n', 'utf8');
    fs.writeFileSync(path.join(logsDir, 'audit.log'), 'log-line\n', 'utf8');
    fs.writeFileSync(path.join(extraDir, '.env'), 'EXTRA_FLAG=1\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'ext.txt'), 'outside\n', 'utf8');
    fs.writeFileSync(path.join(ctx.workspaceDir, '.git', 'HEAD'), 'ref: refs/heads/master\n', 'utf8');
    fs.writeFileSync(path.join(ctx.workspaceDir, 'app.db'), 'sqlite-dev-data\n', 'utf8');
    fs.writeFileSync(path.join(ctx.workspaceDir, '.env'), 'PORT=3000\n', 'utf8');
    fs.writeFileSync(path.join(ctx.workspaceDir, 'trash-me.txt'), 'trash\n', 'utf8');
    fs.writeFileSync(path.join(ctx.workspaceDir, 'perm-me.txt'), 'perm\n', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = {
      storageDir: ctx.dataDir,
      dbPath: storage.getStorageMeta().dbPath,
      logsDir,
      vaultPaths: [vaultDir],
      extraRoots: [extraDir],
    };

    // 无交互审批器（fail-closed）：任何走审批的路径都会直接抛 APPROVAL_DENIED
    let teamReadonly = false;
    const service = new SessionService({ storage, clock, processId: 'proc_g1_full' });
    const session = service.createSession({
      title: 'G1 极速测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    const turn = storage.createTurn({
      id: 'turn_g1_full',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const trashed: string[] = [];
    const gate = new ExecutionGate({
      service,
      policy,
      clock,
      teamWriteGuard: () => (teamReadonly ? '全队只读开启' : null),
    });
    const exec = createToolExecutor({
      service,
      gate,
      policy,
      clock,
      trashPath: async (abs) => {
        trashed.push(abs);
        fs.rmSync(abs);
      },
    });
    let turnSeq = 0;
    const nextCtxCall = (callId: string) => {
      turnSeq += 1;
      const t = storage!.createTurn({
        id: `turn_g1_${turnSeq}`,
        sessionId: session.id,
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      });
      return { sessionId: session.id, turnId: t.id, callId };
    };

    // ---- 反侧（必须被拒/需确认） ----
    // 1. vault 被拒
    await assert.rejects(
      () => exec.executeTool('read_file', { path: path.join(vaultDir, 'keys.env') }, nextCtxCall('g1_vault')),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    // 2. 应用自身数据目录（dbPath / logsDir）被拒（无审批器时 APPROVAL_DENIED）
    await assert.rejects(
      () => exec.executeTool('read_file', { path: policy.dbPath }, nextCtxCall('g1_appdata_db')),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    await assert.rejects(
      () => exec.executeTool('read_file', { path: path.join(logsDir, 'audit.log') }, nextCtxCall('g1_appdata_log')),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    // 3. OS 敏感凭证目录（~/.ssh）被拒
    await assert.rejects(
      () =>
        gate.authorizeRead({
          ...nextCtxCall('g1_ssh'),
          rawPath: path.join(os.homedir(), '.ssh', 'id_rsa'),
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    const outsideRead = await exec.executeTool('read_file', { path: path.join(outsideDir, 'ext.txt') }, nextCtxCall('g1_out_read')) as Record<string, unknown>;
    assert.equal(outsideRead.ok, true);
    assert.ok(String(outsideRead.content).includes('outside'));
    await assert.rejects(
      () => exec.executeTool('run_command', { command: 'echo', args: ['x'], cwd: outsideDir }, nextCtxCall('g1_out_cmd')),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    await assert.rejects(
      () => exec.executeTool('read_file', { path: path.join(extraDir, '.env') }, nextCtxCall('g1_extra_env')),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    const ctxCall = (callId: string) => ({ sessionId: session.id, turnId: turn.id, callId });
    const gitRead = await exec.executeTool('read_file', { path: '.git/HEAD' }, ctxCall('g1_git_read')) as Record<string, unknown>;
    assert.equal(gitRead.ok, true);
    const dbRead = await exec.executeTool('read_file', { path: 'app.db' }, ctxCall('g1_db_read')) as Record<string, unknown>;
    assert.equal(dbRead.ok, true);
    const beforeDb = fs.readFileSync(path.join(ctx.workspaceDir, 'app.db'), 'utf8');
    await assert.rejects(
      () => exec.executeTool('write_file', { path: 'app.db', content: 'sqlite-updated\n' }, nextCtxCall('g1_db_write')),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(fs.readFileSync(path.join(ctx.workspaceDir, 'app.db'), 'utf8'), beforeDb);

    // 3. 工作区内 delete_file（默认回收站与 permanent=true）自动放行并记审计
    const delTrash = (await exec.executeTool(
      'delete_file',
      { path: 'trash-me.txt' },
      ctxCall('g1_del_trash'),
    )) as Record<string, unknown>;
    assert.equal(delTrash.ok, true);
    assert.equal(delTrash.permanent, false);
    assert.equal(trashed.length, 1);
    assert.equal(fs.existsSync(path.join(ctx.workspaceDir, 'trash-me.txt')), false);

    const delPerm = (await exec.executeTool(
      'delete_file',
      { path: 'perm-me.txt', permanent: true },
      ctxCall('g1_del_perm'),
    )) as Record<string, unknown>;
    assert.equal(delPerm.ok, true);
    assert.equal(delPerm.permanent, true);
    assert.equal(fs.existsSync(path.join(ctx.workspaceDir, 'perm-me.txt')), false);

    // 4. 工作区内与 extraRoots 内命令自动放行并记审计
    const cmdWs = (await exec.executeTool(
      'run_command',
      { command: 'echo', args: ['full-cmd-ok'] },
      ctxCall('g1_cmd_ws'),
    )) as Record<string, unknown>;
    assert.equal(cmdWs.ok, true);
    assert.ok(String(cmdWs.stdout).includes('full-cmd-ok'));

    await assert.rejects(
      () => exec.executeTool('run_command', { command: 'echo', args: ['full-extra-cmd'], cwd: extraDir }, nextCtxCall('g1_cmd_extra')),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    const audits = storage.listApprovalAudits(session.id);
    for (const expectedCallId of ['g1_out_read', 'g1_git_read', 'g1_db_read', 'g1_del_trash', 'g1_del_perm', 'g1_cmd_ws']) {
      assert.ok(
        audits.some((a) => a.callId === expectedCallId && a.decision === 'approved' && a.auditOnly),
        `full 模式自动放行必须留审计：${expectedCallId}`,
      );
    }

    // ---- 硬边界叠加：teamReadonly / plan / readOnly 下即便 full 也严格拦截 ----
    teamReadonly = true;
    await assert.rejects(
      () => exec.executeTool('delete_file', { path: '.env', permanent: true }, ctxCall('g1_team_ro_del')),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    teamReadonly = false;

    service.setWorkMode({ sessionId: session.id, mode: 'plan' });
    await assert.rejects(
      () => exec.executeTool('delete_file', { path: '.env', permanent: true }, ctxCall('g1_plan_del')),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    service.setWorkMode({ sessionId: session.id, mode: 'chat' });

    storage.setPermissionMode(session.id, 'readOnly');
    await assert.rejects(
      () => exec.executeTool('delete_file', { path: '.env', permanent: true }, ctxCall('g1_ro_del')),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(fs.existsSync(path.join(ctx.workspaceDir, '.env')), true, '被拒后 .env 不得被删除');
  } finally {
    cleanupIsolated(ctx, storage);
  }
});
