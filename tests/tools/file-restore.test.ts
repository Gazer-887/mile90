import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto, { createHash } from 'node:crypto';
import path from 'node:path';
import * as guard from '../../src/core/security/path-guard.js';
import { afterAll, test, vi } from 'vitest';
import type { ApprovalPort } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { FileSnapshotStore } from '../../src/core/snapshots.js';
import { createToolExecutor, createWorkbenchFsPort } from '../../src/core/tools/index.js';
import type { ApprovalRequest, FileChange } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function createApprovingPort(seen: ApprovalRequest[], clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      seen.push(req);
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_test',
        reason: 'test-auto-approve',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

test('E-07 回滚：文本文件写入后可恢复原文', async () => {
  const ctx = createIsolatedTestContext('jsll-restore-text-');
  const clock = new MutableClock();
  const approvals: ApprovalRequest[] = [];
  let storage: SqliteStorage | null = null;
  try {
    const target = path.join(ctx.workspaceDir, 'note.txt');
    fs.writeFileSync(target, 'original\n', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_restore',
      approvalPort: createApprovingPort(approvals, clock),
    });
    const session = service.createSession({
      title: '回滚测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_restore',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const snapshots = new FileSnapshotStore({ dataDir: ctx.dataDir, clock });
    const executor = createToolExecutor({
      service,
      policy,
      clock,
      snapshots,
    });

    // 覆盖写入 → 记录快照
    await executor.executeTool(
      'write_file',
      { path: 'note.txt', content: 'changed\n' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_w' },
    );
    assert.equal(fs.readFileSync(target, 'utf8'), 'changed\n');
    const change = storage.listFileChanges(session.id)[0];
    assert.ok(change, '应记录一条改动');
    assert.ok(storage.getFileSnapshot(change.id), '应存下内容快照');

    // 恢复：应回到 original
    const fsPort = createWorkbenchFsPort({
      storage,
      gate: executor.gate,
      policy,
      snapshots,
      onFileChange: (c: FileChange) => service.recordManualFileChange(c),
    });
    const restored = await fsPort.restoreFileChange!({
      sessionId: session.id,
      changeId: change.id,
    });
    assert.equal(fs.readFileSync(target, 'utf8'), 'original\n');
    assert.equal(restored.operation, 'modify');
    // 恢复本身也是一条新改动（可再回滚）
    assert.equal(storage.listFileChanges(session.id).length, 2);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('E-07 回滚：删除的文件可按快照重建（含二进制）', async () => {
  const ctx = createIsolatedTestContext('jsll-restore-delete-');
  const clock = new MutableClock();
  const approvals: ApprovalRequest[] = [];
  let storage: SqliteStorage | null = null;
  try {
    const binPath = path.join(ctx.workspaceDir, 'blob.bin');
    const originalBytes = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x42, 0x00]);
    fs.writeFileSync(binPath, originalBytes);

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_restore_del',
      approvalPort: createApprovingPort(approvals, clock),
    });
    const session = service.createSession({
      title: '删除回滚测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_restore_del',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const snapshots = new FileSnapshotStore({ dataDir: ctx.dataDir, clock });
    const executor = createToolExecutor({
      service,
      policy,
      clock,
      snapshots,
      trashPath: async () => {
        fs.rmSync(binPath);
      },
    });

    await executor.executeTool(
      'delete_file',
      { path: 'blob.bin' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_del' },
    );
    assert.equal(fs.existsSync(binPath), false, '删除后文件应不存在');
    const change = storage.listFileChanges(session.id)[0];
    assert.ok(storage.getFileSnapshot(change.id), '删除也应存快照（含二进制）');

    const fsPort = createWorkbenchFsPort({
      storage,
      gate: executor.gate,
      policy,
      snapshots,
      onFileChange: (c: FileChange) => service.recordManualFileChange(c),
    });
    const restored = await fsPort.restoreFileChange!({
      sessionId: session.id,
      changeId: change.id,
    });
    assert.equal(fs.existsSync(binPath), true, '恢复后文件应重建');
    assert.deepEqual(fs.readFileSync(binPath), originalBytes, '二进制内容应逐字节一致');
    assert.equal(restored.operation, 'create');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('E-07 回滚：没有快照时如实拒绝，不伪造成功', async () => {
  const ctx = createIsolatedTestContext('jsll-restore-missing-');
  const clock = new MutableClock();
  const approvals: ApprovalRequest[] = [];
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_restore_none',
      approvalPort: createApprovingPort(approvals, clock),
    });
    const session = service.createSession({
      title: '无快照',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_none',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    // 不带 snapshots 的 executor：写入不产生快照
    const executor = createToolExecutor({ service, policy, clock });
    fs.writeFileSync(path.join(ctx.workspaceDir, 'x.txt'), 'a\n', 'utf8');
    await executor.executeTool(
      'write_file',
      { path: 'x.txt', content: 'b\n' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_ns' },
    );
    const change = storage.listFileChanges(session.id)[0];

    const fsPort = createWorkbenchFsPort({ storage, gate: executor.gate, policy });
    await assert.rejects(
      () => fsPort.restoreFileChange!({ sessionId: session.id, changeId: change.id }),
      /没有可用的内容快照/,
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

// P1 回归（2026-11-19）：外部修改预检——改完文件后用户又手改，恢复必须拒绝而不是静默覆盖
test('E-07 回滚：改动之后被外部修改的文件，恢复必须拒绝并说明原因', async () => {
  const ctx = createIsolatedTestContext('jsll-restore-external-');
  const clock = new MutableClock();
  const approvals: ApprovalRequest[] = [];
  let storage: SqliteStorage | null = null;
  try {
    const target = path.join(ctx.workspaceDir, 'hand-edited.txt');
    fs.writeFileSync(target, 'original\n', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_restore_ext',
      approvalPort: createApprovingPort(approvals, clock),
    });
    const session = service.createSession({
      title: '外部修改预检',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_ext',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const snapshots = new FileSnapshotStore({ dataDir: ctx.dataDir, clock });
    const executor = createToolExecutor({ service, policy, clock, snapshots });

    // Agent 写入 → 记录改动与快照
    await executor.executeTool(
      'write_file',
      { path: 'hand-edited.txt', content: 'agent-wrote\n' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_w2' },
    );
    const change = storage.listFileChanges(session.id)[0];
    assert.ok(change, '应记录一条改动');

    // 用户随后在编辑器里手改（外部修改）
    fs.writeFileSync(target, 'user-edited-after\n', 'utf8');

    const fsPort = createWorkbenchFsPort({
      storage,
      gate: executor.gate,
      policy,
      snapshots,
      onFileChange: (c: FileChange) => service.recordManualFileChange(c),
    });

    // 恢复必须拒绝：否则会把用户的手改静默覆盖掉
    await assert.rejects(
      () => fsPort.restoreFileChange!({ sessionId: session.id, changeId: change!.id }),
      (err) => (err as { code?: string }).code === 'FILE_CHANGED_EXTERNALLY',
    );
    // 用户手改的内容必须原样保留
    assert.equal(fs.readFileSync(target, 'utf8'), 'user-edited-after\n');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

const mib = 1024 * 1024;

async function withRecovery(run: (fixture: {
  original: (bytes: Buffer) => void;
  execute: (name: string, args?: Record<string, string>) => Promise<unknown>;
  file: string;
  changes: () => FileChange[];
  storage: SqliteStorage;
  snapshots: FileSnapshotStore;
  restore: (changeId: string) => Promise<unknown>;
  travel: (apply: boolean) => Promise<string>;
}) => Promise<void>, onApprove?: (file: string) => void) {
  const ctx = createIsolatedTestContext('jsll-byte-restore-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock });
  try {
    const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
    const approving = createApprovingPort([], clock);
    const service = new SessionService({ storage, clock, processId: 'restore', approvalPort: {
      requestApproval(req, options) {
        onApprove?.(path.join(ctx.workspaceDir, 'note.txt'));
        return approving.requestApproval(req, options);
      },
    } });
    const { id: sessionId } = service.createSession({ workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' });
    const turn = (id: string) => storage.createTurn({ id, sessionId, providerId: 'test', modelId: 'test' });
    turn('first');
    storage.upsertMessage({ sessionId, turnId: 'first', id: 'anchor', role: 'user', content: '原件', status: 'completed' });
    turn('next');
    const file = path.join(ctx.workspaceDir, 'note.txt');
    const snapshots = new FileSnapshotStore({ dataDir: ctx.dataDir, clock });
    const executor = createToolExecutor({ service, policy, clock, snapshots,
      trashPath: async target => { fs.renameSync(target, path.join(ctx.dataDir, 'trash')); } });
    const port = createWorkbenchFsPort({ storage, gate: executor.gate, policy, snapshots });
    await run({
      storage, snapshots, file, original: bytes => fs.writeFileSync(file, bytes),
      changes: () => storage.listFileChanges(sessionId),
      execute: (name, args = {}) => executor.executeTool(name, { path: 'note.txt', ...args },
        { sessionId, turnId: 'next', callId: 'test' }),
      restore: changeId => port.restoreFileChange!({ sessionId, changeId }),
      travel: async apply => {
        const input = { sessionId, messageId: 'anchor' };
        const ports = { snapshots, pathPolicy: policy };
        const preview = await service.previewTimeTravel(input, ports);
        if (apply) await service.applyTimeTravel({ ...input, revision: preview.revision }, ports);
        return preview.entries[0]!.status;
      },
    });
  } finally { storage.close(); ctx.cleanup(); }
}

test.each([0, mib - 1, mib, mib + 1, 2 * mib - 1, 2 * mib])('删除 %i 字节后两种恢复均精确还原', async size => {
  await withRecovery(async h => {
    const bytes = Buffer.alloc(size, 0x61);
    if (size) bytes[size - 1] = 0xfe;
    h.original(bytes);
    await h.execute('delete_file');
    assert.ok(!fs.existsSync(h.file));
    const change = h.changes()[0]!;
    assert.equal(change.beforeHash, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(await h.travel(true), 'ready');
    assert.ok(fs.readFileSync(h.file).equals(bytes));
    fs.unlinkSync(h.file);
    await h.restore(change.id);
    assert.ok(fs.readFileSync(h.file).equals(bytes));
  });
});

test.each([
  ['空文件', Buffer.alloc(0)], ['二进制', Buffer.from([0, 255, 0, 17])],
  ['非 UTF-8', Buffer.from([0xff, 0x88, 0x41])], ['BOM 与换行', Buffer.from('\ufeffa\r\nb\n')],
] as const)('覆写保留原始字节：%s', async (_name, bytes) => {
  await withRecovery(async h => {
    h.original(bytes);
    await h.execute('write_file', { content: 'new' });
    assert.equal(fs.readFileSync(h.file, 'utf8'), 'new');
    const change = h.changes()[0]!;
    assert.equal(await h.travel(true), 'ready');
    assert.ok(fs.readFileSync(h.file).equals(bytes));
    fs.writeFileSync(h.file, 'new');
    await h.restore(change.id);
    assert.ok(fs.readFileSync(h.file).equals(bytes));
  });
});

function expectToolFailure(result: unknown, reason: RegExp) {
  assert.ok(result && typeof result === 'object' && 'ok' in result && 'message' in result);
  assert.equal(result.ok, false);
  assert.match(String(result.message), reason);
}

test('无效 UTF-8 文本不得被局部编辑隐式转码', async () => {
  await withRecovery(async h => {
    const bytes = Buffer.from([0x61, 0xfa, 0x62]);
    h.original(bytes);
    expectToolFailure(await h.execute('edit_file', { oldText: 'a', newText: 'z' }), /UTF-8/);
    assert.ok(fs.readFileSync(h.file).equals(bytes));
    assert.equal(h.changes().length, 0);
  });
});

test('超出完整备份上限的文件不按前缀批准删除', async () => {
  await withRecovery(async h => {
    const bytes = Buffer.alloc(2 * mib + 1, 0x42);
    h.original(bytes);
    expectToolFailure(await h.execute('delete_file'), /2 MiB/);
    assert.ok(fs.readFileSync(h.file).equals(bytes));
    assert.equal(h.changes().length, 0);
  });
});

test.each(['delete_file','write_file','edit_file'])('%s 备份落盘失败时原件不动', async name => {
  await withRecovery(async h => {
    h.original(Buffer.from('abc'));
    h.snapshots.save = () => { throw new Error('disk full'); };
    expectToolFailure(await h.execute(name, name === 'edit_file' ? { oldText: 'a', newText: 'd' }
      : name === 'write_file' ? { content: 'replaced' } : {}), /disk full/);
    assert.equal(fs.readFileSync(h.file, 'utf8'), 'abc');
    assert.equal(h.changes().length, 0);
  });
});

test.each(['legacy', 'wrong-original', 'wrong-length', 'corrupted'] as const)('两种恢复均拒绝不可信快照 %s', async reason => {
  await withRecovery(async h => {
    const bytes = Buffer.alloc(mib, 0x61);
    h.original(bytes);
    await h.execute('delete_file');
    const change = h.changes()[0]!;
    const ref = h.storage.getFileSnapshot(change.id)!;
    assert.equal(await h.travel(false), 'ready');
    if (reason === 'legacy') {
      // 旧版删除可能只记录了相同的 1 MiB 前缀和前缀摘要。
      const oldPath = '2026-12-01/note_0123456789abcdef.bin';
      const oldFile = path.join(path.dirname(h.storage.getStorageMeta().dbPath), 'snapshots', oldPath);
      fs.mkdirSync(path.dirname(oldFile), { recursive: true });
      fs.writeFileSync(oldFile, bytes);
      assert.ok(h.snapshots.read(oldPath)?.equals(bytes));
      h.storage.recordFileSnapshot({ ...ref, changeId: change.id, relPath: oldPath });
    } else if (reason === 'wrong-original') {
      const other = h.snapshots.save(Buffer.alloc(mib, 0x62), 'other')!;
      h.storage.recordFileSnapshot({ ...other, changeId: change.id });
    } else if (reason === 'wrong-length') {
      h.storage.recordFileSnapshot({ ...ref, sizeBytes: mib - 1, changeId: change.id });
    } else {
      h.snapshots.read = () => Buffer.alloc(mib, 0x63);
    }
    assert.equal(await h.travel(false), 'missingSnapshot');
    await assert.rejects(h.restore(change.id), { code: 'VALIDATION_ERROR' });
    assert.equal(fs.existsSync(h.file), false);
    assert.equal(h.changes().length, 1);
  });
});

test.each(['append', 'edit'] as const)('%s 后恢复带 BOM 和混合换行的原件', async mode => {
  await withRecovery(async h => {
    const original = Buffer.from('\ufeffhello\r\nworld\n');
    h.original(original);
    if (mode === 'append') await h.execute('write_file', { mode: 'append', content: 'added' });
    else await h.execute('edit_file', { oldText: 'hello', newText: 'added' });
    assert.ok(fs.readFileSync(h.file, 'utf8').includes('added'));
    await h.restore(h.changes()[0]!.id);
    assert.ok(fs.readFileSync(h.file).equals(original));
  });
});



test('审批时只改动 1 MiB 以后的尾字节也必须拒绝删除', async () => {
  const bytes = Buffer.alloc(mib + 1, 0x41);
  let approvals = 0;
  await withRecovery(async h => {
    h.original(bytes);
    await assert.rejects(h.execute('delete_file'), { code: 'APPROVAL_MISMATCH' });
    assert.equal(approvals, 1);
    assert.ok(fs.readFileSync(h.file).equals(bytes));
    assert.equal(h.changes().length, 0);
  }, file => {
    approvals++;
    bytes[mib] = 0x42;
    fs.writeFileSync(file, bytes);
  });
});

test('备份完成时原件已经变化，不得继续删除', async () => {
  await withRecovery(async h => {
    h.original(Buffer.from('original'));
    const save = h.snapshots.save.bind(h.snapshots);
    h.snapshots.save = (buf, hint) => {
      const ref = save(buf, hint);
      fs.writeFileSync(h.file, 'external');
      return ref;
    };
    await assert.rejects(h.execute('delete_file'), { code: 'APPROVAL_MISMATCH' });
    assert.equal(fs.readFileSync(h.file, 'utf8'), 'external');
    assert.equal(h.changes().length, 0);
  });
});

test.each(['单文件','时间旅行'])('%s 写回后内容变化不报成功', async kind => {
  await withRecovery(async h => {
    h.original(Buffer.from('original'));
    await h.execute('delete_file');
    const change = h.changes()[0]!;
    assert.equal(await h.travel(false), 'ready');
    const write = guard.safeWriteFileWithHandle;
    const spy = vi.spyOn(guard, 'safeWriteFileWithHandle').mockImplementationOnce(async (...args) => {
      const result = await write(...args);
      assert.equal(fs.readFileSync(h.file, 'utf8'), 'original');
      fs.writeFileSync(h.file, 'external');
      return result;
    });
    try {
      await assert.rejects(kind === '单文件' ? h.restore(change.id) : h.travel(true), /核实恢复结果/);
      assert.equal(spy.mock.calls.length, 1);
      assert.equal(fs.readFileSync(h.file, 'utf8'), 'external');
      assert.equal(h.storage.listSessions().length, 1);
    } finally { spy.mockRestore(); }
  });
});


async function createRestoreLab(opts: {
  maxReadBytes?: number;
  onApprove?: (req: ApprovalRequest) => void | Promise<void>;
} = {}) {
  const ctx = createIsolatedTestContext('jsll-restore-lab-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock });
  const approvals: ApprovalRequest[] = [];
  const baseApproval = createApprovingPort([], clock);
  let trashSeq = 0;
  const service = new SessionService({ storage, clock, processId: 'restore-lab', approvalPort: {
    async requestApproval(req, options) {
      approvals.push(req);
      await opts.onApprove?.(req);
      return baseApproval.requestApproval(req, options);
    },
  } });
  const { id: sessionId } = service.createSession({ workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' });
  const anchorTurn = storage.createTurn({ id: 'lab-anchor-turn', sessionId, providerId: 'test', modelId: 'test' });
  storage.upsertMessage({ sessionId, turnId: anchorTurn.id, id: 'lab-anchor', role: 'user', content: '锚点', status: 'completed' });
  const turn = storage.createTurn({ id: 'lab-work-turn', sessionId, providerId: 'test', modelId: 'test' });
  const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
  const snapshots = new FileSnapshotStore({ dataDir: ctx.dataDir, clock });
  const trashPath = async (target: string) => {
    const dir = path.join(ctx.dataDir, 'trash-lab');
    fs.mkdirSync(dir, { recursive: true });
    fs.renameSync(target, path.join(dir, `${++trashSeq}-${path.basename(target)}`));
  };
  const executor = createToolExecutor({
    service, policy, clock, snapshots, trashPath,
    ...(opts.maxReadBytes !== undefined ? { maxReadBytes: opts.maxReadBytes } : {}),
  });
  const portFor = (onFileChange?: ((c: FileChange) => void) | null) => createWorkbenchFsPort({
    storage, gate: executor.gate, policy, snapshots,
    ...(onFileChange === undefined ? { onFileChange: (c: FileChange) => service.recordManualFileChange(c) } : onFileChange === null ? {} : { onFileChange }),
  });
  const defaultPort = portFor(undefined);
  const snapDiskDir = path.join(path.dirname(storage.getStorageMeta().dbPath), 'snapshots');
  return {
    ctx, storage, service, clock, snapshots, executor, policy, sessionId, turnId: turn.id,
    workspace: ctx.workspaceDir, approvals, portFor, snapDiskDir,
    file: (name = 'note.txt') => path.join(ctx.workspaceDir, name),
    exec: (name: string, args: Record<string, unknown> = {}) => executor.executeTool(name, { path: 'note.txt', ...args }, { sessionId, turnId: turn.id, callId: 'lab-' + Math.random().toString(36).slice(2) }),
    restore: (changeId: string, p?: ReturnType<typeof createWorkbenchFsPort>) => (p ?? defaultPort).restoreFileChange!({ sessionId, changeId }),
    changes: () => storage.listFileChanges(sessionId),
    preview: () => service.previewTimeTravel({ sessionId, messageId: 'lab-anchor' }, { snapshots, pathPolicy: policy, trashPath }),
    applyTravel: (revision: string) => service.applyTimeTravel({ sessionId, messageId: 'lab-anchor', revision }, { snapshots, pathPolicy: policy, trashPath }),
    close: async () => { try { storage.close(); } catch { /* closed */ } ctx.cleanup(); },
  };
}

function assertToolOk(r: unknown) {
  assert.ok(r && typeof r === 'object' && 'ok' in r && r.ok === true, 'expected tool ok: ' + JSON.stringify(r));
}

const rkDelCases = (() => {
  const fillRandom = (size: number, seedInit: number) => {
    const b = Buffer.alloc(size);
    let x = seedInit >>> 0;
    for (let i = 0; i < size; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = (x >>> 16) & 0xff; }
    return b;
  };
  const splitMb = fillRandom(mib + 2, 77);
  splitMb[mib - 1] = 0xe4; splitMb[mib] = 0xb8; splitMb[mib + 1] = 0xad;
  const exact2Mb = fillRandom(2 * mib, 88);
  exact2Mb[2 * mib - 2] = 0xe4; exact2Mb[2 * mib - 1] = 0x2b;
  return [
    { label: '0 字节', bytes: Buffer.alloc(0), permanent: false },
    { label: '1 字节 NUL', bytes: Buffer.from([0]), permanent: false },
    { label: '1 MiB-1', bytes: fillRandom(mib - 1, 11), permanent: false },
    { label: '1 MiB 含 BOM 与 CRLF', bytes: Buffer.concat([Buffer.from('\ufeff第一行\r\n第二行\n'), fillRandom(mib - Buffer.byteLength('\ufeff第一行\r\n第二行\n'), 22)]), permanent: false },
    { label: '1 MiB+2 多字节跨截断点', bytes: splitMb, permanent: false },
    { label: '1.5 MiB 非 UTF-8', bytes: (() => { const b = fillRandom(1572864, 33); b[0] = 0xff; b[100] = 0xfe; return b; })(), permanent: false },
    { label: '2 MiB-1', bytes: exact2Mb.subarray(0, 2 * mib - 1), permanent: false },
    { label: '2 MiB 边界', bytes: exact2Mb, permanent: false },
    { label: '永久删除二进制含 NUL', bytes: Buffer.from([0, 0xff, 0, 0x0d, 0x0a, 0xef]), permanent: true },
  ];
})();

test.each(rkDelCases)('删除 $label 后快照完整且跨重开库恢复逐字节一致', async ({ bytes: itemBytes, permanent }) => {
  const h = await createRestoreLab();
  try {
    const target = h.file();
    fs.writeFileSync(target, itemBytes);
    assertToolOk(await h.exec('delete_file', { permanent }));
    assert.equal(fs.existsSync(target), false);
    const ch = h.changes()[0]!;
    assert.equal(ch.beforeHash, createHash('sha256').update(itemBytes).digest('hex'));
    const ref = h.storage.getFileSnapshot(ch.id)!;
    assert.ok(ref);
    assert.equal(ref.sizeBytes, itemBytes.length);
    assert.equal(ref.sha256, ch.beforeHash);
    assert.ok(ref.relPath.endsWith(`.full-${itemBytes.length}.bin`));
    assert.ok(fs.readFileSync(path.join(h.snapDiskDir, ref.relPath)).equals(itemBytes));

    h.storage.close();
    const reopened = new SqliteStorage({ dataDir: h.ctx.dataDir, workspaceRoots: [h.workspace], requireTestMarker: true });
    try {
      const port2 = createWorkbenchFsPort({ storage: reopened, gate: h.executor.gate, policy: h.policy, snapshots: h.snapshots });
      await port2.restoreFileChange!({ sessionId: h.sessionId, changeId: ch.id });
      assert.ok(fs.readFileSync(target).equals(itemBytes), '重启后恢复字节一致');
    } finally { reopened.close(); }
  } finally { await h.close(); }
});

const rkRwCases = (() => {
  const patterns: Array<[string, Buffer]> = [
    ['全零二进制', Buffer.from([0, 0, 0, 0])],
    ['非 UTF-8 字节', Buffer.from([0xff, 0x88, 0x41, 0xfe])],
    ['BOM 与 CRLF/LF', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('alpha\r\nbeta\ngamma\r', 'utf8')])],
    ['空文件', Buffer.alloc(0)],
  ];
  const runs: Array<{ mode: 'overwrite' | 'append' | 'edit'; label: string; bytes: Buffer }> = [];
  for (const [label, bytes] of patterns) runs.push({ mode: 'overwrite', label, bytes }, { mode: 'append', label, bytes });
  runs.push({ mode: 'edit', label: 'BOM 与 CRLF/LF', bytes: patterns[2]![1] });
  const flat: Array<{ mode: string; entryKind: string; label: string; bytes: Buffer }> = [];
  for (const r of runs) {
    flat.push({ mode: r.mode, entryKind: 'workbench', label: r.label, bytes: r.bytes });
    flat.push({ mode: r.mode, entryKind: 'travel', label: r.label, bytes: r.bytes });
  }
  return flat;
})();

test.each(rkRwCases)('覆写/追加/编辑 $mode-$entryKind 在 $label 下恢复原始字节一致', async ({ mode, entryKind, bytes }) => {
  const h = await createRestoreLab();
  try {
    const target = h.file();
    fs.writeFileSync(target, bytes);
    if (mode === 'overwrite') assertToolOk(await h.exec('write_file', { content: '替换内容' }));
    else if (mode === 'append') assertToolOk(await h.exec('write_file', { mode: 'append', content: '追加尾' }));
    else assertToolOk(await h.exec('edit_file', { oldText: 'alpha', newText: 'edited' }));
    if (entryKind === 'workbench') {
      await h.restore(h.changes()[0]!.id);
    } else {
      const pv = await h.preview();
      assert.equal(pv.entries[0]?.status, 'ready');
      await h.applyTravel(pv.revision);
    }
    assert.ok(fs.readFileSync(target).equals(bytes), '恢复字节精确一致');
  } finally { await h.close(); }
});

test('大小上限分层：写/编辑对 1.5 MiB 安全拒写不动原件；删除在自定义更大读上限时仍不超 2 MiB 快照上限', async () => {
  const h1 = await createRestoreLab();
  try {
    const target = h1.file();
    const big = Buffer.alloc(1572864, 0x61);
    fs.writeFileSync(target, big);
    expectToolFailure(await h1.exec('write_file', { content: 'x' }), /上限/);
    expectToolFailure(await h1.exec('write_file', { mode: 'append', content: 'x' }), /上限/);
    expectToolFailure(await h1.exec('edit_file', { oldText: 'a', newText: 'b' }), /上限/);
    assert.ok(fs.readFileSync(target).equals(big));
    assert.equal(h1.changes().length, 0);
  } finally { await h1.close(); }

  const h2 = await createRestoreLab({ maxReadBytes: 4 * mib });
  try {
    const target = h2.file();
    const over2m = Buffer.alloc(2 * mib + 128, 0x55);
    fs.writeFileSync(target, over2m);
    for (const perm of [false, true]) {
      const r = await h2.exec('delete_file', { permanent: perm });
      expectToolFailure(r, /2 MiB/);
      assert.ok(fs.readFileSync(target).equals(over2m));
    }
    assert.equal(h2.approvals.length, 0, '审批前即拦截');
    assert.equal(h2.changes().length, 0);
  } finally { await h2.close(); }
});

test('自定义 maxReadBytes 较小时超限删除提示给出当前实际上限而不误称文件超过 2 MiB', async () => {
  const h = await createRestoreLab({ maxReadBytes: 256 * 1024 });
  try {
    const target = h.file();
    const bytes = Buffer.alloc(mib, 0x43);
    fs.writeFileSync(target, bytes);
    const r = await h.exec('delete_file', { permanent: false });
    assert.equal((r as { ok: boolean }).ok, false);
    const msg = String((r as { message?: string }).message);
    assert.ok(msg.includes('262144'), msg);
    assert.ok(!msg.includes('文件超过 2 MiB'), msg);
    assert.ok(fs.readFileSync(target).equals(bytes));
    assert.equal(h.changes().length, 0);
    assert.equal(h.approvals.length, 0);
  } finally { await h.close(); }
});

test('受保护路径（.env 合成文件）写/编辑/删除在授权审批前不读取内容字节', async () => {
  for (const tool of ['write_file', 'edit_file', 'delete_file'] as const) {
    const order: string[] = [];
    const h = await createRestoreLab({ onApprove: () => { order.push('approve'); } });
    try {
      const target = h.file('.env');
      fs.writeFileSync(target, 'DEMO_SECRET=example\n');
      assert.equal(guard.evaluatePath('.env', h.workspace, h.policy).isProtectedPath, true);
      const realRead = guard.safeReadFileWithHandle;
      const spy = vi.spyOn(guard, 'safeReadFileWithHandle').mockImplementation(async (...a) => {
        order.push('read');
        return realRead(...a);
      });
      try {
        const args = tool === 'write_file' ? { path: '.env', content: 'X=1' } : tool === 'edit_file' ? { path: '.env', oldText: 'example', newText: 'demo' } : { path: '.env' };
        await h.exec(tool, args);
        assert.ok(order.includes('approve') && order.includes('read'), `${tool} 应经过审批与读取: ${order.join(',')}`);
        assert.ok(order.indexOf('approve') < order.indexOf('read'), `${tool} 不得先于审批读取: ${order.join(',')}`);
      } finally { spy.mockRestore(); }
    } finally { await h.close(); }
  }
});

test('审批通过后替换为同长度不同字节内容也必须拒绝删除并保留外部新内容', async () => {
  const replacement = Buffer.from('ZZZZZZZZZZ');
  const h = await createRestoreLab({
    onApprove: () => { fs.writeFileSync(path.join(h.workspace, 'note.txt'), replacement); },
  });
  try {
    const target = h.file();
    fs.writeFileSync(target, Buffer.from('YYYYYYYYYY'));
    await assert.rejects(h.exec('delete_file', {}), { code: 'APPROVAL_MISMATCH' });
    assert.ok(fs.readFileSync(target).equals(replacement));
    assert.equal(h.changes().length, 0);
  } finally { await h.close(); }
});

test('追加已写盘但变更记录落库失败：回执说明磁盘已生效、recoverable=false 且勿重试（跨桥接不被通用摘要覆盖）', async () => {
  const h = await createRestoreLab();
  try {
    const target = h.file();
    fs.writeFileSync(target, 'BASE');
    const spy = vi.spyOn(h.service, 'recordFileChange').mockImplementationOnce(() => { throw new Error('injected record db fault'); });
    let r: unknown;
    try { r = await h.exec('write_file', { mode: 'append', content: '_MORE' }); } finally { spy.mockRestore(); }
    assert.equal(fs.readFileSync(target, 'utf8'), 'BASE_MORE', '前提：追加确实已写盘');
    assert.equal(h.changes().length, 0, 'FileChange 未登记');
    const obj = r as { ok: boolean; recoverable?: boolean; message: string };
    assert.equal(obj.ok, false);
    assert.equal(obj.recoverable, false, '模型侧收到 recoverable=false 抑制自动/盲目重试');
    assert.match(obj.message, /磁盘/);
    assert.match(obj.message, /请勿重试/);

    const { serializeSafeError } = await import('../../src/host/ipc-schemas.js');
    const { decodeIpcEnvelope } = await import('../../src/shared/bridge-error.js');
    const { CoreError } = await import('../../src/core/errors.js');
    const bridgedErr = new CoreError('VALIDATION_ERROR', obj.message, { recoverable: false, detail: 'injected: database is locked / disk full' });
    const payload = serializeSafeError(bridgedErr);
    let decoded: unknown;
    try { decodeIpcEnvelope({ ok: false, error: payload }); } catch (e) { decoded = e; }
    const b = decoded as { code: string; message: string; recoverable: boolean };
    assert.equal(b.message, obj.message, '跨桥接还原后主提示与原始说明逐字一致');
    assert.equal('actionHint' in payload, false, '精确回执不附带可能诱导重试的 actionHint 覆盖字段');
    assert.equal(b.recoverable, false);
  } finally { await h.close(); }
});

test('快照索引登记：瞬时失败做一次幂等补登即成功；持续失败补登最多一次并如实报告已写盘与快照位置', async () => {
  const h1 = await createRestoreLab();
  try {
    const target = h1.file();
    fs.writeFileSync(target, 'ORIG1');
    const spy = vi.spyOn(h1.service, 'recordFileSnapshot')
      .mockImplementationOnce(() => { throw new Error('transient index fault'); })
      .mockImplementation((input) => { h1.storage.recordFileSnapshot(input); });
    try {
      assertToolOk(await h1.exec('write_file', { content: 'NEW1' }));
      assert.equal(spy.mock.calls.length, 2, '恰好一次补登');
      await h1.restore(h1.changes()[0]!.id);
      assert.equal(fs.readFileSync(target, 'utf8'), 'ORIG1');
    } finally { spy.mockRestore(); }
  } finally { await h1.close(); }

  const h2 = await createRestoreLab();
  try {
    const target = h2.file();
    fs.writeFileSync(target, 'ORIG2');
    const realWrite = guard.safeWriteFileWithHandle;
    let writeCalls = 0;
    const writeSpy = vi.spyOn(guard, 'safeWriteFileWithHandle').mockImplementation(async (...a) => { writeCalls += 1; return realWrite(...a); });
    const snapSpy = vi.spyOn(h2.service, 'recordFileSnapshot').mockImplementation(() => { throw new Error('index always fails'); });
    try {
      const r = await h2.exec('write_file', { mode: 'append', content: '_TAIL' });
      assert.equal((r as { ok: boolean; recoverable?: boolean }).ok, false);
      assert.equal((r as { recoverable?: boolean }).recoverable, false);
      assert.equal(snapSpy.mock.calls.length, 2, '补登有界最多一次');
      assert.equal(writeCalls, 1, '工具内部绝不重写用户文件');
      assert.equal(fs.readFileSync(target, 'utf8'), 'ORIG2_TAIL');
      assert.equal(h2.changes().length, 1);
      const msg = (r as { message: string }).message + ' ' + String((r as { detail?: string }).detail ?? '');
      assert.match(msg, /快照索引|应用内恢复/);
      assert.match(msg, /请勿重试/);
      assert.ok(msg.includes('snapshot='), '给出快照相对位置供找回');
      const relMatch = msg.match(/snapshot=([^\s;]+)/)!;
      assert.ok(fs.readFileSync(path.join(h2.snapDiskDir, relMatch[1]!)).equals(Buffer.from('ORIG2')), '给出的快照位置确有原字节备份');
    } finally { writeSpy.mockRestore(); snapSpy.mockRestore(); }
  } finally { await h2.close(); }
});

test('写入执行抛错时：磁盘保持原值则原样报错不制造恐慌；已部分写入则提示核对磁盘并保留可用原字节快照', async () => {
  const hClean = await createRestoreLab();
  try {
    fs.writeFileSync(hClean.file(), 'UNCHANGED');
    const spy = vi.spyOn(guard, 'safeWriteFileWithHandle').mockRejectedValueOnce(new Error('plain lock contention before write'));
    try {
      const r = await hClean.exec('write_file', { content: 'NEW' });
      assert.equal((r as { ok: boolean }).ok, false);
      assert.equal((r as { message: string }).message, 'plain lock contention before write');
      assert.equal(fs.readFileSync(hClean.file(), 'utf8'), 'UNCHANGED');
    } finally { spy.mockRestore(); }
  } finally { await hClean.close(); }

  const h = await createRestoreLab();
  try {
    const target = h.file();
    fs.writeFileSync(target, 'ORIGINAL_SAFE');
    const realWrite = guard.safeWriteFileWithHandle;
    const spy = vi.spyOn(guard, 'safeWriteFileWithHandle').mockImplementationOnce(async (ev, _newContent, opts) => {
      await realWrite(ev, Buffer.from('PARTIAL_WRITE'), opts);
      throw new Error('disk full mid-write');
    });
    let r: unknown;
    try { r = await h.exec('write_file', { content: 'FULL_NEW' }); } finally { spy.mockRestore(); }
    assert.equal(fs.readFileSync(target, 'utf8'), 'PARTIAL_WRITE');
    assert.equal(h.changes().length, 0);
    assert.equal((r as { ok: boolean }).ok, false);
    const msg = (r as { message: string }).message + ' ' + String((r as { detail?: string }).detail ?? '');
    assert.match(msg, /部分写入|未能确认/);
    assert.match(msg, /盲目重试|重试/);
    const m = msg.match(/（([^（）]*\.bin)）/);
    assert.ok(m, '消息中包含备份快照相对路径：' + msg);
    assert.ok(fs.readFileSync(path.join(h.snapDiskDir, m![1]!)).equals(Buffer.from('ORIGINAL_SAFE')), '原字节备份在快照目录完整可读');
  } finally { await h.close(); }
});

test('快照写后回读不一致时清理本次自建快照文件并停止写入，原文件不变且无孤儿快照文件', async () => {
  const h = await createRestoreLab();
  try {
    fs.writeFileSync(h.file(), 'SAFE-ORIG');
    const realRead = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof p === 'string' && p.startsWith(h.snapDiskDir) && p.endsWith('.bin')) return Buffer.from('CORRUPT_READ');
      return Reflect.apply(realRead, fs, [p, ...rest]);
    }) as typeof fs.readFileSync);
    try {
      const r = await h.exec('write_file', { content: 'NEW' });
      assert.equal((r as { ok: boolean }).ok, false);
      assert.equal(fs.readFileSync(h.file(), 'utf8'), 'SAFE-ORIG');
      assert.equal(h.changes().length, 0);
      const leftovers: string[] = [];
      for (const day of fs.existsSync(h.snapDiskDir) ? fs.readdirSync(h.snapDiskDir) : []) {
        for (const f of fs.readdirSync(path.join(h.snapDiskDir, day))) leftovers.push(f);
      }
      assert.deepEqual(leftovers, []);
    } finally { spy.mockRestore(); }
  } finally { await h.close(); }
});

test('工作台手工编辑保存产生快照可逐字节恢复，且写盘前备份失败时拒绝保存不动原件', async () => {
  const h = await createRestoreLab();
  try {
    const target = h.file();
    const orig = Buffer.from('\ufeff手工原字节\r\n第二行\n', 'utf8');
    fs.writeFileSync(target, orig);
    const port = h.portFor(undefined);
    const saved = await port.writeFile({ sessionId: h.sessionId, path: target, content: '手工新内容', expectedBeforeHash: createHash('sha256').update(orig).digest('hex') });
    // 与宿主 IPC（workbench-files.ts）相同的落库步骤
    h.service.recordManualFileChange(saved);
    await h.restore(saved.id);
    assert.ok(fs.readFileSync(target).equals(orig));

    // 备份失败时手工保存停止写盘
    fs.writeFileSync(target, 'BEFORE_FAIL');
    const noSpaceSnap = new FileSnapshotStore({ dataDir: h.ctx.dataDir });
    const brokenPort = createWorkbenchFsPort({
      storage: h.storage, gate: h.executor.gate, policy: h.policy,
      snapshots: { read: noSpaceSnap.read.bind(noSpaceSnap), save: () => { throw new Error('disk full'); } },
      onFileChange: c => h.service.recordManualFileChange(c),
    });
    await assert.rejects(brokenPort.writeFile({ sessionId: h.sessionId, path: target, content: 'MUST_NOT_WRITE', expectedBeforeHash: createHash('sha256').update('BEFORE_FAIL').digest('hex') }));
    assert.equal(fs.readFileSync(target, 'utf8'), 'BEFORE_FAIL');
  } finally { await h.close(); }
});

test('modify 恢复产生的新记录可再次恢复（撤销恢复）；恢复前备份失败则中止恢复不覆盖现状', async () => {
  const h = await createRestoreLab();
  try {
    const target = h.file();
    fs.writeFileSync(target, 'STATE_A');
    assertToolOk(await h.exec('write_file', { content: 'STATE_B' }));
    const r1 = await h.restore(h.changes()[0]!.id);
    assert.equal(fs.readFileSync(target, 'utf8'), 'STATE_A');
    await h.restore(r1.id);
    assert.equal(fs.readFileSync(target, 'utf8'), 'STATE_B', '恢复记录可再恢复回到 STATE_B');

    const beforeFail = fs.readFileSync(target, 'utf8');
    const origSave = h.snapshots.save.bind(h.snapshots);
    let calls = 0;
    h.snapshots.save = () => { calls += 1; throw new Error('snapshot disk full'); };
    try {
      await assert.rejects(h.restore(h.changes()[0]!.id), /未能完整备份/);
    } finally { h.snapshots.save = origSave; }
    assert.ok(calls >= 1);
    assert.equal(fs.readFileSync(target, 'utf8'), beforeFail);
  } finally { await h.close(); }
});

test('恢复已写回磁盘并核对后历史落库回调抛错：明确告知恢复已生效勿重复恢复', async () => {
  const h = await createRestoreLab();
  try {
    const target = h.file();
    fs.writeFileSync(target, 'restored-me');
    assertToolOk(await h.exec('delete_file', {}));
    const ch = h.changes()[0]!;
    const broken = h.portFor(() => { throw new Error('history insert failed'); });
    let caught: unknown;
    try { await h.restore(ch.id, broken); } catch (e) { caught = e; }
    assert.ok(caught instanceof Error);
    assert.equal(fs.readFileSync(target, 'utf8'), 'restored-me');
    assert.match(caught.message, /已恢复并核对一致/);
    assert.match(caught.message, /请勿重复执行恢复/);
    assert.equal((caught as { recoverable?: boolean }).recoverable, false);
  } finally { await h.close(); }
});

test('非法快照路径只判本条目不可信，不影响其他条目预览；工作台拒绝恢复且不写原路径', async () => {
  const h = await createRestoreLab();
  try {
    const good = h.file('good.txt');
    const bad = h.file('bad.txt');
    fs.writeFileSync(good, 'good-orig');
    fs.writeFileSync(bad, 'bad-orig');
    assertToolOk(await h.executor.executeTool('write_file', { path: 'good.txt', content: 'good-new' }, { sessionId: h.sessionId, turnId: h.turnId, callId: 'g1' }));
    assertToolOk(await h.executor.executeTool('write_file', { path: 'bad.txt', content: 'bad-new' }, { sessionId: h.sessionId, turnId: h.turnId, callId: 'b1' }));
    const badCh = h.changes().find(c => c.path === bad)!;
    const ref = h.storage.getFileSnapshot(badCh.id)!;
    h.storage.recordFileSnapshot({ ...ref, relPath: '../../outside.bin', changeId: badCh.id });

    const pv = await h.preview();
    const map = new Map(pv.entries.map(e => [e.path, e.status]));
    assert.equal(map.get(good), 'ready');
    assert.equal(map.get(bad), 'missingSnapshot');
    await assert.rejects(h.restore(badCh.id), /快照完整性无法确认/);
    assert.equal(fs.readFileSync(bad, 'utf8'), 'bad-new');
    assert.equal(fs.existsSync(path.resolve(h.snapDiskDir, '../../outside.bin')), false);
  } finally { await h.close(); }
});

test('快照保留 30 天 prune 对新命名仍生效，过期清理后两种恢复拒绝且不写盘', async () => {
  const h = await createRestoreLab();
  try {
    fs.writeFileSync(h.file(), 'expiring');
    assertToolOk(await h.exec('delete_file', {}));
    const ch = h.changes()[0]!;
    const ref = h.storage.getFileSnapshot(ch.id)!;
    const dayDir = path.join(h.snapDiskDir, ref.relPath.split('/')[0]!);
    const oldMs = h.clock.nowMs() - 40 * 24 * 3600 * 1000;
    fs.utimesSync(dayDir, new Date(oldMs), new Date(oldMs));
    h.clock.advanceMs(1000);
    assert.ok(h.snapshots.pruneExpired() >= 1);
    assert.equal(fs.existsSync(dayDir), false);
    await assert.rejects(h.restore(ch.id), { code: 'VALIDATION_ERROR' });
    assert.equal((await h.preview()).entries[0]?.status, 'missingSnapshot');
    assert.equal(fs.existsSync(h.file()), false);
  } finally { await h.close(); }
});

test('历史快照现行政策边界：旧 modify 非空完整快照与空 modify 可安全恢复；旧删除缺证明拒绝且不覆盖现状', async () => {
  const h = await createRestoreLab();
  try {
    const target = h.file();
    const small = Buffer.from('legacy-17bytes!', 'utf8');
    fs.writeFileSync(target, small);
    assertToolOk(await h.exec('write_file', { content: 'now' }));
    const ch = h.changes()[0]!;
    const ref = h.storage.getFileSnapshot(ch.id)!;
    const legacyRel = '2026-12-01/legacy_a1b2c3d4e5f60708.bin';
    fs.mkdirSync(path.dirname(path.join(h.snapDiskDir, legacyRel)), { recursive: true });
    fs.writeFileSync(path.join(h.snapDiskDir, legacyRel), small);
    h.storage.recordFileSnapshot({ ...ref, relPath: legacyRel, sizeBytes: small.length, sha256: createHash('sha256').update(small).digest('hex'), changeId: ch.id });
    await h.restore(ch.id);
    assert.ok(fs.readFileSync(target).equals(small));

    const emptyTarget = h.file('legacy-empty.txt');
    fs.writeFileSync(emptyTarget, 'nonempty');
    h.storage.recordFileChange({ ...ch, id: 'legacy-empty-mod', path: emptyTarget, operation: 'modify', beforeHash: createHash('sha256').update(Buffer.alloc(0)).digest('hex'), afterHash: createHash('sha256').update('nonempty').digest('hex') });
    await h.restore('legacy-empty-mod');
    assert.equal(fs.statSync(emptyTarget).size, 0);

    const delTarget = h.file('legacy-del.txt');
    fs.writeFileSync(delTarget, 'external-now');
    h.storage.recordFileChange({ ...ch, id: 'legacy-del-rec', path: delTarget, operation: 'delete', beforeHash: createHash('sha256').update(Buffer.from('17')).digest('hex'), afterHash: null });
    await assert.rejects(h.restore('legacy-del-rec'), { code: 'VALIDATION_ERROR' });
    assert.equal(fs.readFileSync(delTarget, 'utf8'), 'external-now');
  } finally { await h.close(); }
});

test('跨会话 changeId 隔离与双窗口并发恢复同一记录：他会话不可恢复、本机最终字节为目标原件', async () => {
  const h = await createRestoreLab();
  try {
    const target = h.file();
    fs.writeFileSync(target, 'iso-orig');
    assertToolOk(await h.exec('delete_file', {}));
    const ch = h.changes()[0]!;
    // 另一工作区会话尝试用别人的 changeId 恢复
    const otherWs = path.join(h.ctx.rootDir, 'other-ws');
    fs.mkdirSync(otherWs, { recursive: true });
    const otherSession = h.service.createSession({ workspaceRoot: otherWs, permissionMode: 'ask' });
    await assert.rejects(h.portFor(undefined).restoreFileChange!({ sessionId: otherSession.id, changeId: ch.id }), { code: 'NOT_FOUND' });
    assert.equal(fs.existsSync(target), false);

    const pA = h.portFor(undefined);
    const pB = h.portFor(undefined);
    const settled = await Promise.allSettled([
      pA.restoreFileChange!({ sessionId: h.sessionId, changeId: ch.id }),
      pB.restoreFileChange!({ sessionId: h.sessionId, changeId: ch.id }),
    ]);
    assert.equal(settled.filter(s => s.status === 'fulfilled').length, 1, '并发恢复恰有一次成功写盘');
    assert.ok(fs.readFileSync(target).equals(Buffer.from('iso-orig')));
  } finally { await h.close(); }
});

test('快照排他创建冲突或无权时绝不删除既有路径；writeSync 中途失败关闭句柄并清理本次自建文件', async () => {
  const h = await createRestoreLab();
  try {
    const existingDir = path.join(h.snapDiskDir, h.clock.nowIso().slice(0, 10));
    fs.mkdirSync(existingDir, { recursive: true });
    const existingFile = path.join(existingDir, 'preexisting.bin');
    fs.writeFileSync(existingFile, 'DO_NOT_DELETE');
    const rmSpy = vi.spyOn(fs, 'rmSync');
    for (const code of ['EEXIST', 'EACCES'] as const) {
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        throw Object.assign(new Error(`mock ${code}`), { code });
      });
      try {
        assert.throws(() => h.snapshots.save(Buffer.from('abc'), 'unit'), { code });
      } finally {
        openSpy.mockRestore();
      }
      assert.equal(rmSpy.mock.calls.length, 0, `${code} 排他打开失败不得调用 rmSync`);
      assert.equal(fs.readFileSync(existingFile, 'utf8'), 'DO_NOT_DELETE');
    }
    rmSpy.mockRestore();

    // 真实同名文件碰撞（通过 fixed UUID 模拟碰撞路径）
    const collidingUuid = '11111111-2222-3333-4444-555555555555';
    const collidingPath = path.join(existingDir, 'dup.txt_1111111122223333.full-3.bin');
    fs.writeFileSync(collidingPath, 'OTHER_OWNER');
    const uuidSpy = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(collidingUuid);
    const rmRealSpy = vi.spyOn(fs, 'rmSync');
    try {
      assert.throws(() => h.snapshots.save(Buffer.from('xyz'), 'dup.txt'), { code: 'EEXIST' });
    } finally {
      uuidSpy.mockRestore();
    }
    assert.equal(rmRealSpy.mock.calls.length, 0);
    assert.equal(fs.readFileSync(collidingPath, 'utf8'), 'OTHER_OWNER');
    rmRealSpy.mockRestore();

    // 句柄打开成功后 writeSync 中途 ENOSPC：关闭句柄且仅清理本次自建文件
    const closeSpy = vi.spyOn(fs, 'closeSync');
    const writeSpy = vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC mid-write'), { code: 'ENOSPC' });
    });
    const beforeFiles = fs.readdirSync(existingDir).sort();
    try {
      assert.throws(() => h.snapshots.save(Buffer.from('payload-data'), 'partial.txt'), { code: 'ENOSPC' });
    } finally {
      writeSpy.mockRestore();
    }
    assert.ok(closeSpy.mock.calls.length >= 1, '中途写失败必须先关闭已打开句柄');
    closeSpy.mockRestore();
    assert.deepEqual(fs.readdirSync(existingDir).sort(), beforeFiles, '本次自建半截快照已被清理且原文件未受影响');
  } finally { await h.close(); }
});

test('新建文件写入失败三态分流：明确未创建原错直返、部分写入与路径复核失败均报状态未明', async () => {
  const h = await createRestoreLab();
  try {
    const target = h.file('brand-new.txt');
    const realWrite = guard.safeWriteFileWithHandle;
    const realEval = guard.evaluatePath;

    // 1. 明确未创建（ev.ok === true && !ev.exists）→ 原样抛出原错误
    const s1 = vi.spyOn(guard, 'safeWriteFileWithHandle').mockImplementationOnce(async () => {
      throw new Error('plain permission error before create');
    });
    let r1: unknown;
    try { r1 = await h.exec('write_file', { path: 'brand-new.txt', content: 'HELLO' }); } finally { s1.mockRestore(); }
    assert.equal((r1 as { ok: boolean }).ok, false);
    assert.equal((r1 as { message: string }).message, 'plain permission error before create');
    assert.equal(fs.existsSync(target), false);

    // 2. 部分写入（ev.ok === true && ev.exists）→ 报状态未明且 recoverable=false
    const s2 = vi.spyOn(guard, 'safeWriteFileWithHandle').mockImplementationOnce(async (ev, _buf, opts) => {
      await realWrite(ev, Buffer.from('PARTIAL-NEW'), opts);
      throw new Error('disk full while creating');
    });
    let r2: unknown;
    try { r2 = await h.exec('write_file', { path: 'brand-new.txt', content: 'HELLO-FULL' }); } finally { s2.mockRestore(); }
    assert.equal((r2 as { ok: boolean }).ok, false);
    assert.equal((r2 as { recoverable?: boolean }).recoverable, false);
    assert.match((r2 as { message: string }).message, /未能确认|部分写入/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'PARTIAL-NEW');
    fs.rmSync(target, { force: true });

    // 3. 路径复核失败（ev.ok === false）→ 无法确认未创建，必须保守报状态未明
    let writeThrew = false;
    let evalHits = 0;
    const s3 = vi.spyOn(guard, 'safeWriteFileWithHandle').mockImplementationOnce(async () => {
      writeThrew = true;
      throw new Error('transient create error');
    });
    const evalSpy = vi.spyOn(guard, 'evaluatePath').mockImplementation((...args) => {
      const res = realEval(...args);
      if (writeThrew && String(args[0]).includes('brand-new.txt')) {
        evalHits += 1;
        return { ...res, ok: false, reason: 'workspace_root_unreachable', exists: false };
      }
      return res;
    });
    let r3: unknown;
    try { r3 = await h.exec('write_file', { path: 'brand-new.txt', content: 'HELLO-UNVERIFIED' }); } finally {
      s3.mockRestore();
      evalSpy.mockRestore();
    }
    assert.ok(writeThrew, '前提：必须真正进入写盘并抛错');
    assert.ok(evalHits >= 1, '前提：必须真正触发写后路径复核失败分支');
    assert.equal((r3 as { ok: boolean }).ok, false);
    assert.equal((r3 as { recoverable?: boolean }).recoverable, false);
    assert.match((r3 as { message: string }).message, /未能确认|部分写入/);
  } finally { await h.close(); }
});

test('工作台手工保存写盘后快照索引瞬时失败补登一次，持续失败时 detail 附带快照路径线索', async () => {
  const h = await createRestoreLab();
  try {
    const target = h.file('manual-idx.txt');
    fs.writeFileSync(target, 'ORIG-M1');
    const origSha = createHash('sha256').update('ORIG-M1').digest('hex');
    const origRecord = h.storage.recordFileSnapshot.bind(h.storage);
    let calls = 0;
    const spyOnce = vi.spyOn(h.storage, 'recordFileSnapshot').mockImplementation((input) => {
      calls += 1;
      if (calls === 1) throw new Error('transient sqlite lock');
      return origRecord(input);
    });
    try {
      const saved = await h.portFor(undefined).writeFile({ sessionId: h.sessionId, path: target, content: 'NEW-M1', expectedBeforeHash: origSha });
      assert.equal(calls, 2, '瞬时失败应补登一次即成功');
      assert.ok(h.storage.getFileSnapshot(saved.id));
    } finally { spyOnce.mockRestore(); }

    const curSha = createHash('sha256').update('NEW-M1').digest('hex');
    let hardCalls = 0;
    const spyHard = vi.spyOn(h.storage, 'recordFileSnapshot').mockImplementation(() => {
      hardCalls += 1;
      throw new Error('persistent index failure');
    });
    let caught: unknown;
    try {
      await h.portFor(undefined).writeFile({ sessionId: h.sessionId, path: target, content: 'NEW-M2', expectedBeforeHash: curSha });
    } catch (error) { caught = error; } finally { spyHard.mockRestore(); }
    assert.equal(hardCalls, 2, '持续失败最多补登一次');
    assert.equal(fs.readFileSync(target, 'utf8'), 'NEW-M2');
    assert.ok(caught instanceof Error);
    assert.equal((caught as { recoverable?: boolean }).recoverable, false);
    assert.match(caught.message, /已在磁盘|已被修改/);
    const detail = String((caught as { detail?: string }).detail ?? '');
    assert.match(detail, /persistent index failure; snapshot=.*\.bin$/);
  } finally { await h.close(); }
});

test('工作台手工保存写盘异常回读核实：未变或审批/CAS拒绝原错直返，部分写入报状态未明且备份完整', async () => {
  const h = await createRestoreLab();
  const target = h.file('manual-io.txt');
  const origSha = (text: string) => createHash('sha256').update(text).digest('hex');
  try {
    fs.writeFileSync(target, 'MANUAL-BASE-1');
    const writeSpy1 = vi.spyOn(guard, 'safeWriteFileWithHandle').mockRejectedValueOnce(new Error('manual io before write'));
    let rawErr: unknown;
    try { await h.portFor(undefined).writeFile({ sessionId: h.sessionId, path: target, content: 'SHOULD-NOT-LAND', expectedBeforeHash: origSha('MANUAL-BASE-1') }); } catch (e) { rawErr = e; } finally { writeSpy1.mockRestore(); }
    assert.ok(rawErr instanceof Error);
    assert.equal(rawErr.message, 'manual io before write', '磁盘未变必须原错直返，不得误报状态未明');
    assert.equal(fs.readFileSync(target, 'utf8'), 'MANUAL-BASE-1');

    const { CoreError } = await import('../../src/core/errors.js');
    for (const code of ['APPROVAL_MISMATCH', 'APPROVAL_DENIED', 'ABORTED'] as const) {
      const injected = new CoreError(code, `stop-${code}`);
      const writeSpy = vi.spyOn(guard, 'safeWriteFileWithHandle').mockRejectedValueOnce(injected);
      let got: unknown;
      try { await h.portFor(undefined).writeFile({ sessionId: h.sessionId, path: target, content: `ATTEMPT-${code}`, expectedBeforeHash: origSha('MANUAL-BASE-1') }); } catch (e) { got = e; } finally { writeSpy.mockRestore(); }
      assert.equal(got, injected, `${code} 必须原码原对象直返`);
      assert.equal(fs.readFileSync(target, 'utf8'), 'MANUAL-BASE-1');
    }

    fs.writeFileSync(target, 'MANUAL-BASE-2');
    const realWrite = guard.safeWriteFileWithHandle;
    let writeCalls = 0;
    const writeSpy2 = vi.spyOn(guard, 'safeWriteFileWithHandle').mockImplementationOnce(async (ev, _buf, opts) => {
      writeCalls += 1;
      await realWrite(ev, Buffer.from('PARTIAL-MANUAL'), opts);
      throw new Error('manual ENOSPC mid-write');
    });
    let partialErr: unknown;
    try { await h.portFor(undefined).writeFile({ sessionId: h.sessionId, path: target, content: 'FULL-MANUAL-NEW', expectedBeforeHash: origSha('MANUAL-BASE-2') }); } catch (e) { partialErr = e; } finally { writeSpy2.mockRestore(); }
    assert.equal(writeCalls, 1, '前提：必须真正进入部分写盘后抛错分支');
    assert.equal(fs.readFileSync(target, 'utf8'), 'PARTIAL-MANUAL', '磁盘确已部分写入');
    assert.ok(partialErr instanceof Error);
    assert.equal((partialErr as { code?: string }).code, 'VALIDATION_ERROR');
    assert.equal((partialErr as { recoverable?: boolean }).recoverable, false);
    assert.match(partialErr.message, /部分写入|未能确认/);
    assert.match(partialErr.message, /不要盲目重试/);
    const m = partialErr.message.match(/（([^（）]*\.bin)）/);
    assert.ok(m, `消息含完整备份快照路径：${partialErr.message}`);
    assert.ok(fs.readFileSync(path.join(h.snapDiskDir, m![1]!)).equals(Buffer.from('MANUAL-BASE-2')), '备份快照须为部分写入前的完整原字节');
  } finally { await h.close(); }
});

test('恢复快照索引瞬时失败补登一次即成功，持续失败报已恢复勿重并附快照路径线索', async () => {
  const h = await createRestoreLab();
  try {
    const target = h.file('restore-idx.txt');
    fs.writeFileSync(target, 'STATE-BEFORE-RESTORE');
    const shaBefore = createHash('sha256').update('STATE-BEFORE-RESTORE').digest('hex');
    const writeSha = createHash('sha256').update('STATE-AFTER-AGENT').digest('hex');
    assertToolOk(await h.exec('write_file', { path: 'restore-idx.txt', content: 'STATE-AFTER-AGENT' }));
    const ch = h.changes().find(c => c.beforeHash === shaBefore && c.afterHash === writeSha)!;
    assert.ok(ch, '前提：找到刚写入产生的目标修改记录');
    const origRecord = h.storage.recordFileSnapshot.bind(h.storage);
    let calls = 0;
    const spyOnce = vi.spyOn(h.storage, 'recordFileSnapshot').mockImplementation((input) => {
      calls += 1;
      if (calls === 1) throw new Error('restore transient index lock');
      return origRecord(input);
    });
    let firstRestored: FileChange | undefined;
    try { firstRestored = await h.restore(ch.id); } finally { spyOnce.mockRestore(); }
    assert.equal(calls, 2, '恢复快照索引瞬时失败应同参补登一次即成功');
    assert.ok(firstRestored?.id);
    assert.equal(fs.readFileSync(target, 'utf8'), 'STATE-BEFORE-RESTORE');
    const restoredRef = h.storage.getFileSnapshot(firstRestored.id);
    assert.ok(restoredRef, '补登成功后恢复快照索引已落库');
    assert.equal(restoredRef.sha256, writeSha, '恢复快照备份的是恢复前现状');

    let hardCalls = 0;
    const spyHard = vi.spyOn(h.storage, 'recordFileSnapshot').mockImplementation(() => {
      hardCalls += 1;
      throw new Error('restore persistent index failure');
    });
    let caught: unknown;
    try { await h.restore(firstRestored.id); } catch (e) { caught = e; } finally { spyHard.mockRestore(); }
    assert.equal(hardCalls, 2, '持续失败最多补登一次');
    assert.equal(fs.readFileSync(target, 'utf8'), 'STATE-AFTER-AGENT', '撤销恢复已把磁盘写回 STATE-AFTER-AGENT 并核对');
    assert.ok(caught instanceof Error);
    assert.equal((caught as { recoverable?: boolean }).recoverable, false);
    assert.match(caught.message, /已恢复并核对一致/);
    assert.match(caught.message, /请勿重复执行恢复/);
    assert.match(String((caught as { detail?: string }).detail ?? ''), /restore persistent index failure; snapshot=.*\.bin$/);
  } finally { await h.close(); }
});
