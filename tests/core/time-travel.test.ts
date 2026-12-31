import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import * as pathGuard from '../../src/core/security/path-guard.js';
import { SessionService } from '../../src/core/session-service.js';
import { FileSnapshotStore } from '../../src/core/snapshots.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { TimeTravelEntry } from '../../src/shared/contracts.js';
import { createIsolatedTestContext } from './test-helpers.js';

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function fixture() {
  const ctx = createIsolatedTestContext('jsll-time-travel-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const service = new SessionService({ storage, processId: 'time-travel-test' });
  const snapshots = new FileSnapshotStore({ dataDir: ctx.dataDir });
  const session = service.createSession({ workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' });
  const trashed: string[] = [];
  const ports = { snapshots, trashPath: async (target: string) => { trashed.push(target); fs.rmSync(target); } };
  let stamp = 0;
  const at = () => new Date(Date.UTC(2026, 0, 1, 0, 0, stamp++)).toISOString();
  const turn = (id: string) => storage.createTurn({ id, sessionId: session.id, providerId: null, modelId: null });
  const anchor = (turnId: string, id: string) => {
    storage.upsertMessage({ id, sessionId: session.id, turnId, role: 'user', content: `锚点 ${id}`, status: 'completed' });
    return id;
  };
  const change = (input: {
    id: string; turnId: string; target: string; operation: 'create' | 'modify' | 'delete';
    before: string | null; after: string | null; snapshot?: string | null;
  }) => {
    storage.recordFileChange({
      id: input.id, sessionId: session.id, turnId: input.turnId, callId: input.id, path: input.target,
      previousPath: null, operation: input.operation, addedLines: 0, removedLines: 0, patch: null,
      beforeHash: input.before === null ? null : sha(input.before),
      afterHash: input.after === null ? null : sha(input.after),
      isBinary: false, createdAt: at(),
    });
    if (input.snapshot) {
      const ref = snapshots.save(Buffer.from(input.snapshot), input.id);
      assert.ok(ref);
      storage.recordFileSnapshot({ changeId: input.id, ...ref });
    }
  };
  return {
    ctx, storage, service, session, ports, trashed, turn, anchor, change,
    input: (messageId: string) => ({ sessionId: session.id, messageId }),
    close: () => { storage.close(); ctx.cleanup(); },
  };
}

test('同一文件多轮改动：按最早一条决定删除，磁盘与原会话记录在分叉后保持原样', async () => {
  const f = fixture();
  try {
    const target = path.join(f.ctx.workspaceDir, 'created.txt');
    f.turn('turn-1');
    const anchor = f.anchor('turn-1', 'msg-anchor');
    f.turn('turn-2');
    f.change({ id: 'c1', turnId: 'turn-2', target, operation: 'create', before: null, after: '第一版' });
    f.turn('turn-3');
    f.change({ id: 'c2', turnId: 'turn-3', target, operation: 'modify', before: '第一版', after: '第二版', snapshot: '第一版' });
    fs.writeFileSync(target, '第二版');

    const preview = await f.service.previewTimeTravel(f.input(anchor), f.ports);
    assert.deepEqual(preview.entries, [{ path: target, action: 'trash', status: 'ready' }]);
    assert.equal(fs.readFileSync(target, 'utf8'), '第二版');

    const result = await f.service.applyTimeTravel({ ...f.input(anchor), revision: preview.revision }, f.ports);
    assert.deepEqual(f.trashed, [target]);
    assert.equal(fs.existsSync(target), false);
    assert.notEqual(result.session.id, f.session.id);
    assert.equal(result.session.parentSessionId, f.session.id);
    assert.equal(f.storage.listFileChanges(f.session.id).length, 2);
    assert.deepEqual(f.storage.listMessages(result.session.id).map((m) => m.content), [`锚点 ${anchor}`]);
  } finally {
    f.close();
  }
});

test('最早一条是空文件时写回 0 字节；没有快照或磁盘已变化的条目被跳过且不改盘', async () => {
  const f = fixture();
  try {
    const emptied = path.join(f.ctx.workspaceDir, 'emptied.txt');
    const noSnapshot = path.join(f.ctx.workspaceDir, 'no-snapshot.txt');
    const conflict = path.join(f.ctx.workspaceDir, 'conflict.txt');
    f.turn('turn-1');
    const anchor = f.anchor('turn-1', 'msg-anchor');
    f.turn('turn-2');
    f.change({ id: 'e1', turnId: 'turn-2', target: emptied, operation: 'modify', before: '', after: '填充' });
    f.change({ id: 'n1', turnId: 'turn-2', target: noSnapshot, operation: 'modify', before: '旧内容', after: '新内容' });
    f.change({ id: 'k1', turnId: 'turn-2', target: conflict, operation: 'modify', before: '旧内容', after: '记录内容', snapshot: '旧内容' });
    fs.writeFileSync(emptied, '填充');
    fs.writeFileSync(noSnapshot, '新内容');
    fs.writeFileSync(conflict, '本地未归档改动');
    assert.equal(sha(''), EMPTY_SHA);

    const preview = await f.service.previewTimeTravel(f.input(anchor), f.ports);
    const byPath = new Map(preview.entries.map((entry) => [entry.path, entry])) as Map<string, TimeTravelEntry>;
    assert.deepEqual(
      [byPath.get(emptied)?.action, byPath.get(emptied)?.status], ['restore', 'ready']);
    assert.deepEqual(
      [byPath.get(noSnapshot)?.action, byPath.get(noSnapshot)?.status], ['restore', 'missingSnapshot']);
    assert.deepEqual(
      [byPath.get(conflict)?.action, byPath.get(conflict)?.status], ['restore', 'conflict']);

    const applied = await f.service.applyTimeTravel({ ...f.input(anchor), revision: preview.revision }, f.ports);
    assert.equal(applied.session.parentSessionId, f.session.id);
    assert.equal(fs.statSync(emptied).size, 0);
    assert.equal(fs.readFileSync(noSnapshot, 'utf8'), '新内容');
    assert.equal(fs.readFileSync(conflict, 'utf8'), '本地未归档改动');
    assert.equal(f.storage.listSessions().length, 2);
  } finally {
    f.close();
  }
});

test('预览后磁盘被改动必须拒绝旧版本；Worktree 会话一律不执行', async () => {
  const f = fixture();
  try {
    const target = path.join(f.ctx.workspaceDir, 'guarded.txt');
    f.turn('turn-1');
    const anchor = f.anchor('turn-1', 'msg-anchor');
    f.turn('turn-2');
    f.change({ id: 'g1', turnId: 'turn-2', target, operation: 'modify', before: '原文', after: '记录内容', snapshot: '原文' });
    fs.writeFileSync(target, '记录内容');
    const preview = await f.service.previewTimeTravel(f.input(anchor), f.ports);
    fs.writeFileSync(target, '预览后改动');
    await assert.rejects(
      f.service.applyTimeTravel({ ...f.input(anchor), revision: preview.revision }, f.ports),
      /重新预览/,
    );
    assert.equal(fs.readFileSync(target, 'utf8'), '预览后改动');
    assert.equal(f.storage.listSessions().length, 1);

    f.storage.setAppState(`session:worktree:${f.session.id}`, { path: f.ctx.workspaceDir });
    const blocked = await f.service.previewTimeTravel(f.input(anchor), f.ports);
    assert.deepEqual(blocked.entries.map((entry) => entry.status), ['blocked']);
    const end = f.anchor('turn-2', 'msg-end');
    const empty = await f.service.previewTimeTravel(f.input(end), f.ports);
    assert.deepEqual(empty.entries, []);
    assert.match(empty.blockedReason ?? '', /独立副本/);
    await assert.rejects(f.service.applyTimeTravel({ ...f.input(end), revision: empty.revision }, f.ports), /独立副本/);
    assert.equal(f.storage.listSessions().length, 1);
    await assert.rejects(
      f.service.applyTimeTravel({ ...f.input(anchor), revision: blocked.revision }, f.ports),
      /不能回退/,
    );
    assert.equal(fs.readFileSync(target, 'utf8'), '预览后改动');
  } finally {
    f.close();
  }
});



test('预览后同一变更换成另一份自洽的原件，旧确认不能恢复不同内容', async () => {
  const f = fixture();
  try {
    const target = path.join(f.ctx.workspaceDir, 'changed.txt');
    f.turn('first');
    const anchor = f.anchor('first', 'anchor');
    f.turn('next');
    f.change({ id: 'c', turnId: 'next', target, operation: 'modify', before: 'old', after: 'now', snapshot: 'old' });
    fs.writeFileSync(target, 'now');
    const preview = await f.service.previewTimeTravel(f.input(anchor), f.ports);
    assert.equal(preview.entries[0]?.status, 'ready');
    const original = f.storage.listFileChanges(f.session.id)[0]!;
    const list = f.storage.listFileChanges.bind(f.storage);
    f.storage.listFileChanges = () => [{ ...original, beforeHash: sha('different') }];
    const ref = f.ports.snapshots.save(Buffer.from('different'), 'other')!;
    f.storage.recordFileSnapshot({ ...ref, changeId: original.id });
    const updated = await f.service.previewTimeTravel(f.input(anchor), f.ports);
    assert.equal(updated.entries[0]?.status, 'ready');
    assert.notEqual(updated.revision, preview.revision);
    await assert.rejects(f.service.applyTimeTravel({ ...f.input(anchor), revision: preview.revision }, f.ports));
    assert.equal(fs.readFileSync(target, 'utf8'), 'now');
    assert.equal(f.storage.listSessions().length, 1);
    f.storage.listFileChanges = list;
  } finally { f.close(); }
});


test('多轮创建→修改→删除、修改→删除→同名重建、连续覆写均回到锚点真实状态', async () => {
  const f = fixture();
  try {
    const createdPath = path.join(f.ctx.workspaceDir, 'lifecycle-created.txt');
    const recreatedPath = path.join(f.ctx.workspaceDir, 'lifecycle-recreated.txt');
    const multiWritePath = path.join(f.ctx.workspaceDir, 'lifecycle-multi.txt');
    f.turn('turn-1');
    const anchor = f.anchor('turn-1', 'anchor-life');
    f.turn('turn-2');
    f.change({ id: 'lc-1', turnId: 'turn-2', target: createdPath, operation: 'create', before: null, after: 'c1' });
    f.change({ id: 'lc-2', turnId: 'turn-2', target: createdPath, operation: 'modify', before: 'c1', after: 'c2', snapshot: 'c1' });
    f.change({ id: 'lc-3', turnId: 'turn-2', target: createdPath, operation: 'delete', before: 'c2', after: null });
    f.change({ id: 'lr-1', turnId: 'turn-2', target: recreatedPath, operation: 'modify', before: 'anchor-re', after: 'r1', snapshot: 'anchor-re' });
    f.change({ id: 'lr-2', turnId: 'turn-2', target: recreatedPath, operation: 'delete', before: 'r1', after: null });
    f.change({ id: 'lr-3', turnId: 'turn-2', target: recreatedPath, operation: 'create', before: null, after: 'rebuilt' });
    f.change({ id: 'lm-1', turnId: 'turn-2', target: multiWritePath, operation: 'modify', before: 'w0', after: 'w1', snapshot: 'w0' });
    f.change({ id: 'lm-2', turnId: 'turn-2', target: multiWritePath, operation: 'modify', before: 'w1', after: 'w2', snapshot: 'w1' });
    fs.rmSync(createdPath, { force: true });
    fs.writeFileSync(recreatedPath, 'rebuilt');
    fs.writeFileSync(multiWritePath, 'w2');

    const preview = await f.service.previewTimeTravel({ sessionId: f.session.id, messageId: anchor }, f.ports);
    const byPath = new Map(preview.entries.map(e => [e.path, e]));
    assert.equal(byPath.get(createdPath)?.status, 'ready');
    assert.equal(byPath.get(recreatedPath)?.status, 'ready');
    assert.equal(byPath.get(multiWritePath)?.status, 'ready');

    await f.service.applyTimeTravel({ sessionId: f.session.id, messageId: anchor, revision: preview.revision }, f.ports);
    assert.equal(fs.existsSync(createdPath), false, '创建后修改再删除的文件在锚点时不存在，回退后应保持不存在');
    assert.equal(fs.readFileSync(recreatedPath, 'utf8'), 'anchor-re', '同名重建后恢复为锚点原文');
    assert.equal(fs.readFileSync(multiWritePath, 'utf8'), 'w0', '连续覆写恢复为最早快照 w0');
    assert.equal(f.storage.listFileChanges(f.session.id).length, 8, '原会话 FileChange 记录不被改写');
  } finally { f.close(); }
});

test('多文件回退第 2 项写入失败：已写回第 1 项未分叉，报错说明部分完成；重放旧预览版本拒绝且不再写盘', async () => {
  const f = fixture();
  try {
    const p1 = path.join(f.ctx.workspaceDir, 'partial-a.txt');
    const p2 = path.join(f.ctx.workspaceDir, 'partial-b.txt');
    f.turn('turn-1');
    const anchor = f.anchor('turn-1', 'anchor-partial');
    f.turn('turn-2');
    f.change({ id: 'pa', turnId: 'turn-2', target: p1, operation: 'modify', before: 'a-old', after: 'a-new', snapshot: 'a-old' });
    f.change({ id: 'pb', turnId: 'turn-2', target: p2, operation: 'modify', before: 'b-old', after: 'b-new', snapshot: 'b-old' });
    fs.writeFileSync(p1, 'a-new');
    fs.writeFileSync(p2, 'b-new');
    const preview = await f.service.previewTimeTravel({ sessionId: f.session.id, messageId: anchor }, f.ports);

    const realWrite = pathGuard.safeWriteFileWithHandle;
    let writes = 0;
    const spy = vi.spyOn(pathGuard, 'safeWriteFileWithHandle').mockImplementation(async (...args) => {
      writes += 1;
      if (writes === 2) throw new Error('simulated second write failure');
      return realWrite(...args);
    });
    let caught: unknown;
    try {
      await f.service.applyTimeTravel({ sessionId: f.session.id, messageId: anchor, revision: preview.revision }, f.ports);
    } catch (error) { caught = error; } finally { spy.mockRestore(); }

    assert.ok(caught instanceof Error);
    assert.equal(writes, 2);
    assert.equal(fs.readFileSync(p1, 'utf8'), 'a-old', '第 1 项已写回磁盘');
    assert.equal(fs.readFileSync(p2, 'utf8'), 'b-new', '第 2 项磁盘未变');
    assert.equal(f.storage.listSessions().length, 1, '部分失败不创建分支会话');
    assert.match(caught.message, /部分完成|部分回退/);
    assert.match(caught.message, /未创建新分支会话|未.*分叉/);
    assert.match(caught.message, /核对|重新预览/);
    assert.equal((caught as { recoverable?: boolean }).recoverable, false);

    // 跨 IPC 信封还原后用户主提示仍保留部分完成说明，不被通用「数据库/磁盘」摘要替换
    const { serializeSafeError } = await import('../../src/host/ipc-schemas.js');
    const { decodeIpcEnvelope } = await import('../../src/shared/bridge-error.js');
    const payload = serializeSafeError(caught);
    let bridged: unknown;
    try { decodeIpcEnvelope({ ok: false, error: payload }); } catch (e) { bridged = e; }
    const b = bridged as { code: string; message: string; recoverable: boolean };
    assert.match(b.message, /部分完成/);
    assert.equal(b.code, 'VALIDATION_ERROR');
    assert.equal('actionHint' in payload, false);
    assert.equal(b.recoverable, false);

    // 用户若重放旧预览版本：磁盘状态已变导致版本号不符，必须拒绝且不再写任何文件
    let replayWrites = 0;
    const spy2 = vi.spyOn(pathGuard, 'safeWriteFileWithHandle').mockImplementation(async (...args) => { replayWrites += 1; return realWrite(...args); });
    try {
      await assert.rejects(f.service.applyTimeTravel({ sessionId: f.session.id, messageId: anchor, revision: preview.revision }, f.ports), /重新预览/);
    } finally { spy2.mockRestore(); }
    assert.equal(replayWrites, 0, '旧预览重放不得再次写盘');
    assert.equal(f.storage.listSessions().length, 1);
  } finally { f.close(); }
});

test('多文件回退第 2 项写后回读不一致：第 2 项不报成功、不建分支，报错说明部分完成并提示核对', async () => {
  const f = fixture();
  try {
    const p1 = path.join(f.ctx.workspaceDir, 'verify-a.txt');
    const p2 = path.join(f.ctx.workspaceDir, 'verify-b.txt');
    f.turn('turn-1');
    const anchor = f.anchor('turn-1', 'anchor-v');
    f.turn('turn-2');
    f.change({ id: 'va', turnId: 'turn-2', target: p1, operation: 'modify', before: 'a0', after: 'a1', snapshot: 'a0' });
    f.change({ id: 'vb', turnId: 'turn-2', target: p2, operation: 'modify', before: 'b0', after: 'b1', snapshot: 'b0' });
    fs.writeFileSync(p1, 'a1');
    fs.writeFileSync(p2, 'b1');
    const preview = await f.service.previewTimeTravel({ sessionId: f.session.id, messageId: anchor }, f.ports);
    const realWrite = pathGuard.safeWriteFileWithHandle;
    let calls = 0;
    const spy = vi.spyOn(pathGuard, 'safeWriteFileWithHandle').mockImplementation(async (...args) => {
      calls += 1;
      const r = await realWrite(...args);
      if (calls === 2) fs.writeFileSync(p2, 'b-external');
      return r;
    });
    let caught: unknown;
    try {
      await f.service.applyTimeTravel({ sessionId: f.session.id, messageId: anchor, revision: preview.revision }, f.ports);
    } catch (error) { caught = error; } finally { spy.mockRestore(); }
    assert.ok(caught instanceof Error);
    assert.equal(fs.readFileSync(p1, 'utf8'), 'a0');
    assert.equal(fs.readFileSync(p2, 'utf8'), 'b-external');
    assert.equal(f.storage.listSessions().length, 1);
    assert.match(caught.message, /部分完成/);
    assert.match(caught.message, /未能核实恢复结果/);
    assert.match(caught.message, /未创建新分支会话/);
  } finally { f.close(); }
});

test('全部文件已回退但 forkSession 失败：如实区分「文件已处理到目标状态、分支收尾失败」并提示勿盲目重跑', async () => {
  const f = fixture();
  try {
    const target = path.join(f.ctx.workspaceDir, 'fork-fail.txt');
    f.turn('turn-1');
    const anchor = f.anchor('turn-1', 'anchor-fork');
    f.turn('turn-2');
    f.change({ id: 'ff', turnId: 'turn-2', target, operation: 'modify', before: 'orig', after: 'now', snapshot: 'orig' });
    fs.writeFileSync(target, 'now');
    const preview = await f.service.previewTimeTravel({ sessionId: f.session.id, messageId: anchor }, f.ports);
    const spy = vi.spyOn(f.storage, 'forkSession').mockImplementationOnce(() => { throw new Error('fork insert failed'); });
    let caught: unknown;
    try {
      await f.service.applyTimeTravel({ sessionId: f.session.id, messageId: anchor, revision: preview.revision }, f.ports);
    } catch (error) { caught = error; } finally { spy.mockRestore(); }
    assert.ok(caught instanceof Error);
    assert.equal(fs.readFileSync(target, 'utf8'), 'orig');
    assert.equal(f.storage.listSessions().length, 1);
    assert.match(caught.message, /已处理到目标状态/);
    assert.match(caught.message, /分支.*收尾失败/);
    assert.match(caught.message, /磁盘文件未回滚|未回滚/);
    assert.match(caught.message, /请勿重复/);
    assert.equal((caught as { recoverable?: boolean }).recoverable, false);
  } finally { f.close(); }
});

test('预览含明示 missingSnapshot 时返回的 entries 如实区分已恢复项与跳过项', async () => {
  const f = fixture();
  try {
    const okPath = path.join(f.ctx.workspaceDir, 'ok-entry.txt');
    const noSnap = path.join(f.ctx.workspaceDir, 'nosnap-entry.txt');
    f.turn('turn-1');
    const anchor = f.anchor('turn-1', 'anchor-honest');
    f.turn('turn-2');
    f.change({ id: 'h1', turnId: 'turn-2', target: okPath, operation: 'modify', before: 'ok0', after: 'ok1', snapshot: 'ok0' });
    f.change({ id: 'h2', turnId: 'turn-2', target: noSnap, operation: 'modify', before: 'n0', after: 'n1' });
    fs.writeFileSync(okPath, 'ok1');
    fs.writeFileSync(noSnap, 'n1');
    const preview = await f.service.previewTimeTravel({ sessionId: f.session.id, messageId: anchor }, f.ports);
    const result = await f.service.applyTimeTravel({ sessionId: f.session.id, messageId: anchor, revision: preview.revision }, f.ports);
    const byPath = new Map(result.entries.map(e => [e.path, e.status]));
    assert.equal(byPath.get(okPath), 'ready');
    assert.equal(byPath.get(noSnap), 'missingSnapshot');
    const outcomesByPath = new Map((result.outcomes ?? []).map(e => [e.path, e.outcome]));
    assert.equal(outcomesByPath.get(okPath), 'restored');
    assert.equal(outcomesByPath.get(noSnap), 'skippedMissingSnapshot');
    assert.equal(result.branched, true);
    assert.equal(fs.readFileSync(okPath, 'utf8'), 'ok0');
    assert.equal(fs.readFileSync(noSnap, 'utf8'), 'n1');
  } finally { f.close(); }
});

test('时间旅行 outcomes 精确区分 restored / trashed / unchanged / 三类跳过，失败 detail 带统计摘要', async () => {
  const f = fixture();
  try {
    const pRestore = path.join(f.ctx.workspaceDir, 'o-restore.txt');
    const pTrash = path.join(f.ctx.workspaceDir, 'o-trash.txt');
    const pUnchanged = path.join(f.ctx.workspaceDir, 'o-unchanged.txt');
    const pConflict = path.join(f.ctx.workspaceDir, 'o-conflict.txt');
    const pMissing = path.join(f.ctx.workspaceDir, 'o-missing.txt');
    const pBlocked = path.join(f.ctx.workspaceDir, 'o-blocked.txt');
    f.turn('t1');
    const anchor = f.anchor('t1', 'anchor-outcomes');
    f.turn('t2');
    f.change({ id: 'o1', turnId: 't2', target: pRestore, operation: 'modify', before: 'r0', after: 'r1', snapshot: 'r0' });
    f.change({ id: 'o2', turnId: 't2', target: pTrash, operation: 'create', before: null, after: 'new-file' });
    f.change({ id: 'o3', turnId: 't2', target: pUnchanged, operation: 'create', before: null, after: 'gone' });
    f.change({ id: 'o4', turnId: 't2', target: pUnchanged, operation: 'delete', before: 'gone', after: null });
    f.change({ id: 'o5', turnId: 't2', target: pConflict, operation: 'modify', before: 'k0', after: 'k1', snapshot: 'k0' });
    f.change({ id: 'o6', turnId: 't2', target: pMissing, operation: 'modify', before: 'm0', after: 'm1' });
    f.change({ id: 'o7', turnId: 't2', target: pBlocked, operation: 'modify', before: 'b0', after: 'b1', snapshot: 'b0' });
    fs.writeFileSync(pRestore, 'r1');
    fs.writeFileSync(pTrash, 'new-file');
    fs.writeFileSync(pConflict, 'user-edit');
    fs.writeFileSync(pMissing, 'm1');
    fs.writeFileSync(pBlocked, 'b1');

    const policy = {
      storageDir: f.ctx.dataDir,
      dbPath: f.storage.getStorageMeta().dbPath,
      deniedPaths: [pBlocked],
    };
    const ports = { ...f.ports, pathPolicy: policy };
    const preview = await f.service.previewTimeTravel({ sessionId: f.session.id, messageId: anchor }, ports);
    const result = await f.service.applyTimeTravel({ sessionId: f.session.id, messageId: anchor, revision: preview.revision }, ports);
    const map = new Map((result.outcomes ?? []).map(item => [item.path, item.outcome]));
    assert.equal(map.get(pRestore), 'restored');
    assert.equal(map.get(pTrash), 'trashed');
    assert.equal(map.get(pUnchanged), 'unchanged');
    assert.equal(map.get(pConflict), 'skippedConflict');
    assert.equal(map.get(pMissing), 'skippedMissingSnapshot');
    assert.equal(map.get(pBlocked), 'skippedBlocked');
    assert.equal(result.branched, true);
    assert.equal(fs.readFileSync(pRestore, 'utf8'), 'r0');
    assert.equal(fs.existsSync(pTrash), false);
    assert.equal(fs.readFileSync(pConflict, 'utf8'), 'user-edit');
    assert.equal(fs.readFileSync(pMissing, 'utf8'), 'm1');
    assert.equal(fs.readFileSync(pBlocked, 'utf8'), 'b1');
  } finally { f.close(); }
});

test('首项回退写入后校验失败即中止：不谎称部分完成，如实警告当前项可能已部分写入且不继续后续项、不建分支', async () => {
  const f = fixture();
  try {
    const p1 = path.join(f.ctx.workspaceDir, 'first-a.txt');
    const p2 = path.join(f.ctx.workspaceDir, 'first-b.txt');
    f.turn('turn-1');
    const anchor = f.anchor('turn-1', 'anchor-first-stop');
    f.turn('turn-2');
    f.change({ id: 'fa', turnId: 'turn-2', target: p1, operation: 'modify', before: 'fa-old', after: 'fa-new', snapshot: 'fa-old' });
    f.change({ id: 'fb', turnId: 'turn-2', target: p2, operation: 'modify', before: 'fb-old', after: 'fb-new', snapshot: 'fb-old' });
    fs.writeFileSync(p1, 'fa-new');
    fs.writeFileSync(p2, 'fb-new');
    const preview = await f.service.previewTimeTravel({ sessionId: f.session.id, messageId: anchor }, f.ports);
    assert.equal(preview.entries.filter(e => e.status === 'ready').length, 2, '前提：两项均为 ready');

    const realWrite = pathGuard.safeWriteFileWithHandle;
    let writes = 0;
    const spy = vi.spyOn(pathGuard, 'safeWriteFileWithHandle').mockImplementation(async (...args) => {
      writes += 1;
      if (writes === 1) return realWrite(args[0], Buffer.from('PARTIAL-TORN'), args[2]);
      return realWrite(...args);
    });
    let caught: unknown;
    try {
      await f.service.applyTimeTravel({ sessionId: f.session.id, messageId: anchor, revision: preview.revision }, f.ports);
    } catch (error) { caught = error; } finally { spy.mockRestore(); }

    assert.ok(caught instanceof Error);
    assert.equal(writes, 1, '首项失败后立即停止，不得继续写第 2 项');
    const texts = [fs.readFileSync(p1, 'utf8'), fs.readFileSync(p2, 'utf8')];
    assert.equal(texts.filter(v => v === 'PARTIAL-TORN').length, 1, '首项确实在磁盘留下不完整内容');
    assert.equal(texts.filter(v => v === 'fa-new' || v === 'fb-new').length, 1, '第 2 项磁盘保持原样未动');
    assert.equal(f.storage.listSessions().length, 1, '首项中止不得创建分支会话');
    assert.match(caught.message, /尚无文件完成回退/);
    assert.doesNotMatch(caught.message, /部分完成/);
    assert.match(caught.message, /可能已部分写入/);
    assert.match(caught.message, /未创建新分支会话/);
    assert.equal((caught as { recoverable?: boolean }).recoverable, false);

    const { serializeSafeError } = await import('../../src/host/ipc-schemas.js');
    const { decodeIpcEnvelope } = await import('../../src/shared/bridge-error.js');
    const payload = serializeSafeError(caught);
    let bridged: unknown;
    try { decodeIpcEnvelope({ ok: false, error: payload }); } catch (e) { bridged = e; }
    const b = bridged as { code: string; message: string; recoverable: boolean };
    assert.match(b.message, /尚无文件完成回退/);
    assert.equal(b.code, 'VALIDATION_ERROR');
    assert.equal(b.recoverable, false);
  } finally { f.close(); }
});

test('时间旅行部分中止与分叉失败的 detail 精确携带 completed/aborted/skipped 统计摘要', async () => {
  const f = fixture();
  try {
    const p1 = path.join(f.ctx.workspaceDir, 'sum-a.txt');
    const p2 = path.join(f.ctx.workspaceDir, 'sum-b.txt');
    const p3 = path.join(f.ctx.workspaceDir, 'sum-skip.txt');
    f.turn('t-sum-1');
    const anchor = f.anchor('t-sum-1', 'anchor-sum');
    f.turn('t-sum-2');
    f.change({ id: 's1', turnId: 't-sum-2', target: p1, operation: 'modify', before: 'sa0', after: 'sa1', snapshot: 'sa0' });
    f.change({ id: 's2', turnId: 't-sum-2', target: p2, operation: 'modify', before: 'sb0', after: 'sb1', snapshot: 'sb0' });
    f.change({ id: 's3', turnId: 't-sum-2', target: p3, operation: 'modify', before: 'sc0', after: 'sc1', snapshot: 'sc0' });
    fs.writeFileSync(p1, 'sa1');
    fs.writeFileSync(p2, 'sb1');
    fs.writeFileSync(p3, 'external-edit');
    const preview = await f.service.previewTimeTravel(f.input(anchor), f.ports);
    assert.equal(preview.entries.filter(e => e.status === 'ready').length, 2, '前提：2 项 ready');
    assert.equal(preview.entries.filter(e => e.status === 'conflict').length, 1, '前提：1 项 conflict 跳过');

    const realWrite = pathGuard.safeWriteFileWithHandle;
    let writes = 0;
    const spy = vi.spyOn(pathGuard, 'safeWriteFileWithHandle').mockImplementation(async (...args) => {
      writes += 1;
      if (writes === 2) throw new Error('sum second write failed');
      return realWrite(...args);
    });
    let caught: unknown;
    try { await f.service.applyTimeTravel({ ...f.input(anchor), revision: preview.revision }, f.ports); } catch (e) { caught = e; } finally { spy.mockRestore(); }
    assert.ok(caught instanceof Error);
    assert.equal(writes, 2, '前提：第 2 项写盘才中止');
    const detail1 = String((caught as { detail?: string }).detail ?? '');
    assert.ok(detail1.includes(`completed=1/2; aborted=${path.basename(p2)}; skipped=1`), `部分中止 detail 含精确统计摘要：${detail1}`);
    assert.ok(caught.message.includes(detail1), '主提示内嵌同一 detail 不重复追加');

    const preview2 = await f.service.previewTimeTravel(f.input(anchor), f.ports);
    assert.equal(preview2.entries.filter(e => e.status === 'ready').length, 1, '前提：第 1 项已回到目标值后二次预览按既有契约判为 conflict，仅剩第 2 项 ready');
    assert.equal(preview2.entries.filter(e => e.status === 'conflict').length, 2, '前提：二次预览共 2 项冲突跳过');
    const forkSpy = vi.spyOn(f.storage, 'forkSession').mockImplementationOnce(() => { throw new Error('fork summary fault'); });
    let forkErr: unknown;
    try { await f.service.applyTimeTravel({ ...f.input(anchor), revision: preview2.revision }, f.ports); } catch (e) { forkErr = e; } finally { forkSpy.mockRestore(); }
    assert.ok(forkErr instanceof Error);
    const detail2 = String((forkErr as { detail?: string }).detail ?? '');
    assert.ok(detail2.includes('completed=1/1; skipped=2'), `分叉失败 detail 含精确完成与跳过计数且无 aborted：${detail2}`);
    assert.ok(!detail2.includes('aborted='), '分叉收尾失败不伪造 aborted 项');
    assert.match(forkErr.message, /已处理到目标状态/);
    assert.equal(fs.readFileSync(p1, 'utf8'), 'sa0');
    assert.equal(fs.readFileSync(p2, 'utf8'), 'sb0');
    assert.equal(fs.readFileSync(p3, 'utf8'), 'external-edit', '冲突跳过项磁盘保持原样');
    assert.equal(f.storage.listSessions().length, 1, '分叉落库失败未产生分叉会话');
  } finally { f.close(); }
});
