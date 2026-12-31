import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { IPC_CHANNELS as CHANNEL } from '../../src/host/ipc-channels.js';
import type { ExternalPathCandidate, SessionPathGrant } from '../../src/shared/contracts.js';
import { createIpcTestHarness, waitFor } from './ipc-test-harness.js';

function linkDirectory(target: string, link: string): void {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('目录预检查只列未放行 L2，严格拒绝保护根、链接和伪造授权字段', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const { layout, service } = h.runtime;
    const workspaceRoot = layout.defaultWorkspaceDir;
    const { id: sessionId } = service.createSession({ workspaceRoot, permissionMode: 'full' });
    const outside = path.join(path.dirname(layout.baseDataDir), 'external');
    const root = path.join(outside, 'project');
    const sensitive = path.join(outside, 'private');
    const linkToDead = path.join(outside, 'dead-link');
    const linkToSensitive = path.join(outside, 'private-link');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(sensitive);
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    linkDirectory(layout.storageDir, linkToDead);
    linkDirectory(sensitive, linkToSensitive);
    assert.equal(fs.realpathSync.native(linkToDead), fs.realpathSync.native(layout.storageDir));
    assert.equal(fs.realpathSync.native(linkToSensitive), fs.realpathSync.native(sensitive));
    assert.ok((await h.invoke(CHANNEL.SETTINGS_UPDATE, { sensitivePaths: [sensitive] })).ok);

    const inspect = (paths: string[]) => h.invoke<ExternalPathCandidate[]>(CHANNEL.SESSION_INSPECT_EXTERNAL_PATHS, { sessionId, paths });
    const grant = (targetPath: string) => h.invoke<SessionPathGrant[]>(CHANNEL.SESSION_GRANT_PATH, { sessionId, targetPath, access: 'rw' });
    const candidates = await inspect([root, sensitive, layout.storageDir, linkToDead, linkToSensitive]);
    const canonicalRoot = fs.realpathSync.native(root);
    assert.deepEqual(candidates, { ok: true, data: [{ targetPath: canonicalRoot, root: canonicalRoot, allowReadOnly: false }] });
    const volume = path.parse(root).root;
    assert.deepEqual(await inspect([volume, os.homedir(), workspaceRoot]), { ok: true, data: [] });
    for (const forbidden of [volume, os.homedir(), sensitive, layout.storageDir, linkToSensitive]) {
      assert.equal((await grant(forbidden)).ok, false);
    }
    assert.equal((await h.invoke(CHANNEL.SESSION_GRANT_PATH, {
      sessionId, targetPath: sensitive, access: 'ro', allowSensitiveTarget: true,
    })).ok, false);
    assert.deepEqual(await h.invoke(CHANNEL.SESSION_LIST_GRANTS, { sessionId }), { ok: true, data: [] });

    assert.ok((await h.invoke(CHANNEL.SETTINGS_UPDATE, { strictExternalReadApproval: true })).ok);
    assert.deepEqual(await inspect([root]), { ok: true, data: [{ targetPath: canonicalRoot, root: canonicalRoot, allowReadOnly: true }] });
    const granted = await grant(root);
    assert.ok(granted.ok);
    assert.equal(granted.data[0]?.access, 'rw');
    assert.deepEqual(await inspect([root]), { ok: true, data: [] });
    assert.deepEqual(await h.invoke(CHANNEL.SESSION_CLEAR_GRANTS, { sessionId }), { ok: true, data: [] });
    assert.deepEqual(await inspect([root]), { ok: true, data: [{ targetPath: canonicalRoot, root: canonicalRoot, allowReadOnly: true }] });
  } finally {
    await h.cleanupAsync();
  }
});

test('永久根按合并后的新策略一次性校验，保护设置立即覆盖既有白名单', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const { layout, service } = h.runtime;
    const { id: sessionId } = service.createSession({ workspaceRoot: layout.defaultWorkspaceDir });
    const folder = path.join(path.dirname(layout.baseDataDir), 'outside');
    const link = `${folder}-alias`;
    fs.mkdirSync(folder);
    linkDirectory(folder, link);
    const external = path.join(folder, 'plain.txt');
    fs.writeFileSync(external, 'fixture text');
    const snapshot = () => h.runtime.getSettings();
    const before = snapshot();
    const roots = [{ path: folder, access: 'ro' }];
    for (const patch of [
      { permanentExternalRoots: [{ path: path.parse(folder).root, access: 'ro' }] },
      { permanentExternalRoots: [{ path: os.homedir(), access: 'ro' }] },
      { permanentExternalRoots: [{ path: link, access: 'rw' }] },
      { permanentExternalRoots: roots, sensitivePaths: [folder] },
      { permanentExternalRoots: roots, deniedPaths: [folder] },
      { sensitivePaths: ['relative/path'] },
      { deniedPaths: ['   '] },
      { deniedPaths: [`${folder}:stream`] },
    ]) {
      const result = await h.invoke(CHANNEL.SETTINGS_UPDATE, patch);
      assert.equal(result.ok, false, JSON.stringify(patch));
      assert.deepEqual(snapshot(), before);
    }
    const read = () => h.invoke(CHANNEL.WORKBENCH_READ_FILE, { sessionId, path: external });
    assert.equal((await read()).ok, false);
    assert.ok((await h.invoke(CHANNEL.SETTINGS_UPDATE, { permanentExternalRoots: roots })).ok);
    assert.ok((await read()).ok);
    assert.deepEqual(await h.invoke(CHANNEL.SESSION_INSPECT_EXTERNAL_PATHS, { sessionId, paths: [folder] }), { ok: true, data: [] });
    assert.ok((await h.invoke(CHANNEL.SETTINGS_UPDATE, { deniedPaths: [folder] })).ok);
    assert.deepEqual(snapshot().permanentExternalRoots, roots);
    assert.equal((await read()).ok, false);
    assert.equal(fs.readFileSync(external, 'utf8'), 'fixture text');
    const future = path.join(folder, 'future', 'blocked');
    assert.ok((await h.invoke(CHANNEL.SETTINGS_UPDATE, { deniedPaths: [future] })).ok);
    assert.deepEqual(snapshot().deniedPaths, [future]);
  } finally {
    await h.cleanupAsync();
  }
});

test('原始外部读取审批决定只读范围，改为高敏后须重新审批', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  const controller = new AbortController();
  const reads: Promise<unknown>[] = [];
  try {
    const { layout, service, storage, toolExecutor } = h.runtime;
    const { id: sessionId } = service.createSession({ workspaceRoot: layout.defaultWorkspaceDir, permissionMode: 'ask' });
    const folder = path.join(path.dirname(layout.baseDataDir), 'outside');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'package.json'), '{}');
    const filepath = path.join(folder, 'document.txt');
    fs.writeFileSync(filepath, 'fixture text');
    const requestRead = async (id: string, tier: 'L1' | 'L2' = 'L2') => {
      const turn = storage.createTurn({ sessionId, id, providerId: 'fixture', modelId: 'fixture' });
      const read = toolExecutor.executeTool('read_file', { path: filepath }, {
        sessionId, turnId: turn.id, callId: id, signal: controller.signal,
      });
      reads.push(read.catch(() => undefined));
      await waitFor(() => service.listPendingApprovals(sessionId).length === 1, '真实读取须产生待审批请求');
      const request = service.listPendingApprovals(sessionId)[0]!;
      assert.equal(request.action.actionType, tier === 'L1' ? 'sensitiveRead' : 'crossWorkspace');
      assert.equal(request.pathTier, tier);
      return { request, read };
    };
    const first = await requestRead('first-read');
    const respond = (approvalId: string, grantScope: string, decision = 'approved') =>
      h.invoke(CHANNEL.SESSION_RESPOND_APPROVAL, { sessionId, approvalId, decision, grantScope });
    assert.ok((await respond(first.request.id, 'session')).ok);
    assert.match(JSON.stringify(await first.read), /fixture text/);
    const listed = await h.invoke<SessionPathGrant[]>(CHANNEL.SESSION_LIST_GRANTS, { sessionId });
    assert.ok(listed.ok);
    assert.equal(listed.data[0]?.access, 'ro');
    assert.ok((await h.invoke(CHANNEL.SESSION_CLEAR_GRANTS, { sessionId })).ok);

    const second = await requestRead('second-read');
    assert.ok((await h.invoke(CHANNEL.SETTINGS_UPDATE, { sensitivePaths: [folder] })).ok);
    for (const scope of ['once', 'session', 'permanent']) {
      assert.equal((await respond(second.request.id, scope)).ok, false);
      assert.equal(service.listPendingApprovals(sessionId)[0]?.id, second.request.id);
    }
    assert.deepEqual(h.runtime.getSettings().permanentExternalRoots, []);
    assert.deepEqual(h.runtime.executionGate.listSessionGrants(sessionId), []);
    assert.ok((await respond(second.request.id, 'once', 'denied')).ok);
    await assert.rejects(second.read);

    const protectedRead = await requestRead('sensitive-read', 'L1');
    assert.equal((await respond(protectedRead.request.id, 'permanent')).ok, false);
    assert.deepEqual(h.runtime.getSettings().permanentExternalRoots, []);
    assert.ok((await respond(protectedRead.request.id, 'session')).ok);
    assert.match(JSON.stringify(await protectedRead.read), /fixture text/);
    const [singleTarget] = h.runtime.executionGate.listSessionGrants(sessionId);
    assert.equal(singleTarget?.singleTarget, true);
    assert.equal(singleTarget?.root, fs.realpathSync.native(filepath));

    assert.ok((await h.invoke(CHANNEL.SETTINGS_UPDATE, { sensitivePaths: [] })).ok);
    const permanentRead = await requestRead('permanent-read');
    assert.ok((await respond(permanentRead.request.id, 'permanent')).ok);
    assert.match(JSON.stringify(await permanentRead.read), /fixture text/);
    assert.deepEqual(h.runtime.getSettings().permanentExternalRoots, [{ path: fs.realpathSync.native(folder), access: 'ro' }]);
    assert.equal(fs.readFileSync(filepath, 'utf8'), 'fixture text');
  } finally {
    controller.abort();
    await Promise.all(reads);
    await h.cleanupAsync();
  }
});
