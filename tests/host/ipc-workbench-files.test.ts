import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, vi } from 'vitest';
import { FileSnapshotStore } from '../../src/core/snapshots.js';
import { createCoreRendererBridge } from '../../src/core/session/renderer-bridge.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import type { FileChange, RunEvent, WorkbenchFileContent, WorkbenchImportProgress, WorkbenchImportResult, WorkbenchTreeNode } from '../../src/shared/contracts.js';
import { createEmptyWorkbenchLayout } from '../../src/shared/workbench-window.js';
import { createCoordinatorSession, createIpcTestHarness, waitFor } from './ipc-test-harness.js';

function formatIpcFailure(label: string, envelope: IpcEnvelope<unknown>): string {
  if (envelope.ok) return `${label}: ok`;
  const redactedMsg = envelope.error.message
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '<win-path>')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  return `${label} 失败（code=${envelope.error.code}, message=${redactedMsg}）`;
}

test('工作台文件 IPC 保留脱敏预览、原文保存及会话改动', async () => {
  const h = createIpcTestHarness();
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-workbench-files-ipc-'));
  try {
    const workspace = path.join(parent, 'workspace');
    const extra = path.join(parent, 'extra');
    fs.mkdirSync(workspace);
    fs.mkdirSync(extra);
    const target = path.join(workspace, 'note.txt');
    const external = path.join(extra, 'outside.txt');
    const token = ['local', 'demo', 'bearer', 'fixture'].join('_');
    const original = `Authorization: Bearer ${token}\n原始正文\n`;
    const updated = original.replace('原始正文', '手工修改后的正文');
    fs.writeFileSync(target, original);
    fs.writeFileSync(external, '只读外部文件');
    h.runtime.updateSettings({ extraRoots: [parent] });
    const session = h.runtime.service.createSession({ workspaceRoot: workspace });
    const input = { sessionId: session.id, path: target };
    const diff = () => h.invoke<FileChange[]>(IPC_CHANNELS.WORKBENCH_GET_DIFF, input);

    const preview = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE, input);
    const raw = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, input);
    assert.ok(preview.ok && raw.ok);
    assert.equal(raw.data.content, original);
    assert.equal(raw.data.redacted, false);
    assert.equal(preview.data.redacted, true);
    assert.ok(preview.data.content.includes('[REDACTED:BEARER_TOKEN]') && !preview.data.content.includes(token));
    assert.equal(preview.data.sha256, raw.data.sha256);
    const tree = await h.invoke<WorkbenchTreeNode[]>(IPC_CHANNELS.WORKBENCH_READ_TREE, { sessionId: session.id });
    assert.ok(tree.ok);
    assert.deepEqual(tree.data.map(node => [node.name, node.kind]), [['note.txt', 'file']]);

    const extraInput = { ...input, path: external };
    const extraRead = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, extraInput);
    assert.ok(extraRead.ok);
    assert.equal(extraRead.data.content, '只读外部文件');
    const rejected = await h.invoke(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      ...extraInput, expectedBeforeHash: extraRead.data.sha256, content: '不应写入的内容',
    });
    assert.ok(!rejected.ok);
    assert.equal(rejected.error.code, 'VALIDATION_ERROR');
    assert.match(rejected.error.message, /可读范围.*写入只允许当前会话工作区/);
    assert.equal(fs.readFileSync(external, 'utf8'), '只读外部文件');
    assert.deepEqual(await diff(), { ok: true, data: [] });

    const saved = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      ...input, expectedBeforeHash: raw.data.sha256, content: updated,
    });
    assert.ok(saved.ok, formatIpcFailure('WORKBENCH_WRITE_FILE(preview/raw)', saved));
    assert.equal(fs.readFileSync(target, 'utf8'), updated);
    assert.equal(saved.data.beforeHash, raw.data.sha256);
    const listed = await diff();
    assert.ok(listed.ok);
    assert.deepEqual(listed.data.map(change => change.id), [saved.data.id]);
    assert.ok(listed.data[0]?.patch?.includes('+手工修改后的正文'));
    assert.ok(!listed.data[0]?.patch?.includes(token));
    assert.deepEqual(h.runtime.storage.listFileChanges(session.id).map(change => change.id), [saved.data.id]);
  } finally {
    h.cleanup();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test.each([false, true])('手工文件改动经 IPC 发布持久通知（其他进程持有租约：%s）', async (holdLease) => {
  const h = createIpcTestHarness();
  const { service, storage, layout } = h.runtime;
  try {
    const session = service.createSession({ workspaceRoot: layout.defaultWorkspaceDir });
    const sessionId = session.id;
    const file = path.join(layout.defaultWorkspaceDir, '手工通知.txt');
    const original = '原始正文\n';
    const savedText = '保存后的正文\n';
    fs.writeFileSync(file, original);
    const input = { sessionId, path: file };
    const raw = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, input);
    assert.ok(raw.ok);

    const subscribed = await h.invoke(IPC_CHANNELS.SESSION_SUBSCRIBE, { sessionId });
    assert.deepEqual(subscribed, { ok: true, data: { subscribed: true, sessionId } });
    const owner = { kind: 'main', id: null, label: null } as const;
    const control = service.emitEvent({
      sessionId, turnId: null, callId: null, owner, type: 'session.status', payload: { status: 'idle', reason: null },
    });
    assert.ok(h.sentEvents.some(packet => {
      const payload = packet.payload as { sessionId: string; events: RunEvent[] };
      return packet.channel === IPC_CHANNELS.SESSION_EVENT && payload.sessionId === sessionId && payload.events.some(event => event.id === control.id);
    }));
    const received = () => h.sentEvents
      .filter(packet => packet.channel === IPC_CHANNELS.SESSION_EVENT)
      .flatMap(({ payload }) => {
        const { sessionId, events } = payload as { sessionId: string; events: RunEvent[] };
        return events.map(event => ({ sessionId, event }));
      })
      .filter(packet => packet.event.type === 'file.changed');
    const persisted = () => service.listEvents(sessionId).filter(event => event.type === 'file.changed');

    const leaseToken = 'isolated-peer-save-test';
    if (holdLease) {
      assert.ok(storage.acquireSessionLease({ sessionId, leaseToken, holderProcessId: 'isolated-peer', ttlMs: 60_000 }).acquired);
    }
    try {
      const saved = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
        ...input, content: savedText, expectedBeforeHash: raw.data.sha256,
      });
      assert.ok(saved.ok, formatIpcFailure(`WORKBENCH_WRITE_FILE(holdLease=${String(holdLease)})`, saved));
      assert.equal(fs.readFileSync(file, 'utf8'), savedText);
      assert.deepEqual(storage.listFileChanges(sessionId), [saved.data]);
      assert.equal(storage.getTurn(saved.data.turnId)?.status, 'completed');
      assert.equal(persisted().length, 1, '保存后应有一条持久文件事件');
      const saveEvent = persisted()[0]!;
      assert.deepEqual(received(), [{ sessionId, event: saveEvent }], '订阅收到同一条持久文件事件');
      assert.deepEqual(saveEvent.payload.fileChange, saved.data);
      assert.equal(saveEvent.turnId, saved.data.turnId);
      assert.ok(saveEvent.seq > control.seq);

      assert.throws(() => service.emitEvent({
        sessionId, turnId: saved.data.turnId, callId: saved.data.callId,
        owner, type: 'file.changed', payload: { fileChange: saved.data },
      }), { code: holdLease ? 'LEASE_CONFLICT' : 'VALIDATION_ERROR' });
      const stale = await h.invoke(IPC_CHANNELS.WORKBENCH_WRITE_FILE, { ...input, content: '禁止覆盖', expectedBeforeHash: raw.data.sha256 });
      assert.ok(!stale.ok);
      assert.equal(fs.readFileSync(file, 'utf8'), savedText);
      assert.deepEqual(storage.listFileChanges(sessionId), [saved.data]);
      assert.equal(persisted().length, 1);
      assert.equal(received().length, 1);

      const snapshots = new FileSnapshotStore({ dataDir: layout.storageDir });
      const ref = snapshots.save(Buffer.from(original), 'manual-event-restore');
      assert.ok(ref);
      service.recordFileSnapshot({ ...ref, changeId: saved.data.id });
      const restored = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_RESTORE_CHANGE, { sessionId, changeId: saved.data.id });
      assert.ok(restored.ok, formatIpcFailure(`WORKBENCH_RESTORE_CHANGE(holdLease=${String(holdLease)})`, restored));
      assert.equal(fs.readFileSync(file, 'utf8'), original);
      assert.equal(restored.data.turnId, saved.data.turnId);
      assert.deepEqual(persisted().map(event => event.payload.fileChange), [saved.data, restored.data]);
      assert.deepEqual(received(), persisted().map(event => ({ sessionId, event })));
      assert.deepEqual(storage.listFileChanges(sessionId).map(change => change.id).sort(), [saved.data.id, restored.data.id].sort());
      assert.equal(storage.getTurn(restored.data.turnId)?.status, 'completed');
      assert.equal(storage.getSessionLease(sessionId)?.leaseToken ?? null, holdLease ? leaseToken : null);
    } finally {
      if (holdLease) assert.ok(storage.releaseSessionLease({ sessionId, leaseToken }));
    }
  } finally {
    h.cleanup();
  }
});

test('手工文件通知写入失败保留保存结果，下一次保存仍可投递', async () => {
  const h = createIpcTestHarness();
  const { service, storage, layout } = h.runtime;
  try {
    const session = service.createSession({ workspaceRoot: layout.defaultWorkspaceDir });
    const file = path.join(layout.defaultWorkspaceDir, '通知故障.txt');
    fs.writeFileSync(file, '旧内容\n');
    const input = { sessionId: session.id, path: file };
    const raw = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, input);
    assert.ok(raw.ok);
    assert.ok((await h.invoke(IPC_CHANNELS.SESSION_SUBSCRIBE, { sessionId: session.id })).ok);
    const append = vi.spyOn(storage, 'appendRunEvent').mockImplementationOnce(() => {
      throw new Error('隔离夹具模拟事件写入失败');
    });
    const save = (content: string, expectedBeforeHash: string) => h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      ...input, content, expectedBeforeHash,
    });
    try {
      const first = await save('第一次保存\n', raw.data.sha256);
      assert.ok(first.ok && first.data.afterHash);
      assert.equal(append.mock.calls.length, 1);
      assert.equal(append.mock.calls[0]?.[0].type, 'file.changed');
      assert.equal(fs.readFileSync(file, 'utf8'), '第一次保存\n');
      assert.deepEqual(storage.listFileChanges(session.id), [first.data]);
      assert.deepEqual(service.listEvents(session.id).filter(event => event.type === 'file.changed'), []);
      assert.deepEqual(h.sentEvents.filter(packet => packet.channel === IPC_CHANNELS.SESSION_EVENT), []);

      const second = await save('再次保存\n', first.data.afterHash);
      assert.ok(second.ok);
      assert.equal(append.mock.calls.length, 2);
      assert.equal(fs.readFileSync(file, 'utf8'), '再次保存\n');
      assert.deepEqual(storage.listFileChanges(session.id).map(change => change.id).sort(), [first.data.id, second.data.id].sort());
      const events = service.listEvents(session.id).filter(event => event.type === 'file.changed');
      assert.deepEqual(events.map(event => event.payload.fileChange), [second.data]);
      assert.deepEqual(h.sentEvents.filter(packet => packet.channel === IPC_CHANNELS.SESSION_EVENT).map(packet => packet.payload), [{ sessionId: session.id, events }]);
    } finally {
      append.mockRestore();
    }
  } finally {
    h.cleanup();
  }
});

test.each(['快照内容损坏', '目标从外部移走', '删除后出现新文件'] as const)(
  '工作台文件 IPC 在%s时拒绝恢复并保留现场', async (scenario) => {
    const h = createIpcTestHarness();
    try {
      const workspace = h.runtime.layout.defaultWorkspaceDir;
      const target = path.join(workspace, '恢复样本.txt');
      const moved = path.join(workspace, '已移走.txt');
      const original = 'original snapshot\n';
      const latest = 'second version\n';
      const replacement = '从外部写入的新文件\n';
      fs.writeFileSync(target, original);
      const session = h.runtime.service.createSession({ workspaceRoot: workspace });
      const input = { sessionId: session.id, path: target };
      const raw = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, input);
      assert.ok(raw.ok);
      const saved = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
        ...input, expectedBeforeHash: raw.data.sha256, content: latest,
      });
      assert.ok(saved.ok);
      const change = scenario === '删除后出现新文件'
        ? h.runtime.service.recordManualFileChange({
          ...saved.data, id: 'chg_isolated_deleted_fixture', operation: 'delete',
          beforeHash: raw.data.sha256, afterHash: null,
        })
        : saved.data;
      const snapshots = new FileSnapshotStore({ dataDir: h.runtime.layout.storageDir });
      const ref = snapshots.save(Buffer.from(original), 'workbench-ipc-fixture');
      assert.ok(ref);
      h.runtime.service.recordFileSnapshot({ ...ref, changeId: change.id });
      assert.equal(h.runtime.storage.getFileSnapshot(change.id)?.sha256, ref.sha256);
      const snapshotPath = path.join(h.runtime.layout.storageDir, 'snapshots', ref.relPath);
      const disk = () => fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
      const diff = () => h.invoke<FileChange[]>(IPC_CHANNELS.WORKBENCH_GET_DIFF, input);
      const restore = () => h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_RESTORE_CHANGE, {
        sessionId: session.id, changeId: change.id,
      });
      assert.equal(disk(), latest);
      const originalLog = await diff();
      assert.ok(originalLog.ok && originalLog.data.some(record => record.id === change.id));

      if (scenario === '快照内容损坏') {
        const damaged = original.replace('original', 'modified');
        assert.equal(Buffer.byteLength(damaged), ref.sizeBytes);
        fs.writeFileSync(snapshotPath, damaged);
      } else if (scenario === '目标从外部移走') {
        fs.renameSync(target, moved);
      } else {
        fs.writeFileSync(target, replacement);
      }
      const diskBefore = disk();
      const blocked = await restore();
      assert.ok(!blocked.ok, '异常状态必须拒绝恢复');
      assert.equal(blocked.error.code, scenario === '快照内容损坏' ? 'VALIDATION_ERROR' : 'FILE_CHANGED_EXTERNALLY');
      assert.equal(disk(), diskBefore);
      assert.deepEqual(await diff(), originalLog);

      if (scenario === '快照内容损坏') {
        fs.writeFileSync(snapshotPath, original);
      } else if (scenario === '目标从外部移走') {
        assert.equal(fs.readFileSync(moved, 'utf8'), latest);
        fs.renameSync(moved, target);
      } else {
        fs.renameSync(target, moved);
      }
      const restored = await restore();
      assert.ok(restored.ok);
      assert.equal(disk(), original);
      assert.equal(restored.data.operation, scenario === '删除后出现新文件' ? 'create' : 'modify');
      const history = await diff();
      assert.ok(history.ok);
      assert.equal(history.data.length, originalLog.data.length + 1);
      assert.equal(history.data.filter(item => item.id === restored.data.id).length, 1);
      if (scenario === '删除后出现新文件') assert.equal(fs.readFileSync(moved, 'utf8'), replacement);
    } finally {
      h.cleanup();
    }
  },
);

test('工作台文件 IPC 优先检查恢复参数，并处理宿主缺少恢复能力', async () => {
  const h = createIpcTestHarness({ withoutServiceBindings: true });
  try {
    const invalid = await h.invoke(IPC_CHANNELS.WORKBENCH_RESTORE_CHANGE, { sessionId: 'synthetic', changeId: 2 });
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'VALIDATION_ERROR');
    const missing = await h.invoke(IPC_CHANNELS.WORKBENCH_RESTORE_CHANGE, { sessionId: 'synthetic', changeId: 'synthetic' });
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'UNSUPPORTED');
  } finally {
    h.cleanup();
  }
});


test('资源管理器导入：保留源文件与同名文件，复制目录并报告受保护项', async () => {
  const harness = createIpcTestHarness();
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-drop-'));
  try {
    const workspaceRoot = path.join(fixture, 'workspace');
    const targetDir = path.join(workspaceRoot, '目标');
    const sourceDir = path.join(fixture, 'sources');
    const folder = path.join(sourceDir, '素材');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(path.join(folder, '空目录'), { recursive: true });
    const source = path.join(sourceDir, '图片.bin');
    const contents = Buffer.from([0, 3, 255]);
    fs.writeFileSync(source, contents);
    fs.writeFileSync(path.join(targetDir, '图片.bin'), '已有内容');
    fs.writeFileSync(path.join(folder, '正文.md'), '# 正文');
    fs.writeFileSync(path.join(folder, '.env'), '测试占位文本');
    const session = harness.runtime.service.createSession({
      title: '拖入导入', workspaceRoot, permissionMode: 'ask',
    });
    const input = { requestId: crypto.randomUUID(), sessionId: session.id, targetDir, sourcePaths: [source, folder] };
    const result = await harness.invoke<WorkbenchImportResult>(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, input);
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.data.changed, true);
    assert.deepEqual(result.data.imported.map(({ name }) => name), ['图片 (1).bin']);
    assert.deepEqual(result.data.partialNames, ['素材']);
    assert.equal(result.data.skippedCount, 1);
    assert.match(result.data.skipped[0]!.reason, /受保护/);
    assert.deepEqual(fs.readFileSync(source), contents);
    assert.deepEqual(fs.readFileSync(path.join(targetDir, '图片 (1).bin')), contents);
    assert.equal(fs.readFileSync(path.join(targetDir, '图片.bin'), 'utf8'), '已有内容');
    assert.equal(fs.readFileSync(path.join(targetDir, '素材', '正文.md'), 'utf8'), '# 正文');
    assert.ok(fs.statSync(path.join(targetDir, '素材', '空目录')).isDirectory());
    assert.equal(fs.existsSync(path.join(targetDir, '素材', '.env')), false);

    const refused = await harness.invoke(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, { ...input, targetDir: sourceDir });
    assert.equal(refused.ok, false);
    const selfDrop = await harness.invoke<WorkbenchImportResult>(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, {
      ...input, sourcePaths: [path.join(targetDir, '图片.bin')],
    });
    assert.ok(selfDrop.ok);
    assert.equal(selfDrop.data.changed, false);
    assert.equal(selfDrop.data.skippedCount, 0);
    const inside = await harness.invoke<WorkbenchImportResult>(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, {
      ...input, sourcePaths: [workspaceRoot],
    });
    assert.ok(inside.ok, JSON.stringify(inside));
    assert.equal(inside.data.changed, false);
    assert.match(inside.data.skipped[0]!.reason, /自身/);

    const pending = harness.invoke<WorkbenchImportResult>(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, {
      ...input, sourcePaths: [source],
    });
    const wrongRequest = await harness.invoke(IPC_CHANNELS.WORKBENCH_IMPORT_CANCEL, { requestId: crypto.randomUUID() });
    assert.deepEqual(wrongRequest, { ok: true, data: false });
    const canceled = await harness.invoke(IPC_CHANNELS.WORKBENCH_IMPORT_CANCEL, { requestId: input.requestId });
    assert.deepEqual(canceled, { ok: true, data: true });
    const afterCancel = await pending;
    assert.ok(afterCancel.ok);
    assert.equal(afterCancel.data.canceled, true);
    assert.equal(afterCancel.data.changed, false);
    assert.equal(fs.existsSync(path.join(targetDir, '图片 (2).bin')), false);

    const retry = await harness.invoke<WorkbenchImportResult>(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, {
      ...input, requestId: crypto.randomUUID(), sourcePaths: [source],
    });
    assert.ok(retry.ok);
    assert.equal(retry.data.canceled, false);
    assert.deepEqual(fs.readFileSync(path.join(targetDir, '图片 (2).bin')), contents);
    assert.ok(harness.sentEvents.some((event) => event.channel === IPC_CHANNELS.WORKBENCH_IMPORT_PROGRESS));

    const concurrent = await Promise.all([0, 1].map(() =>
      harness.invoke<WorkbenchImportResult>(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, {
        ...input, requestId: crypto.randomUUID(), sourcePaths: [source],
      }),
    ));
    for (const response of concurrent) {
      assert.ok(response.ok, JSON.stringify(response));
      assert.equal(response.data.skippedCount, 0);
    }
    assert.deepEqual(fs.readFileSync(path.join(targetDir, '图片 (3).bin')), contents);
    assert.deepEqual(fs.readFileSync(path.join(targetDir, '图片 (4).bin')), contents);
  } finally {
    harness.cleanup();
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('资源管理器导入：按窗口登记请求和进度并在注销及退出时清理', async () => {
  const windowId = 102;
  const snapshot = createEmptyWorkbenchLayout();
  let ownerSessionId = '';
  const h = createIpcTestHarness({
    useRuntimePathPolicy: true,
    workbench: { workbenchLayout: {
      getSnapshot: () => snapshot,
      dispatch: () => snapshot,
      getWindowInfo: id => id === windowId
        ? { role: 'detached', windowId: 'import-window', tabId: 'explorer', sessionId: ownerSessionId }
        : null,
    } },
  });
  const inFlight: Array<Promise<IpcEnvelope<WorkbenchImportResult>>> = [];
  try {
    const session = await createCoordinatorSession(h, '隔离导入归属');
    const otherSession = await createCoordinatorSession(h, '隔离其他会话');
    ownerSessionId = session.id;
    const owner = h.addWindow(windowId);
    const ownerEvent = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const workspace = h.runtime.layout.defaultWorkspaceDir;
    const closedDir = path.join(workspace, '关窗目标');
    const activeDir = path.join(workspace, '主窗目标');
    const extra = path.resolve(h.runtime.layout.baseDataDir, '..', '额外只读导入');
    for (const dir of [closedDir, activeDir, extra]) fs.mkdirSync(dir);
    const source = path.join(extra, '样本.txt');
    const contents = '隔离导入夹具';
    fs.writeFileSync(source, contents, { flag: 'wx' });
    const channel = IPC_CHANNELS.WORKBENCH_IMPORT_PATHS;
    const input = { requestId: crypto.randomUUID(), sessionId: session.id, targetDir: closedDir, sourcePaths: [source] };
    const start = (request: typeof input, event?: Partial<IpcInvokeEventLike>) => {
      const pending = h.invoke<WorkbenchImportResult>(channel, request, event);
      inFlight.push(pending);
      return pending;
    };
    const expectCanceled = (receipt: IpcEnvelope<WorkbenchImportResult>, context: string) => {
      assert.ok(receipt.ok, JSON.stringify(receipt));
      assert.equal(receipt.data.canceled, true, context);
      assert.equal(receipt.data.changed, false);
      assert.deepEqual(fs.readdirSync(closedDir), []);
    };

    const wrongSession = await start({ ...input, sessionId: otherSession.id }, ownerEvent);
    assert.ok(!wrongSession.ok);
    assert.equal(wrongSession.error.code, 'VALIDATION_ERROR');
    assert.match(wrongSession.error.message, /只能导入到当前窗口所属的工作区/);
    assert.deepEqual(fs.readdirSync(closedDir), []);

    const granted = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [fs.realpathSync.native(extra)] });
    assert.ok(granted.ok, JSON.stringify(granted));
    const readable = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, {
      sessionId: session.id, path: source,
    });
    assert.ok(readable.ok, JSON.stringify(readable));
    assert.equal(readable.data.content, contents);
    const refusedWrite = await start({ ...input, targetDir: extra });
    assert.ok(!refusedWrite.ok);
    assert.equal(refusedWrite.error.code, 'VALIDATION_ERROR');
    assert.match(refusedWrite.error.message, /可读范围.*写入只允许当前会话工作区/);
    assert.deepEqual(fs.readdirSync(extra), ['样本.txt']);

    const mainRequest = { ...input, requestId: crypto.randomUUID(), targetDir: activeDir };
    // 在同一次调度中提交，以便关窗前两个请求都已登记。
    const closing = start(input, ownerEvent);
    const active = start(mainRequest);
    const duplicate = start(input, ownerEvent);
    const foreignCancel = h.invoke(IPC_CHANNELS.WORKBENCH_IMPORT_CANCEL, { requestId: input.requestId });
    h.cleanupWindow(windowId);
    const [closed, imported, duplicateResult, cancelResult] = await Promise.all([closing, active, duplicate, foreignCancel]);
    assert.ok(!duplicateResult.ok);
    assert.equal(duplicateResult.error.code, 'VALIDATION_ERROR');
    assert.match(duplicateResult.error.message, /已收到此导入请求/);
    assert.deepEqual(cancelResult, { ok: true, data: false }, '其他授权窗口不能取消此请求');
    expectCanceled(closed, '关窗后应取消该窗的在途导入');
    assert.ok(imported.ok && !imported.data.canceled, JSON.stringify(imported));
    assert.equal(fs.readFileSync(path.join(activeDir, '样本.txt'), 'utf8'), contents);
    const progressIds = (events: typeof h.sentEvents) => events
      .filter(event => event.channel === IPC_CHANNELS.WORKBENCH_IMPORT_PROGRESS)
      .map(event => (event.payload as WorkbenchImportProgress).requestId);
    assert.deepEqual([...new Set(progressIds(h.sentEvents))], [mainRequest.requestId], '主窗进度须带该窗的请求标识');
    assert.ok(progressIds(owner.sentEvents).every(id => id === input.requestId), '独立窗只能收到所属请求的进度');

    const exiting = start(input);
    h.disposeRouter();
    expectCanceled(await exiting, '退出后应取消已重新登记的导入');
    assert.equal(fs.readFileSync(source, 'utf8'), contents);
  } finally {
    h.disposeRouter();
    await Promise.allSettled(inFlight);
    h.cleanup();
  }
});

// ================================================================ 团队 IPC（M4 切片 6）
//
// 覆盖口径（任务书 ⑥）：全通道正反用例 + 越权归属拒绝 + CREATE_SESSION 拒 member。
// 「全通道」= 门面里每个方法至少一次成功调用；反向用例只挑**每个洞的真实风险**写，
// 不为了凑数量给同一类校验写十遍（那只会让失败信息更难读）。


test('工作台文件管理 IPC 校验父目录和目标，回收请求等待宿主完成', async () => {
  let allowTrash!: () => void;
  const trashGate = new Promise<void>(resolve => { allowTrash = resolve; });
  const trashPath = vi.fn(async (source: string) => {
    await trashGate;
    fs.renameSync(source, path.join(path.dirname(source), '隔离保留副本.txt'));
  });
  const onWorkbenchFileRenamed = vi.fn();
  const h = createIpcTestHarness({ workbench: { trashPath, onWorkbenchFileRenamed } });
  try {
    const session = await createCoordinatorSession(h, '隔离条目验证');
    const sessionId = session.id;
    const root = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    const dir = path.join(root, '工作目录');
    const text = path.join(dir, '测试.txt');
    const renamed = path.join(dir, '重命名.txt');
    const occupied = path.join(dir, '保留.txt');
    const createFile = (dirPath: string, name: string) => h.invoke(IPC_CHANNELS.WORKBENCH_CREATE_FILE, { sessionId, dirPath, name });
    const createDir = (dirPath: string, name: string) => h.invoke(IPC_CHANNELS.WORKBENCH_CREATE_DIR, { sessionId, dirPath, name });
    const rename = (targetPath: string, newName: string) => h.invoke(IPC_CHANNELS.WORKBENCH_RENAME_PATH, { sessionId, targetPath, newName });
    const trash = (targetPath: string) => h.invoke(IPC_CHANNELS.WORKBENCH_TRASH_PATH, { sessionId, targetPath });

    const missingParent = await createDir(dir, '不能递归创建');
    assert.ok(!missingParent.ok);
    assert.equal(missingParent.error.code, 'NOT_FOUND');
    assert.equal(fs.existsSync(dir), false);
    assert.deepEqual(await createDir(root, '工作目录'), { ok: true, data: { path: dir } });
    assert.equal(fs.statSync(dir).isDirectory(), true);
    assert.deepEqual(await createFile(dir, '测试.txt'), { ok: true, data: { path: text } });
    assert.equal(fs.readFileSync(text, 'utf8'), '');
    fs.writeFileSync(text, '原文件内容', 'utf8');
    fs.writeFileSync(occupied, '同名目标内容', 'utf8');

    const invalidParent = await createFile(text, '不应出现.txt');
    assert.ok(!invalidParent.ok);
    assert.match(invalidParent.error.message, /父路径不是有效文件夹/);
    const duplicate = await createFile(dir, '测试.txt');
    assert.ok(!duplicate.ok);
    assert.match(duplicate.error.message, /同名文件或文件夹已存在/);
    const occupiedRename = await rename(text, '保留.txt');
    assert.ok(!occupiedRename.ok);
    assert.match(occupiedRename.error.message, /目标名称已存在/);
    assert.equal(fs.readFileSync(text, 'utf8'), '原文件内容');
    assert.equal(fs.readFileSync(occupied, 'utf8'), '同名目标内容');
    assert.deepEqual(await rename(text, '测试.txt'), { ok: true, data: { path: text } });
    assert.equal(onWorkbenchFileRenamed.mock.calls.length, 0);
    assert.deepEqual(await rename(text, '重命名.txt'), { ok: true, data: { path: renamed } });
    assert.equal(fs.existsSync(text), false);
    assert.equal(fs.readFileSync(renamed, 'utf8'), '原文件内容');
    assert.deepEqual(onWorkbenchFileRenamed.mock.calls, [[{
      fromPath: text, toPath: renamed, isDirectory: false, windows: process.platform === 'win32',
    }]]);

    for (const result of [await rename(root, '禁止重命名'), await trash(root)]) {
      assert.ok(!result.ok);
      assert.match(result.error.message, /不能直接重命名或删除工作区根目录/);
    }
    const missingTarget = await trash(text);
    assert.ok(!missingTarget.ok);
    assert.equal(missingTarget.error.code, 'NOT_FOUND');
    assert.equal(trashPath.mock.calls.length, 0);
    assert.equal(fs.statSync(root).isDirectory(), true);

    let settled = false;
    const pending = trash(renamed).then(reply => {
      settled = true;
      return reply;
    });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(trashPath.mock.calls, [[renamed]]);
      assert.equal(settled, false, '宿主尚未处理完毕时不能返回回收成功');
      assert.equal(fs.readFileSync(renamed, 'utf8'), '原文件内容');
    } finally {
      allowTrash();
      await pending;
    }
    assert.deepEqual(await pending, { ok: true, data: { trashed: true, path: renamed } });
    assert.equal(fs.existsSync(renamed), false);
    assert.equal(fs.readFileSync(path.join(dir, '隔离保留副本.txt'), 'utf8'), '原文件内容');
  } finally {
    h.cleanup();
  }
});

test.skipIf(process.platform !== 'win32')('资源管理器 IPC 仅改大小写时按请求拼写落盘并通知', async () => {
  const onWorkbenchFileRenamed = vi.fn();
  const h = createIpcTestHarness({ workbench: { onWorkbenchFileRenamed } });
  try {
    const session = await createCoordinatorSession(h, '改名大小写验证');
    const root = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    const fromPath = path.join(root, 'before-case.txt');
    const toPath = path.join(root, 'Before-Case.txt');
    fs.writeFileSync(fromPath, '保留原文', { flag: 'wx' });
    assert.ok(fs.readdirSync(root).includes('before-case.txt'));
    assert.deepEqual(await h.invoke(IPC_CHANNELS.WORKBENCH_RENAME_PATH, {
      sessionId: session.id, targetPath: fromPath, newName: 'Before-Case.txt',
    }), { ok: true, data: { path: toPath } });
    const entries = fs.readdirSync(root);
    assert.ok(entries.includes('Before-Case.txt') && !entries.includes('before-case.txt'));
    assert.equal(fs.readFileSync(toPath, 'utf8'), '保留原文');
    assert.deepEqual(onWorkbenchFileRenamed.mock.calls, [[{ fromPath, toPath, isDirectory: false, windows: true }]]);
  } finally {
    h.cleanup();
  }
});

test('保存与改名在同一宿主内互斥：重叠改名被拒且零副作用，释放后改名正常', async () => {
  const onWorkbenchFileRenamed = vi.fn();
  const h = createIpcTestHarness({ workbench: { onWorkbenchFileRenamed } });
  try {
    const session = await createCoordinatorSession(h, '保存改名互斥验证');
    const sessionId = session.id;
    const root = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    const dir = path.join(root, '工作目录');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, '..正在保存.txt');
    const sibling = path.join(dir, '邻居.txt');
    fs.writeFileSync(target, '旧正文', 'utf8');
    fs.writeFileSync(sibling, '邻居正文', 'utf8');
    const rename = (targetPath: string, newName: string) =>
      h.invoke(IPC_CHANNELS.WORKBENCH_RENAME_PATH, { sessionId, targetPath, newName });

    // 挂起端口入口，随后放行到真实写盘。
    const port = h.runtime.service.getWorkbenchPort();
    const realWriteFile = port.writeFile.bind(port);
    let allowWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { allowWrite = resolve; });
    let writeEntered = false;
    const writeSpy = vi.spyOn(port, 'writeFile').mockImplementation(async (input) => {
      writeEntered = true;
      await writeGate;
      return realWriteFile(input);
    });

    const raw = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, {
      sessionId, path: target,
    });
    assert.ok(raw.ok, JSON.stringify(raw));
    if (!raw.ok) throw new Error('expected ok');

    const saving = h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      sessionId, path: target, content: '新正文', expectedBeforeHash: raw.data.sha256,
    });
    await waitFor(() => writeEntered, '保存请求应进入端口');

    // ① 重叠文件改名：被拒；成对断言——磁盘没动、布局通知没发。
    const blocked = await rename(target, '改名后.txt');
    assert.ok(!blocked.ok, '保存在途时不得改名');
    assert.match(blocked.error.message, /正在保存/);
    assert.match(blocked.error.message, /重试改名/);
    assert.equal(fs.readFileSync(target, 'utf8'), '旧正文', '被拒的改名不得动磁盘');
    assert.equal(fs.existsSync(path.join(dir, '改名后.txt')), false);
    assert.equal(onWorkbenchFileRenamed.mock.calls.length, 0, '被拒的改名不得发布局通知');

    // ② 父目录改名（目录后代也算重叠）：同样被拒，同样零副作用。
    const blockedParent = await rename(dir, '工作目录改名');
    assert.ok(!blockedParent.ok, '目录里有文件在保存时不得改目录名');
    assert.match(blockedParent.error.message, /正在保存/);
    assert.match(blockedParent.error.message, /重试改名/);
    assert.equal(fs.existsSync(dir), true);
    assert.equal(fs.existsSync(path.join(root, '工作目录改名')), false);
    assert.equal(onWorkbenchFileRenamed.mock.calls.length, 0);

    // ③ 无关文件不被牵连：保存仍在途，邻居照常改名。
    const unrelated = await rename(sibling, '邻居改名.txt');
    assert.ok(unrelated.ok, JSON.stringify(unrelated));
    assert.equal(fs.readFileSync(path.join(dir, '邻居改名.txt'), 'utf8'), '邻居正文');
    assert.equal(onWorkbenchFileRenamed.mock.calls.length, 1);

    // ④ 放行保存：真写盘 + 真记账。
    allowWrite();
    const saved = await saving;
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.equal(fs.readFileSync(target, 'utf8'), '新正文', '保存必须真正落到磁盘');
    assert.equal(saved.data.path, target, '回执里的路径仍是实际规范路径');
    assert.deepEqual(
      h.runtime.storage.listFileChanges(sessionId).map((change) => change.id),
      [saved.data.id],
    );

    // ⑤ 释放后：同一文件改名恢复正常，新路径保留实际保存字节，记账不受影响。
    const afterRelease = await rename(target, '保存后改名.txt');
    assert.ok(afterRelease.ok, JSON.stringify(afterRelease));
    const renamedPath = path.join(dir, '保存后改名.txt');
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readFileSync(renamedPath, 'utf8'), '新正文');
    assert.equal(h.runtime.storage.listFileChanges(sessionId).length, 1, '改名不改记账');

    // ⑥ 保存失败也要释放：失败的保存不占坑，之后改名照常放行。
    const failed = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      sessionId, path: renamedPath, content: '不该写入', expectedBeforeHash: 'deadbeef',
    });
    assert.ok(!failed.ok, '指纹不符的保存必须被拒');
    assert.equal(fs.readFileSync(renamedPath, 'utf8'), '新正文', '被拒的保存不得动磁盘');
    const afterFailure = await rename(renamedPath, '失败后改名.txt');
    assert.ok(afterFailure.ok, JSON.stringify(afterFailure));
    assert.equal(fs.readFileSync(path.join(dir, '失败后改名.txt'), 'utf8'), '新正文');

    writeSpy.mockRestore();
  } finally {
    h.cleanup();
  }
});

test('工作台文件管理 IPC 在宿主没有回收能力时保留路径', async () => {
  const h = createIpcTestHarness();
  try {
    const session = await createCoordinatorSession(h, '隔离回收能力验证');
    const file = path.join(h.runtime.layout.defaultWorkspaceDir, '保留内容.txt');
    const trash = () => h.invoke(IPC_CHANNELS.WORKBENCH_TRASH_PATH, { sessionId: session.id, targetPath: file });
    const missing = await trash();
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'NOT_FOUND');
    fs.writeFileSync(file, '需要保留', 'utf8');
    const unavailable = await trash();
    assert.ok(!unavailable.ok);
    assert.equal(unavailable.error.code, 'UNSUPPORTED');
    assert.equal(fs.readFileSync(file, 'utf8'), '需要保留');
  } finally {
    h.cleanup();
  }
});

test('工作台文件管理写通道（新建/重命名/删除）禁止在只读 extraRoots 内写入', async () => {
  const trashPath = vi.fn();
  const h = createIpcTestHarness({ workbench: { trashPath } });
  const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-extra-ro-'));
  const existingExtraFile = path.join(extraDir, 'readonly.txt');
  fs.writeFileSync(existingExtraFile, 'keep me', 'utf8');
  try {
    const sess = await createCoordinatorSession(h, '只读额外目录防护测试');

    const addExtra = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, {
      extraRoots: [extraDir],
    });
    assert.equal(addExtra.ok, true);

    // 读通道（如目录树浏览）对 extraRoots 放行
    const treeRes = await h.invoke(IPC_CHANNELS.WORKBENCH_READ_TREE, {
      sessionId: sess.id,
      rootPath: extraDir,
    });
    assert.equal(treeRes.ok, true);

    // 写通道（新建文件、新建目录、重命名）对只读 extraRoots 一律拒绝（VALIDATION_ERROR + 可读范围提示）
    const createFileRes = await h.invoke(IPC_CHANNELS.WORKBENCH_CREATE_FILE, {
      sessionId: sess.id,
      dirPath: extraDir,
      name: 'hacked.txt',
    });
    assert.equal(createFileRes.ok, false);
    if (!createFileRes.ok) {
      assert.equal(createFileRes.error.code, 'VALIDATION_ERROR');
      assert.match(createFileRes.error.message, /可读范围|写入只允许当前会话工作区/);
    }

    const createDirRes = await h.invoke(IPC_CHANNELS.WORKBENCH_CREATE_DIR, {
      sessionId: sess.id,
      dirPath: extraDir,
      name: 'hacked-dir',
    });
    assert.equal(createDirRes.ok, false);
    if (!createDirRes.ok) {
      assert.equal(createDirRes.error.code, 'VALIDATION_ERROR');
      assert.match(createDirRes.error.message, /可读范围|写入只允许当前会话工作区/);
    }

    const renameRes = await h.invoke(IPC_CHANNELS.WORKBENCH_RENAME_PATH, {
      sessionId: sess.id,
      targetPath: existingExtraFile,
      newName: 'tampered.txt',
    });
    assert.equal(renameRes.ok, false);
    if (!renameRes.ok) {
      assert.equal(renameRes.error.code, 'VALIDATION_ERROR');
      assert.match(renameRes.error.message, /可读范围|写入只允许当前会话工作区/);
    }
    const trashRes = await h.invoke(IPC_CHANNELS.WORKBENCH_TRASH_PATH, {
      sessionId: sess.id,
      targetPath: existingExtraFile,
    });
    assert.ok(!trashRes.ok);
    assert.equal(trashRes.error.code, 'VALIDATION_ERROR');
    assert.match(trashRes.error.message, /可读范围|写入只允许当前会话工作区/);
    assert.equal(trashPath.mock.calls.length, 0);
    assert.equal(fs.readFileSync(existingExtraFile, 'utf8'), 'keep me');
    assert.deepEqual(fs.readdirSync(extraDir), ['readonly.txt']);
  } finally {
    h.cleanup();
    fs.rmSync(extraDir, { recursive: true, force: true });
  }
});

test('文件引用按真实路径解析文件、目录和根目录，解析本身不调用系统动作', async () => {
  const revealInFolder = vi.fn();
  const openExternalPath = vi.fn();
  const h = createIpcTestHarness({ workbench: { revealInFolder, openExternalPath } });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const session = await createCoordinatorSession(h, '文件引用解析');
    const root = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    const dir = path.join(root, '档案');
    const file = path.join(dir, '摘录.txt');
    fs.mkdirSync(dir);
    fs.writeFileSync(file, '摘录', { flag: 'wx' });
    const resolve = (targetPath: string) => h.invoke(IPC_CHANNELS.WORKBENCH_RESOLVE_FILE, {
      sessionId: session.id, targetPath,
    });
    assert.deepEqual(await resolve(path.join('档案', '摘录.txt')), {
      ok: true, data: { path: file, relativePath: '档案/摘录.txt', isDirectory: false },
    });
    assert.deepEqual(await resolve(dir), {
      ok: true, data: { path: dir, relativePath: '档案', isDirectory: true },
    });
    assert.deepEqual(await resolve(root), {
      ok: true, data: { path: root, relativePath: '.', isDirectory: true },
    });
    const input = { sessionId: session.id, targetPath: file };
    const invalid = await h.invoke(IPC_CHANNELS.WORKBENCH_RESOLVE_FILE, { ...input, extra: true });
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'VALIDATION_ERROR');
    const wrongFrame = await h.invoke(IPC_CHANNELS.WORKBENCH_RESOLVE_FILE, input, {
      senderFrame: { url: h.mainEvent.sender.getURL() },
    });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.equal(revealInFolder.mock.calls.length, 0);
    assert.equal(openExternalPath.mock.calls.length, 0);
  } finally {
    h.cleanup();
  }
});

test('文件解析、系统显示与默认打开都拦截缺失、跨区、链接逃逸和受保护路径', async () => {
  const revealInFolder = vi.fn();
  const openExternalPath = vi.fn();
  const h = createIpcTestHarness({ workbench: { revealInFolder, openExternalPath } });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const session = await createCoordinatorSession(h, '文件引用拒绝');
    const root = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    const outside = path.resolve(h.runtime.layout.baseDataDir, '..', '未授权目录');
    fs.mkdirSync(outside);
    const link = path.join(root, '外部链接');
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    const outsideFile = path.join(outside, '可读.txt');
    const protectedFile = path.join(root, '.env.test');
    fs.writeFileSync(outsideFile, '隔离夹具', { flag: 'wx' });
    fs.writeFileSync(protectedFile, '受保护夹具', { flag: 'wx' });
    assert.equal(fs.realpathSync.native(path.join(link, '可读.txt')), fs.realpathSync.native(outsideFile));
    const invoke = (channel: string, targetPath: string) => h.invoke(channel, { sessionId: session.id, targetPath });
    for (const channel of [
      IPC_CHANNELS.WORKBENCH_RESOLVE_FILE,
      IPC_CHANNELS.WORKBENCH_REVEAL_IN_FOLDER,
      IPC_CHANNELS.WORKBENCH_OPEN_EXTERNAL_PATH,
    ]) {
      for (const [targetPath, code] of [
        ['缺失.md', 'NOT_FOUND'],
        [outsideFile, 'VALIDATION_ERROR'],
        [path.join(link, '可读.txt'), 'VALIDATION_ERROR'],
        [protectedFile, 'VALIDATION_ERROR'],
      ] as const) {
        const result = await invoke(channel, targetPath);
        assert.ok(!result.ok, channel + ' 应拒绝 ' + targetPath);
        assert.equal(result.error.code, code);
        assert.equal(revealInFolder.mock.calls.length, 0);
        assert.equal(openExternalPath.mock.calls.length, 0);
      }
    }
    assert.ok((await invoke(IPC_CHANNELS.WORKBENCH_REVEAL_IN_FOLDER, root)).ok);
    assert.ok((await invoke(IPC_CHANNELS.WORKBENCH_OPEN_EXTERNAL_PATH, root)).ok);
    assert.deepEqual(revealInFolder.mock.calls, [[root]]);
    assert.deepEqual(openExternalPath.mock.calls, [[root]]);
    assert.ok((await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [outside] })).ok);
    const extra = await invoke(IPC_CHANNELS.WORKBENCH_RESOLVE_FILE, outsideFile);
    assert.ok(!extra.ok);
    assert.equal(extra.error.code, 'VALIDATION_ERROR');
  } finally {
    h.cleanup();
  }
});

test('Windows 下不同盘符目标全部拒绝且不返回跨盘相对路径、不调用 Shell', async () => {
  if (process.platform !== 'win32') return;
  const revealInFolder = vi.fn();
  const openExternalPath = vi.fn();
  const h = createIpcTestHarness({ workbench: { revealInFolder, openExternalPath } });
  try {
    const session = await createCoordinatorSession(h, '跨盘符拒绝');
    const root = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    const currentRoot = path.parse(root).root.toLowerCase();
    const otherDriveRoot = ['C:\\', 'D:\\', 'E:\\', 'F:\\', 'G:\\', 'H:\\']
      .find(candidate => candidate.toLowerCase() !== currentRoot && fs.existsSync(candidate));
    if (!otherDriveRoot) return;
    const invoke = (channel: string, targetPath: string) => h.invoke(channel, { sessionId: session.id, targetPath });
    for (const channel of [
      IPC_CHANNELS.WORKBENCH_RESOLVE_FILE,
      IPC_CHANNELS.WORKBENCH_REVEAL_IN_FOLDER,
      IPC_CHANNELS.WORKBENCH_OPEN_EXTERNAL_PATH,
    ]) {
      const result = await invoke(channel, otherDriveRoot);
      assert.ok(!result.ok, channel + ' 不应放行其他盘符 ' + otherDriveRoot);
      assert.equal(result.error.code, 'VALIDATION_ERROR');
      assert.equal(revealInFolder.mock.calls.length, 0);
      assert.equal(openExternalPath.mock.calls.length, 0);
    }
  } finally {
    h.cleanup();
  }
});

test('工作台显示文件位置按会话解析规范路径，并按当前额外目录授权拒绝无权目标', async () => {
  const revealInFolder = vi.fn((_absPath: string) => undefined);
  const h = createIpcTestHarness({ workbench: { revealInFolder } });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const session = await createCoordinatorSession(h, '隔离显示文件位置');
    const workspace = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    const folder = path.join(workspace, '资料');
    const file = path.join(folder, '摘录.txt');
    const extra = path.resolve(h.runtime.layout.baseDataDir, '..', '额外资料');
    const extraFile = path.join(extra, '外部摘录.txt');
    const protectedFile = path.join(extra, '.env.test');
    const sqliteFile = path.join(workspace, '工作区样本.sqlite');
    fs.mkdirSync(folder);
    fs.mkdirSync(extra);
    const fixtures = [
      [file, '会话工作区的摘录'],
      [extraFile, '额外目录的摘录'],
      [protectedFile, '本地测试占位'],
      [sqliteFile, '按后缀检查预览例外的夹具'],
    ] as const;
    for (const [filePath, text] of fixtures) fs.writeFileSync(filePath, text, { flag: 'wx' });

    const channel = IPC_CHANNELS.WORKBENCH_REVEAL_IN_FOLDER;
    const reveal = (targetPath: string) => h.invoke(channel, { sessionId: session.id, targetPath });
    const expectDenied = async (
      input: unknown,
      code: string,
      message: RegExp,
      event?: Partial<IpcInvokeEventLike>,
    ) => {
      const before = revealInFolder.mock.calls.length;
      const receipt = await h.invoke(channel, input, event);
      assert.ok(!receipt.ok, `应拒绝 ${message.source}`);
      assert.equal(receipt.error.code, code);
      assert.match(receipt.error.message, message);
      assert.equal(revealInFolder.mock.calls.length, before, '拒绝时不能调用系统显示动作');
    };

    assert.deepEqual(await reveal('  资料/摘录.txt  '), { ok: true, data: { revealed: true, path: file } });
    assert.deepEqual(await reveal(workspace), { ok: true, data: { revealed: true, path: workspace } });
    assert.deepEqual(revealInFolder.mock.calls, [[file], [workspace]]);

    const valid = { sessionId: session.id, targetPath: file };
    await expectDenied(valid, 'APPROVAL_DENIED', /禁止非主 frame/, { senderFrame: { url: h.mainEvent.sender.getURL() } });
    await expectDenied({ ...valid, unexpected: true }, 'VALIDATION_ERROR', /参数校验失败/);
    await expectDenied({ ...valid, sessionId: 'missing-reveal-session' }, 'NOT_FOUND', /未找到 Session/);
    await expectDenied({ ...valid, targetPath: '资料/不存在.txt' }, 'NOT_FOUND', /未找到 Path/);
    const externalInput = { ...valid, targetPath: extraFile };
    await expectDenied(externalInput, 'VALIDATION_ERROR', /禁止跨出当前会话工作区/);

    assert.ok((await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [extra] })).ok);
    const canonicalExtraFile = fs.realpathSync.native(extraFile);
    assert.deepEqual(await reveal(extraFile), { ok: true, data: { revealed: true, path: canonicalExtraFile } });
    assert.deepEqual(revealInFolder.mock.calls, [[file], [workspace], [canonicalExtraFile]]);
    await expectDenied({ ...valid, targetPath: protectedFile }, 'VALIDATION_ERROR', /受保护路径/);
    await expectDenied({ ...valid, targetPath: sqliteFile }, 'VALIDATION_ERROR', /受保护路径/);

    assert.ok((await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [] })).ok);
    await expectDenied(externalInput, 'VALIDATION_ERROR', /禁止跨出当前会话工作区/);
    for (const [filePath, text] of fixtures) assert.equal(fs.readFileSync(filePath, 'utf8'), text);
    assert.deepEqual(h.runtime.storage.listFileChanges(session.id), []);
  } finally {
    h.cleanup();
  }
});

test('工作台显示文件位置等待授权窗口的宿主动作，并传回宿主失败', async () => {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const revealInFolder = vi.fn((_absPath: string) => gate);
  const h = createIpcTestHarness({ workbench: { revealInFolder } });
  try {
    const session = await createCoordinatorSession(h, '隔离显示回执');
    const workspace = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    const peer = h.addWindow(102).webContents;
    const peerEvent = { sender: peer, senderFrame: peer.mainFrame };
    const input = { sessionId: session.id, targetPath: workspace };
    const channel = IPC_CHANNELS.WORKBENCH_REVEAL_IN_FOLDER;
    let settled = false;
    const pending = h.invoke(channel, input, peerEvent).then(receipt => {
      settled = true;
      return receipt;
    });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(revealInFolder.mock.calls, [[workspace]]);
      assert.equal(settled, false, '宿主显示动作未完成时不能回成功');
    } finally {
      release();
      await pending;
    }
    assert.deepEqual(await pending, { ok: true, data: { revealed: true, path: workspace } });

    revealInFolder.mockRejectedValueOnce(new Error('隔离宿主无法显示目录'));
    const failed = await h.invoke(channel, input, peerEvent);
    assert.ok(!failed.ok, '宿主失败不能回成功');
    assert.equal(failed.error.code, 'INTERNAL_ERROR');
    assert.equal(failed.error.message, '隔离宿主无法显示目录');
    assert.deepEqual(revealInFolder.mock.calls, [[workspace], [workspace]]);
  } finally {
    h.cleanup();
  }
});

test('工作台显示文件位置在路径通过校验后检查宿主能力', async () => {
  const h = createIpcTestHarness();
  try {
    const session = await createCoordinatorSession(h, '隔离显示能力缺失');
    const reveal = (targetPath: string) => h.invoke(IPC_CHANNELS.WORKBENCH_REVEAL_IN_FOLDER, {
      sessionId: session.id,
      targetPath,
    });
    const missing = await reveal('不存在的文件.txt');
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'NOT_FOUND');
    assert.match(missing.error.message, /未找到 Path/);
    const unavailable = await reveal(h.runtime.layout.defaultWorkspaceDir);
    assert.ok(!unavailable.ok);
    assert.equal(unavailable.error.code, 'UNSUPPORTED');
    assert.match(unavailable.error.message, /当前桌面应用未提供该能力/);
  } finally {
    h.cleanup();
  }
});

test('工作台外开将会话中的规范路径交给宿主，并在受保护路径处拒绝', async () => {
  const openExternalPath = vi.fn(async (_absPath: string) => '');
  const h = createIpcTestHarness({ workbench: { openExternalPath } });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const workspace = path.resolve(h.runtime.layout.baseDataDir, '..', '外开项目');
    const folder = path.join(workspace, '资料');
    fs.mkdirSync(folder, { recursive: true });
    const session = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      title: '隔离外开路径', workspaceRoot: workspace,
    });
    assert.ok(session.ok, JSON.stringify(session));
    const file = path.join(folder, '外开 样本.txt');
    const protectedFile = path.join(workspace, '.env.test');
    fs.writeFileSync(file, '外开路径夹具', { flag: 'wx' });
    fs.writeFileSync(protectedFile, '受保护路径夹具', { flag: 'wx' });
    const open = (targetPath: string) => h.invoke(IPC_CHANNELS.WORKBENCH_OPEN_EXTERNAL_PATH, {
      sessionId: session.data.id, targetPath,
    });
    const canonicalFile = fs.realpathSync.native(file);
    const canonicalFolder = fs.realpathSync.native(folder);
    assert.deepEqual(await open('  资料/外开 样本.txt  '), {
      ok: true, data: { opened: true, path: canonicalFile },
    });
    assert.deepEqual(await open(folder), { ok: true, data: { opened: true, path: canonicalFolder } });
    assert.deepEqual(openExternalPath.mock.calls, [[canonicalFile], [canonicalFolder]], '宿主须收到规范路径');

    const denied = await open(protectedFile);
    assert.ok(!denied.ok);
    assert.equal(denied.error.code, 'VALIDATION_ERROR');
    assert.match(denied.error.message, /受保护路径/);
    assert.equal(openExternalPath.mock.calls.length, 2, '受保护路径不能交给系统默认程序');
    assert.equal(fs.readFileSync(file, 'utf8'), '外开路径夹具');
    assert.equal(fs.readFileSync(protectedFile, 'utf8'), '受保护路径夹具');
    assert.deepEqual(h.runtime.storage.listFileChanges(session.data.id), []);
  } finally {
    h.cleanup();
  }
});

test('工作台外开等待宿主结算，区分错误文本与异常并可重试', async () => {
  let release!: (result: string) => void;
  const gate = new Promise<string>(done => { release = done; });
  const openExternalPath = vi.fn(async (_absPath: string) => '').mockImplementationOnce(() => gate);
  const h = createIpcTestHarness({ workbench: { openExternalPath } });
  try {
    const session = await createCoordinatorSession(h, '隔离外开回执');
    const workspace = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    const peer = h.addWindow(102).webContents;
    const open = () => h.invoke(IPC_CHANNELS.WORKBENCH_OPEN_EXTERNAL_PATH, {
      sessionId: session.id, targetPath: workspace,
    }, { sender: peer, senderFrame: peer.mainFrame });
    let settled = false;
    const pending = open().then(receipt => {
      settled = true;
      return receipt;
    });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(openExternalPath.mock.calls, [[workspace]]);
      assert.equal(settled, false, '宿主外开尚未结算时不能回成功');
    } finally {
      release('没有可用的默认程序');
      await pending;
    }
    const failed = await pending;
    assert.ok(!failed.ok, '宿主返回错误文本时不能回成功');
    assert.equal(failed.error.code, 'VALIDATION_ERROR');
    assert.equal(failed.error.message, '系统默认程序打开失败：没有可用的默认程序');

    openExternalPath.mockRejectedValueOnce(new Error('隔离宿主外开异常'));
    const rejected = await open();
    assert.ok(!rejected.ok);
    assert.equal(rejected.error.code, 'INTERNAL_ERROR');
    assert.equal(rejected.error.message, '隔离宿主外开异常');
    assert.deepEqual(await open(), { ok: true, data: { opened: true, path: workspace } });
    assert.deepEqual(openExternalPath.mock.calls, [[workspace], [workspace], [workspace]]);
  } finally {
    h.cleanup();
  }
});

test('工作台外开在有效目标缺少宿主能力时明确返回不支持', async () => {
  const h = createIpcTestHarness();
  try {
    const session = await createCoordinatorSession(h, '隔离外开能力缺失');
    const open = (targetPath: string) => h.invoke(IPC_CHANNELS.WORKBENCH_OPEN_EXTERNAL_PATH, {
      sessionId: session.id, targetPath,
    });
    const missing = await open('不存在的外开目标.txt');
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'NOT_FOUND');
    assert.match(missing.error.message, /未找到 Path/);
    const workspace = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    assert.ok(fs.statSync(workspace).isDirectory());
    const unavailable = await open(workspace);
    assert.ok(!unavailable.ok, '缺少外开能力不能回成功');
    assert.equal(unavailable.error.code, 'UNSUPPORTED');
    assert.match(unavailable.error.message, /系统默认程序打开.*当前桌面应用未提供该能力/);
  } finally {
    h.cleanup();
  }
});

test('真实宿主保存与恢复历史写库失败和仅广播失败分开处理（含进程内桥接）', async () => {
  const h = createIpcTestHarness();
  const { service, storage, layout } = h.runtime;
  try {
    const session = service.createSession({ workspaceRoot: layout.defaultWorkspaceDir });
    const workspace = layout.defaultWorkspaceDir;

    // 1. 正常对照：保存再恢复 -> historyDelta = 2，均返回真实 ID，磁盘回到 before
    const okFile = path.join(workspace, 'control.txt');
    fs.writeFileSync(okFile, 'before');
    const okRaw = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, { sessionId: session.id, path: okFile });
    assert.ok(okRaw.ok);
    const startOk = storage.listFileChanges(session.id).length;
    const okEdit = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      sessionId: session.id, path: okFile, content: 'after', expectedBeforeHash: okRaw.data.sha256,
    });
    assert.ok(okEdit.ok && okEdit.data.id);
    const okRestore = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_RESTORE_CHANGE, {
      sessionId: session.id, changeId: okEdit.data.id,
    });
    assert.ok(okRestore.ok && okRestore.data.id);
    assert.equal(storage.listFileChanges(session.id).length - startOk, 2);
    assert.equal(fs.readFileSync(okFile, 'utf8'), 'before');

    // 2. 恢复时历史写库失败（X-01）：磁盘已恢复为 before，IPC 必须拒绝假成功并提示勿重复恢复，historyDelta = 1
    const restoreFile = path.join(workspace, 'restore-fail.txt');
    fs.writeFileSync(restoreFile, 'before');
    const rRaw = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, { sessionId: session.id, path: restoreFile });
    assert.ok(rRaw.ok);
    const startR = storage.listFileChanges(session.id).length;
    const rEdit = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      sessionId: session.id, path: restoreFile, content: 'after', expectedBeforeHash: rRaw.data.sha256,
    });
    assert.ok(rEdit.ok);
    const spyR = vi.spyOn(storage, 'recordFileChange').mockImplementationOnce(() => {
      throw new Error('simulated-restore-history-failure');
    });
    try {
      const failed = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_RESTORE_CHANGE, {
        sessionId: session.id, changeId: rEdit.data.id,
      });
      assert.ok(!failed.ok, '恢复写库失败不得返回成功');
      assert.equal(failed.error.code, 'VALIDATION_ERROR');
      assert.equal(failed.error.recoverable, false);
      assert.match(failed.error.message, /已恢复并核对一致/);
      assert.match(failed.error.message, /请勿重复执行恢复/);
      assert.match(String(failed.error.detail ?? ''), /simulated-restore-history-failure; snapshot=.*\.bin$/);
    } finally { spyR.mockRestore(); }
    assert.equal(fs.readFileSync(restoreFile, 'utf8'), 'before');
    assert.equal(storage.listFileChanges(session.id).length - startR, 1);

    // 3. 恢复仅广播/事件写入失败但写库成功：仍返回真实成功 ID，重读列表存在该条记录
    const notifyFile = path.join(workspace, 'restore-notify.txt');
    fs.writeFileSync(notifyFile, 'before');
    const nRaw = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, { sessionId: session.id, path: notifyFile });
    assert.ok(nRaw.ok);
    const startN = storage.listFileChanges(session.id).length;
    const nEdit = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      sessionId: session.id, path: notifyFile, content: 'after', expectedBeforeHash: nRaw.data.sha256,
    });
    assert.ok(nEdit.ok);
    const appendSpy = vi.spyOn(storage, 'appendRunEvent').mockImplementationOnce(() => {
      throw new Error('simulated-notify-failure');
    });
    try {
      const res = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_RESTORE_CHANGE, {
        sessionId: session.id, changeId: nEdit.data.id,
      });
      assert.ok(res.ok && res.data.id);
      assert.equal(fs.readFileSync(notifyFile, 'utf8'), 'before');
      assert.equal(storage.listFileChanges(session.id).length - startN, 2);
      assert.ok(storage.listFileChanges(session.id).some(c => c.id === res.data.id));
    } finally { appendSpy.mockRestore(); }

    // 4. 手工保存写盘后历史写库失败（IPC）：磁盘为 after，historyDelta = 0，报 writeAppliedRecordFailed + 快照线索
    const saveFile = path.join(workspace, 'save-fail.txt');
    fs.writeFileSync(saveFile, 'before');
    const sRaw = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, { sessionId: session.id, path: saveFile });
    assert.ok(sRaw.ok);
    const startS = storage.listFileChanges(session.id).length;
    const spyS = vi.spyOn(storage, 'recordFileChange').mockImplementationOnce(() => {
      throw new Error('simulated-save-history-failure');
    });
    try {
      const failed = await h.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
        sessionId: session.id, path: saveFile, content: 'after', expectedBeforeHash: sRaw.data.sha256,
      });
      assert.ok(!failed.ok);
      assert.equal(failed.error.code, 'VALIDATION_ERROR');
      assert.equal(failed.error.recoverable, false);
      assert.match(failed.error.message, /已在磁盘生效/);
      assert.match(failed.error.message, /请勿重试写入/);
      assert.match(String(failed.error.detail ?? ''), /simulated-save-history-failure; snapshot=.*\.bin$/);
    } finally { spyS.mockRestore(); }
    assert.equal(fs.readFileSync(saveFile, 'utf8'), 'after');
    assert.equal(storage.listFileChanges(session.id).length - startS, 0);

    // 5. 同源进程内桥接 createCoreRendererBridge(service).workbenchWriteFile：同样报 writeAppliedRecordFailed + 快照线索
    const bridgeFile = path.join(workspace, 'bridge-save-fail.txt');
    fs.writeFileSync(bridgeFile, 'before');
    const bridge = createCoreRendererBridge(service);
    const bRaw = await bridge.workbenchReadFileRaw({ sessionId: session.id, path: bridgeFile });
    const startB = storage.listFileChanges(session.id).length;
    const spyB = vi.spyOn(storage, 'recordFileChange').mockImplementationOnce(() => {
      throw new Error('simulated-bridge-history-failure');
    });
    let bridgeErr: unknown;
    try {
      await bridge.workbenchWriteFile({
        sessionId: session.id, path: bridgeFile, content: 'after-bridge', expectedBeforeHash: bRaw.sha256,
      });
    } catch (error) { bridgeErr = error; } finally { spyB.mockRestore(); }
    assert.ok(bridgeErr instanceof Error);
    assert.equal((bridgeErr as { code?: string }).code, 'VALIDATION_ERROR');
    assert.equal((bridgeErr as { recoverable?: boolean }).recoverable, false);
    assert.match(bridgeErr.message, /已在磁盘生效/);
    assert.match(String((bridgeErr as { detail?: string }).detail ?? ''), /simulated-bridge-history-failure; snapshot=.*\.bin$/);
    assert.equal(fs.readFileSync(bridgeFile, 'utf8'), 'after-bridge');
    assert.equal(storage.listFileChanges(session.id).length - startB, 0);
  } finally {
    h.cleanup();
  }
});
