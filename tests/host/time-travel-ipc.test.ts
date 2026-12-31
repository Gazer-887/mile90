import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import type { RewriteSessionMessageResult, TimeTravelPreview, TimeTravelResult } from '../../src/shared/contracts.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

test('时间旅行 IPC 复验预览版本，写回后分叉并保留原记录', async () => {
  const h = createIpcTestHarness();
  try {
    const { runtime } = h;
    const { storage, service } = runtime;
    const workspaceRoot = runtime.layout.defaultWorkspaceDir;
    const session = service.createSession({ workspaceRoot, title: '时间旅行 IPC' });
    const turn = (id: string) => storage.createTurn({ id, sessionId: session.id, providerId: null, modelId: null });
    const anchor = turn('anchor-turn');
    storage.upsertMessage({ id: 'anchor-message', sessionId: session.id, turnId: anchor.id,
      role: 'user', content: '锚点', status: 'completed' });
    storage.updateTurn(anchor.id, { status: 'completed' });
    const edit = turn('edit-turn');
    storage.updateTurn(edit.id, { status: 'completed' });
    const file = path.join(workspaceRoot, 'empty-before.txt');
    fs.writeFileSync(file, '已记录内容');
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    storage.recordFileChange({ id: 'empty-before', sessionId: session.id, turnId: edit.id, callId: 'edit', path: file,
      previousPath: null, operation: 'modify', addedLines: 1, removedLines: 0, patch: null, beforeHash: sha(''),
      afterHash: sha('已记录内容'), isBinary: false, createdAt: new Date().toISOString() });
    const input = { sessionId: session.id, messageId: 'anchor-message' };
    const getPreview = async () => {
      const result = await h.invoke<TimeTravelPreview>(IPC_CHANNELS.SESSION_PREVIEW_TIME_TRAVEL, input);
      assert.ok(result.ok, JSON.stringify(result));
      return result.data;
    };
    const preview = await getPreview();
    assert.deepEqual(preview.entries.map((entry) => [entry.action, entry.status]), [['restore', 'ready']]);
    assert.equal(fs.readFileSync(file, 'utf8'), '已记录内容');
    const branch = { ...input, mode: 'branch_only' };
    const branchPreview = await h.invoke<TimeTravelPreview>(IPC_CHANNELS.SESSION_PREVIEW_TIME_TRAVEL, branch);
    assert.ok(branchPreview.ok);
    const branched = await h.invoke<TimeTravelResult>(IPC_CHANNELS.SESSION_APPLY_TIME_TRAVEL,
      { ...branch, revision: branchPreview.data.revision });
    assert.ok(branched.ok);
    assert.notEqual(branched.data.session.id, session.id);
    assert.equal(branched.data.branched, true);
    assert.deepEqual(branched.data.outcomes, []);
    assert.equal(fs.readFileSync(file, 'utf8'), '已记录内容');
    const apply = (revision: string) => h.invoke<TimeTravelResult>(IPC_CHANNELS.SESSION_APPLY_TIME_TRAVEL, { ...input, revision });
    assert.equal((await apply('无效版本')).ok, false);
    fs.writeFileSync(file, '本地新改动');
    assert.equal((await apply(preview.revision)).ok, false);
    assert.equal(storage.listSessions().length, 2);
    assert.equal(fs.readFileSync(file, 'utf8'), '本地新改动');
    assert.equal((await getPreview()).entries[0]?.status, 'conflict');
    fs.writeFileSync(file, '已记录内容');
    const files = { ...input, mode: 'files_only' };
    const filePreview = await h.invoke<TimeTravelPreview>(IPC_CHANNELS.SESSION_PREVIEW_TIME_TRAVEL, files);
    assert.ok(filePreview.ok);
    const restored = await h.invoke<TimeTravelResult>(IPC_CHANNELS.SESSION_APPLY_TIME_TRAVEL,
      { ...files, revision: filePreview.data.revision });
    assert.ok(restored.ok);
    assert.equal(restored.data.session.id, session.id);
    assert.equal(restored.data.branched, false);
    assert.deepEqual(restored.data.outcomes, [{ path: file, action: 'restore', outcome: 'restored' }]);
    assert.equal(fs.statSync(file).size, 0);
    assert.equal(storage.listSessions().length, 2);
    fs.writeFileSync(file, '已记录内容');
    const applied = await apply((await getPreview()).revision);
    assert.ok(applied.ok, JSON.stringify(applied));
    assert.notEqual(applied.data.session.id, session.id);
    assert.equal(applied.data.branched, true);
    assert.deepEqual(applied.data.outcomes, [{ path: file, action: 'restore', outcome: 'restored' }]);
    assert.equal(fs.statSync(file).size, 0);
    assert.deepEqual(storage.listFileChanges(session.id).map((change) => change.id), ['empty-before']);
    assert.deepEqual(storage.listMessages(applied.data.session.id).map((message) => message.content), ['锚点']);
    const rewritten = await h.invoke<RewriteSessionMessageResult>(IPC_CHANNELS.SESSION_REWRITE_MESSAGE,
      { ...input, text: '新正文' });
    assert.ok(rewritten.ok, JSON.stringify(rewritten));
    assert.equal(rewritten.data.session.draftText, '新正文');
    assert.equal(rewritten.data.archivedSessionId, session.id);
    assert.ok(storage.getSession(session.id)?.archivedAt);
    assert.deepEqual(storage.listMessages(rewritten.data.session.id), []);
  } finally {
    await h.cleanupAsync();
  }
});
