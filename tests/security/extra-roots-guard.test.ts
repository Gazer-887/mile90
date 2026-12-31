import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import {
  ExecutionGate,
  disposeWin32HandleWorker,
  evaluatePath,
  isExtraRootAllowlisted,
} from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

/**
 * M4 设置页「可访问目录范围」的安全边界（复核 #127 → #135 产品口径）。
 *
 * 产品意图：用户显式放行的目录应能按规则直接访问，否则控件假生效。
 * 所以命中白名单后 `isCrossWorkspace = false`（不再升级跨区审批）。但两条红线不退让：
 * 1. **受保护判定绝对优先**：白名单目录里嵌套的 vault / `.env` 仍然受保护——
 *    「放行一个目录」不等于「放行它里面的一切」。
 * 2. **会话权限档照走**：`ask` 档写仍要问（白名单是「允许碰」，不是「免审批」）。
 *
 * 为什么这里不把 `ok` 改成 false：受保护路径的最终拒绝在 gate 层，那里有专属文案
 * （「已按安全策略全量阻断读取」）。在 path-guard 提前拦会把提示改成含糊的 `protected_path`，
 * 我在第一版真这么写过，`execution-gate.test.ts` 的两条既有用例立刻红——那是回归信号。
 */
test('extraRoots：命中即免跨区升级，但受保护绝对优先、白名单内嵌 vault 仍受保护', () => {
  const ctx = createIsolatedTestContext('jsll-extra-roots-');
  try {
    const allowedRoot = path.join(ctx.rootDir, 'allowed');
    const vaultRoot = path.join(ctx.rootDir, 'vault');
    const otherRoot = path.join(ctx.rootDir, 'other');
    fs.mkdirSync(allowedRoot, { recursive: true });
    fs.mkdirSync(vaultRoot, { recursive: true });
    fs.mkdirSync(otherRoot, { recursive: true });

    const allowedFile = path.join(allowedRoot, 'notes.txt');
    fs.writeFileSync(allowedFile, 'notes\n', 'utf8');
    // 白名单目录内部嵌套受保护内容：证明「父目录进白名单」≠「里面的一切都放行」。
    const nestedVault = path.join(allowedRoot, 'nested-vault');
    fs.mkdirSync(nestedVault, { recursive: true });
    const nestedVaultFile = path.join(nestedVault, 'keys.env');
    fs.writeFileSync(nestedVaultFile, 'KEY=1\n', 'utf8');
    const nestedEnv = path.join(allowedRoot, '.env');
    fs.writeFileSync(nestedEnv, 'SECRET=1\n', 'utf8');
    const vaultFile = path.join(vaultRoot, 'vault-keys.env');
    fs.writeFileSync(vaultFile, 'VAULT=1\n', 'utf8');
    const otherFile = path.join(otherRoot, 'out.txt');
    fs.writeFileSync(otherFile, 'out\n', 'utf8');

    const policy = {
      vaultPaths: [vaultRoot, nestedVault],
      extraRoots: [allowedRoot, vaultRoot],
    };

    // 1) 白名单命中：`isCrossWorkspace` **仍是 true**（它只回答「是否越出工作区」这个事实），
    //    免跨区升级由闸层拿「事实 + 白名单」两个正交判据自行决定（复核 #186/#190）。
    const allowed = evaluatePath(allowedFile, ctx.workspaceDir, policy);
    assert.equal(allowed.ok, true, allowed.reason ?? '');
    assert.equal(allowed.isCrossWorkspace, true, 'isCrossWorkspace 是事实字段，不被白名单改写');
    assert.equal(allowed.isProtectedPath, false);
    assert.equal(allowed.protectedReason, null, '受保护理由不掺白名单标记');
    assert.equal(isExtraRootAllowlisted(allowed.canonicalRealPath!, policy), true);

    // 2) 白名单目录里嵌套的 vault：受保护判定绝对优先，理由仍是 Vault 专属。
    const nested = evaluatePath(nestedVaultFile, ctx.workspaceDir, policy);
    assert.equal(nested.isProtectedPath, true, '白名单内嵌 vault 必须仍受保护');
    assert.equal(nested.isVaultPath, true, '必须是 Vault 专属理由，不能降级成含糊的 protected_path');
    assert.match(nested.protectedReason ?? '', /Vault/);

    // 3) 白名单目录里嵌套的 .env：同样受保护。
    const envFile = evaluatePath(nestedEnv, ctx.workspaceDir, policy);
    assert.equal(envFile.isProtectedPath, true, '.env 在白名单目录内也必须受保护');
    assert.match(envFile.protectedReason ?? '', /\.env/);

    // 4) vault 自己也在 extraRoots 里：仍然受保护（白名单不能解锁受保护内容）。
    const vault = evaluatePath(vaultFile, ctx.workspaceDir, policy);
    assert.equal(vault.isProtectedPath, true, '受保护判定必须优先于白名单');
    assert.equal(vault.isVaultPath, true);

    // 5) 不在白名单里的越界路径：行为与改动前一致（仍升级跨区审批）。
    const outside = evaluatePath(otherFile, ctx.workspaceDir, { vaultPaths: [vaultRoot] });
    assert.equal(outside.isCrossWorkspace, true);
    assert.equal(
      isExtraRootAllowlisted(outside.canonicalRealPath!, { vaultPaths: [vaultRoot] }),
      false,
    );

    // 6) 空白/不存在根被忽略：不能把整仓变成「处处可进」。
    assert.equal(
      isExtraRootAllowlisted(outside.canonicalRealPath!, {
        extraRoots: ['', '   ', path.join(ctx.rootDir, 'not-exist-at-all')],
      }),
      false,
    );

    // 7) 工作区内路径不受影响（白名单只扩展外部范围）。
    const insideWorkspace = path.join(ctx.workspaceDir, 'inside.txt');
    fs.writeFileSync(insideWorkspace, 'in\n', 'utf8');
    const inside = evaluatePath(insideWorkspace, ctx.workspaceDir, policy);
    assert.equal(inside.ok, true);
    assert.equal(inside.isCrossWorkspace, false);
  } finally {
    ctx.cleanup();
  }
});

test('extraRoots：ask 档写入仍要问（白名单免的是跨区升级，不是免审批）', async () => {
  const ctx = createIsolatedTestContext('jsll-extra-roots-ask-');
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const approvalCalls: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      processId: 'proc_ask',
      approvalPort: {
        async requestApproval(request) {
          approvalCalls.push(request);
          return {
            approvalId: request.id,
            sessionId: request.sessionId,
            actionDigest: request.action.actionDigest,
            decision: 'denied' as const,
            decidedByProcessId: 'proc_ask',
            reason: '用户按了拒绝',
            decidedAt: new Date().toISOString(),
          };
        },
      },
    });

    const allowedRoot = path.join(ctx.rootDir, 'allowed');
    fs.mkdirSync(allowedRoot, { recursive: true });
    const target = path.join(allowedRoot, 'doc.txt');
    fs.writeFileSync(target, 'original\n', 'utf8');

    const session = service.createSession({
      title: 'ask 会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_ask_1',
      sessionId: session.id,
      providerId: 'p1',
      modelId: 'm1',
    });
    const gate = new ExecutionGate({
      service,
      policy: { extraRoots: [allowedRoot] },
    });

    await assert.rejects(
      async () =>
        gate.authorizeWrite({
          sessionId: session.id,
          turnId: turn.id,
          callId: 'call_ask',
          toolName: 'write_file',
          rawPath: target,
          beforeContentHash: null,
          afterContentHash: null,
          newSizeBytes: 20,
          currentSizeBytes: 9,
          summary: '写白名单目录',
          consequence: '覆盖 doc.txt',
        }),
      (err: unknown) => {
        assert.ok(isCoreError(err));
        assert.equal(err.code, 'APPROVAL_DENIED');
        return true;
      },
    );
    assert.equal(approvalCalls.length, 1);
    assert.equal(approvalCalls[0]?.pathTier, 'L2');
    assert.equal(approvalCalls[0]?.grantAccess, 'rw');
    assert.equal(fs.readFileSync(target, 'utf8'), 'original\n', '被拒后磁盘零变化');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('setPathPolicy：热更 extraRoots 后工作台读/树/写立刻放行；受保护仍拒（#146 缺口）', async () => {
  const ctx = createIsolatedTestContext('jsll-extra-roots-hot-');
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const approvalCalls: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      processId: 'proc_hot',
      approvalPort: {
        async requestApproval(request) {
          approvalCalls.push(request);
          return {
            approvalId: request.id,
            sessionId: request.sessionId,
            actionDigest: request.action.actionDigest,
            decision: 'approved' as const,
            decidedByProcessId: 'proc_hot',
            reason: '用户批准',
            decidedAt: new Date().toISOString(),
          };
        },
      },
    });

    const allowedRoot = path.join(ctx.rootDir, 'allowed');
    const vaultRoot = path.join(ctx.rootDir, 'vault');
    fs.mkdirSync(allowedRoot, { recursive: true });
    fs.mkdirSync(vaultRoot, { recursive: true });
    const target = path.join(allowedRoot, 'note.txt');
    fs.writeFileSync(target, 'note\n', 'utf8');
    const vaultFile = path.join(vaultRoot, 'keys.env');
    fs.writeFileSync(vaultFile, 'K=1\n', 'utf8');

    const session = service.createSession({
      title: '热更会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    // 构造期 policy 不含 extraRoots：这是 #146 的现场（用户在设置里后来才加的）。
    const gate = new ExecutionGate({ service, policy: { vaultPaths: [vaultRoot] } });

    // 热更前：工作台读被跨区拦下（证明缺口真实存在）。
    assert.throws(
      () => gate.authorizeWorkbenchRead({ sessionId: session.id, rawPath: target }),
      (err: unknown) => {
        assert.ok(isCoreError(err));
        assert.match(err.message, /跨工作区/);
        return true;
      },
    );

    // 热更：把用户刚保存的白名单推给 gate（宿主 updateSettings 一行）。
    gate.setPathPolicy({ vaultPaths: [vaultRoot], extraRoots: [allowedRoot] });
    assert.deepEqual(gate.getPathPolicy()?.extraRoots, [allowedRoot], '策略必须真的换掉');

    // 热更后：读、树都该放行（这是 #147/#190 要求的）。
    const read = gate.authorizeWorkbenchRead({ sessionId: session.id, rawPath: target });
    // 事实字段不变（仍越界），放行是因为闸层拿到了白名单——两个判据正交。
    assert.equal(read.evaluation.isCrossWorkspace, true, '事实字段不因白名单改写');
    assert.equal(
      isExtraRootAllowlisted(read.evaluation.canonicalRealPath!, gate.getPathPolicy()),
      true,
      '放行的依据是白名单命中（不是把越界改写成不越界）',
    );

    const tree = gate.authorizeWorkbenchTree({ sessionId: session.id, rawRootPath: allowedRoot });
    assert.equal(tree.evaluation.isCrossWorkspace, true);
    assert.equal(
      isExtraRootAllowlisted(tree.evaluation.canonicalRealPath!, gate.getPathPolicy()),
      true,
    );

    // 写入在裁决 A（#164）下不再放行——见下方专项用例。
    assert.equal(gate.getPathPolicy()?.extraRoots?.length, 1);

    // 受保护仍拒：白名单不能解锁 vault（即使它也被列进 extraRoots）。
    gate.setPathPolicy({ vaultPaths: [vaultRoot], extraRoots: [allowedRoot, vaultRoot] });
    const vaultEval = evaluatePath(vaultFile, ctx.workspaceDir, gate.getPathPolicy());
    assert.equal(vaultEval.isProtectedPath, true, '热更白名单后 vault 仍受保护');
    assert.equal(vaultEval.isVaultPath, true);

    // 回到「无策略」也可热更（显式 undefined）。
    assert.equal(gate.setPathPolicy(undefined), undefined);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('旧额外目录只读：极速写入和删除均等待用户授权', async () => {
  const ctx = createIsolatedTestContext('jsll-extra-roots-write-');
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({ storage, processId: 'proc_write', approvalPort: {
      async requestApproval(request) {
        approvals.push(request);
        return { approvalId: request.id, actionDigest: request.action.actionDigest,
          sessionId: request.sessionId, decision: 'denied', decidedByProcessId: 'proc_write',
          reason: null, decidedAt: new Date().toISOString() };
      },
    } });
    const allowedRoot = path.join(ctx.rootDir, 'allowed');
    fs.mkdirSync(allowedRoot, { recursive: true });
    const target = path.join(allowedRoot, 'doc.txt');
    fs.writeFileSync(target, 'original\n', 'utf8');

    const session = service.createSession({
      title: '写白名单',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    const turn = storage.createTurn({
      id: 'turn_write_1',
      sessionId: session.id,
      providerId: 'p1',
      modelId: 'm1',
    });
    const gate = new ExecutionGate({ service, policy: { extraRoots: [allowedRoot] } });

    await assert.rejects(
      async () =>
        gate.authorizeWrite({
          sessionId: session.id,
          turnId: turn.id,
          callId: 'call_w',
          toolName: 'write_file',
          rawPath: target,
          beforeContentHash: null,
          afterContentHash: null,
          newSizeBytes: 20,
          currentSizeBytes: 9,
          summary: '写外部目录',
          consequence: '覆盖 doc.txt',
        }),
      (err: unknown) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    // 删除同理。
    await assert.rejects(
      async () =>
        gate.authorizeDelete({
          sessionId: session.id,
          turnId: storage!.createTurn({ id: 'turn_write_delete', sessionId: session.id, providerId: 'p1', modelId: 'm1' }).id,
          callId: 'call_d',
          rawPath: target,
          beforeContentHash: null,
          permanent: false,
          summary: '删外部文件',
          consequence: '移入回收站',
        }),
      (err: unknown) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    assert.deepEqual(approvals.map((request) => [request.callId, request.pathTier, request.grantAccess]),
      [['call_w', 'L2', 'rw'], ['call_d', 'L2', 'rw']]);
    assert.equal(fs.readFileSync(target, 'utf8'), 'original\n');
    assert.ok(fs.existsSync(target), '不允许删除');

    // 工作区内写入不受影响（白名单边界不该误伤本来就能写的地方）。
    const insideTarget = path.join(ctx.workspaceDir, 'inside.txt');
    fs.writeFileSync(insideTarget, 'in\n', 'utf8');
    const inside = await gate.authorizeWrite({
      sessionId: session.id,
      turnId: storage.createTurn({ id: 'turn_write_inside', sessionId: session.id, providerId: 'p1', modelId: 'm1' }).id,
      callId: 'call_inside',
      toolName: 'write_file',
      rawPath: insideTarget,
      beforeContentHash: null,
      afterContentHash: null,
      newSizeBytes: 5,
      currentSizeBytes: 3,
      summary: '写工作区',
      consequence: '覆盖 inside.txt',
    });
    assert.equal(inside.evaluation.isCrossWorkspace, false);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('extraRoots：junction 根解析后正确匹配，链接之外的路径不被顺带放行', () => {
  const ctx = createIsolatedTestContext('jsll-extra-roots-link-');
  try {
    const target = path.join(ctx.rootDir, 'link-target');
    const linkRoot = path.join(ctx.rootDir, 'link-root');
    const outsideDir = path.join(ctx.rootDir, 'still-outside');
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(target, 'a.txt'), 'a\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'b.txt'), 'b\n', 'utf8');
    try {
      fs.symlinkSync(target, linkRoot, 'junction');
    } catch {
      // Windows 无权限建链接时跳过（环境限制，不是功能缺陷）。
      return;
    }

    const inLink = evaluatePath(path.join(target, 'a.txt'), ctx.workspaceDir, {
      extraRoots: [linkRoot],
    });
    assert.equal(inLink.ok, true);
    assert.equal(inLink.isCrossWorkspace, true, '事实字段：仍在工作区外');
    assert.equal(
      isExtraRootAllowlisted(inLink.canonicalRealPath!, { extraRoots: [linkRoot] }),
      true,
      '链接根命中由白名单判据表达',
    );

    const outOfLink = evaluatePath(path.join(outsideDir, 'b.txt'), ctx.workspaceDir, {
      extraRoots: [linkRoot],
    });
    assert.equal(outOfLink.isCrossWorkspace, true, '链接根之外仍是跨工作区');
    assert.equal(
      isExtraRootAllowlisted(outOfLink.canonicalRealPath!, { extraRoots: [linkRoot] }),
      false,
    );
  } finally {
    ctx.cleanup();
  }
});