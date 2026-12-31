import { seedBtwBranch } from './ipc-test-harness.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import type { Session, SessionSection } from '../../src/shared/contracts.js';
import { MutableClock } from '../core/test-helpers.js';
import { createIpcTestHarness, observeSessionDeletion, observeStoredDrafts, seedSessionDeletion, sqliteModule, type HarnessResult } from './ipc-test-harness.js';

test('SESSION_DELETE：默认软删并可恢复，显式永久删除及提交后通知', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const { storage, service, hookEngine } = h.runtime;
  const observer = observeSessionDeletion(h);
  const remove = vi.spyOn(service, 'deleteSession');
  const triggerHook = vi.spyOn(hookEngine, 'trigger');
  try {
    const { project, sessions } = seedSessionDeletion(h);
    const ids = sessions.map(session => session.id);
    const [main, side, other, otherSide] = ids.map(id => storage.getSession(id));
    assert.ok(main && side && other && otherSide);
    assert.deepEqual([main.kind, main.projectId, main.parentSessionId], ['main', project.id, null]);
    assert.deepEqual([side.kind, side.projectId, side.parentSessionId], ['side', project.id, main.id]);
    assert.deepEqual([otherSide.kind, otherSide.projectId, otherSide.parentSessionId], ['side', project.id, other.id]);
    const snapshot = () => ids.map(id => observer.read(id));
    const originals = snapshot();
    for (const [index, original] of originals.entries()) {
      assert.equal(original.session?.deleted_at, null);
      assert.equal(original.session?.draft_text, `${sessions[index]!.title}的草稿`);
      assert.deepEqual(original.draftAttachments, [{ path: `${ids[index]}-draft.txt`, kind: 'text' }]);
      assert.ok(Object.values(original.history).every(rows => rows.length === 1), '删除前各会话均有真实历史记录');
    }
    const notifications: Array<ReturnType<typeof snapshot>> = [];
    listChanged.mockImplementation(() => { notifications.push(snapshot()); });
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const projectInput = { projectId: project.id };
    const verifySideList = async (parentSessionId: string, expected: Session[]) => {
      assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId }),
        { ok: true, data: expected }, '侧列表须按原父会话返回当前记录');
    };
    const before = await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST, projectInput);
    assert.ok(before.ok);
    assert.deepEqual(before.data.map(session => session.id).sort(), [main.id, other.id].sort());
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_DELETED, projectInput), { ok: true, data: [] });
    await verifySideList(main.id, [side]);
    await verifySideList(other.id, [otherSide]);

    const deleteAndObserve = async (session: Session, permanent: boolean, label: string, sender: IpcInvokeEventLike, purgedSideIds: string[] = []) => {
      const position = ids.indexOf(session.id);
      const affectedIds = new Set([session.id, ...purgedSideIds]);
      const previous = snapshot();
      const previousNoticeCount = notifications.length;
      const previousVersion = observer.version();
      const input = permanent ? { sessionId: session.id, permanent: true } : { sessionId: ` ${session.id} ` };
      const reply = await h.invoke(IPC_CHANNELS.SESSION_DELETE, input, sender);
      const rows = snapshot();
      assert.deepEqual(reply, { ok: true, data: { deleted: true, permanent } }, `${label}须保留完整回执`);
      const unaffected = (records: ReturnType<typeof snapshot>) =>
        records.filter((_, index) => !affectedIds.has(ids[index]!));
      assert.deepEqual(unaffected(rows), unaffected(previous), `${label}须保留其他会话及其归属`);
      const stored = rows[position]!;
      if (permanent) {
        for (const id of affectedIds) {
          const index = ids.indexOf(id);
          assert.ok(previous[index]?.session, `${label}前会话 ${id} 须存在`);
          assert.deepEqual(rows[index], {
            session: null,
            history: { turns: [], messages: [], approvals: [], usage: [] },
            draftAttachments: null,
          }, `${label}须清除会话 ${id} 及其历史记录和草稿附件引用`);
        }
      } else {
        const deletedAt = stored.session?.deleted_at;
        assert.ok(typeof deletedAt === 'string' && Number.isFinite(Date.parse(deletedAt)), `${label}须写入删除标记`);
        const original = previous[position]!;
        assert.deepEqual(stored.session, { ...original.session, deleted_at: deletedAt }, `${label}须只更新目标的删除标记`);
        assert.deepEqual(stored.draftAttachments, original.draftAttachments, `${label}须保留草稿附件`);
        const approvals = stored.history.approvals.filter(row => row.tool_name !== 'session_delete');
        assert.deepEqual({ ...stored.history, approvals }, original.history, `${label}须保留目标历史记录`);
      }
      assert.notEqual(observer.version(), previousVersion, `${label}须产生可见的 SQLite 提交`);
      assert.deepEqual(notifications.slice(previousNoticeCount), [rows], `${label}须在数据库提交后通知一次列表`);
      return stored;
    };

    const mainDeleted = await deleteAndObserve(main, false, '主会话软删', h.mainEvent);
    const deletedMain = { ...main, deletedAt: mainDeleted.session?.deleted_at as string };
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST, projectInput), { ok: true, data: [other] });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_DELETED, projectInput), { ok: true, data: [deletedMain] });
    await verifySideList(main.id, [side]);
    await verifySideList(other.id, [otherSide]);

    const sideDeleted = await deleteAndObserve(side, false, '侧会话软删', allowed);
    await verifySideList(main.id, [{ ...side, deletedAt: sideDeleted.session?.deleted_at as string }]);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_DELETED, projectInput), { ok: true, data: [deletedMain] }, '已删除主列表须只包含主会话');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_RESTORE, { sessionId: side.id }, allowed), { ok: true, data: side });
    assert.deepEqual(observer.read(side.id).session, originals[1]!.session, '软删侧会话恢复后须读回原记录');
    await verifySideList(main.id, [side]);

    await deleteAndObserve(main, true, '主会话永久删除', h.mainEvent, [side.id]);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_GET, { sessionId: main.id }), { ok: true, data: null });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_DELETED, projectInput), { ok: true, data: [] });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST, projectInput), { ok: true, data: [other] });
    await verifySideList(main.id, []);
    await verifySideList(other.id, [otherSide]);
    await deleteAndObserve(otherSide, true, '侧会话永久删除', allowed);
    await verifySideList(other.id, []);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_GET, { sessionId: otherSide.id }), { ok: true, data: null });
    assert.deepEqual(observer.foreignKeyViolations(), []);
    assert.deepEqual(remove.mock.calls, [
      [{ sessionId: main.id }], [{ sessionId: side.id }],
      [{ sessionId: main.id, permanent: true }], [{ sessionId: otherSide.id, permanent: true }],
    ], '删除服务须收到规范标识和原永久删除选项');
    assert.equal(listChanged.mock.calls.length, 5, '四次删除和一次恢复须各发出一次列表通知');
    const expectedEnds = [
      [main, 'deleted'], [side, 'deleted'], [main, 'deleted_permanent'], [otherSide, 'deleted_permanent'],
    ] as const;
    assert.deepEqual(triggerHook.mock.calls, expectedEnds.map(([session, reason]) => [{
      event: 'SessionEnd', sessionId: session.id, workspaceRoot: session.workspaceRoot, payload: { reason },
    }]), '每次成功删除须按实际模式触发目标会话结束钩子');
  } finally {
    triggerHook.mockRestore();
    remove.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_DELETE：参数或鉴权拒绝无写入与通知，授权可重试', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const { service, hookEngine } = h.runtime;
  const observer = observeSessionDeletion(h);
  const remove = vi.spyOn(service, 'deleteSession');
  const triggerHook = vi.spyOn(hookEngine, 'trigger');
  try {
    const { sessions: [main, side, ...others] } = seedSessionDeletion(h);
    assert.ok(main && side);
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const initialVersion = observer.version();
    const calibration = { sessionId: main.id, permanent: false };
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_DELETE, calibration, allowed),
      { ok: true, data: { deleted: true, permanent: false } }, '显式 false 必须执行软删');
    assert.ok(observer.read(main.id).session?.deleted_at);
    assert.deepEqual(remove.mock.calls, [[calibration]], '须先证明授权窗口调用真实删除服务');
    assert.equal(listChanged.mock.calls.length, 1, '须先证明合法删除通知列表');
    assert.equal(triggerHook.mock.calls.length, 1, '须先证明合法删除触发会话结束');
    const committed = observer.version();
    assert.notEqual(committed, initialVersion, '须先证明只读连接能观测合法删除提交');
    const snapshot = () => [main, side, ...others].map(session => observer.read(session.id));
    const originals = snapshot();
    assert.equal(originals[1]!.session?.deleted_at, null);
    const untouched = (calls = [[calibration]]) => {
      assert.deepEqual(remove.mock.calls, calls, '被拒请求不得新增实际删除服务调用');
      assert.deepEqual(snapshot(), originals, '拒绝后会话、草稿及历史数据须保留原值');
      assert.equal(observer.version(), committed, '拒绝后不得新增 SQLite 提交');
      assert.equal(listChanged.mock.calls.length, 1, '拒绝后不得新增列表通知');
      assert.equal(triggerHook.mock.calls.length, 1, '拒绝后不得触发会话结束');
    };

    const request = { sessionId: side.id, permanent: true };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['缺少标识', { permanent: true }],
      ['空标识', { ...request, sessionId: '' }], ['空白标识', { ...request, sessionId: ' ' }],
      ['非字符串标识', { ...request, sessionId: 1 }], ['超长标识', { ...request, sessionId: 's'.repeat(129) }],
      ['空永久删除选项', { ...request, permanent: null }], ['字符串永久删除选项', { ...request, permanent: 'true' }],
      ['数字永久删除选项', { ...request, permanent: 1 }], ['额外字段', { ...request, confirmed: true }],
    ] as const;
    for (const [label, payload] of invalid) {
      const rejected = await h.invoke(IPC_CHANNELS.SESSION_DELETE, payload, allowed);
      assert.ok(!rejected.ok, `删除须拒绝${label}`);
      assert.equal(rejected.error.code, 'VALIDATION_ERROR', '删除须保留参数拒绝码');
      assert.match(rejected.error.message, /参数校验失败/);
      untouched();
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(IPC_CHANNELS.SESSION_DELETE, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '删除须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    untouched();
    const wrongFrame = await h.invoke(IPC_CHANNELS.SESSION_DELETE, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '删除须保留子帧拒绝消息');
    untouched();

    const missing = { sessionId: 'm'.repeat(128), permanent: true };
    assert.equal(observer.read(missing.sessionId).session, null);
    const notFound = await h.invoke(IPC_CHANNELS.SESSION_DELETE, missing, allowed);
    assert.deepEqual(notFound, {
      ok: false, error: { code: 'NOT_FOUND', message: `未找到 Session：${missing.sessionId}`, recoverable: false, detail: null },
    }, '删除查无会话须返回原错误回执');
    untouched([[calibration], [missing]]);

    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_DELETE, request, allowed),
      { ok: true, data: { deleted: true, permanent: true } }, '拒绝后授权窗口须能删除原目标');
    const final = snapshot();
    assert.equal(final[1]!.session, null);
    assert.deepEqual(final.filter((_, index) => index !== 1), originals.filter((_, index) => index !== 1));
    assert.notEqual(observer.version(), committed);
    assert.deepEqual(remove.mock.calls, [[calibration], [missing], [request]]);
    assert.equal(listChanged.mock.calls.length, 2);
    assert.equal(triggerHook.mock.calls.length, 2);
  } finally {
    triggerHook.mockRestore();
    remove.mockRestore();
    observer.close();
    h.cleanup();
  }
});

async function softDeleteForRestore(h: HarnessResult, sessions: Session[]) {
  for (const session of sessions) {
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_DELETE, { sessionId: session.id }),
      { ok: true, data: { deleted: true, permanent: false } }, '恢复夹具须通过真实 IPC 完成软删');
  }
}

test('SESSION_RESTORE：主侧会话独立恢复、完整回执及提交后通知', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const { service, storage } = h.runtime;
  const observer = observeSessionDeletion(h);
  const restore = vi.spyOn(service, 'restoreSession');
  try {
    const { project, sessions } = seedSessionDeletion(h);
    const ids = sessions.map(session => session.id);
    const [main, side, other, otherSide] = ids.map(id => storage.getSession(id));
    assert.ok(main && side && other && otherSide);
    assert.deepEqual([main.kind, main.projectId, main.parentSessionId], ['main', project.id, null]);
    assert.deepEqual([side.kind, side.projectId, side.parentSessionId], ['side', project.id, main.id]);
    assert.deepEqual([otherSide.kind, otherSide.projectId, otherSide.parentSessionId], ['side', project.id, other.id]);
    const snapshot = () => ids.map(id => observer.read(id));
    const original = snapshot();
    for (const [index, state] of original.entries()) {
      assert.equal(state.session?.deleted_at, null);
      assert.equal(state.session?.draft_text, `${sessions[index]!.title}的草稿`);
      assert.deepEqual(state.draftAttachments, [{ path: `${ids[index]}-draft.txt`, kind: 'text' }]);
      assert.ok(Object.values(state.history).every(rows => rows.length === 1), '恢复前各会话均有真实历史数据');
    }
    const projectInput = { projectId: project.id };
    const listMain = () => h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST, projectInput);
    const listDeleted = () => h.invoke(IPC_CHANNELS.SESSION_LIST_DELETED, projectInput);
    const listSide = (parentSessionId: string) => h.invoke(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId });
    const before = await listMain();
    assert.ok(before.ok);
    assert.deepEqual(before.data.map(session => session.id).sort(), [main.id, other.id].sort());
    assert.deepEqual(await listDeleted(), { ok: true, data: [] });
    assert.deepEqual(await listSide(main.id), { ok: true, data: [side] });
    assert.deepEqual(await listSide(other.id), { ok: true, data: [otherSide] });

    await softDeleteForRestore(h, [main, side]);
    const deleted = snapshot();
    const mainDeletedAt = deleted[0]?.session?.deleted_at;
    const sideDeletedAt = deleted[1]?.session?.deleted_at;
    assert.ok(typeof mainDeletedAt === 'string' && Number.isFinite(Date.parse(mainDeletedAt)));
    assert.ok(typeof sideDeletedAt === 'string' && Number.isFinite(Date.parse(sideDeletedAt)));
    const deletedSide = { ...side, deletedAt: sideDeletedAt };
    assert.deepEqual(await listMain(), { ok: true, data: [other] });
    assert.deepEqual(await listDeleted(), { ok: true, data: [{ ...main, deletedAt: mainDeletedAt }] });
    assert.deepEqual(await listSide(main.id), { ok: true, data: [deletedSide] });
    assert.deepEqual(deleted.slice(2), original.slice(2));
    assert.equal(listChanged.mock.calls.length, 2);
    listChanged.mockClear();
    const notifications: Array<ReturnType<typeof snapshot>> = [];
    listChanged.mockImplementation(() => { notifications.push(snapshot()); });
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };

    const restoreAndObserve = async (session: Session, label: string, sender: IpcInvokeEventLike) => {
      const position = ids.indexOf(session.id);
      const previous = snapshot();
      const noticeCount = notifications.length;
      const previousVersion = observer.version();
      const result = await h.invoke(IPC_CHANNELS.SESSION_RESTORE, { sessionId: `  ${session.id}  ` }, sender);
      const rows = snapshot();
      assert.equal(rows[position]?.session?.deleted_at, null, `${label}须清除已持久化的软删标记`);
      assert.deepEqual(rows[position], { ...previous[position]!, session: original[position]!.session }, `${label}须保留原归属、时间、草稿与历史`);
      assert.deepEqual(rows.filter((_, index) => index !== position), previous.filter((_, index) => index !== position), `${label}须保留其他会话状态`);
      assert.deepEqual(result, { ok: true, data: session }, `${label}须返回完整原会话`);
      assert.notEqual(observer.version(), previousVersion, `${label}须产生独立连接可见的提交`);
      assert.deepEqual(notifications.slice(noticeCount), [rows], `${label}须在提交后通知一次`);
    };

    const checkRestoredMainList = async () => {
      const restored = await listMain();
      assert.ok(restored.ok);
      const byId = (left: Session, right: Session) => left.id.localeCompare(right.id);
      assert.deepEqual(restored.data.sort(byId), [main, other].sort(byId));
    };
    await restoreAndObserve(main, '恢复主会话', allowed);
    await checkRestoredMainList();
    assert.deepEqual(await listDeleted(), { ok: true, data: [] });
    assert.deepEqual(await listSide(main.id), { ok: true, data: [deletedSide] });
    await restoreAndObserve(side, '恢复侧会话', h.mainEvent);
    await checkRestoredMainList();
    assert.deepEqual(await listDeleted(), { ok: true, data: [] });
    assert.deepEqual(await listSide(main.id), { ok: true, data: [side] });
    assert.deepEqual(await listSide(other.id), { ok: true, data: [otherSide] });
    assert.deepEqual(restore.mock.calls, [[main.id], [side.id]], '恢复须分派各自规范化的会话标识');
    assert.equal(listChanged.mock.calls.length, 2, '两次恢复各发出一次列表通知');
  } finally {
    restore.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_RESTORE：查无会话、参数或鉴权拒绝无写入与通知', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const { service, storage } = h.runtime;
  const observer = observeSessionDeletion(h);
  const restore = vi.spyOn(service, 'restoreSession');
  try {
    const { sessions } = seedSessionDeletion(h);
    const [main, side] = sessions.map(session => storage.getSession(session.id));
    assert.ok(main && side);
    await softDeleteForRestore(h, [main, side]);
    listChanged.mockClear();
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const initialVersion = observer.version();
    assert.ok(observer.read(main.id).session?.deleted_at);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_RESTORE, { sessionId: main.id }, allowed), { ok: true, data: main });
    assert.equal(observer.read(main.id).session?.deleted_at, null);
    assert.deepEqual(restore.mock.calls, [[main.id]], '须先确认授权副窗进入真实恢复服务');
    assert.equal(listChanged.mock.calls.length, 1, '须先确认合法恢复通知列表');
    const committed = observer.version();
    assert.notEqual(committed, initialVersion, '须先证明只读连接能观测合法恢复提交');
    const snapshot = () => sessions.map(session => observer.read(session.id));
    const original = snapshot();
    assert.ok(original[1]?.session?.deleted_at, '受拒目标须保持已软删状态');
    const untouched = (calls = [[main.id]]) => {
      assert.deepEqual(restore.mock.calls, calls, '拒绝后的恢复服务调用须与预期一致');
      assert.deepEqual(snapshot(), original, '拒绝后所有会话、草稿和历史须保持原值');
      assert.equal(observer.version(), committed, '恢复拒绝后不得新增 SQLite 提交');
      assert.equal(listChanged.mock.calls.length, 1, '恢复拒绝后不得新增列表通知');
    };

    const request = { sessionId: side.id };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['缺少标识', {}],
      ['空标识', { sessionId: '' }], ['空白标识', { sessionId: '  ' }],
      ['空值标识', { sessionId: null }], ['非字符串标识', { sessionId: 1 }],
      ['超长标识', { sessionId: 's'.repeat(129) }], ['额外字段', { ...request, permanent: true }],
    ] as const;
    for (const [label, payload] of invalid) {
      const rejected = await h.invoke(IPC_CHANNELS.SESSION_RESTORE, payload, allowed);
      assert.ok(!rejected.ok, `恢复须拒绝${label}`);
      assert.equal(rejected.error.code, 'VALIDATION_ERROR', '恢复须保留参数拒绝码');
      assert.match(rejected.error.message, /参数校验失败/);
      untouched();
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(IPC_CHANNELS.SESSION_RESTORE, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '恢复须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    untouched();
    const wrongFrame = await h.invoke(IPC_CHANNELS.SESSION_RESTORE, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '恢复须保留子帧拒绝消息');
    untouched();
    const missingFrame = await h.invoke(IPC_CHANNELS.SESSION_RESTORE, request, { sender: peer, senderFrame: null });
    assert.ok(!missingFrame.ok);
    assert.equal(missingFrame.error.code, 'APPROVAL_DENIED');
    assert.match(missingFrame.error.message, /senderFrame 缺失/, '恢复须拒绝缺失调用帧');
    untouched();

    const missing = { sessionId: 'm'.repeat(128) };
    assert.equal(observer.read(missing.sessionId).session, null);
    const notFound = await h.invoke(IPC_CHANNELS.SESSION_RESTORE, missing, allowed);
    assert.deepEqual(notFound, {
      ok: false, error: { code: 'NOT_FOUND', message: `未找到 Session：${missing.sessionId}`, recoverable: false, detail: null },
    }, '恢复查无会话须返回原错误回执');
    untouched([[main.id], [missing.sessionId]]);

    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_RESTORE, request, allowed), { ok: true, data: side }, '拒绝后须能恢复原目标');
    const retried = snapshot();
    const expected = original.map((state, index) => index === 1 ? { ...state, session: { ...state.session, deleted_at: null } } : state);
    assert.deepEqual(retried, expected, '授权重试须只清除原目标的软删标记');
    assert.notEqual(observer.version(), committed);
    assert.deepEqual(restore.mock.calls, [[main.id], [missing.sessionId], [side.id]]);
    assert.equal(listChanged.mock.calls.length, 2);
  } finally {
    restore.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('会话归档与已删除列表 IPC：按项目返回有序完整的主会话回执', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service, storage } = h.runtime;
  const listArchived = vi.spyOn(service, 'listArchivedSessions');
  const listDeleted = vi.spyOn(service, 'listDeletedSessions');
  const observer = observeStoredDrafts(h);
  try {
    const createProject = (name: string) => {
      const rootPath = path.join(layout.defaultWorkspaceDir, name);
      fs.mkdirSync(rootPath);
      return service.createProject({ name, rootPath });
    };
    const first = createProject('列表项目甲');
    const second = createProject('列表项目乙');
    const empty = createProject('列表空项目');
    const main = (title: string, project: typeof first | null = first) => service.createSession({
      title, projectId: project?.id ?? null, workspaceRoot: project?.rootPath ?? layout.defaultWorkspaceDir,
    });
    const active = main('项目甲活动会话');
    const olderArchive = main('项目甲较早归档');
    const tiedLower = main('项目甲同刻归档较早活动');
    const tiedHigher = main('项目甲同刻归档较新活动');
    const secondArchive = main('项目乙归档', second);
    const globalArchive = main('无项目归档', null);
    const olderDelete = main('项目甲较早软删');
    const archivedThenDeleted = main('项目甲归档后软删');
    const secondDelete = main('项目乙软删', second);
    const globalDelete = main('无项目软删', null);
    const sideArchive = seedBtwBranch(service, { parentSessionId: active.id, title: '已归档侧会话' });
    const sideDelete = seedBtwBranch(service, { parentSessionId: active.id, title: '已软删侧会话' });
    const member = (title: string) => storage.createSession({
      title, kind: 'member', parentSessionId: active.id, workspaceRoot: first.rootPath,
    });
    const memberArchive = member('已归档团队子会话');
    const memberDelete = member('已软删团队子会话');
    const archive = (session: Session) => storage.setSessionArchived(session.id, true);
    const remove = (session: Session) => storage.deleteSession(session.id);

    clock.advanceMs(1_000);
    archive(globalArchive);
    remove(globalDelete);
    archive(archivedThenDeleted);
    clock.advanceMs(1_000);
    archive(olderArchive);
    remove(olderDelete);
    clock.advanceMs(1_000);
    archive(tiedLower);
    archive(tiedHigher);
    archive(sideArchive);
    archive(memberArchive);
    remove(sideDelete);
    remove(memberDelete);
    clock.advanceMs(1_000);
    archive(secondArchive);
    remove(archivedThenDeleted);
    clock.advanceMs(1_000);
    remove(secondDelete);
    clock.advanceMs(1_000);
    storage.saveDraft(tiedHigher.id, '同刻归档内较新的活动与原草稿');
    clock.advanceMs(1_000);
    storage.saveDraft(olderArchive.id, '较早归档但活动更新');
    storage.saveDraft(olderDelete.id, '较早软删但活动更新');

    const stored = (session: Session) => {
      const record = storage.getSession(session.id);
      assert.ok(record, '列表夹具须从临时库读到原会话');
      return record;
    };
    const firstArchived = [tiedHigher, tiedLower, olderArchive].map(stored);
    const firstDeleted = [archivedThenDeleted, olderDelete].map(stored);
    const secondArchived = [stored(secondArchive)];
    const secondDeleted = [stored(secondDelete)];
    const allArchived = [...secondArchived, ...firstArchived, stored(globalArchive)];
    const allDeleted = [...secondDeleted, ...firstDeleted, stored(globalDelete)];
    assert.equal(firstArchived[0]!.archivedAt, firstArchived[1]!.archivedAt);
    assert.ok(firstArchived[0]!.updatedAt > firstArchived[1]!.updatedAt && firstArchived[2]!.updatedAt > firstArchived[0]!.updatedAt);
    assert.ok(firstDeleted[1]!.updatedAt > firstDeleted[0]!.updatedAt);
    assert.ok(firstDeleted[0]!.archivedAt && firstDeleted[0]!.deletedAt);
    assert.equal(stored(active).archivedAt, null);
    assert.equal(stored(active).deletedAt, null);
    const archivedChildren = [sideArchive, memberArchive].map(stored);
    const deletedChildren = [sideDelete, memberDelete].map(stored);
    assert.deepEqual(archivedChildren.map(child => child.kind), ['side', 'member']);
    assert.deepEqual(deletedChildren.map(child => child.kind), ['side', 'member']);
    for (const child of archivedChildren) {
      assert.ok(child.archivedAt && child.deletedAt === null && child.projectId === first.id);
      assert.equal(child.parentSessionId, active.id);
    }
    for (const child of deletedChildren) {
      assert.ok(child.deletedAt && child.projectId === first.id);
      assert.equal(child.parentSessionId, active.id);
    }
    assert.equal(stored(globalArchive).projectId, null);
    assert.equal(stored(globalDelete).projectId, null);
    const absent = 'p'.repeat(128);
    assert.equal(storage.getProject(absent), null);
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const committed = observer.version();
    const cases = [
      ['省略参数', undefined, null, allArchived, allDeleted],
      ['空对象', {}, null, allArchived, allDeleted],
      ['显式空项目', { projectId: null }, null, allArchived, allDeleted],
      ['项目甲', { projectId: ` ${first.id} ` }, first.id, firstArchived, firstDeleted],
      ['项目乙', { projectId: second.id }, second.id, secondArchived, secondDeleted],
      ['有效空项目', { projectId: empty.id }, empty.id, [], []],
      ['不存在的项目', { projectId: absent }, absent, [], []],
    ] as const;
    for (const [label, input, , archived, deleted] of cases) {
      assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_ARCHIVED, input, h.mainEvent),
        { ok: true, data: archived }, `归档列表须返回完整原回执（${label}）`);
      assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_DELETED, input, allowed),
        { ok: true, data: deleted }, `已删除列表须返回完整原回执（${label}）`);
    }
    const expectedCalls = cases.map(([, , projectId]) => [projectId]);
    assert.deepEqual(listArchived.mock.calls, expectedCalls, '归档服务须接收规范项目标识或空筛选');
    assert.deepEqual(listDeleted.mock.calls, expectedCalls, '已删除服务须接收规范项目标识或空筛选');
    assert.equal(observer.version(), committed, '两路列表读取不应提交数据变化');
  } finally {
    observer.close();
    listDeleted.mockRestore();
    listArchived.mockRestore();
    h.cleanup();
  }
});

test('会话归档与已删除列表 IPC：拒绝请求不分派列表服务', async () => {
  const h = createIpcTestHarness();
  const { layout, service, storage } = h.runtime;
  const listArchived = vi.spyOn(service, 'listArchivedSessions');
  const listDeleted = vi.spyOn(service, 'listDeletedSessions');
  try {
    const project = service.createProject({ name: '列表拒绝验收项目', rootPath: layout.defaultWorkspaceDir });
    const archived = service.createSession({ title: '已归档校准记录', projectId: project.id, workspaceRoot: project.rootPath });
    const deleted = service.createSession({ title: '已删除校准记录', projectId: project.id, workspaceRoot: project.rootPath });
    storage.setSessionArchived(archived.id, true);
    assert.deepEqual(storage.deleteSession(deleted.id), { deleted: true, permanent: false });
    const archivedRecord = storage.getSession(archived.id);
    const deletedRecord = storage.getSession(deleted.id);
    assert.ok(archivedRecord?.archivedAt && deletedRecord?.deletedAt);
    const request = { projectId: project.id };
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const routes = [
      { channel: IPC_CHANNELS.SESSION_LIST_ARCHIVED, label: '归档列表', session: archivedRecord },
      { channel: IPC_CHANNELS.SESSION_LIST_DELETED, label: '已删除列表', session: deletedRecord },
    ];
    const verifyAccepted = async () => {
      for (const { channel, label, session } of routes) {
        assert.deepEqual(await h.invoke(channel, request, allowed), { ok: true, data: [session] }, `${label}须从授权副窗读到真实记录`);
      }
    };
    await verifyAccepted();
    const baseline = [[project.id]];
    const checkCalls = (calls = baseline) => {
      assert.deepEqual(listArchived.mock.calls, calls, '归档列表拒绝后不得新增服务调用');
      assert.deepEqual(listDeleted.mock.calls, calls, '已删除列表拒绝后不得新增服务调用');
    };
    checkCalls();

    const invalid = [
      ['空请求', null], ['数组请求', []], ['非对象请求', true], ['空标识', { projectId: '' }],
      ['空白标识', { projectId: ' ' }], ['非字符串标识', { projectId: 1 }],
      ['超长标识', { projectId: 'p'.repeat(129) }], ['额外字段', { ...request, unexpected: true }],
    ] as const;
    const outsider = { ...peer };
    for (const { channel, label } of routes) {
      for (const [kind, payload] of invalid) {
        const reply = await h.invoke(channel, payload, allowed);
        assert.ok(!reply.ok, `${label}须拒绝${kind}`);
        assert.equal(reply.error.code, 'VALIDATION_ERROR', `${label}须保留参数拒绝码`);
        assert.match(reply.error.message, /参数校验失败/);
        checkCalls();
      }
      const deniedWindow = await h.invoke(channel, request, { sender: outsider, senderFrame: outsider.mainFrame });
      assert.ok(!deniedWindow.ok);
      assert.equal(deniedWindow.error.code, 'APPROVAL_DENIED', `${label}须保留窗口拒绝码`);
      assert.match(deniedWindow.error.message, /不属于受控窗口集合/);
      checkCalls();
      const deniedFrame = await h.invoke(channel, request, { sender: peer, senderFrame: { url: peer.getURL() } });
      assert.ok(!deniedFrame.ok);
      assert.equal(deniedFrame.error.code, 'APPROVAL_DENIED');
      assert.match(deniedFrame.error.message, /禁止非主 frame/, `${label}须保留子帧拒绝消息`);
      checkCalls();
      const missingFrame = await h.invoke(channel, request, { sender: peer, senderFrame: null });
      assert.ok(!missingFrame.ok);
      assert.equal(missingFrame.error.code, 'APPROVAL_DENIED');
      assert.match(missingFrame.error.message, /senderFrame 缺失/, `${label}须拒绝缺失调用帧`);
      checkCalls();
    }
    await verifyAccepted();
    checkCalls([...baseline, [project.id]]);
  } finally {
    listDeleted.mockRestore();
    listArchived.mockRestore();
    h.cleanup();
  }
});

test('SESSION_SECTION_LIST：按项目查询并保留全局分组、原排序和完整回执', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service, storage } = h.runtime;
  const listSections = vi.spyOn(service, 'listSessionSections');
  const observer = observeStoredDrafts(h);
  try {
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST, undefined, allowed),
      { ok: true, data: [] }, '未创建分组须返回空成功');
    const beforeSeed = observer.version();
    const createProject = (name: string) => {
      const rootPath = path.join(layout.defaultWorkspaceDir, name);
      fs.mkdirSync(rootPath);
      return service.createProject({ name, rootPath });
    };
    const first = createProject('分组项目甲');
    const second = createProject('分组项目乙');
    const empty = createProject('无分组项目');
    // 现有创建入口统一写入零排序值，直接为隔离夹具安排非零值以区分两级排序。
    const db = new sqliteModule.DatabaseSync(path.join(layout.storageDir, 'jiushililu.db'));
    const sections = (() => {
      try {
        const update = db.prepare('UPDATE session_sections SET sort_order = ? WHERE id = ?');
        const read = db.prepare('SELECT id, project_id, name, sort_order, created_at, updated_at FROM session_sections WHERE id = ?');
        const create = (name: string, projectId: string | null, sortOrder: number) => {
          const created = service.createSessionSection({ name, projectId });
          clock.advanceMs(1_000);
          assert.equal(created.sortOrder, 0);
          if (sortOrder !== 0) assert.equal(update.run(sortOrder, created.id).changes, 1);
          const stored = read.get(created.id);
          assert.ok(stored);
          assert.deepEqual({ ...stored }, {
            id: created.id, project_id: projectId, name, sort_order: sortOrder,
            created_at: created.createdAt, updated_at: created.updatedAt,
          });
          return { ...created, sortOrder };
        };
        const earlierHigh = create('较早创建的高排序值分组', first.id, 2);
        const globalFirst = create('同名分组', null, 1);
        const firstTied = create('同名分组', first.id, 1);
        const other = create('项目乙分组', second.id, 0);
        const secondTied = create('同排序值较晚创建', first.id, 1);
        const globalSecond = create('全局低排序值分组', null, 0);
        assert.ok(earlierHigh.createdAt < firstTied.createdAt && earlierHigh.sortOrder > firstTied.sortOrder);
        assert.ok(firstTied.createdAt < secondTied.createdAt && firstTied.sortOrder === secondTied.sortOrder);
        assert.ok(other.createdAt < globalSecond.createdAt && other.sortOrder === globalSecond.sortOrder);
        return {
          all: [other, globalSecond, globalFirst, firstTied, secondTied, earlierHigh],
          first: [firstTied, secondTied, earlierHigh],
          second: [other],
        };
      } finally {
        db.close();
      }
    })();
    const committed = observer.version();
    assert.notEqual(committed, beforeSeed, '独立连接须能读到夹具提交');
    const absent = 'p'.repeat(128);
    assert.equal(storage.getProject(absent), null);
    const cases = [
      ['省略参数', undefined, null, sections.all],
      ['空对象', {}, null, sections.all],
      ['显式空筛选', { projectId: null }, null, sections.all],
      ['项目甲', { projectId: ` ${first.id} ` }, first.id, sections.first],
      ['项目乙', { projectId: second.id }, second.id, sections.second],
      ['无分组项目', { projectId: empty.id }, empty.id, []],
      ['不存在的项目', { projectId: absent }, absent, []],
    ] as const;
    for (const [label, input, , rows] of cases) {
      assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST, input, h.mainEvent),
        { ok: true, data: rows }, `分组列表须返回完整原回执（${label}）`);
    }
    assert.deepEqual(listSections.mock.calls, [[null], ...cases.map(([, , projectId]) => [projectId])],
      '分组列表服务须收到规范项目标识或空筛选');
    assert.equal(observer.version(), committed, '分组列表读取不得提交数据变化');
  } finally {
    observer.close();
    listSections.mockRestore();
    h.cleanup();
  }
});

test('SESSION_SECTION_LIST：参数或鉴权拒绝后不新增列表服务调用', async () => {
  const h = createIpcTestHarness();
  const { layout, service } = h.runtime;
  const listSections = vi.spyOn(service, 'listSessionSections');
  try {
    const project = service.createProject({ name: '分组列表拒绝验收项目', rootPath: layout.defaultWorkspaceDir });
    const section = service.createSessionSection({ name: '项目内校准分组', projectId: project.id });
    const global = service.createSessionSection({ name: '全局校准分组', projectId: null });
    assert.equal(section.projectId, project.id);
    assert.equal(global.projectId, null);
    const request = { projectId: project.id };
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const accepted = { ok: true, data: [section] };
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST, request, allowed), accepted,
      '须先证明授权副窗可读到真实项目分组');
    const baseline = [[project.id]];
    const checkCalls = () => assert.deepEqual(listSections.mock.calls, baseline, '分组列表拒绝后不得新增服务调用');
    checkCalls();
    const invalid = [
      ['空请求', null], ['数组请求', []], ['非对象请求', true], ['空标识', { projectId: '' }],
      ['空白标识', { projectId: ' ' }], ['非字符串标识', { projectId: 1 }],
      ['超长标识', { projectId: 'p'.repeat(129) }], ['额外字段', { ...request, unexpected: true }],
    ] as const;
    for (const [kind, payload] of invalid) {
      const rejected = await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST, payload, allowed);
      assert.ok(!rejected.ok, `分组列表须拒绝${kind}`);
      assert.equal(rejected.error.code, 'VALIDATION_ERROR', '分组列表须保留参数拒绝码');
      assert.match(rejected.error.message, /参数校验失败/);
      checkCalls();
    }
    const outsider = { ...peer };
    const wrongWindow = await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '分组列表须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    checkCalls();
    const wrongFrame = await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '分组列表须保留子帧拒绝消息');
    checkCalls();
    const missingFrame = await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST, request, { sender: peer, senderFrame: null });
    assert.ok(!missingFrame.ok);
    assert.equal(missingFrame.error.code, 'APPROVAL_DENIED');
    assert.match(missingFrame.error.message, /senderFrame 缺失/, '分组列表须拒绝缺失调用帧');
    checkCalls();
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST, request, allowed), accepted,
      '拒绝后授权重试须保留原回执');
    assert.deepEqual(listSections.mock.calls, [...baseline, [project.id]]);
  } finally {
    listSections.mockRestore();
    h.cleanup();
  }
});

function observeStoredSections(h: HarnessResult) {
  const db = new sqliteModule.DatabaseSync(path.join(h.runtime.layout.storageDir, 'jiushililu.db'), { readOnly: true });
  const rows = db.prepare(`SELECT id, project_id AS projectId, name, sort_order AS sortOrder,
    created_at AS createdAt, updated_at AS updatedAt FROM session_sections ORDER BY created_at, id`);
  const projects = db.prepare('SELECT * FROM projects ORDER BY id');
  const dataVersion = db.prepare('PRAGMA data_version');
  return {
    readAll: () => rows.all().map(row => ({ ...row })),
    readProjects: () => projects.all(),
    version() {
      const value = dataVersion.get()?.data_version;
      assert.equal(typeof value, 'number');
      return value;
    },
    close: () => db.close(),
  };
}

test('SESSION_SECTION_CREATE：项目与全局分组落库，保留完整回执并拒绝同范围重名', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service } = h.runtime;
  const createSection = vi.spyOn(service, 'createSessionSection');
  const observer = observeStoredSections(h);
  try {
    const first = service.createProject({ name: '创建验收项目甲', rootPath: layout.defaultWorkspaceDir });
    const secondRoot = path.join(layout.defaultWorkspaceDir, '项目乙');
    fs.mkdirSync(secondRoot);
    const second = service.createProject({ name: '创建验收项目乙', rootPath: secondRoot });
    assert.notEqual(first.id, second.id);
    assert.deepEqual(observer.readAll(), []);
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const sharedName = '同名分组';
    const longest = '长'.repeat(40);
    const cases = [
      ['项目甲创建', { name: ` ${sharedName} `, projectId: ` ${first.id} ` }, { name: sharedName, projectId: first.id }, h.mainEvent],
      ['项目乙同名创建', { name: sharedName, projectId: second.id }, { name: sharedName, projectId: second.id }, allowed],
      ['省略项目的全局同名创建', { name: ` ${sharedName} ` }, { name: sharedName }, allowed],
      ['显式空归属创建', { name: '全局显式空归属', projectId: null }, { name: '全局显式空归属', projectId: null }, h.mainEvent],
      ['最短名称创建', { name: ' 组 ', projectId: first.id }, { name: '组', projectId: first.id }, allowed],
      ['最长名称创建', { name: ` ${longest} `, projectId: first.id }, { name: longest, projectId: first.id }, allowed],
    ] as const;
    const persisted: SessionSection[] = [];
    for (const [label, input, normalized, sender] of cases) {
      clock.advanceMs(1_000);
      const before = observer.version();
      const reply = await h.invoke<SessionSection>(IPC_CHANNELS.SESSION_SECTION_CREATE, input, sender);
      assert.ok(reply.ok, `${label}须成功`);
      assert.ok(typeof reply.data?.id === 'string' && reply.data.id.trim().length > 0, `${label}须有分组标识`);
      const expected: SessionSection = {
        id: reply.data.id, projectId: 'projectId' in normalized ? normalized.projectId : null, name: normalized.name,
        sortOrder: 0, createdAt: clock.nowIso(), updatedAt: clock.nowIso(),
      };
      assert.deepEqual(reply, { ok: true, data: expected }, `${label}须返回完整原回执`);
      persisted.push(expected);
      assert.deepEqual(observer.readAll(), persisted, `${label}须独立读库确认新增分组`);
      assert.notEqual(observer.version(), before, `${label}须产生独立连接可见的提交`);
    }
    assert.equal(new Set(persisted.map(row => row.id)).size, cases.length);
    assert.deepEqual(createSection.mock.calls, cases.map(([, , normalized]) => [normalized]),
      '创建服务须收到去除首尾空白的名称和项目标识');

    const committed = observer.version();
    const attempted = [{ projectId: first.id, name: sharedName }, { projectId: null, name: sharedName }];
    for (const input of attempted) {
      const reply = await h.invoke(IPC_CHANNELS.SESSION_SECTION_CREATE, { ...input, name: ` ${input.name} ` }, allowed);
      assert.deepEqual(reply, {
        ok: false, error: { code: 'VALIDATION_ERROR', message: `已存在同名分组：${sharedName}`, recoverable: true, detail: null },
      }, '同范围重名须保留完整拒绝回执');
      assert.deepEqual(observer.readAll(), persisted, '同范围重名后须保留原有分组');
      assert.equal(observer.version(), committed, '同范围重名不得提交数据变化');
    }
    assert.deepEqual(createSection.mock.calls, [
      ...cases.map(([, , normalized]) => [normalized]), ...attempted.map(input => [input]),
    ]);
  } finally {
    observer.close();
    createSection.mockRestore();
    h.cleanup();
  }
});

test('SESSION_SECTION_CREATE：参数或鉴权拒绝后无新增分组，授权可重试', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service, storage } = h.runtime;
  const createSection = vi.spyOn(service, 'createSessionSection');
  const observer = observeStoredSections(h);
  try {
    const project = service.createProject({ name: '分组创建拒绝验收', rootPath: layout.defaultWorkspaceDir });
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const channel = IPC_CHANNELS.SESSION_SECTION_CREATE;
    const calibration = { name: '已落库的校准分组', projectId: project.id };
    assert.deepEqual(observer.readAll(), []);
    const prior = observer.version();
    const accepted = await h.invoke<SessionSection>(channel, calibration, allowed);
    assert.ok(accepted.ok && accepted.data.projectId === project.id && accepted.data.name === calibration.name);
    const baseline = observer.readAll();
    assert.deepEqual(baseline, [accepted.data], '须先确认授权副窗实际落库');
    const committed = observer.version();
    assert.notEqual(committed, prior, '须先证明只读连接能观测创建提交');
    assert.deepEqual(createSection.mock.calls, [[calibration]], '须先确认授权副窗调用真实创建服务');
    const untouched = (calls = [[calibration]]) => {
      assert.deepEqual(observer.readAll(), baseline, '分组创建拒绝后不得新增或修改分组');
      assert.equal(observer.version(), committed, '分组创建拒绝后不得新增 SQLite 提交');
      assert.deepEqual(createSection.mock.calls, calls, '分组创建拒绝后的服务调用须与预期一致');
    };

    const request = { name: '授权重试分组', projectId: project.id };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []],
      ['缺少名称', { projectId: project.id }], ['空名称', { ...request, name: '' }, /分组名称不能为空/],
      ['空白名称', { ...request, name: ' \t ' }, /分组名称不能为空/], ['非字符串名称', { ...request, name: 1 }],
      ['超长名称', { ...request, name: '长'.repeat(41) }, /分组名称不能超过 40 个字符/],
      ['空白项目标识', { ...request, projectId: ' ' }], ['非字符串项目标识', { ...request, projectId: 1 }],
      ['超长项目标识', { ...request, projectId: 'p'.repeat(129) }], ['额外字段', { ...request, sortOrder: 2 }],
    ] as const;
    for (const [label, payload, message] of invalid) {
      const reply = await h.invoke(channel, payload, allowed);
      assert.ok(!reply.ok, `分组创建须拒绝${label}`);
      assert.equal(reply.error.code, 'VALIDATION_ERROR', '分组创建须保留参数拒绝码');
      assert.match(reply.error.message, /参数校验失败/);
      if (message) assert.match(reply.error.message, message, `分组创建须保留${label}消息`);
      untouched();
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(channel, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '分组创建须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    untouched();
    const wrongFrame = await h.invoke(channel, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '分组创建须保留子帧拒绝消息');
    untouched();
    const missingFrame = await h.invoke(channel, request, { sender: peer, senderFrame: null });
    assert.ok(!missingFrame.ok);
    assert.equal(missingFrame.error.code, 'APPROVAL_DENIED');
    assert.match(missingFrame.error.message, /senderFrame 缺失/, '分组创建须拒绝缺失调用帧');
    untouched();

    const missingProject = { ...request, projectId: 'p'.repeat(128) };
    assert.equal(storage.getProject(missingProject.projectId), null);
    const missing = await h.invoke(channel, missingProject, allowed);
    assert.ok(!missing.ok, '不存在的项目不得创建分组');
    const attempted = [[calibration], [missingProject]];
    untouched(attempted);

    clock.advanceMs(1_000);
    const retried = await h.invoke<SessionSection>(channel, request, allowed);
    assert.ok(retried.ok && retried.data.name === request.name && retried.data.projectId === project.id);
    assert.deepEqual(observer.readAll(), [...baseline, retried.data], '授权重试须只新增一条目标分组');
    assert.notEqual(observer.version(), committed);
    assert.deepEqual(createSection.mock.calls, [...attempted, [request]]);
  } finally {
    observer.close();
    createSection.mockRestore();
    h.cleanup();
  }
});

test('SESSION_SECTION_RENAME：保留原归属和完整回执，拒绝同范围重名', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service } = h.runtime;
  const observer = observeStoredSections(h);
  const rename = vi.spyOn(service, 'renameSessionSection');
  try {
    const project = service.createProject({ name: '改名验收项目甲', rootPath: layout.defaultWorkspaceDir });
    const otherRoot = path.join(layout.defaultWorkspaceDir, '项目乙');
    fs.mkdirSync(otherRoot);
    const other = service.createProject({ name: '改名验收项目乙', rootPath: otherRoot });
    const create = (name: string, projectId: string | null) => {
      clock.advanceMs(1_000);
      return service.createSessionSection({ name, projectId });
    };
    const nameInUse = '同名校验';
    let projectSection = create('项目待改名', project.id);
    const projectNeighbor = create('项目已用名称', project.id);
    let globalSection = create('全局待改名', null);
    const globalNeighbor = create('全局已用名称', null);
    const otherSection = create(nameInUse, other.id);
    // 新建分组的排序值为零。为两类目标预置非零值，检验改名是否保留原排序。
    const db = new sqliteModule.DatabaseSync(path.join(layout.storageDir, 'jiushililu.db'));
    try {
      const setSortOrder = db.prepare('UPDATE session_sections SET sort_order = ? WHERE id = ?');
      assert.equal(setSortOrder.run(2, projectSection.id).changes, 1);
      assert.equal(setSortOrder.run(3, globalSection.id).changes, 1);
      projectSection = { ...projectSection, sortOrder: 2 };
      globalSection = { ...globalSection, sortOrder: 3 };
    } finally {
      db.close();
    }
    const expected = () => [projectSection, projectNeighbor, globalSection, globalNeighbor, otherSection];
    assert.deepEqual(observer.readAll(), expected());
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };

    const apply = async (section: SessionSection, name: string, label: string, sender: IpcInvokeEventLike) => {
      clock.advanceMs(1_000);
      const before = observer.version();
      const result = await h.invoke(IPC_CHANNELS.SESSION_SECTION_RENAME,
        { sectionId: ` ${section.id} `, name: ` ${name} ` }, sender);
      const updated = { ...section, name, updatedAt: clock.nowIso() };
      assert.deepEqual(result, { ok: true, data: updated }, `${label}须返回完整原回执`);
      assert.notEqual(observer.version(), before, `${label}须产生独立连接可见的提交`);
      assert.deepEqual(observer.readAll(), expected().map(row => row.id === section.id ? updated : row),
        `${label}须仅持久化目标的名称和更新时间`);
      return updated;
    };
    projectSection = await apply(projectSection, nameInUse, '跨项目同名改名', h.mainEvent);
    globalSection = await apply(globalSection, nameInUse, '全局沿用项目同名', allowed);
    projectSection = await apply(projectSection, '组', '最短名称改名', allowed);
    const longest = '长'.repeat(40);
    globalSection = await apply(globalSection, longest, '最长名称改名', h.mainEvent);
    globalSection = await apply(globalSection, longest, '重复提交原名', allowed);
    assert.deepEqual(rename.mock.calls, [
      [{ sectionId: projectSection.id, name: nameInUse }], [{ sectionId: globalSection.id, name: nameInUse }],
      [{ sectionId: projectSection.id, name: '组' }], [{ sectionId: globalSection.id, name: longest }],
      [{ sectionId: globalSection.id, name: longest }],
    ], '改名服务须收到规范化的分组标识与名称');

    const before = observer.version();
    const duplicates = [[projectSection, projectNeighbor], [globalSection, globalNeighbor]] as const;
    for (const [section, duplicate] of duplicates) {
      const result = await h.invoke(IPC_CHANNELS.SESSION_SECTION_RENAME,
        { sectionId: section.id, name: ` ${duplicate.name} ` }, allowed);
      assert.deepEqual(result, {
        ok: false, error: { code: 'VALIDATION_ERROR', message: `已存在同名分组：${duplicate.name}`, recoverable: true, detail: null },
      }, '同范围重名须保留完整改名拒绝回执');
      assert.deepEqual(observer.readAll(), expected(), '分组重名后须保留原有记录');
      assert.equal(observer.version(), before, '分组重名不得提交数据变化');
    }
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST, { projectId: project.id }),
      { ok: true, data: [projectNeighbor, projectSection] });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST, undefined),
      { ok: true, data: [projectNeighbor, globalNeighbor, otherSection, projectSection, globalSection] });
  } finally {
    observer.close();
    rename.mockRestore();
    h.cleanup();
  }
});

test('SESSION_SECTION_RENAME：查无分组、参数及鉴权拒绝无写入，授权可重试', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service } = h.runtime;
  const observer = observeStoredSections(h);
  const rename = vi.spyOn(service, 'renameSessionSection');
  try {
    const project = service.createProject({ name: '改名拒绝验收项目', rootPath: layout.defaultWorkspaceDir });
    const section = service.createSessionSection({ name: '待改名分组', projectId: project.id });
    clock.advanceMs(1_000);
    const global = service.createSessionSection({ name: '保留的全局分组' });
    assert.deepEqual(observer.readAll(), [section, global]);
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const channel = IPC_CHANNELS.SESSION_SECTION_RENAME;
    const calibration = { sectionId: section.id, name: '可读回的校准名称' };
    clock.advanceMs(1_000);
    const prior = observer.version();
    const updated = { ...section, name: calibration.name, updatedAt: clock.nowIso() };
    assert.deepEqual(await h.invoke(channel, calibration, allowed), { ok: true, data: updated });
    const baseline = observer.readAll();
    assert.deepEqual(baseline, [updated, global], '须先确认授权副窗的改名已提交');
    const committed = observer.version();
    assert.notEqual(committed, prior, '须先证明只读连接能观测改名提交');
    assert.deepEqual(rename.mock.calls, [[calibration]], '须先确认授权副窗调用真实改名服务');
    const untouched = (calls = [[calibration]]) => {
      assert.deepEqual(observer.readAll(), baseline, '分组改名拒绝后不得新增或修改分组');
      assert.equal(observer.version(), committed, '分组改名拒绝后不得新增 SQLite 提交');
      assert.deepEqual(rename.mock.calls, calls, '分组改名拒绝后的服务调用须与预期一致');
    };

    const request = { sectionId: section.id, name: '授权重试名称' };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['缺少分组标识', { name: request.name }],
      ['空分组标识', { ...request, sectionId: '' }], ['空白分组标识', { ...request, sectionId: ' ' }],
      ['非字符串分组标识', { ...request, sectionId: 1 }], ['超长分组标识', { ...request, sectionId: 's'.repeat(129) }],
      ['缺少名称', { sectionId: section.id }], ['空名称', { ...request, name: '' }, /分组名称不能为空/],
      ['空白名称', { ...request, name: ' \t ' }, /分组名称不能为空/], ['非字符串名称', { ...request, name: 1 }],
      ['超长名称', { ...request, name: '长'.repeat(41) }, /分组名称不能超过 40 个字符/],
      ['额外字段', { ...request, projectId: null }],
    ] as const;
    for (const [label, payload, message] of invalid) {
      const result = await h.invoke(channel, payload, allowed);
      assert.ok(!result.ok, `分组改名须拒绝${label}`);
      assert.equal(result.error.code, 'VALIDATION_ERROR', '分组改名须保留参数拒绝码');
      assert.match(result.error.message, /参数校验失败/);
      if (message) assert.match(result.error.message, message, `分组改名须保留${label}消息`);
      untouched();
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(channel, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '分组改名须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    untouched();
    const wrongFrame = await h.invoke(channel, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '分组改名须保留子帧拒绝消息');
    untouched();
    const missingFrame = await h.invoke(channel, request, { sender: peer, senderFrame: null });
    assert.ok(!missingFrame.ok);
    assert.equal(missingFrame.error.code, 'APPROVAL_DENIED');
    assert.match(missingFrame.error.message, /senderFrame 缺失/, '分组改名须拒绝缺失调用帧');
    untouched();

    const missing = { ...request, sectionId: 's'.repeat(128) };
    assert.ok(baseline.every(row => row.id !== missing.sectionId));
    assert.deepEqual(await h.invoke(channel, { ...missing, sectionId: ` ${missing.sectionId} ` }, allowed), {
      ok: false, error: { code: 'NOT_FOUND', message: `未找到 SessionSection：${missing.sectionId}`, recoverable: false, detail: null },
    }, '分组改名查无目标须返回原错误回执');
    const attempted = [[calibration], [missing]];
    untouched(attempted);

    clock.advanceMs(1_000);
    const retried = { ...updated, name: request.name, updatedAt: clock.nowIso() };
    assert.deepEqual(await h.invoke(channel, request, allowed), { ok: true, data: retried }, '授权重试须正常改名');
    assert.deepEqual(observer.readAll(), [retried, global], '授权重试须只修改目标分组');
    assert.notEqual(observer.version(), committed);
    assert.deepEqual(rename.mock.calls, [...attempted, [request]]);
  } finally {
    observer.close();
    rename.mockRestore();
    h.cleanup();
  }
});

test('SESSION_SECTION_DELETE：移除项目或全局分组，组内会话保留并回到未分组', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service } = h.runtime;
  const sections = observeStoredSections(h);
  const sessions = observeSessionDeletion(h);
  const remove = vi.spyOn(service, 'deleteSessionSection');
  try {
    const { project, sessions: [main, side, other, otherSide] } = seedSessionDeletion(h);
    assert.ok(main && side && other && otherSide);
    const secondRoot = path.join(layout.defaultWorkspaceDir, '项目乙');
    fs.mkdirSync(secondRoot);
    const secondProject = service.createProject({ name: '分组删除验收项目乙', rootPath: secondRoot });
    const secondMain = service.createSession({ title: '其他项目的全局组成员', projectId: secondProject.id, workspaceRoot: secondRoot });
    const standalone = service.createSession({ title: '无项目的全局组成员', projectId: null, workspaceRoot: layout.defaultWorkspaceDir });
    const createSection = (name: string, projectId: string | null) => {
      clock.advanceMs(1_000);
      return service.createSessionSection({ name, projectId });
    };
    const projectSection = createSection('待删除项目分组', project.id);
    const globalSection = createSection('待删除全局分组', null);
    const retained = createSection('原样保留的项目分组', project.id);
    const membership = [
      [main, projectSection.id], [side, projectSection.id], [other, globalSection.id],
      [otherSide, retained.id], [secondMain, globalSection.id], [standalone, globalSection.id],
    ] as const;
    const [groupedMain, groupedSide, groupedOther, groupedOtherSide, groupedSecondMain] = membership.map(([session, sectionId]) => {
      const assigned = service.moveSessionToSection({ sessionId: session.id, sectionId });
      assert.equal(assigned.sectionId, sectionId);
      return assigned;
    });
    assert.ok(groupedMain && groupedSide && groupedOther && groupedOtherSide && groupedSecondMain);
    const readSessions = () => membership.map(([session]) => sessions.read(session.id));
    assert.deepEqual(readSessions().map(({ session }) => [session?.id, session?.project_id, session?.parent_session_id, session?.section_id]),
      membership.map(([session, sectionId]) => [session.id, session.projectId, session.parentSessionId, sectionId]),
      '删除前独立读库须确认项目、父会话及组内成员');
    for (const item of readSessions().slice(0, 4)) {
      assert.ok(item.session?.draft_text && Array.isArray(item.draftAttachments) && item.draftAttachments.length > 0);
      assert.ok(Object.values(item.history).every(rows => rows.length === 1), '删除前须有可核对的会话历史');
    }
    assert.deepEqual(sections.readAll(), [projectSection, globalSection, retained]);
    const originalProjects = sections.readProjects();
    assert.deepEqual(originalProjects.map(row => row.id), [project.id, secondProject.id].sort());
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const cases = [
      [projectSection, '删除项目分组', h.mainEvent],
      [globalSection, '删除全局分组', allowed],
    ] as const;
    for (const [section, label, sender] of cases) {
      const originalSections = sections.readAll();
      const originalSessions = readSessions();
      const version = sections.version();
      const reply = await h.invoke(IPC_CHANNELS.SESSION_SECTION_DELETE, { sectionId: ` ${section.id} ` }, sender);
      assert.deepEqual(reply, { ok: true, data: { deleted: true } }, `${label}须保留完整删除回执`);
      assert.deepEqual(sections.readAll(), originalSections.filter(row => row.id !== section.id), `${label}须只移除目标分组`);
      assert.deepEqual(readSessions(), originalSessions.map(row => row.session?.section_id === section.id
        ? { ...row, session: { ...row.session, section_id: null } }
        : row), `${label}须只解除组内会话的分组归属`);
      assert.deepEqual(sections.readProjects(), originalProjects, `${label}须保留原项目记录`);
      assert.notEqual(sections.version(), version, `${label}须产生独立连接可见的提交`);
    }
    assert.deepEqual(remove.mock.calls, [[{ sectionId: projectSection.id }], [{ sectionId: globalSection.id }]],
      '删除服务须收到去首尾空白的分组标识');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_SECTION_LIST), { ok: true, data: [retained] });
    const primary = await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST, { projectId: project.id });
    assert.ok(primary.ok);
    const byId = (left: Session, right: Session) => left.id.localeCompare(right.id);
    assert.deepEqual(primary.data.sort(byId), [groupedMain, groupedOther].map(session => ({ ...session, sectionId: null })).sort(byId));
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST, { projectId: secondProject.id }),
      { ok: true, data: [{ ...groupedSecondMain, sectionId: null }] });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: main.id }),
      { ok: true, data: [{ ...groupedSide, sectionId: null }] });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: other.id }),
      { ok: true, data: [groupedOtherSide] });
    assert.deepEqual(sessions.foreignKeyViolations(), []);
  } finally {
    remove.mockRestore();
    sessions.close();
    sections.close();
    h.cleanup();
  }
});

test('SESSION_SECTION_DELETE：查无分组、参数及鉴权拒绝无写入，授权可重试', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service } = h.runtime;
  const sections = observeStoredSections(h);
  const sessions = observeSessionDeletion(h);
  const remove = vi.spyOn(service, 'deleteSessionSection');
  try {
    const project = service.createProject({ name: '分组删除拒绝验收', rootPath: layout.defaultWorkspaceDir });
    const main = service.createSession({ title: '拒绝后仍在原组的主会话', projectId: project.id, workspaceRoot: project.rootPath });
    const side = seedBtwBranch(service, { title: '校准组内的侧会话', parentSessionId: main.id });
    const target = service.createSessionSection({ name: '待删的项目分组', projectId: project.id });
    clock.advanceMs(1_000);
    const calibration = service.createSessionSection({ name: '观测校准分组', projectId: null });
    service.moveSessionToSection({ sessionId: main.id, sectionId: target.id });
    service.moveSessionToSection({ sessionId: side.id, sectionId: calibration.id });
    const readSessions = () => [sessions.read(main.id), sessions.read(side.id)];
    const originalSessions = readSessions();
    assert.deepEqual(originalSessions.map(row => row.session?.section_id), [target.id, calibration.id]);
    assert.deepEqual(sections.readAll(), [target, calibration]);
    const originalProjects = sections.readProjects();
    assert.deepEqual(originalProjects.map(row => row.id), [project.id]);
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const channel = IPC_CHANNELS.SESSION_SECTION_DELETE;
    const accepted = { sectionId: calibration.id };
    const before = sections.version();
    assert.deepEqual(await h.invoke(channel, accepted, allowed), { ok: true, data: { deleted: true } });
    assert.deepEqual(sections.readAll(), [target], '须先确认授权副窗移除校准分组');
    const baseline = readSessions();
    assert.deepEqual(baseline, originalSessions.map(row => row.session?.id === side.id
      ? { ...row, session: { ...row.session, section_id: null } }
      : row), '须先确认授权副窗解除校准组会话的分组归属');
    assert.deepEqual(sections.readProjects(), originalProjects);
    const committed = sections.version();
    assert.notEqual(committed, before, '须先证明只读连接能观测分组删除提交');
    assert.deepEqual(remove.mock.calls, [[accepted]], '须先确认授权副窗调用真实分组删除服务');
    const untouched = (calls = [[accepted]]) => {
      assert.deepEqual(sections.readAll(), [target], '分组删除拒绝后须保留原分组');
      assert.deepEqual(readSessions(), baseline, '分组删除拒绝后须保留原会话及分组归属');
      assert.deepEqual(sections.readProjects(), originalProjects, '分组删除拒绝后须保留原项目');
      assert.equal(sections.version(), committed, '分组删除拒绝后不得新增 SQLite 提交');
      assert.deepEqual(remove.mock.calls, calls, '分组删除拒绝后的服务调用须与预期一致');
    };

    const request = { sectionId: target.id };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['缺少标识', {}],
      ['空标识', { sectionId: '' }], ['空白标识', { sectionId: ' \t ' }], ['空值标识', { sectionId: null }],
      ['非字符串标识', { sectionId: 1 }], ['超长标识', { sectionId: 's'.repeat(129) }],
      ['额外字段', { ...request, permanent: true }],
    ] as const;
    for (const [label, payload] of invalid) {
      const reply = await h.invoke(channel, payload, allowed);
      assert.ok(!reply.ok, `分组删除须拒绝${label}`);
      assert.equal(reply.error.code, 'VALIDATION_ERROR', '分组删除须保留参数拒绝码');
      assert.match(reply.error.message, /参数校验失败/);
      untouched();
    }
    const outsider = { ...peer };
    const wrongWindow = await h.invoke(channel, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '分组删除须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    untouched();
    const wrongFrame = await h.invoke(channel, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '分组删除须保留子帧拒绝消息');
    untouched();
    const missingFrame = await h.invoke(channel, request, { sender: peer, senderFrame: null });
    assert.ok(!missingFrame.ok);
    assert.equal(missingFrame.error.code, 'APPROVAL_DENIED');
    assert.match(missingFrame.error.message, /senderFrame 缺失/, '分组删除须拒绝缺失调用帧');
    untouched();

    const missing = { sectionId: 's'.repeat(128) };
    assert.ok(sections.readAll().every(row => row.id !== missing.sectionId));
    assert.deepEqual(await h.invoke(channel, { sectionId: ` ${missing.sectionId} ` }, allowed), {
      ok: false, error: { code: 'NOT_FOUND', message: `未找到 SessionSection：${missing.sectionId}`, recoverable: false, detail: null },
    }, '分组删除查无目标须返回原错误回执');
    const attempted = [[accepted], [missing]];
    untouched(attempted);

    assert.deepEqual(await h.invoke(channel, request, allowed), { ok: true, data: { deleted: true } }, '拒绝后授权重试须正常删除分组');
    assert.deepEqual(sections.readAll(), [], '授权重试须移除原目标分组');
    assert.deepEqual(readSessions(), baseline.map(row => row.session?.id === main.id
      ? { ...row, session: { ...row.session, section_id: null } }
      : row), '授权重试须仅解除目标组内会话的分组归属');
    assert.deepEqual(sections.readProjects(), originalProjects);
    assert.notEqual(sections.version(), committed);
    assert.deepEqual(remove.mock.calls, [...attempted, [request]]);
  } finally {
    remove.mockRestore();
    sessions.close();
    sections.close();
    h.cleanup();
  }
});
