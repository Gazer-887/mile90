import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { anchorGrantRoot, classifyPathTier, disposeWin32HandleWorker, ExecutionGate, isProhibitedGrantRoot } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { AppSettingsStore } from '../../src/host/app-settings-schema.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(disposeWin32HandleWorker);

function fixture() {
  const ctx = createIsolatedTestContext('jsll-permission-v2-');
  const external = path.join(ctx.rootDir, 'external');
  const nested = path.join(external, 'nested');
  const vault = path.join(external, 'vault');
  const dead = path.join(external, 'private');
  for (const dir of [nested, vault, dead]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(external, 'package.json'), '{}');
  const publicFile = path.join(nested, 'note.txt');
  const sensitiveFile = path.join(vault, 'keys.txt');
  const blockedFile = path.join(dead, 'keys.txt');
  const content = 'ordinary test content';
  for (const file of [publicFile, sensitiveFile, blockedFile]) fs.writeFileSync(file, content);
  const policy = { storageDir: ctx.dataDir, deniedPaths: [dead], vaultPaths: [vault, dead] };
  return { ...ctx, external, nested, vault, dead, publicFile, sensitiveFile, blockedFile, content, policy };
}

const denied = (error: unknown) => isCoreError(error) && error.code === 'APPROVAL_DENIED';

test('路径分层：四级优先、开发文件内外分离、最近项目根及链接真实目标', () => {
  const f = fixture();
  try {
    const classify = (target: string) => classifyPathTier(target, f.workspaceDir, f.policy);
    assert.equal(classify(f.blockedFile).tier, 'L0');
    assert.equal(classify(f.sensitiveFile).tier, 'L1');
    assert.equal(classify(path.join(f.workspaceDir, 'private.key')).tier, 'L1');
    for (const name of ['.env-private', 'test.db', 'test.sqlite3-journal']) {
      assert.equal(classify(path.join(f.workspaceDir, name)).tier, 'L3');
      assert.equal(classify(path.join(f.external, name)).tier, 'L1');
    }
    assert.equal(classify(f.publicFile).tier, 'L2');
    assert.deepEqual(anchorGrantRoot(f.publicFile, f.workspaceDir, f.policy), {
      root: fs.realpathSync.native(f.external), tier: 'L2', allowPermanentGrant: true,
    });
    const alias = path.join(f.workspaceDir, 'linked');
    fs.symlinkSync(f.dead, alias, 'junction');
    assert.equal(classify(path.join(alias, 'missing.txt')).tier, 'L0');
    assert.equal(classify(path.join(f.workspaceDir, 'missing.txt')).tier, 'L3');
    if (process.platform === 'win32') {
      assert.equal(classify(f.blockedFile.toUpperCase().replaceAll('\\', '/')).tier, 'L0');
    }
    for (const root of [os.homedir(), path.parse(f.rootDir).root, f.vault, f.dead]) {
      assert.equal(isProhibitedGrantRoot(root, f.policy).prohibited, true, root);
    }
    assert.equal(isProhibitedGrantRoot(f.external, f.policy).prohibited, false);
  } finally {
    f.cleanup();
  }
});

test('真实文件工具：外部读直通脱敏留痕，ro 写入弹审批，rw 放行普通目标且不穿透高敏子树', async () => {
  const f = fixture();
  const storage = new SqliteStorage({ dataDir: f.dataDir, workspaceRoots: [f.workspaceDir], requireTestMarker: true });
  try {
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({ storage, processId: 'perm-test', approvalPort: {
      async requestApproval(request) {
        approvals.push(request);
        return { approvalId: request.id, sessionId: request.sessionId, actionDigest: request.action.actionDigest,
          decision: 'denied', decidedByProcessId: 'perm-test', decidedAt: new Date().toISOString(), reason: '测试拒绝' };
      },
    } });
    const parent = service.createSession({ workspaceRoot: f.workspaceDir, permissionMode: 'full' });
    const child = service.createSession({ workspaceRoot: f.workspaceDir, permissionMode: 'full', kind: 'member', parentSessionId: parent.id });
    const gate = new ExecutionGate({ service, policy: { ...f.policy, extraRoots: [f.external] },
      resolveParentSessionId: (id) => storage.getSession(id)?.parentSessionId ?? null });
    const tools = createToolExecutor({ service, gate });
    let seq = 0;
    const call = (sessionId: string, tool: string, args: Record<string, unknown>) => {
      const callId = `test-${++seq}`;
      const turn = storage.createTurn({ id: `turn-${seq}`, sessionId, providerId: 'p', modelId: 'm' });
      return tools.executeTool(tool, args, { sessionId, turnId: turn.id, callId });
    };
    const read = (sessionId: string, target: string) => call(sessionId, 'read_file', { path: target });
    const write = (sessionId: string, target: string) => call(sessionId, 'write_file', { path: target, content: 'updated' });
    const unlisted = path.join(f.rootDir, 'another.txt');
    const sample = ['example', 'synthetic', '0123456789'].join('_');
    fs.writeFileSync(unlisted, `API_KEY=${sample}
ordinary`);
    const data = JSON.stringify(await read(parent.id, unlisted));
    assert.match(data, /ordinary/);
    assert.ok(!data.includes(sample));
    assert.equal(approvals.length, 0);
    assert.ok(storage.listApprovalAudits(parent.id).some((entry) => entry.callId === 'test-1' && entry.auditOnly));

    await assert.rejects(write(parent.id, f.publicFile), denied);
    assert.equal(fs.readFileSync(f.publicFile, 'utf8'), f.content);
    assert.equal(approvals.at(-1)?.pathTier, 'L2');
    assert.equal(approvals.at(-1)?.grantAccess, 'rw');
    assert.equal(approvals.at(-1)?.allowPermanentGrant, true);
    const grant = gate.grantSessionPath({ sessionId: parent.id, targetPath: f.publicFile, access: 'rw' });
    assert.ok(grant.grant, grant.rejected ?? '缺少授权');
    assert.equal(gate.listSessionGrants(child.id)[0]?.inheritedFrom, parent.id);
    assert.equal((await write(child.id, f.publicFile) as { ok: boolean }).ok, true);
    assert.equal(fs.readFileSync(f.publicFile, 'utf8'), 'updated');
    assert.equal(approvals.length, 1);

    await assert.rejects(read(child.id, f.sensitiveFile), denied);
    assert.equal(approvals.at(-1)?.pathTier, 'L1');
    assert.equal(approvals.at(-1)?.allowPermanentGrant, false);
    await assert.rejects(read(child.id, f.blockedFile), denied);
    assert.equal(approvals.length, 2);
    const tree = JSON.stringify(await call(child.id, 'list_dir', { path: f.external }));
    assert.match(tree, /note\.txt/);
    assert.doesNotMatch(tree, /keys\.txt|vault|private/);

    assert.equal(gate.grantSessionPath({ sessionId: parent.id, targetPath: f.sensitiveFile, access: 'ro' }).grant, null);
    const sensitiveGrant = gate.grantSessionPath({ sessionId: parent.id, targetPath: f.sensitiveFile, access: 'ro', allowSensitiveTarget: true });
    assert.equal(sensitiveGrant.grant?.singleTarget, true);
    assert.match(JSON.stringify(await read(parent.id, f.sensitiveFile)), /ordinary test content/);
    await assert.rejects(read(child.id, f.sensitiveFile), denied);
    assert.equal(gate.revokeSessionGrant(parent.id, grant.grant.root), true);
    assert.deepEqual(gate.listSessionGrants(child.id), []);
    assert.deepEqual(new ExecutionGate({ service, policy: f.policy }).listSessionGrants(parent.id), []);
    await assert.rejects(write(child.id, f.publicFile), denied);
    assert.equal(fs.readFileSync(f.publicFile, 'utf8'), 'updated');
  } finally {
    storage.close();
    f.cleanup();
  }
});

test('旧设置迁移为只读并从 settings.json 回读，越界条目数量拒绝保存', () => {
  const f = fixture();
  try {
    const store = new AppSettingsStore(path.join(f.dataDir, 'settings.json'));
    store.update({ extraRoots: [f.external] });
    assert.deepEqual(store.load().permanentExternalRoots, [{ path: f.external, access: 'ro' }]);
    store.update({ permanentExternalRoots: [{ path: f.external, access: 'rw' }], strictExternalReadApproval: true });
    assert.deepEqual(store.load().permanentExternalRoots, [{ path: f.external, access: 'rw' }]);
    assert.equal(store.load().strictExternalReadApproval, true);
    assert.throws(() => store.update({ deniedPaths: Array.from({ length: 65 }, (_, i) => path.join(f.rootDir, String(i))) }));
    assert.deepEqual(store.load().deniedPaths, []);
  } finally {
    f.cleanup();
  }
});
