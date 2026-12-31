import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { test, vi } from 'vitest';
import type { ProviderPort, ProviderStreamChunk } from '../../src/core/ports.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import type { AttachmentInput, Session, SessionDetail, SessionGoal, SessionQueueSnapshot, SetSessionGoalInput } from '../../src/shared/contracts.js';
import { MutableClock } from '../core/test-helpers.js';
import { createIpcTestHarness, observeSessionDeletion, seedSessionDeletion, sqliteModule, type HarnessResult } from './ipc-test-harness.js';

test('队列认领随页面刷新与宿主 IPC 清理释放，且保留待发原文', async () => {
  const h = createIpcTestHarness();
  try {
    const { service, storage } = h.runtime;
    const session = service.createSession({ workspaceRoot: h.runtime.layout.defaultWorkspaceDir });
    const item = storage.enqueueMessage({ sessionId: session.id, text: '刷新后仍待发' });
    const args = { sessionId: session.id, messageId: item.id, claim: true };
    const peer = h.addWindow(202).webContents;
    const events = new EventEmitter();
    Object.assign(peer, { on: events.on.bind(events), off: events.off.bind(events) });
    const claim = (sender = h.mainEvent.sender) => h.invoke(
      IPC_CHANNELS.SESSION_PEEK_QUEUED_MESSAGE, args, { sender, senderFrame: sender.mainFrame },
    );
    const claimed = { ok: true, data: { found: true, claimed: true, text: item.text, attachments: [] } };
    assert.deepEqual(await claim(peer), claimed);
    events.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    assert.notDeepEqual(await claim(), claimed);
    events.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    assert.deepEqual(await claim(), claimed);
    h.cleanupWindow(h.mainEvent.sender.id);
    assert.deepEqual(await claim(peer), claimed);

    h.disposeRouter();
    assert.equal(events.listenerCount('did-start-navigation'), 0);
    assert.equal(events.listenerCount('destroyed'), 0);
    assert.equal(events.listenerCount('render-process-gone'), 0);
    assert.equal(service.peekQueuedMessage(session.id, item.id, { claim: true }).claimed, true);
    assert.equal(storage.listQueuedMessages(session.id)[0]?.text, item.text);
  } finally {
    h.cleanup();
  }
});

test('SESSION_SET_PERMISSION_MODE：主侧权限、完整回执与独立读库', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service, storage, settingsStore } = h.runtime;
  const observer = observeSessionDeletion(h);
  const change = vi.spyOn(service, 'setPermissionMode');
  try {
    const { project, sessions } = seedSessionDeletion(h);
    const ids = sessions.map(session => session.id);
    const [main, side] = ids.map(id => storage.getSession(id));
    assert.ok(main && side);
    const readSessions = () => ids.map(id => observer.read(id));
    const initial = readSessions();
    assert.deepEqual(initial.map(row => row.session?.id), ids);
    assert.ok(initial.every(row => row.session?.draft_text && row.draftAttachments && row.history.messages.length > 0));
    assert.equal(side.permissionMode, 'readOnly', '/btw 支线默认只读');
    assert.notEqual(main.permissionMode, 'readOnly');
    assert.notEqual(settingsStore.load().lastPermissionMode, 'readOnly');
    const channel = IPC_CHANNELS.SESSION_SET_PERMISSION_MODE;
    const beforeMain = observer.version();
    clock.advanceMs(1_000);
    const mainReceipt = await h.invoke<Session>(channel, { sessionId: ` \t${main.id} \n`, mode: 'readOnly' });
    const mainUpdated = { ...main, permissionMode: 'readOnly', updatedAt: clock.nowIso() };
    assert.deepEqual(change.mock.calls, [[main.id, 'readOnly']], '切换权限须去除标识首尾空白');
    assert.deepEqual(mainReceipt, { ok: true, data: mainUpdated }, '主会话切换须返回完整会话');
    const afterMain = initial.map(row => row.session?.id === main.id
      ? { ...row, session: { ...row.session, permission_mode: 'readOnly', updated_at: clock.nowIso() } }
      : row);
    assert.deepEqual(readSessions(), afterMain, '主会话切换须仅更新目标主会话');
    assert.notEqual(observer.version(), beforeMain, '主会话切换须提交到独立读库可见');
    const remembered = settingsStore.load();
    assert.equal(remembered.lastPermissionMode, 'readOnly', '主会话切换须记住新档位');

    clock.advanceMs(1_000);
    const newSide = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE_SIDE, {
      parentSessionId: main.id, title: '权限切换后新建的支线', question: '隔离追问',
    });
    assert.ok(newSide.ok);
    assert.deepEqual(
      [newSide.data.kind, newSide.data.parentSessionId, newSide.data.projectId, newSide.data.workspaceRoot],
      ['side', main.id, project.id, main.workspaceRoot],
    );
    const newSideRow = observer.read(newSide.data.id);
    assert.deepEqual([newSide.data.permissionMode, newSideRow.session?.permission_mode],
      ['readOnly', 'readOnly'], '/btw 支线默认只读且与主会话当前档位无关');

    const sideModes = ['autoEdit', 'smart', 'ask', 'full', 'readOnly'] as const;
    for (const mode of sideModes) {
      clock.advanceMs(1_000);
      const beforeSide = observer.version();
      const sideUpdated: Session = { ...side, permissionMode: mode, updatedAt: clock.nowIso() };
      assert.deepEqual(await h.invoke<Session>(channel, { sessionId: side.id, mode }),
        { ok: true, data: sideUpdated }, '侧会话切换须返回完整会话');
      const afterSide: ReturnType<typeof readSessions> = afterMain.map(row => row.session?.id === side.id
        ? { ...row, session: { ...row.session, permission_mode: mode, updated_at: clock.nowIso() } }
        : row);
      assert.deepEqual(readSessions(), afterSide, '侧会话切换须仅更新目标侧会话');
      assert.deepEqual(observer.read(newSide.data.id), newSideRow, '侧会话切换须保留同父的另一侧会话');
      assert.deepEqual(settingsStore.load(), remembered, '侧会话切换不得更改主会话记忆档位');
      assert.notEqual(observer.version(), beforeSide, '侧会话切换须提交到独立读库可见');
    }
    assert.deepEqual(change.mock.calls, [[main.id, 'readOnly'], ...sideModes.map(mode => [side.id, mode])]);
    assert.deepEqual(observer.foreignKeyViolations(), []);
  } finally {
    change.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_SET_PERMISSION_MODE：查无会话、参数及鉴权拒绝无新增写入', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service, storage, settingsStore } = h.runtime;
  const observer = observeSessionDeletion(h);
  const change = vi.spyOn(service, 'setPermissionMode');
  const remember = vi.spyOn(settingsStore, 'update');
  try {
    const { sessions } = seedSessionDeletion(h);
    const ids = sessions.map(session => session.id);
    const [main, side] = ids.map(id => storage.getSession(id));
    assert.ok(main && side);
    assert.notEqual(main.permissionMode, 'smart');
    // 新支线默认只读；本用例验的是拒绝路径，先把目标设为非只读档位，否则「拒绝后仍是只读」证明不了任何事。
    storage.setPermissionMode(side.id, 'ask');
    assert.notEqual(storage.getSession(side.id)?.permissionMode, 'readOnly');
    const readSessions = () => ids.map(id => observer.read(id));
    const initial = readSessions();
    assert.deepEqual(initial.map(row => row.session?.id), ids);
    const channel = IPC_CHANNELS.SESSION_SET_PERMISSION_MODE;
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const before = observer.version();
    const accepted = { sessionId: main.id, mode: 'smart' };
    clock.advanceMs(1_000);
    assert.deepEqual(await h.invoke<Session>(channel, accepted, allowed),
      { ok: true, data: { ...main, permissionMode: 'smart', updatedAt: clock.nowIso() } });
    assert.deepEqual(change.mock.calls, [[main.id, 'smart']], '须先确认授权副窗调用真实权限切换服务');
    const baseline = readSessions();
    assert.deepEqual(baseline, initial.map(row => row.session?.id === main.id
      ? { ...row, session: { ...row.session, permission_mode: 'smart', updated_at: clock.nowIso() } }
      : row), '须先确认授权副窗的权限切换已落库');
    const remembered = settingsStore.load();
    assert.equal(remembered.lastPermissionMode, 'smart');
    assert.deepEqual(remember.mock.calls, [[{ lastPermissionMode: 'smart' }]], '须先确认授权副窗写入主会话记忆档位');
    const committed = observer.version();
    assert.notEqual(committed, before, '须先证明只读连接能观测权限变更提交');
    const untouched = (calls = [[main.id, 'smart']]) => {
      assert.deepEqual(readSessions(), baseline, '权限切换拒绝后须保留原会话及权限');
      assert.equal(observer.version(), committed, '权限切换拒绝后不得新增 SQLite 提交');
      assert.deepEqual(settingsStore.load(), remembered, '权限切换拒绝后须保留原记忆档位');
      assert.deepEqual(remember.mock.calls, [[{ lastPermissionMode: 'smart' }]], '权限切换拒绝后不得新增设置写入调用');
      assert.deepEqual(change.mock.calls, calls, '权限切换拒绝后的服务调用须与预期一致');
    };

    const request = { sessionId: side.id, mode: 'readOnly' };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []],
      ['缺少标识', { mode: request.mode }], ['空标识', { ...request, sessionId: '' }],
      ['空白标识', { ...request, sessionId: ' \t ' }], ['空值标识', { ...request, sessionId: null }],
      ['非字符串标识', { ...request, sessionId: 42 }], ['超长标识', { ...request, sessionId: 's'.repeat(129) }],
      ['缺少模式', { sessionId: request.sessionId }], ['空模式', { ...request, mode: '' }],
      ['空值模式', { ...request, mode: null }], ['非字符串模式', { ...request, mode: true }],
      ['未知模式', { ...request, mode: 'not-a-mode' }], ['带空白模式', { ...request, mode: ' readOnly ' }],
      ['错大小写模式', { ...request, mode: 'readonly' }], ['额外字段', { ...request, extra: true }],
    ] as const;
    for (const [label, payload] of invalid) {
      const reply = await h.invoke(channel, payload, allowed);
      assert.ok(!reply.ok, `权限切换须拒绝${label}`);
      assert.equal(reply.error.code, 'VALIDATION_ERROR', '权限切换须保留参数拒绝码');
      assert.match(reply.error.message, /参数校验失败/);
      untouched();
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(channel, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '权限切换须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    untouched();
    const wrongFrame = await h.invoke(channel, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '权限切换须保留子帧拒绝消息');
    untouched();
    const missingFrame = await h.invoke(channel, request, { sender: peer, senderFrame: null });
    assert.ok(!missingFrame.ok);
    assert.equal(missingFrame.error.code, 'APPROVAL_DENIED');
    assert.match(missingFrame.error.message, /senderFrame 缺失/, '权限切换须拒绝缺失调用帧');
    untouched();
    const getURL = vi.spyOn(peer, 'getURL').mockReturnValue('https://example.invalid/desktop');
    try {
      const wrongOrigin = await h.invoke(channel, request, allowed);
      assert.ok(!wrongOrigin.ok);
      assert.equal(wrongOrigin.error.code, 'APPROVAL_DENIED');
      assert.match(wrongOrigin.error.message, /不在受控渲染器白名单/, '权限切换须保留来源拒绝消息');
      untouched();
    } finally {
      getURL.mockRestore();
    }

    const missingId = 'm'.repeat(128);
    assert.equal(observer.read(missingId).session, null);
    assert.deepEqual(await h.invoke(channel, { sessionId: ` ${missingId} `, mode: 'ask' }, allowed), {
      ok: false, error: { code: 'NOT_FOUND', message: `未找到 Session：${missingId}`, recoverable: false, detail: null },
    }, '权限切换查无会话须返回原完整错误回执');
    const attempted = [[main.id, 'smart'], [missingId, 'ask']];
    untouched(attempted);
    assert.equal(observer.read(missingId).session, null);

    clock.advanceMs(1_000);
    assert.deepEqual(await h.invoke<Session>(channel, request, allowed),
      { ok: true, data: { ...side, permissionMode: 'readOnly', updatedAt: clock.nowIso() } }, '拒绝后授权重试须返回完整会话');
    assert.deepEqual(readSessions(), baseline.map(row => row.session?.id === side.id
      ? { ...row, session: { ...row.session, permission_mode: 'readOnly', updated_at: clock.nowIso() } }
      : row), '拒绝后授权重试须只提交目标侧会话');
    assert.notEqual(observer.version(), committed);
    assert.deepEqual(settingsStore.load(), remembered);
    assert.deepEqual(remember.mock.calls, [[{ lastPermissionMode: 'smart' }]]);
    assert.deepEqual(change.mock.calls, [...attempted, [side.id, 'readOnly']]);
  } finally {
    remember.mockRestore();
    change.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_SET_MODEL：主侧独立选模、显式清除与完整回执', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service, storage, settingsStore } = h.runtime;
  const observer = observeSessionDeletion(h);
  const change = vi.spyOn(service, 'setSessionModel');
  try {
    const { sessions } = seedSessionDeletion(h);
    const ids = sessions.map(session => session.id);
    const [main, side] = ids.map(id => storage.getSession(id));
    assert.ok(main && side);
    assert.deepEqual([main.kind, side.kind, side.parentSessionId], ['main', 'side', main.id]);
    const readSessions = () => ids.map(id => observer.read(id));
    let expectedRows = readSessions();
    assert.deepEqual(expectedRows.map(row => row.session?.id), ids);
    assert.ok(expectedRows.every(row => row.session?.draft_text && row.draftAttachments && row.history.messages.length > 0));
    const settings = settingsStore.load();
    const expectedCalls: Parameters<typeof service.setSessionModel>[] = [];
    const channel = IPC_CHANNELS.SESSION_SET_MODEL;

    const select = async (
      target: Session,
      choice: Pick<Session, 'providerId' | 'modelId'>,
      input = { sessionId: target.id, ...choice },
    ) => {
      const before = observer.version();
      clock.advanceMs(1_000);
      const updatedAt = clock.nowIso();
      const expected: Session = { ...target, ...choice, updatedAt };
      const label = target.kind === 'main' ? '主会话' : '侧会话';
      const receipt = await h.invoke<Session>(channel, input);
      expectedCalls.push([target.id, choice]);
      assert.deepEqual(change.mock.calls, expectedCalls, '选模须向服务传入规范化后的标识及显式空值');
      assert.deepEqual(receipt, { ok: true, data: expected }, `${label}选模须返回完整会话`);
      expectedRows = expectedRows.map(row => row.session?.id === target.id
        ? { ...row, session: { ...row.session, provider_id: choice.providerId, model_id: choice.modelId, updated_at: updatedAt } }
        : row);
      assert.deepEqual(readSessions(), expectedRows, `${label}选模须只更新目标会话的模型字段和更新时间`);
      assert.notEqual(observer.version(), before, '选模提交须对独立读库可见');
      assert.deepEqual(settingsStore.load(), settings, '会话选模须保留应用设置');
    };

    const mainChoice = { providerId: 'p'.repeat(64), modelId: 'M'.repeat(128) };
    await select(main, mainChoice, {
      sessionId: ` \t${main.id}\n`, providerId: ` ${mainChoice.providerId} `, modelId: ` ${mainChoice.modelId}\t`,
    });
    const sideChoice = { providerId: 's', modelId: 'm' };
    await select(side, sideChoice, { sessionId: side.id, providerId: ' s ', modelId: ' m ' });

    const beforeConcurrent = observer.version();
    clock.advanceMs(1_000);
    const concurrentAt = clock.nowIso();
    const concurrent = [
      { target: main, choice: { ...mainChoice, providerId: 'parallel-main' } },
      { target: side, choice: { ...sideChoice, modelId: 'parallel-side' } },
    ];
    const receipts = await Promise.all(concurrent.map(({ target, choice }) =>
      h.invoke<Session>(channel, { sessionId: target.id, ...choice })));
    const expectedReceipts: IpcEnvelope<Session>[] = concurrent.map(({ target, choice }) =>
      ({ ok: true, data: { ...target, ...choice, updatedAt: concurrentAt } }));
    assert.deepEqual(receipts, expectedReceipts, '并发选模须分别返回主侧会话的完整回执');
    for (const { target, choice } of concurrent) {
      expectedCalls.push([target.id, choice]);
      expectedRows = expectedRows.map(row => row.session?.id === target.id
        ? { ...row, session: { ...row.session, provider_id: choice.providerId, model_id: choice.modelId, updated_at: concurrentAt } }
        : row);
    }
    assert.deepEqual(change.mock.calls, expectedCalls);
    assert.deepEqual(readSessions(), expectedRows, '并发选模的两个目标都须提交各自的选择');
    assert.notEqual(observer.version(), beforeConcurrent);

    await select(main, { ...mainChoice, providerId: null });
    await select(side, { ...sideChoice, modelId: null });
    await select(main, { providerId: null, modelId: null });
    await select(side, sideChoice);
    await select(side, { providerId: null, modelId: null });

    const reopened = observeSessionDeletion(h);
    try {
      assert.deepEqual(ids.map(id => reopened.read(id)), expectedRows, '重新打开独立连接须读回已提交的选模与清除结果');
      assert.deepEqual(reopened.foreignKeyViolations(), []);
    } finally {
      reopened.close();
    }
  } finally {
    change.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_SET_MODEL：显式退出编排随模型提交，拒绝非布尔标记', async () => {
  const h = createIpcTestHarness();
  const { service, storage, layout } = h.runtime;
  try {
    storage.saveProviderConfig({
      id: 'local', name: '编排测试', protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:19999/v1', defaultModelId: 'normal',
      models: ['normal', 'plan', 'execute'],
    });
    h.runtime.updateSettings({ orchestrator: {
      enabled: true, planner: { providerId: 'local', modelId: 'plan' },
      executor: { providerId: 'local', modelId: 'execute' }, maxConsecutiveExecutorFailures: 2,
    } });
    const session = service.createSession({ workspaceRoot: layout.defaultWorkspaceDir, workMode: 'goal', orchestratorEnabled: true });
    service.setSessionGoal({ sessionId: session.id, objective: '保留目标', continuation: true });
    const input = { sessionId: session.id, providerId: 'local', modelId: 'normal' };
    assert.equal(service.getSessionDetail(session.id)?.orchestrator?.enabled, true);
    const before = storage.getSession(session.id);
    const invalid = await h.invoke(IPC_CHANNELS.SESSION_SET_MODEL, { ...input, disableOrchestration: 'true' });
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(storage.getSession(session.id), before);
    assert.equal(service.getSessionDetail(session.id)?.orchestrator?.enabled, true);

    const receipt = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_MODEL, { ...input, disableOrchestration: true });
    assert.ok(receipt.ok);
    assert.equal(receipt.data.workMode, 'goal');
    assert.equal(receipt.data.modelId, 'normal');
    assert.deepEqual(receipt.data, storage.getSession(session.id));
    assert.equal(service.getSessionDetail(session.id)?.orchestrator?.enabled, false);
  } finally {
    h.cleanup();
  }
});

test('模型路由组：IPC 绑定、读取、复位冷却与恢复单模型', async () => {
  const h = createIpcTestHarness();
  try {
    const { service, settingsStore, storage } = h.runtime;
    const model = { providerId: 'local', modelId: 'model' };
    settingsStore.update({ modelRouteGroups: [{ id: 'route', name: '工作模型', members: [model, model], strategy: 'priority-fallback', cooldownSec: 1 }] });
    assert.deepEqual(settingsStore.load().modelRouteGroups[0]?.members, [model]);
    assert.equal(settingsStore.load().modelRouteGroups[0]?.cooldownSec, 15);
    const session = service.createSession({ workspaceRoot: h.runtime.layout.defaultWorkspaceDir });
    const selection = { sessionId: session.id, providerId: null, modelId: null, routeGroupId: 'route' };
    const bound = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_MODEL, selection);
    assert.equal(bound.ok && bound.data.routeGroupId, 'route');
    assert.equal(storage.getAppState(`session:routeGroup:${session.id}`), 'route');
    const detail = await h.invoke<SessionDetail>(IPC_CHANNELS.SESSION_GET, { sessionId: session.id });
    assert.equal(detail.ok && detail.data.session.routeGroupId, 'route');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.MODEL_ROUTE_STATUS, { groupId: 'route', reset: true }), {
      ok: true,
      data: [{
        ...model,
        cooldownUntil: null,
        state: 'ready',
        consecutiveFailures: 0,
        lastFailureReason: null,
        probingSince: null,
      }],
    });
    const single = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_MODEL, { sessionId: session.id, ...model, routeGroupId: null });
    assert.equal(single.ok && single.data.modelId, model.modelId);
    assert.equal(storage.getAppState(`session:routeGroup:${session.id}`), null);
  } finally {
    h.cleanup();
  }
});

test('SESSION_SET_MODEL：查无会话、参数及鉴权拒绝无新增写入', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service, storage } = h.runtime;
  const observer = observeSessionDeletion(h);
  const change = vi.spyOn(service, 'setSessionModel');
  try {
    const { sessions } = seedSessionDeletion(h);
    const ids = sessions.map(session => session.id);
    const [main, side] = ids.map(id => storage.getSession(id));
    assert.ok(main && side);
    const readSessions = () => ids.map(id => observer.read(id));
    const initial = readSessions();
    assert.deepEqual(initial.map(row => row.session?.id), ids);
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const channel = IPC_CHANNELS.SESSION_SET_MODEL;
    const calibration = { providerId: 'calibration-provider', modelId: 'calibration-model' };
    const before = observer.version();
    clock.advanceMs(1_000);
    const updatedAt = clock.nowIso();
    assert.deepEqual(await h.invoke<Session>(channel, { sessionId: main.id, ...calibration }, allowed),
      { ok: true, data: { ...main, ...calibration, updatedAt } });
    const acceptedCalls: Parameters<typeof service.setSessionModel>[] = [[main.id, calibration]];
    assert.deepEqual(change.mock.calls, acceptedCalls, '须先确认授权副窗调用真实选模服务');
    const baseline = readSessions();
    assert.deepEqual(baseline, initial.map(row => row.session?.id === main.id
      ? { ...row, session: { ...row.session, provider_id: calibration.providerId, model_id: calibration.modelId, updated_at: updatedAt } }
      : row), '须先确认授权副窗的模型选择已落库');
    const committed = observer.version();
    assert.notEqual(committed, before, '须先证明只读连接能观测选模提交');
    const untouched = (calls = acceptedCalls) => {
      assert.deepEqual(readSessions(), baseline, '选模拒绝后须保留原会话及模型');
      assert.equal(observer.version(), committed, '选模拒绝后不得新增 SQLite 提交');
      assert.deepEqual(change.mock.calls, calls, '选模拒绝后的服务调用须与预期一致');
    };

    const choice = { providerId: 'side-provider', modelId: 'side-model' };
    const request = { sessionId: side.id, ...choice };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['缺少会话标识', choice],
      ['空会话标识', { ...request, sessionId: '' }], ['空白会话标识', { ...request, sessionId: ' \t ' }],
      ['空值会话标识', { ...request, sessionId: null }], ['非字符串会话标识', { ...request, sessionId: 1 }],
      ['超长会话标识', { ...request, sessionId: 's'.repeat(129) }],
      ['缺少供应商标识', { sessionId: side.id, modelId: choice.modelId }],
      ['空供应商标识', { ...request, providerId: '' }], ['空白供应商标识', { ...request, providerId: ' \t ' }],
      ['非字符串供应商标识', { ...request, providerId: 1 }], ['超长供应商标识', { ...request, providerId: 'p'.repeat(65) }],
      ['缺少模型标识', { sessionId: side.id, providerId: choice.providerId }],
      ['空模型标识', { ...request, modelId: '' }], ['空白模型标识', { ...request, modelId: ' \t ' }],
      ['非字符串模型标识', { ...request, modelId: true }], ['超长模型标识', { ...request, modelId: 'm'.repeat(129) }],
      ['额外字段', { ...request, extra: true }],
    ] as const;
    for (const [label, input] of invalid) {
      const reply = await h.invoke(channel, input, allowed);
      assert.ok(!reply.ok, `选模须拒绝${label}`);
      assert.equal(reply.error.code, 'VALIDATION_ERROR', '选模须保留参数拒绝码');
      assert.match(reply.error.message, /参数校验失败/);
      untouched();
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(channel, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '选模须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    untouched();
    const wrongFrame = await h.invoke(channel, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '选模须保留子帧拒绝消息');
    untouched();
    const missingFrame = await h.invoke(channel, request, { sender: peer, senderFrame: null });
    assert.ok(!missingFrame.ok);
    assert.equal(missingFrame.error.code, 'APPROVAL_DENIED');
    assert.match(missingFrame.error.message, /senderFrame 缺失/, '选模须保留缺帧拒绝消息');
    untouched();
    const getURL = vi.spyOn(peer, 'getURL').mockReturnValue('https://example.invalid/desktop');
    try {
      const wrongOrigin = await h.invoke(channel, request, allowed);
      assert.ok(!wrongOrigin.ok);
      assert.equal(wrongOrigin.error.code, 'APPROVAL_DENIED');
      assert.match(wrongOrigin.error.message, /不在受控渲染器白名单/, '选模须保留来源拒绝消息');
      untouched();
    } finally {
      getURL.mockRestore();
    }

    const missingId = 'x'.repeat(128);
    assert.equal(observer.read(missingId).session, null);
    assert.deepEqual(await h.invoke(channel, { ...request, sessionId: ` ${missingId} ` }, allowed), {
      ok: false, error: { code: 'NOT_FOUND', message: `未找到 Session：${missingId}`, recoverable: false, detail: null },
    }, '选模查无会话须返回原完整错误回执');
    const attempted: typeof acceptedCalls = [...acceptedCalls, [missingId, choice]];
    untouched(attempted);
    assert.equal(observer.read(missingId).session, null);

    const concurrentRejections = await Promise.all([
      h.invoke(channel, { ...request, modelId: true }, allowed),
      h.invoke(channel, request, { sender: outsider, senderFrame: outsider.mainFrame }),
    ]);
    assert.deepEqual(concurrentRejections.map(reply => reply.ok ? 'accepted' : reply.error.code),
      ['VALIDATION_ERROR', 'APPROVAL_DENIED'], '并发非法参数及鉴权拒绝须分别返回原错误码');
    untouched(attempted);

    clock.advanceMs(1_000);
    const retryAt = clock.nowIso();
    assert.deepEqual(await h.invoke<Session>(channel, request, allowed),
      { ok: true, data: { ...side, ...choice, updatedAt: retryAt } }, '选模授权重试须返回目标完整会话');
    assert.deepEqual(readSessions(), baseline.map(row => row.session?.id === side.id
      ? { ...row, session: { ...row.session, provider_id: choice.providerId, model_id: choice.modelId, updated_at: retryAt } }
      : row), '选模授权重试须只提交目标侧会话');
    assert.notEqual(observer.version(), committed);
    assert.deepEqual(change.mock.calls, [...attempted, [side.id, choice]]);
  } finally {
    change.mockRestore();
    observer.close();
    h.cleanup();
  }
});

function seedWorkModeSessions(h: HarnessResult) {
  const { storage } = h.runtime;
  const { sessions } = seedSessionDeletion(h);
  const [main, side] = sessions;
  storage.setPermissionMode(main.id, 'smart');
  storage.setPermissionMode(side.id, 'ask');
  const mainGoal = storage.setSessionGoal(main.id, {
    objective: '核对主会话原目标', status: 'active', continuation: false, rounds: 2, maxRounds: 6,
  });
  const sideGoal = storage.setSessionGoal(side.id, {
    objective: '保留侧会话暂停目标', status: 'paused', continuation: false, rounds: 1, maxRounds: 4,
    blockedReason: '等待确认',
  });
  assert.ok(mainGoal && sideGoal);
  return { ids: sessions.map(session => session.id), goals: [mainGoal, sideGoal, null, null] };
}

test('SESSION_SET_WORK_MODE：主侧独立切换并保留权限和原目标', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service, storage } = h.runtime;
  const observer = observeSessionDeletion(h);
  const change = vi.spyOn(service, 'setWorkMode');
  try {
    const { ids, goals } = seedWorkModeSessions(h);
    const [main, side, other] = ids.map(id => storage.getSession(id));
    assert.ok(main && side && other);
    assert.deepEqual([main.kind, side.kind, side.parentSessionId], ['main', 'side', main.id]);
    const readSessions = () => ids.map(id => observer.read(id));
    const original = readSessions();
    assert.deepEqual(original.map(row => row.session?.id), ids);
    assert.deepEqual(original.map(row => row.session?.work_mode), ['chat', 'chat', 'chat', 'chat']);
    assert.ok(original.every(row => row.session?.draft_text && row.draftAttachments && row.history.messages.length > 0));
    const permissions = original.map(row => row.session?.permission_mode);
    assert.deepEqual(permissions.slice(0, 2), ['smart', 'ask']);
    const storedGoals = goals.map(goal => goal === null ? null : JSON.stringify(goal));
    assert.deepEqual(original.map(row => row.session?.goal_json), storedGoals);
    let expectedRows: ReturnType<typeof readSessions> = original;
    const calls: Parameters<typeof service.setWorkMode>[] = [];
    const batches: [Session, Session['workMode'], string?][][] = [
      [[main, 'plan', ` \t${main.id}\n`]],
      [[side, 'goal']],
      [[main, 'chat'], [side, 'plan']],
      [[side, 'chat']],
      [[main, 'goal'], [side, 'plan']],
      [[other, 'goal']],
    ];
    for (const batch of batches) {
      const before = observer.version();
      clock.advanceMs(1_000);
      const updatedAt = clock.nowIso();
      const replies = await Promise.all(batch.map(([session, mode, sessionId = session.id]) =>
        h.invoke<Session>(IPC_CHANNELS.SESSION_SET_WORK_MODE, { sessionId, mode })));
      for (const [session, mode] of batch) calls.push([{ sessionId: session.id, mode }]);
      assert.deepEqual(change.mock.calls, calls, '工作模式切换须传递规范化的会话标识和原模式');
      for (const [index, [session, mode]] of batch.entries()) {
        const expected: IpcEnvelope<Session> = { ok: true, data: { ...session, workMode: mode, updatedAt } };
        assert.deepEqual(replies[index], expected, '工作模式切换须返回完整会话');
      }
      expectedRows = expectedRows.map(row => {
        const update = batch.find(([session]) => session.id === row.session?.id);
        return update ? { ...row, session: { ...row.session, work_mode: update[1], updated_at: updatedAt } } : row;
      });
      const stored = readSessions();
      assert.deepEqual(stored.map(row => row.session?.permission_mode), permissions, '工作模式切换须保留原权限档位');
      assert.deepEqual(stored.map(row => row.session?.goal_json), storedGoals, '工作模式切换须保留原目标和空目标');
      assert.deepEqual(stored, expectedRows, '工作模式切换须只提交各目标会话的模式和更新时间');
      assert.notEqual(observer.version(), before, '工作模式变更须提交到独立读库可见');
    }
    for (const [index, sessionId] of ids.entries()) {
      const detail = await h.invoke<SessionDetail | null>(IPC_CHANNELS.SESSION_GET, { sessionId });
      assert.ok(detail.ok && detail.data);
      assert.deepEqual(detail.data.goal, goals[index], '经会话详情读回原目标');
    }
    const reopened = observeSessionDeletion(h);
    try {
      assert.deepEqual(ids.map(id => reopened.read(id)), expectedRows, '新连接须读回各会话模式、权限及原目标');
      assert.deepEqual(reopened.foreignKeyViolations(), []);
    } finally {
      reopened.close();
    }
  } finally {
    change.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_SET_WORK_MODE：查无会话、参数及鉴权拒绝无新增写入', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service, storage } = h.runtime;
  const observer = observeSessionDeletion(h);
  const change = vi.spyOn(service, 'setWorkMode');
  try {
    const { ids, goals } = seedWorkModeSessions(h);
    const [main, side] = ids.map(id => storage.getSession(id));
    assert.ok(main && side);
    const readSessions = () => ids.map(id => observer.read(id));
    const original = readSessions();
    assert.deepEqual(original.map(row => row.session?.id), ids);
    assert.deepEqual(original.map(row => row.session?.goal_json), goals.map(goal => goal === null ? null : JSON.stringify(goal)));
    const channel = IPC_CHANNELS.SESSION_SET_WORK_MODE;
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const calibration = { sessionId: main.id, mode: 'plan' } as const;
    const before = observer.version();
    clock.advanceMs(1_000);
    const calibratedAt = clock.nowIso();
    assert.deepEqual(await h.invoke<Session>(channel, calibration, allowed),
      { ok: true, data: { ...main, workMode: 'plan', updatedAt: calibratedAt } });
    const calls: Parameters<typeof service.setWorkMode>[] = [[calibration]];
    assert.deepEqual(change.mock.calls, calls, '须先确认授权副窗调用真实工作模式服务');
    const baseline = readSessions();
    assert.deepEqual(baseline, original.map(row => row.session?.id === main.id
      ? { ...row, session: { ...row.session, work_mode: 'plan', updated_at: calibratedAt } }
      : row), '须先确认授权副窗切换已落库');
    const committed = observer.version();
    assert.notEqual(committed, before, '须先证明只读连接能观察模式切换的提交');
    const untouched = () => {
      assert.deepEqual(readSessions(), baseline, '工作模式拒绝后须保留原会话、权限和目标');
      assert.equal(observer.version(), committed, '工作模式拒绝后不得新增 SQLite 提交');
      assert.deepEqual(change.mock.calls, calls, '工作模式拒绝后的服务调用须与预期一致');
    };

    const request = { sessionId: side.id, mode: 'goal' } as const;
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []],
      ['缺少会话标识', { mode: request.mode }], ['空会话标识', { ...request, sessionId: '' }],
      ['空白会话标识', { ...request, sessionId: ' \t ' }], ['空值会话标识', { ...request, sessionId: null }],
      ['非字符串会话标识', { ...request, sessionId: 1 }], ['超长会话标识', { ...request, sessionId: 's'.repeat(129) }],
      ['缺少模式', { sessionId: side.id }], ['空模式', { ...request, mode: '' }],
      ['空值模式', { ...request, mode: null }], ['非字符串模式', { ...request, mode: true }],
      ['未知模式', { ...request, mode: 'not-a-mode' }], ['带空白的模式', { ...request, mode: ' goal ' }],
      ['错大小写模式', { ...request, mode: 'PLAN' }],
      ['额外权限字段', { ...request, permissionMode: 'readOnly' }], ['额外目标字段', { ...request, objective: null }],
    ] as const;
    for (const [label, input] of invalid) {
      const reply = await h.invoke(channel, input, allowed);
      assert.ok(!reply.ok, `工作模式切换须拒绝${label}`);
      assert.equal(reply.error.code, 'VALIDATION_ERROR', '工作模式切换须保留参数拒绝码');
      assert.match(reply.error.message, /参数校验失败/);
      untouched();
    }
    const outsider = { ...peer };
    const unauthorized = [
      [{ sender: outsider, senderFrame: outsider.mainFrame }, 'IPC sender 不属于受控窗口集合，已拒绝'],
      [{ sender: peer, senderFrame: { url: peer.getURL() } }, '禁止非主 frame（iframe/subframe）调用桌面特权 IPC'],
      [{ sender: peer, senderFrame: null }, 'IPC senderFrame 缺失，已拒绝'],
    ] as const;
    for (const [event, message] of unauthorized) {
      assert.deepEqual(await h.invoke(channel, request, event), {
        ok: false, error: { code: 'APPROVAL_DENIED', message, recoverable: true, detail: null },
      }, `工作模式切换须保留鉴权拒绝回执：${message}`);
      untouched();
    }
    const getURL = vi.spyOn(peer, 'getURL').mockReturnValue('https://example.invalid/desktop');
    try {
      assert.deepEqual(await h.invoke(channel, request, allowed), {
        ok: false, error: { code: 'APPROVAL_DENIED', message: 'IPC 调用来源 URL 不在受控渲染器白名单内，已拒绝', recoverable: true, detail: null },
      }, '工作模式切换须保留来源拒绝回执');
      untouched();
    } finally {
      getURL.mockRestore();
    }

    for (const sessionId of ['x', 'm'.repeat(128)]) {
      assert.equal(observer.read(sessionId).session, null);
      assert.deepEqual(await h.invoke(channel, { ...request, sessionId: ` ${sessionId} ` }, allowed), {
        ok: false, error: { code: 'NOT_FOUND', message: `未找到 Session：${sessionId}`, recoverable: false, detail: null },
      }, '工作模式切换查无会话须返回完整错误回执');
      calls.push([{ ...request, sessionId }]);
      untouched();
      assert.equal(observer.read(sessionId).session, null);
    }
    clock.advanceMs(1_000);
    const retryAt = clock.nowIso();
    assert.deepEqual(await h.invoke<Session>(channel, request, allowed),
      { ok: true, data: { ...side, workMode: 'goal', updatedAt: retryAt } }, '授权重试须返回完整侧会话');
    assert.deepEqual(readSessions(), baseline.map(row => row.session?.id === side.id
      ? { ...row, session: { ...row.session, work_mode: 'goal', updated_at: retryAt } }
      : row), '授权重试须只提交目标侧会话');
    assert.notEqual(observer.version(), committed);
    assert.deepEqual(change.mock.calls, [...calls, [request]]);
  } finally {
    change.mockRestore();
    observer.close();
    h.cleanup();
  }
});

function seedSessionGoalFixtures(h: HarnessResult) {
  const { storage } = h.runtime;
  const { sessions } = seedSessionDeletion(h);
  const main = storage.setWorkMode(sessions[0].id, 'plan');
  const side = storage.setWorkMode(sessions[1].id, 'goal');
  return { main, side, ids: sessions.map(session => session.id) };
}

test('SESSION_SET_GOAL：设置与显式清除、原模式和完整回执', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service, storage } = h.runtime;
  const observer = observeSessionDeletion(h);
  const setGoal = vi.spyOn(service, 'setSessionGoal');
  try {
    const { main, side, ids } = seedSessionGoalFixtures(h);
    assert.deepEqual([main.kind, side.kind, side.parentSessionId], ['main', 'side', main.id]);
    const readSessions = () => ids.map(id => observer.read(id));
    const original = readSessions();
    const modes = original.map(row => row.session?.work_mode);
    assert.deepEqual(original.map(row => row.session?.id), ids);
    assert.deepEqual(modes, ['plan', 'goal', 'chat', 'chat']);
    assert.deepEqual(original.map(row => row.session?.goal_json), [null, null, null, null]);
    assert.ok(original.every(row => row.session?.draft_text && row.draftAttachments && row.history.messages.length > 0));
    let expectedRows: ReturnType<typeof readSessions> = original;
    const calls: Parameters<typeof service.setSessionGoal>[] = [];
    const defaults = { status: 'active', continuation: false, rounds: 0, maxRounds: 20, blockedReason: null, verification: null } as const;

    const checkStored = (sessionId: string, goal: SessionGoal | null, updatedAt: string) => {
      const rawGoal = observer.read(sessionId).session?.goal_json;
      if (goal === null) {
        assert.equal(rawGoal, null, '显式清除须保存 SQL NULL');
      } else {
        assert.ok(typeof rawGoal === 'string', '设置目标须写入持久目标');
        assert.deepEqual(JSON.parse(rawGoal), goal, '独立读库须读回完整目标');
      }
      expectedRows = expectedRows.map(row => row.session?.id === sessionId
        ? { ...row, session: { ...row.session, goal_json: rawGoal, updated_at: updatedAt } }
        : row);
      const actualRows = readSessions();
      assert.deepEqual(actualRows.map(row => row.session?.work_mode), modes, '目标设置和清除须保留原工作模式');
      assert.deepEqual(actualRows, expectedRows, '设置目标须只更新目标会话及其更新时间');
    };
    const writeGoal = async (
      input: SetSessionGoalInput,
      expected: Omit<SessionGoal, 'createdAt' | 'updatedAt'> | null,
      { createdAt, raw = input }: { createdAt?: string; raw?: SetSessionGoalInput } = {},
    ) => {
      const before = observer.version();
      clock.advanceMs(1_000);
      const updatedAt = clock.nowIso();
      const goal: SessionGoal | null = expected === null ? null : { ...expected, createdAt: createdAt ?? updatedAt, updatedAt };
      const receipt = await h.invoke<SessionGoal | null>(IPC_CHANNELS.SESSION_SET_GOAL, raw);
      calls.push([input]);
      assert.deepEqual(setGoal.mock.calls, calls, '目标设置须传递规范化标识、正文和原选项');
      assert.deepEqual(receipt, { ok: true, data: goal }, goal === null ? '显式清除须返回成功空值' : '设置目标须返回完整目标');
      checkStored(input.sessionId, goal, updatedAt);
      assert.notEqual(observer.version(), before, '目标写入须对独立连接可见');
      return goal;
    };

    const starter = { sessionId: main.id, objective: '核' };
    const first = await writeGoal(starter, { ...defaults, objective: starter.objective }, {
      raw: { sessionId: ` \t${main.id}\n`, objective: ' 核 ' },
    });
    assert.ok(first);
    const longGoal = { sessionId: side.id, objective: '核'.repeat(4000), status: 'paused', continuation: true, maxRounds: 100 } as const;
    const sideFirst = await writeGoal(longGoal, {
      ...defaults, objective: longGoal.objective, status: 'paused', continuation: true, maxRounds: 100,
    }, { raw: { ...longGoal, objective: ` ${longGoal.objective} ` } });
    assert.ok(sideFirst);
    const sideActive = await writeGoal({ sessionId: side.id, objective: longGoal.objective, status: 'active', continuation: false },
      { ...sideFirst, status: 'active', continuation: false }, { createdAt: sideFirst.createdAt });
    assert.ok(sideActive);

    clock.advanceMs(1_000);
    const now = clock.nowIso();
    const progress = {
      status: 'paused', continuation: true, rounds: 3, maxRounds: 12, blockedReason: '等待确认',
      verification: { passed: false, reason: '还需确认', nextAction: '查看原验收', at: now },
    } as const;
    const advanced = storage.setSessionGoal(main.id, { objective: first.objective, ...progress });
    const originalGoal: SessionGoal = { ...first, ...progress, updatedAt: now };
    assert.deepEqual(advanced, originalGoal);
    checkStored(main.id, originalGoal, now);
    await writeGoal({ sessionId: main.id, objective: first.objective, status: 'done', maxRounds: 1 },
      { ...originalGoal, status: 'done', maxRounds: 1 }, { createdAt: first.createdAt });
    await writeGoal({ sessionId: main.id, objective: '重新核对目标', continuation: false },
      { ...defaults, objective: '重新核对目标', maxRounds: 1 });
    await writeGoal({ sessionId: main.id, objective: null }, null);

    for (const [id, goal] of [[main.id, null], [side.id, sideActive]] as const) {
      const detail = await h.invoke<SessionDetail | null>(IPC_CHANNELS.SESSION_GET, { sessionId: id });
      assert.ok(detail.ok && detail.data);
      assert.deepEqual(detail.data.goal, goal, '会话详情须读回保存或清除的目标');
    }
    const reopened = observeSessionDeletion(h);
    try {
      assert.deepEqual(ids.map(id => reopened.read(id)), expectedRows, '新连接须读回已保存和已清除的目标及原模式');
      assert.deepEqual(reopened.foreignKeyViolations(), []);
    } finally {
      reopened.close();
    }
  } finally {
    setGoal.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_SET_GOAL：查无会话、参数及鉴权拒绝无新增写入', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service, storage } = h.runtime;
  const observer = observeSessionDeletion(h);
  const setGoal = vi.spyOn(service, 'setSessionGoal');
  try {
    const { main, side, ids } = seedSessionGoalFixtures(h);
    const sideGoal = storage.setSessionGoal(side.id, { objective: '拒绝后应保留的原目标', status: 'paused', rounds: 1 });
    assert.ok(sideGoal);
    const readSessions = () => ids.map(id => observer.read(id));
    const original = readSessions();
    assert.deepEqual(original.map(row => row.session?.id), ids);
    assert.deepEqual(original.map(row => row.session?.work_mode), ['plan', 'goal', 'chat', 'chat']);
    assert.deepEqual(original.map(row => row.session?.goal_json), [null, JSON.stringify(sideGoal), null, null]);
    const channel = IPC_CHANNELS.SESSION_SET_GOAL;
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const before = observer.version();
    clock.advanceMs(1_000);
    const at = clock.nowIso();
    const calibration = { sessionId: main.id, objective: '独立读库校准目标', status: 'paused' } as const;
    const calibrationGoal: SessionGoal = {
      objective: calibration.objective, status: 'paused', continuation: false, rounds: 0, maxRounds: 20,
      blockedReason: null, verification: null, createdAt: at, updatedAt: at,
    };
    assert.deepEqual(await h.invoke<SessionGoal>(channel, calibration, allowed), { ok: true, data: calibrationGoal });
    const calls: Parameters<typeof service.setSessionGoal>[] = [[calibration]];
    assert.deepEqual(setGoal.mock.calls, calls, '须先确认授权副窗调用真实目标服务');
    const baseline = readSessions();
    assert.deepEqual(baseline, original.map(row => row.session?.id === main.id
      ? { ...row, session: { ...row.session, goal_json: JSON.stringify(calibrationGoal), updated_at: at } }
      : row), '须先确认授权副窗目标已落库');
    const committed = observer.version();
    assert.notEqual(committed, before, '须先证明只读连接能观察目标提交');
    const untouched = () => {
      assert.deepEqual(readSessions(), baseline, '目标设置拒绝后须保留原目标和会话');
      assert.equal(observer.version(), committed, '目标设置拒绝后不得新增 SQLite 提交');
      assert.deepEqual(setGoal.mock.calls, calls, '目标设置拒绝后的服务调用须与预期一致');
    };

    const request = { sessionId: side.id, objective: '拒绝时不能写入的目标' };
    const clear = { sessionId: side.id, objective: null };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []],
      ['缺少会话标识', { objective: request.objective }], ['空会话标识', { ...request, sessionId: '' }],
      ['空白会话标识', { ...request, sessionId: ' \t ' }], ['空值会话标识', { ...request, sessionId: null }],
      ['非字符串会话标识', { ...request, sessionId: 1 }], ['超长会话标识', { ...request, sessionId: 's'.repeat(129) }],
      ['缺少目标正文', { sessionId: side.id }], ['空目标正文', { ...request, objective: '' }],
      ['空白目标正文', { ...request, objective: ' \t ' }], ['非字符串目标正文', { ...request, objective: 1 }],
      ['超长目标正文', { ...request, objective: '核'.repeat(4001) }],
      ['未知目标状态', { ...request, status: 'unknown' }], ['错大小写状态', { ...request, status: 'PAUSED' }],
      ['带空白状态', { ...request, status: ' paused ' }], ['空值状态', { ...request, status: null }],
      ['非字符串状态', { ...request, status: 1 }],
      ['空值续行开关', { ...request, continuation: null }], ['字符串续行开关', { ...request, continuation: 'true' }],
      ['数字续行开关', { ...request, continuation: 1 }],
      ['过小轮次上限', { ...request, maxRounds: 0 }], ['过大轮次上限', { ...request, maxRounds: 101 }],
      ['小数轮次上限', { ...request, maxRounds: 2.5 }], ['空值轮次上限', { ...request, maxRounds: null }],
      ['字符串轮次上限', { ...request, maxRounds: '2' }], ['非有限轮次上限', { ...request, maxRounds: Infinity }],
      ['额外工作模式字段', { ...request, workMode: 'chat' }], ['额外轮次字段', { ...request, rounds: 99 }],
      ['额外验证字段', { ...request, verification: null }],
    ] as const;
    for (const [label, input] of invalid) {
      const receipt = await h.invoke(channel, input, allowed);
      assert.ok(!receipt.ok, `目标设置须拒绝${label}`);
      assert.equal(receipt.error.code, 'VALIDATION_ERROR', '目标设置须保留参数拒绝码');
      assert.match(receipt.error.message, /参数校验失败/);
      untouched();
    }

    const outsider = { ...peer };
    const unauthorized = [
      [{ sender: outsider, senderFrame: outsider.mainFrame }, 'IPC sender 不属于受控窗口集合，已拒绝'],
      [{ sender: peer, senderFrame: { url: peer.getURL() } }, '禁止非主 frame（iframe/subframe）调用桌面特权 IPC'],
      [{ sender: peer, senderFrame: null }, 'IPC senderFrame 缺失，已拒绝'],
    ] as const;
    for (const [event, message] of unauthorized) {
      assert.deepEqual(await h.invoke(channel, clear, event), {
        ok: false, error: { code: 'APPROVAL_DENIED', message, recoverable: true, detail: null },
      }, `目标设置须保留鉴权拒绝回执：${message}`);
      untouched();
    }
    const getURL = vi.spyOn(peer, 'getURL').mockReturnValue('https://example.invalid/desktop');
    try {
      assert.deepEqual(await h.invoke(channel, clear, allowed), {
        ok: false, error: { code: 'APPROVAL_DENIED', message: 'IPC 调用来源 URL 不在受控渲染器白名单内，已拒绝', recoverable: true, detail: null },
      }, '目标设置须保留来源拒绝回执');
      untouched();
    } finally {
      getURL.mockRestore();
    }

    for (const sessionId of ['x', 'g'.repeat(128)]) {
      assert.equal(observer.read(sessionId).session, null);
      assert.deepEqual(await h.invoke(channel, { ...clear, sessionId: ` ${sessionId} ` }, allowed), {
        ok: false, error: { code: 'NOT_FOUND', message: `未找到 Session：${sessionId}`, recoverable: false, detail: null },
      }, '清除查无会话须返回完整错误回执');
      calls.push([{ ...clear, sessionId }]);
      untouched();
      assert.equal(observer.read(sessionId).session, null);
    }
    clock.advanceMs(1_000);
    const retryAt = clock.nowIso();
    assert.deepEqual(await h.invoke(channel, clear, allowed), { ok: true, data: null }, '授权重试须返回成功空值');
    assert.deepEqual(readSessions(), baseline.map(row => row.session?.id === side.id
      ? { ...row, session: { ...row.session, goal_json: null, updated_at: retryAt } }
      : row), '授权重试须只清除目标侧会话的目标');
    assert.notEqual(observer.version(), committed);
    assert.deepEqual(setGoal.mock.calls, [...calls, [clear]]);
  } finally {
    setGoal.mockRestore();
    observer.close();
    h.cleanup();
  }
});

function observeGenuiPanelStorage(h: HarnessResult) {
  const db = new sqliteModule.DatabaseSync(path.join(h.runtime.layout.storageDir, 'jiushililu.db'), { readOnly: true });
  const sessions = db.prepare('SELECT * FROM sessions ORDER BY id');
  const panels = db.prepare('SELECT session_id, panel_id, state_json, updated_at FROM session_genui_panels ORDER BY session_id, panel_id');
  const version = db.prepare('PRAGMA data_version');
  return {
    sessions: () => sessions.all(),
    panels: () => panels.all().map(({ session_id, panel_id, state_json, updated_at }) => {
      assert.ok(typeof session_id === 'string' && typeof panel_id === 'string' && typeof state_json === 'string' && typeof updated_at === 'string');
      return { sessionId: session_id, panelId: panel_id, state: JSON.parse(state_json) as unknown, updatedAt: updated_at };
    }),
    version() {
      const value = version.get()?.data_version;
      assert.equal(typeof value, 'number');
      return value;
    },
    foreignKeyViolations: () => db.prepare('PRAGMA foreign_key_check').all(),
    close: () => db.close(),
  };
}

test('SESSION_SAVE_GENUI_PANEL：同面板更新、会话隔离和完整回执', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service } = h.runtime;
  const observer = observeGenuiPanelStorage(h);
  const save = vi.spyOn(service, 'saveGenuiPanel');
  try {
    const { sessions } = seedSessionDeletion(h);
    const [main, side, other] = sessions;
    const originalSessions = observer.sessions();
    assert.deepEqual(originalSessions.map(row => row.id).sort(), sessions.map(session => session.id).sort());
    assert.deepEqual([main.kind, side.kind, side.parentSessionId], ['main', 'side', main.id]);
    assert.deepEqual(observer.panels(), []);
    type Input = Parameters<typeof service.saveGenuiPanel>[0];
    const calls: [Input][] = [];
    const rowsByKey = new Map<string, ReturnType<typeof observer.panels>[number]>();
    const key = (row: Pick<Input, 'sessionId' | 'panelId'>) => JSON.stringify([row.sessionId, row.panelId]);
    const write = async (input: Input, raw = input) => {
      const before = observer.version();
      clock.advanceMs(1_000);
      const reply = await h.invoke(IPC_CHANNELS.SESSION_SAVE_GENUI_PANEL, raw);
      calls.push([input]);
      assert.deepEqual(save.mock.calls, calls, '面板保存须传递规范化标识和原交互参数');
      assert.deepEqual(reply, { ok: true, data: { saved: true } }, '面板保存须返回完整成功回执');
      rowsByKey.set(key(input), {
        sessionId: input.sessionId,
        panelId: input.panelId,
        state: { open: input.open, interaction: input.interaction ?? null },
        updatedAt: clock.nowIso(),
      });
      const rows = observer.panels();
      assert.equal(rows.length, rowsByKey.size, '同会话同面板须覆盖写入且行数正确');
      assert.deepEqual(new Map(rows.map(row => [key(row), row])), rowsByKey, '面板保存须按会话和面板更新开关与交互态');
      assert.deepEqual(observer.sessions(), originalSessions, '保存面板须保留原会话记录');
      assert.notEqual(observer.version(), before, '面板保存须提交到独立读库可见');
    };

    const panelId = 'p'.repeat(200);
    const mainPanel = { sessionId: main.id, panelId, open: true, interaction: { fields: { cell: '九十里路' }, choices: ['甲', 2, null] } };
    await write(mainPanel, { ...mainPanel, sessionId: ` \t${main.id}\n`, panelId: ` ${panelId} ` });
    await write({ sessionId: side.id, panelId, open: false, interaction: false });
    await write({ sessionId: main.id, panelId: 'q', open: true, interaction: null });
    await write({ ...mainPanel, open: false, interaction: { answers: [0, false, { nested: '替换' }] } });
    await write({ sessionId: main.id, panelId, open: true });
    await write({ sessionId: side.id, panelId, open: true, interaction: 0 });

    for (const [session, expected] of [
      [main, [{ panelId, open: true, interaction: null }, { panelId: 'q', open: true, interaction: null }]],
      [side, [{ panelId, open: true, interaction: 0 }]],
      [other, []],
    ] as const) {
      const reply = await h.invoke<SessionDetail | null>(IPC_CHANNELS.SESSION_GET, { sessionId: session.id });
      assert.ok(reply.ok && reply.data);
      assert.deepEqual(reply.data.genuiPanels, expected, '会话详情须只读回本会话各面板的最终状态');
    }
    const reopened = observeGenuiPanelStorage(h);
    try {
      const rows = reopened.panels();
      assert.equal(rows.length, rowsByKey.size);
      assert.deepEqual(new Map(rows.map(row => [key(row), row])), rowsByKey, '重开只读连接须读回面板复合主键与最终状态');
      assert.deepEqual(reopened.foreignKeyViolations(), []);
    } finally {
      reopened.close();
    }
  } finally {
    save.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_SAVE_GENUI_PANEL：查无会话、参数及鉴权拒绝无新增写入', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service } = h.runtime;
  const observer = observeGenuiPanelStorage(h);
  const save = vi.spyOn(service, 'saveGenuiPanel');
  try {
    const { sessions } = seedSessionDeletion(h);
    const side = sessions[1];
    const originalSessions = observer.sessions();
    assert.deepEqual(originalSessions.map(row => row.id).sort(), sessions.map(session => session.id).sort());
    assert.deepEqual(observer.panels(), []);
    const channel = IPC_CHANNELS.SESSION_SAVE_GENUI_PANEL;
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const calibration = { sessionId: side.id, panelId: 'review-panel', open: true, interaction: { fields: { cell: '原值' } } };
    const before = observer.version();
    clock.advanceMs(1_000);
    assert.deepEqual(await h.invoke(channel, calibration, allowed), { ok: true, data: { saved: true } });
    const calls: Parameters<typeof service.saveGenuiPanel>[] = [[calibration]];
    assert.deepEqual(save.mock.calls, calls, '须先确认授权副窗调用真实保存服务');
    const baseline = observer.panels();
    assert.deepEqual(baseline, [{
      sessionId: side.id, panelId: calibration.panelId, state: { open: true, interaction: calibration.interaction }, updatedAt: clock.nowIso(),
    }], '须先确认授权副窗面板已落库');
    assert.deepEqual(observer.sessions(), originalSessions);
    const committed = observer.version();
    assert.notEqual(committed, before, '须先证明只读连接能观察面板提交');
    const untouched = () => {
      assert.deepEqual(observer.panels(), baseline, '面板保存拒绝后须保留原面板记录');
      assert.deepEqual(observer.sessions(), originalSessions, '面板保存拒绝后须保留原会话');
      assert.equal(observer.version(), committed, '面板保存拒绝后不得新增 SQLite 提交');
      assert.deepEqual(save.mock.calls, calls, '面板保存拒绝后的服务调用须与预期一致');
    };

    const request = { ...calibration, open: false, interaction: { fields: { cell: '替换值' } } };
    const invalid = [
      ['交互文本超字节', { ...request, interaction: { fields: { cell: '中'.repeat(350_000) } } }],
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []],
      ['缺少会话标识', { panelId: request.panelId, open: false }], ['空会话标识', { ...request, sessionId: '' }],
      ['空白会话标识', { ...request, sessionId: ' \t ' }], ['空值会话标识', { ...request, sessionId: null }],
      ['非字符串会话标识', { ...request, sessionId: 1 }], ['超长会话标识', { ...request, sessionId: 's'.repeat(129) }],
      ['缺少面板标识', { sessionId: side.id, open: false }], ['空面板标识', { ...request, panelId: '' }],
      ['空白面板标识', { ...request, panelId: ' \t ' }], ['空值面板标识', { ...request, panelId: null }],
      ['非字符串面板标识', { ...request, panelId: true }], ['超长面板标识', { ...request, panelId: 'p'.repeat(201) }],
      ['缺少开关', { sessionId: side.id, panelId: request.panelId }], ['空值开关', { ...request, open: null }],
      ['字符串开关', { ...request, open: 'false' }], ['数字开关', { ...request, open: 1 }],
      ['额外内容字段', { ...request, renderedContent: '正文留在消息中' }], ['额外工作模式字段', { ...request, workMode: 'chat' }],
    ] as const;
    for (const [label, input] of invalid) {
      const reply = await h.invoke(channel, input, allowed);
      assert.ok(!reply.ok, `面板保存须拒绝${label}`);
      assert.equal(reply.error.code, 'VALIDATION_ERROR', '面板保存须保留参数拒绝码');
      assert.match(reply.error.message, /参数校验失败/);
      untouched();
    }
    const outsider = { ...peer };
    const unauthorized = [
      [{ sender: outsider, senderFrame: outsider.mainFrame }, 'IPC sender 不属于受控窗口集合，已拒绝'],
      [{ sender: peer, senderFrame: { url: peer.getURL() } }, '禁止非主 frame（iframe/subframe）调用桌面特权 IPC'],
      [{ sender: peer, senderFrame: null }, 'IPC senderFrame 缺失，已拒绝'],
    ] as const;
    for (const [event, message] of unauthorized) {
      assert.deepEqual(await h.invoke(channel, request, event), {
        ok: false, error: { code: 'APPROVAL_DENIED', message, recoverable: true, detail: null },
      }, `面板保存须保留鉴权拒绝回执：${message}`);
      untouched();
    }
    const getURL = vi.spyOn(peer, 'getURL').mockReturnValue('https://example.invalid/desktop');
    try {
      assert.deepEqual(await h.invoke(channel, request, allowed), {
        ok: false, error: { code: 'APPROVAL_DENIED', message: 'IPC 调用来源 URL 不在受控渲染器白名单内，已拒绝', recoverable: true, detail: null },
      }, '面板保存须保留来源拒绝回执');
      untouched();
    } finally {
      getURL.mockRestore();
    }

    for (const sessionId of ['x', 'm'.repeat(128)]) {
      assert.ok(originalSessions.every(row => row.id !== sessionId));
      assert.deepEqual(await h.invoke(channel, { ...request, sessionId: ` ${sessionId} ` }, allowed), {
        ok: false, error: { code: 'NOT_FOUND', message: `未找到 Session：${sessionId}`, recoverable: false, detail: null },
      }, '面板保存查无会话须返回完整错误回执');
      calls.push([{ ...request, sessionId }]);
      untouched();
    }
    clock.advanceMs(1_000);
    assert.deepEqual(await h.invoke(channel, request, allowed), { ok: true, data: { saved: true } }, '授权重试须返回完整保存回执');
    assert.deepEqual(observer.panels(), [{
      sessionId: side.id, panelId: request.panelId, state: { open: false, interaction: request.interaction }, updatedAt: clock.nowIso(),
    }], '授权重试须只覆盖目标面板');
    assert.deepEqual(observer.sessions(), originalSessions);
    assert.notEqual(observer.version(), committed);
    assert.deepEqual(save.mock.calls, [...calls, [request]]);
  } finally {
    save.mockRestore();
    observer.close();
    h.cleanup();
  }
});

function observeQueueSnapshotStorage(h: HarnessResult) {
  const db = new sqliteModule.DatabaseSync(path.join(h.runtime.layout.storageDir, 'jiushililu.db'), { readOnly: true });
  const sessions = db.prepare('SELECT * FROM sessions ORDER BY id');
  const queue = db.prepare('SELECT * FROM message_queue ORDER BY session_id, seq');
  const drafts = db.prepare("SELECT key, value_json FROM app_state WHERE key LIKE 'session_draft_attachments:%' ORDER BY key");
  const version = db.prepare('PRAGMA data_version');
  return {
    read: () => ({ sessions: sessions.all(), queue: queue.all(), drafts: drafts.all() }),
    version() {
      const value = version.get()?.data_version;
      assert.equal(typeof value, 'number');
      return value;
    },
    close: () => db.close(),
  };
}

test('SESSION_GET_QUEUE_SNAPSHOT：主侧队列、草稿附件、暂停及空回执', async () => {
  const clock = new MutableClock();
  let providerCalls = 0;
  const provider: ProviderPort = {
    name: 'isolated-queue-snapshot',
    async *streamTurn(): AsyncIterable<ProviderStreamChunk> {
      providerCalls += 1;
      yield { type: 'text-delta', delta: '隔离轮次已开始' };
      throw new Error('隔离模型模拟失败');
    },
  };
  const h = createIpcTestHarness({ clock, providerPort: provider });
  const { service, storage } = h.runtime;
  const observer = observeQueueSnapshotStorage(h);
  let snapshot: ReturnType<typeof vi.spyOn>;
  let history: ReturnType<typeof vi.spyOn>;
  try {
    const { sessions } = seedSessionDeletion(h);
    const [main, side, empty] = sessions;
    assert.deepEqual([main.kind, side.kind, side.parentSessionId], ['main', 'side', main.id]);
    const mainDraft: AttachmentInput = { path: '主会话草稿.png', kind: 'image', name: '主会话图片' };
    const sideDraft: AttachmentInput = { path: '侧会话草稿.txt', kind: 'text', sha256: 'b'.repeat(64) };
    const draftIds = [main.id, side.id, empty.id];
    for (const [index, attachments] of [[mainDraft], [sideDraft], []].entries()) {
      service.saveDraft({ sessionId: draftIds[index], attachments });
    }
    const queuedFile: AttachmentInput = { path: '主会话排队附件.txt', kind: 'text' };
    const tail = service.enqueueMessage({
      sessionId: main.id, text: '主会话待发附件', providerId: 'isolated', modelId: 'queue-model', attachments: [queuedFile],
    });
    clock.advanceMs(1_000);
    const front = storage.enqueueMessage({ sessionId: main.id, text: '主会话置顶待发', front: true });
    const sideItem = service.enqueueMessage({ sessionId: side.id, text: '侧会话待插入内容' }, 'inject');
    assert.ok(front.seq < tail.seq && front.createdAt > tail.createdAt);
    assert.deepEqual([tail.mode, tail.attachmentCount, sideItem.mode, sideItem.attachmentCount], ['queue', 1, 'inject', 0]);
    assert.deepEqual(observer.read().queue.filter(row => row.session_id === main.id).map(row => row.id), [front.id, tail.id]);

    // 夹具与直调服务的准备动作完成后才开始观测：基线只应包含经 IPC 真正发出的读取。
    snapshot = vi.spyOn(service, 'getQueueSnapshot');
    history = vi.spyOn(storage, 'listMessages');

    const detail = await h.invoke<SessionDetail>(IPC_CHANNELS.SESSION_GET, { sessionId: main.id });
    assert.ok(detail.ok && detail.data.messages.length > 0, '须先确认原会话带有真实历史');
    assert.deepEqual(history.mock.calls, [[main.id]], '须先证明能观测完整详情对历史的读取');
    history.mockClear();
    snapshot.mockClear();
    const channel = IPC_CHANNELS.SESSION_GET_QUEUE_SNAPSHOT;
    const mainQueue = [front, tail];
    const sideQueue = [sideItem];
    const calls: [string][] = [];
    const read = async (sessionId: string, expected: SessionQueueSnapshot, label: string, rawId = sessionId) => {
      const before = observer.read();
      const version = observer.version();
      const reply = await h.invoke<SessionQueueSnapshot>(channel, { sessionId: rawId });
      calls.push([sessionId]);
      assert.deepEqual(snapshot.mock.calls, calls, '队列快照须转发去空白后的会话标识');
      assert.deepEqual(reply, { ok: true, data: expected }, label);
      assert.deepEqual(history.mock.calls, [], '队列快照不得读取完整消息历史');
      assert.deepEqual(observer.read(), before, '读取队列快照须保留队列、草稿和会话原记录');
      assert.equal(observer.version(), version, '读取队列快照不得新增 SQLite 提交');
    };
    await read(main.id, { queuedMessages: mainQueue, draftAttachments: [mainDraft], queuePaused: null },
      '主会话须返回完整队列快照及原队列顺序', ` \t${main.id}\n`);
    await read(side.id, { queuedMessages: sideQueue, draftAttachments: [sideDraft], queuePaused: null },
      '侧会话须只返回自身队列与草稿附件');

    const claim = { sessionId: main.id, messageId: front.id };
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_PEEK_QUEUED_MESSAGE, { ...claim, claim: true }), {
      ok: true, data: { found: true, text: front.text, attachments: [], claimed: true },
    });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_RESUME_QUEUE, { sessionId: main.id }), {
      ok: true, data: { resumed: true, pendingCount: 2, remaining: mainQueue },
    });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_STOP, { sessionId: main.id }), {
      ok: true, data: { sessionId: main.id, stopped: true, activeTurnId: null },
    });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_RELEASE_QUEUED_RECLAIM, claim), { ok: true, data: { released: true } });
    assert.equal(providerCalls, 0);
    await read(main.id, { queuedMessages: mainQueue, draftAttachments: [mainDraft], queuePaused: { reason: 'stopped', pendingCount: 2 } },
      '停止后须返回原主队列和完整暂停状态');
    await read(side.id, { queuedMessages: sideQueue, draftAttachments: [sideDraft], queuePaused: null },
      '主会话暂停不得影响侧会话');

    const failed = await h.invoke(IPC_CHANNELS.SESSION_SEND, { sessionId: side.id, text: '隔离失败轮次' });
    assert.ok(!failed.ok);
    assert.equal(failed.error.code, 'PROVIDER_ERROR');
    assert.match(failed.error.message, /隔离模型模拟失败/);
    assert.equal(providerCalls, 1);
    history.mockClear();
    await read(side.id, { queuedMessages: sideQueue, draftAttachments: [sideDraft], queuePaused: { reason: 'error', pendingCount: 1 } },
      '出错后须返回侧会话原队列和失败暂停原因');
    await read(main.id, { queuedMessages: mainQueue, draftAttachments: [mainDraft], queuePaused: { reason: 'stopped', pendingCount: 2 } },
      '侧会话出错须保留主会话原暂停原因');

    const blank = { queuedMessages: [], draftAttachments: [], queuePaused: null };
    await read(empty.id, blank, '无队列和草稿附件的会话须返回完整空快照');
    for (const unknown of ['x', 'm'.repeat(128)]) {
      assert.equal(storage.getSession(unknown), null);
      await read(unknown, blank, '合法但查无会话须返回完整空快照', ` ${unknown} `);
    }
  } finally {
    history.mockRestore();
    snapshot.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_GET_QUEUE_SNAPSHOT：参数及鉴权拒绝无服务调用或写入', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { service } = h.runtime;
  const observer = observeQueueSnapshotStorage(h);
  const snapshot = vi.spyOn(service, 'getQueueSnapshot');
  try {
    const { sessions } = seedSessionDeletion(h);
    const side = sessions[1];
    const before = observer.version();
    const queued = service.enqueueMessage({ sessionId: side.id, text: '拒绝后须保留的待发内容' });
    const draft: AttachmentInput = { path: '拒绝后须保留的草稿.txt', kind: 'text' };
    service.saveDraft({ sessionId: side.id, attachments: [draft] });
    const baseline = observer.read();
    assert.deepEqual(baseline.queue.map(row => [row.id, row.session_id, row.text]), [[queued.id, side.id, queued.text]]);
    assert.ok(baseline.drafts.some(row => row.key === `session_draft_attachments:${side.id}` && row.value_json === JSON.stringify([draft])));
    const committed = observer.version();
    assert.notEqual(committed, before, '须先证明独立读库能观察真实写入');
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const channel = IPC_CHANNELS.SESSION_GET_QUEUE_SNAPSHOT;
    const request = { sessionId: side.id };
    const expected = { ok: true, data: { queuedMessages: [queued], draftAttachments: [draft], queuePaused: null } };
    assert.deepEqual(await h.invoke(channel, request, allowed), expected, '须先确认授权副窗能读取真实快照');
    const calls = [[side.id]];
    const untouched = () => {
      assert.deepEqual(snapshot.mock.calls, calls, '拒绝或轮询后的快照服务调用须与预期一致');
      assert.deepEqual(observer.read(), baseline, '快照拒绝或读取后须保留队列、草稿和会话原记录');
      assert.equal(observer.version(), committed, '快照拒绝或读取后不得新增 SQLite 提交');
    };
    untouched();

    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['裸字符串请求', side.id],
      ['缺少标识', {}], ['空白标识', { sessionId: ' \t ' }], ['空标识', { sessionId: '' }],
      ['空值标识', { sessionId: null }], ['数字标识', { sessionId: 1 }], ['对象标识', { sessionId: {} }],
      ['超长标识', { sessionId: 's'.repeat(129) }], ['额外字段', { ...request, extra: true }],
    ] as const;
    for (const [label, input] of invalid) {
      const reply = await h.invoke(channel, input, allowed);
      assert.ok(!reply.ok, `队列快照须拒绝${label}`);
      assert.equal(reply.error.code, 'VALIDATION_ERROR', '队列快照须保留参数拒绝码');
      assert.match(reply.error.message, /参数校验失败/);
      untouched();
    }
    const outsider = { ...peer };
    const unauthorized = [
      [{ sender: outsider, senderFrame: outsider.mainFrame }, 'IPC sender 不属于受控窗口集合，已拒绝'],
      [{ sender: peer, senderFrame: { url: peer.getURL() } }, '禁止非主 frame（iframe/subframe）调用桌面特权 IPC'],
      [{ sender: peer, senderFrame: null }, 'IPC senderFrame 缺失，已拒绝'],
    ] as const;
    for (const [event, message] of unauthorized) {
      assert.deepEqual(await h.invoke(channel, request, event), {
        ok: false, error: { code: 'APPROVAL_DENIED', message, recoverable: true, detail: null },
      }, `队列快照须保留鉴权拒绝回执：${message}`);
      untouched();
    }
    const getURL = vi.spyOn(peer, 'getURL').mockReturnValue('https://example.invalid/desktop');
    try {
      assert.deepEqual(await h.invoke(channel, request, allowed), {
        ok: false, error: { code: 'APPROVAL_DENIED', message: 'IPC 调用来源 URL 不在受控渲染器白名单内，已拒绝', recoverable: true, detail: null },
      }, '队列快照须保留来源拒绝回执');
      untouched();
    } finally {
      getURL.mockRestore();
    }

    assert.deepEqual(await h.invoke(channel, request, allowed), expected, '授权重试须读回原完整快照');
    calls.push([side.id]);
    untouched();
  } finally {
    snapshot.mockRestore();
    observer.close();
    h.cleanup();
  }
});
