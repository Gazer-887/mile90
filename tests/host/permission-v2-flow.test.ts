import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import type { ApprovalRequest, SubmitApprovalInput } from '../../src/shared/contracts.js';
import { createIpcTestHarness, waitFor } from './ipc-test-harness.js';

afterAll(disposeWin32HandleWorker);

test('宿主权限全程：读直通、审批授权、继承与撤销、永久删除回收', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-flow-permission-'));
  const controller = new AbortController();
  const inFlight: Promise<unknown>[] = [];
  try {
    const { service, storage, toolExecutor, executionGate } = h.runtime;
    const workspaceRoot = h.runtime.layout.defaultWorkspaceDir;
    const parent = service.createSession({ workspaceRoot, permissionMode: 'full' });
    const children = (['subagent', 'member'] as const).map((kind) =>
      service.createSession({ workspaceRoot, permissionMode: 'full', kind, parentSessionId: parent.id }));
    const ordinary = path.join(external, 'project.txt');
    const sensitive = path.join(external, '.env.local');
    fs.writeFileSync(path.join(external, 'package.json'), '{}');
    fs.writeFileSync(ordinary, 'original document');
    fs.writeFileSync(sensitive, 'example content');
    let seq = 0;
    const run = (sessionId: string, tool: string, args: Record<string, unknown>) => {
      const id = `perm-flow-${++seq}`;
      const turn = storage.createTurn({ sessionId, id, providerId: 'fixture', modelId: 'fixture' });
      const promise = toolExecutor.executeTool(tool, args, {
        sessionId, turnId: turn.id, callId: id, signal: controller.signal,
      });
      inFlight.push(promise.catch(() => undefined));
      return promise;
    };
    const approval = async (sessionId: string): Promise<ApprovalRequest> => {
      await waitFor(() => service.listPendingApprovals(sessionId).length === 1, '真实工具必须向宿主登记审批');
      const reply = await h.invoke<ApprovalRequest[]>(IPC_CHANNELS.SESSION_PENDING_APPROVALS, { sessionId });
      assert.ok(reply.ok, JSON.stringify(reply));
      assert.equal(reply.data.length, 1);
      return reply.data[0]!;
    };
    const respond = (request: ApprovalRequest, decision: SubmitApprovalInput['decision'], grantScope?: SubmitApprovalInput['grantScope']) =>
      h.invoke(IPC_CHANNELS.SESSION_RESPOND_APPROVAL, {
        sessionId: request.sessionId, approvalId: request.id, decision, ...(grantScope ? { grantScope } : {}),
      });

    const read = await run(parent.id, 'read_file', { path: ordinary });
    assert.match(JSON.stringify(read), /original document/);
    assert.deepEqual(service.listPendingApprovals(parent.id), []);
    assert.ok(storage.listApprovalAudits(parent.id).some((item) => item.callId === 'perm-flow-1' && item.auditOnly));

    const initialWrite = run(parent.id, 'write_file', { path: ordinary, content: 'parent approved' });
    const writeCard = await approval(parent.id);
    assert.equal(writeCard.pathTier, 'L2');
    assert.equal(writeCard.grantAccess, 'rw');
    assert.equal(writeCard.allowPermanentGrant, true);
    assert.equal(fs.readFileSync(ordinary, 'utf8'), 'original document');
    assert.ok((await respond(writeCard, 'approved', 'session')).ok);
    assert.equal((await initialWrite as { ok: boolean }).ok, true);
    assert.equal(fs.readFileSync(ordinary, 'utf8'), 'parent approved');

    const highRead = run(parent.id, 'read_file', { path: sensitive });
    const highCard = await approval(parent.id);
    assert.equal(highCard.pathTier, 'L1');
    assert.equal(highCard.allowPermanentGrant, false);
    assert.equal((await respond(highCard, 'approved', 'permanent')).ok, false);
    assert.equal(service.listPendingApprovals(parent.id)[0]?.id, highCard.id);
    assert.deepEqual(h.runtime.getSettings().permanentExternalRoots, []);
    assert.ok((await respond(highCard, 'approved', 'session')).ok);
    assert.match(JSON.stringify(await highRead), /example content/);
    assert.match(JSON.stringify(await run(parent.id, 'read_file', { path: sensitive })), /example content/);

    for (const child of children) {
      assert.equal((await run(child.id, 'write_file', { path: ordinary, content: child.kind }) as { ok: boolean }).ok, true);
      assert.equal(fs.readFileSync(ordinary, 'utf8'), child.kind);
      const blocked = run(child.id, 'read_file', { path: sensitive });
      const childCard = await approval(child.id);
      assert.equal(childCard.pathTier, 'L1');
      assert.ok((await respond(childCard, 'denied')).ok);
      await assert.rejects(blocked, (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED');
    }

    const guardedChild = children[0]!;
    service.setPermissionMode(guardedChild.id, 'readOnly');
    assert.ok(executionGate.listSessionGrants(guardedChild.id).some((item) => item.access === 'rw'));
    await assert.rejects(run(guardedChild.id, 'write_file', { path: ordinary, content: 'readonly write' }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED');
    assert.equal(fs.readFileSync(ordinary, 'utf8'), 'member');
    assert.deepEqual(service.listPendingApprovals(guardedChild.id), []);
    service.setPermissionMode(guardedChild.id, 'full');

    const grant = executionGate.listSessionGrants(parent.id).find((item) => item.tier === 'L2');
    assert.ok(grant);
    assert.ok((await h.invoke(IPC_CHANNELS.SESSION_REVOKE_GRANT, { sessionId: parent.id, root: grant.root })).ok);
    const deniedWrite = run(parent.id, 'write_file', { path: ordinary, content: 'blocked write' });
    assert.ok((await respond(await approval(parent.id), 'denied')).ok);
    await assert.rejects(deniedWrite, (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED');
    assert.equal(fs.readFileSync(ordinary, 'utf8'), 'member');
    assert.equal(executionGate.listSessionGrants(parent.id).length, 1);
    assert.deepEqual(executionGate.listSessionGrants(children[0]!.id), []);
    const revokedChild = run(children[0]!.id, 'write_file', { path: ordinary, content: 'stale child grant' });
    const revokedChildCard = await approval(children[0]!.id);
    assert.equal(revokedChildCard.pathTier, 'L2');
    assert.ok((await respond(revokedChildCard, 'denied')).ok);
    await assert.rejects(revokedChild, (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED');
    assert.equal(fs.readFileSync(ordinary, 'utf8'), 'member');

    const deleted = await h.invoke(IPC_CHANNELS.SESSION_DELETE, { sessionId: parent.id, permanent: true });
    assert.ok(deleted.ok, JSON.stringify(deleted));
    assert.equal(storage.getSession(parent.id), null);
    assert.deepEqual(executionGate.listSessionGrants(parent.id), []);
    assert.equal(fs.readFileSync(sensitive, 'utf8'), 'example content');
  } finally {
    controller.abort();
    await Promise.all(inFlight);
    await h.cleanupAsync();
    fs.rmSync(external, { recursive: true, force: true });
  }
});
