import { seedBtwBranch } from './ipc-test-harness.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import type { SessionService } from '../../src/core/session-service.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { createSessionInputSchema } from '../../src/host/ipc-schemas.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import type { AttachmentInput, SaveDraftInput, Session, SessionDetail, SessionDraft } from '../../src/shared/contracts.js';
import { MutableClock } from '../core/test-helpers.js';
import { createCoordinatorSession, createIpcTestHarness, observeStoredDrafts, sqliteModule, type HarnessResult } from './ipc-test-harness.js';

function seedSessionLists(h: HarnessResult) {
  const { storage, service, layout } = h.runtime;
  function createProject(name: string) {
    const rootPath = path.join(layout.defaultWorkspaceDir, name);
    fs.mkdirSync(rootPath, { recursive: true });
    return storage.createProject({ name, rootPath });
  }
  const project = createProject('项目甲');
  const otherProject = createProject('项目乙');
  const parent = storage.createSession({ title: '甲的主会话', projectId: project.id, workspaceRoot: project.rootPath });
  const peerParent = storage.createSession({ title: '甲的另一个主会话', projectId: project.id, workspaceRoot: project.rootPath });
  const otherMain = storage.createSession({ title: '乙的主会话', projectId: otherProject.id, workspaceRoot: otherProject.rootPath });
  const standalone = storage.createSession({ title: '未归入项目的主会话', workspaceRoot: layout.defaultWorkspaceDir });
  const side = seedBtwBranch(service, { parentSessionId: parent.id, title: '第一个侧会话' });
  const secondSide = seedBtwBranch(service, { parentSessionId: parent.id, title: '第二个侧会话' });
  const peerSide = seedBtwBranch(service, { parentSessionId: peerParent.id, title: '同项目其他父会话的侧会话' });
  return { project, otherProject, parent, peerParent, otherMain, standalone, sides: [side, secondSide], peerSide };
}

test('会话列表 IPC：主会话按项目筛选并保留原回执', async () => {
  const h = createIpcTestHarness();
  const list = vi.spyOn(h.runtime.service, 'listSessions');
  try {
    const { project, otherProject, parent, peerParent, otherMain, standalone } = seedSessionLists(h);
    const all = [parent, peerParent, otherMain, standalone];
    const missingProjectId = 'proj_missing_fixture';
    const cases = [
      { input: undefined, projectId: undefined, members: all },
      { input: {}, projectId: undefined, members: all },
      { input: { projectId: null }, projectId: null, members: all },
      { input: { projectId: `  ${project.id}  ` }, projectId: project.id, members: [parent, peerParent] },
      { input: { projectId: otherProject.id }, projectId: otherProject.id, members: [otherMain] },
      { input: { projectId: missingProjectId }, projectId: missingProjectId, members: [] },
    ];
    for (const { input, projectId, members } of cases) {
      const original = h.runtime.storage.listSessions(projectId);
      const receipt = await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST, input);
      assert.ok(receipt.ok);
      assert.deepEqual(receipt.data.map(row => row.id).sort(), members.map(row => row.id).sort(), '主会话列表须实际按项目筛选');
      assert.deepEqual(receipt, { ok: true, data: original }, '主会话列表须保留完整原回执');
    }
    assert.deepEqual(list.mock.calls, cases.map(({ projectId }) => [projectId]), '主会话列表须转发规范项目参数');
  } finally {
    list.mockRestore();
    h.cleanup();
  }
});

test('会话列表 IPC：侧会话按父会话归属并保留原回执', async () => {
  const h = createIpcTestHarness();
  const list = vi.spyOn(h.runtime.service, 'listSideSessions');
  try {
    const { parent, peerParent, standalone, sides, peerSide } = seedSessionLists(h);
    const cases = [
      { parentId: parent.id, members: sides },
      { parentId: peerParent.id, members: [peerSide] },
      { parentId: standalone.id, members: [] },
      { parentId: 'sess_missing_fixture', members: [] },
    ];
    for (const { parentId, members } of cases) {
      const original = h.runtime.storage.listSideSessions(parentId);
      const receipt = await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: `  ${parentId}  ` });
      assert.ok(receipt.ok);
      assert.deepEqual(receipt.data.map(row => row.id).sort(), members.map(row => row.id).sort(), '侧会话列表须限定父会话');
      assert.ok(receipt.data.every(row => row.kind === 'side' && row.parentSessionId === parentId));
      assert.deepEqual(receipt, { ok: true, data: original }, '侧会话列表须保留完整原回执');
    }
    assert.deepEqual(list.mock.calls, cases.map(({ parentId }) => [parentId]), '侧会话列表须转发规范父会话参数');
  } finally {
    list.mockRestore();
    h.cleanup();
  }
});

test('会话列表 IPC：参数和鉴权拒绝后无新增服务调用', async () => {
  const h = createIpcTestHarness();
  const listMain = vi.spyOn(h.runtime.service, 'listSessions');
  const listSide = vi.spyOn(h.runtime.service, 'listSideSessions');
  try {
    const { project, parent } = seedSessionLists(h);
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const outsider = { ...peer, id: 999 };
    const calls = () => [listMain.mock.calls, listSide.mock.calls];
    const baseline = [[[project.id]], [[parent.id]]];
    const cases = [
      {
        channel: IPC_CHANNELS.SESSION_LIST,
        input: { projectId: project.id },
        data: h.runtime.storage.listSessions(project.id),
        invalid: [null, [], 'project', { projectId: 4 }, { projectId: ' ' }, { projectId: 'x'.repeat(129) }, { projectId: project.id, extra: true }],
      },
      {
        channel: IPC_CHANNELS.SESSION_LIST_SIDE,
        input: { parentSessionId: parent.id },
        data: h.runtime.storage.listSideSessions(parent.id),
        invalid: [undefined, null, [], {}, { parentSessionId: null }, { parentSessionId: 4 }, { parentSessionId: ' ' }, { parentSessionId: 'x'.repeat(129) }, { parentSessionId: parent.id, extra: true }],
      },
    ];
    for (const { channel, input, data } of cases) {
      assert.ok(data.length > 0, channel);
      assert.deepEqual(await h.invoke(channel, input, allowed), { ok: true, data });
    }
    assert.deepEqual(calls(), baseline, '须先确认授权副窗调用两项列表服务');
    for (const { channel, input, invalid } of cases) {
      for (const payload of invalid) {
        const receipt = await h.invoke(channel, payload, allowed);
        assert.ok(!receipt.ok, channel);
        assert.equal(receipt.error.code, 'VALIDATION_ERROR', `会话列表须保留参数拒绝码：${channel}`);
        assert.match(receipt.error.message, /参数校验失败/);
        assert.deepEqual(calls(), baseline, '参数拒绝后两项列表调用均不得增加');
      }
      const deniedWindow = await h.invoke(channel, input, { sender: outsider, senderFrame: outsider.mainFrame });
      assert.ok(!deniedWindow.ok, channel);
      assert.equal(deniedWindow.error.code, 'APPROVAL_DENIED', '会话列表须保留窗口拒绝码');
      assert.match(deniedWindow.error.message, /不属于受控窗口集合/);
      assert.deepEqual(calls(), baseline, '窗口被拒绝后两项列表调用均不得增加');
      const deniedFrame = await h.invoke(channel, input, { sender: peer, senderFrame: { url: peer.getURL() } });
      assert.ok(!deniedFrame.ok, channel);
      assert.equal(deniedFrame.error.code, 'APPROVAL_DENIED');
      assert.match(deniedFrame.error.message, /禁止非主 frame/, '会话列表须保留子帧拒绝消息');
      assert.deepEqual(calls(), baseline, '子帧被拒绝后两项列表调用均不得增加');
    }
  } finally {
    listMain.mockRestore();
    listSide.mockRestore();
    h.cleanup();
  }
});

test('会话列表 IPC：保留服务异常回执并可按原范围重试', async () => {
  const h = createIpcTestHarness();
  const listMain = vi.spyOn(h.runtime.service, 'listSessions');
  const listSide = vi.spyOn(h.runtime.service, 'listSideSessions');
  try {
    const { project, parent } = seedSessionLists(h);
    const cases = [
      { channel: IPC_CHANNELS.SESSION_LIST, input: { projectId: project.id }, key: project.id, list: listMain, original: h.runtime.storage.listSessions(project.id) },
      { channel: IPC_CHANNELS.SESSION_LIST_SIDE, input: { parentSessionId: parent.id }, key: parent.id, list: listSide, original: h.runtime.storage.listSideSessions(parent.id) },
    ];
    for (const { channel, input, key, list, original } of cases) {
      const message = '隔离会话读取失败';
      list.mockImplementationOnce(() => { throw new Error(message); });
      assert.deepEqual(await h.invoke(channel, input), {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message, detail: null, recoverable: false },
      }, '会话列表须保留服务异常回执');
      assert.deepEqual(await h.invoke(channel, input), { ok: true, data: original });
      assert.deepEqual(list.mock.calls, [[key], [key]]);
    }
  } finally {
    listMain.mockRestore();
    listSide.mockRestore();
    h.cleanup();
  }
});

test('SESSION_CREATE_SIDE：继承父会话工作区并默认只读，不进主列表；父会话不存在报 NOT_FOUND', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const { storage, service, layout } = h.runtime;
  const createSide = vi.spyOn(service, 'createSideSession');
  try {
    const rootPath = fs.mkdtempSync(path.join(layout.defaultWorkspaceDir, 'side-session-'));
    const project = storage.createProject({ name: '侧会话继承项目', rootPath });
    const parentRes = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE, {
      projectId: project.id,
      workspaceRoot: rootPath,
      title: '侧边对话父会话',
      permissionMode: 'smart',
    });
    assert.ok(parentRes.ok);
    const parent = parentRes.data;
    assert.equal(parent.kind, 'main');
    assert.equal(parent.parentSessionId, null);
    assert.equal(parent.projectId, project.id);
    assert.deepEqual(parentRes, { ok: true, data: storage.getSession(parent.id) }, '主会话须保留完整创建回执');
    assert.equal(listChanged.mock.calls.length, 1, '主会话创建成功须通知列表');

    const model = { providerId: 'fixture-provider', modelId: 'fixture-model' };
    storage.setSessionModel(parent.id, model);
    storage.saveDraft(parent.id, '父会话的独立草稿');
    const parentBefore = storage.getSession(parent.id);
    assert.ok(parentBefore);
    assert.equal(parentBefore.providerId, model.providerId);
    assert.equal(parentBefore.modelId, model.modelId);
    assert.equal(parentBefore.draftText, '父会话的独立草稿');

    const sideRes = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE_SIDE, {
      parentSessionId: `  ${parent.id}  `,
      title: '  侧边对话 A  ',
      question: '第一个隔离追问',
    });
    assert.ok(sideRes.ok);
    assert.deepEqual(createSide.mock.calls, [[{ parentSessionId: parent.id, title: '侧边对话 A', question: '第一个隔离追问' }]], '侧会话须转发规范的父标识和标题');
    const side = sideRes.data;
    assert.equal(side.kind, 'side');
    assert.equal(side.parentSessionId, parent.id);
    assert.deepEqual({
      projectId: side.projectId, workspaceRoot: side.workspaceRoot, permissionMode: side.permissionMode,
      providerId: side.providerId, modelId: side.modelId,
    }, {
      projectId: project.id, workspaceRoot: parent.workspaceRoot, permissionMode: 'readOnly', ...model,
    }, '侧会话须继承父会话的项目、工作区和模型并锁为只读');
    assert.equal(side.title, '侧边对话 A');
    assert.equal(side.draftText, '第一个隔离追问');
    assert.deepEqual(sideRes, { ok: true, data: storage.getSession(side.id) }, '侧会话须保留完整创建回执');
    assert.deepEqual(storage.getSession(parent.id), parentBefore);
    assert.equal(listChanged.mock.calls.length, 1, '专用侧会话创建不刷新主列表');

    // 主列表只出主会话；侧边会话经侧边列表通道可取。
    const listRes = await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST);
    assert.deepEqual(listRes, { ok: true, data: [parentBefore] });
    const sideListRes = await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: parent.id });
    assert.deepEqual(sideListRes, { ok: true, data: [side] });
    assert.deepEqual(storage.listSideSessions(parent.id), [side]);

    const untitled = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE_SIDE, { parentSessionId: parent.id, question: '第二个隔离追问' });
    assert.ok(untitled.ok);
    assert.equal(untitled.data.title, '第二个隔离追问');
    assert.equal(untitled.data.parentSessionId, parent.id);
    assert.deepEqual(untitled, { ok: true, data: storage.getSession(untitled.data.id) });
    assert.deepEqual(createSide.mock.calls, [[{ parentSessionId: parent.id, title: '侧边对话 A', question: '第一个隔离追问' }], [{ parentSessionId: parent.id, question: '第二个隔离追问' }]]);
    assert.equal(listChanged.mock.calls.length, 1);

    const otherProject = storage.createProject({ name: '不匹配的项目', rootPath: layout.defaultWorkspaceDir });
    const sideInput = { workspaceRoot: rootPath, kind: 'side', parentSessionId: parent.id };
    const before = storage.listAllSessions();
    assert.equal(before.length, 3);
    const failures = [
      [IPC_CHANNELS.SESSION_CREATE_SIDE, { parentSessionId: parent.id }, 'VALIDATION_ERROR', /请输入要在/],
      [IPC_CHANNELS.SESSION_CREATE_SIDE, { parentSessionId: 'sess_does_not_exist' }, 'NOT_FOUND', /未找到 Session/],
      [IPC_CHANNELS.SESSION_CREATE_SIDE, { parentSessionId: side.id }, 'VALIDATION_ERROR', /不能以另一个侧边会话为父会话/],
      [IPC_CHANNELS.SESSION_CREATE, { workspaceRoot: rootPath, projectId: 'proj_does_not_exist' }, 'NOT_FOUND', /未找到 Project/],
      [IPC_CHANNELS.SESSION_CREATE, { ...sideInput, workspaceRoot: layout.defaultWorkspaceDir }, 'VALIDATION_ERROR', /\/btw/],
      [IPC_CHANNELS.SESSION_CREATE, { ...sideInput, projectId: otherProject.id }, 'VALIDATION_ERROR', /\/btw/],
      [IPC_CHANNELS.SESSION_CREATE, { ...sideInput, permissionMode: 'readOnly' }, 'VALIDATION_ERROR', /\/btw/],
    ] as const;
    for (const [channel, input, errorCode, message] of failures) {
      const refused = await h.invoke(channel, input);
      assert.ok(!refused.ok, channel);
      assert.equal(refused.error.code, errorCode, '须保留会话创建的业务错误码');
      assert.match(refused.error.message, message);
      assert.deepEqual(storage.listAllSessions(), before, '业务拒绝不得写入或改动会话');
      assert.equal(listChanged.mock.calls.length, 1, '业务拒绝不得通知列表');
    }
  } finally {
    createSide.mockRestore();
    h.cleanup();
  }
});

test('SESSION_CREATE：工作模式随创建透传落库（D3），非法值被 schema 拒绝', async () => {
  const h = createIpcTestHarness();
  const { layout, storage } = h.runtime;
  try {
    for (const workMode of ['plan', 'goal', undefined] as const) {
      const receipt = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE, {
        workspaceRoot: layout.defaultWorkspaceDir,
        ...(workMode === undefined ? {} : { title: '指定工作模式的主会话', workMode }),
      });
      assert.ok(receipt.ok);
      assert.equal(receipt.data.workMode, workMode ?? 'chat', '主会话须按请求保存工作模式');
      if (workMode === undefined) assert.equal(receipt.data.title, '新会话');
      assert.deepEqual(receipt, { ok: true, data: storage.getSession(receipt.data.id) }, '主会话须保留完整创建回执');
    }
    const before = storage.listAllSessions();
    assert.equal(before.length, 3);
    const bad = await h.invoke(IPC_CHANNELS.SESSION_CREATE, {
      workspaceRoot: layout.defaultWorkspaceDir,
      workMode: 'turbo',
    });
    assert.ok(!bad.ok);
    assert.equal(bad.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(storage.listAllSessions(), before);
  } finally {
    h.cleanup();
  }
});

test('SESSION_CREATE：单模型与编排阶段通过实际 IPC 保存，非法请求不创建会话', async () => {
  const h = createIpcTestHarness();
  const { layout, service, storage } = h.runtime;
  try {
    storage.saveProviderConfig({
      id: 'local', name: '编排测试', protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:19999/v1', defaultModelId: 'normal',
      models: ['normal', 'plan', 'execute'],
    });
    h.runtime.updateSettings({ orchestrator: {
      enabled: false, planner: { providerId: 'local', modelId: 'plan' },
      executor: { providerId: 'local', modelId: 'execute' }, maxConsecutiveExecutorFailures: 2,
    } });
    const input = { workspaceRoot: layout.defaultWorkspaceDir };
    const plain = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE, {
      ...input, orchestratorEnabled: false, providerId: ' local ', modelId: ' normal ',
    });
    assert.ok(plain.ok);
    assert.deepEqual(plain.data, storage.getSession(plain.data.id));
    assert.equal(plain.data.providerId, 'local');
    assert.equal(plain.data.modelId, 'normal');
    assert.equal(service.getSessionDetail(plain.data.id)?.orchestrator?.enabled, false);
    const orchestrated = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE, {
      ...input, workMode: 'plan', orchestratorEnabled: true, orchestratorPhase: 'execute',
    });
    assert.ok(orchestrated.ok);
    assert.equal(storage.getSession(orchestrated.data.id)?.workMode, 'chat');
    assert.equal(service.getSessionDetail(orchestrated.data.id)?.orchestrator?.phase, 'execute');

    const before = storage.listSessions();
    for (const invalid of [
      { orchestratorEnabled: 'false' }, { orchestratorEnabled: true, orchestratorPhase: 'chat' },
      { orchestratorEnabled: false, orchestratorPhase: 'execute' }, { orchestratorPhase: 'plan' },
    ]) {
      const reply = await h.invoke(IPC_CHANNELS.SESSION_CREATE, { ...input, ...invalid });
      assert.ok(!reply.ok);
      assert.equal(reply.error.code, 'VALIDATION_ERROR');
      assert.deepEqual(storage.listSessions(), before);
    }
  } finally {
    h.cleanup();
  }
});

test('会话创建 IPC：参数和鉴权拒绝后不创建会话或通知列表', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const { layout, service, storage } = h.runtime;
  const createMain = vi.spyOn(service, 'createSession');
  const createSide = vi.spyOn(service, 'createSideSession');
  try {
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const outsider = { ...peer, id: 999 };
    const workspaceRoot = layout.defaultWorkspaceDir;
    const title = '界'.repeat(256);
    const mainInput = { workspaceRoot, title, kind: 'main', parentSessionId: null };
    const main = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE, {
      ...mainInput, workspaceRoot: `  ${workspaceRoot}  `, title: `  ${title}  `,
    }, allowed);
    assert.ok(main.ok, '主会话须接受 256 字标题');
    assert.equal(main.data.title, title);
    assert.deepEqual(main, { ok: true, data: storage.getSession(main.data.id) });
    const sideInput = { parentSessionId: main.data.id, title, question: '副窗隔离追问' };
    const side = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE_SIDE, sideInput, allowed);
    assert.ok(side.ok, '侧会话须接受 256 字标题');
    assert.equal(side.data.title, title);
    assert.deepEqual(side, { ok: true, data: storage.getSession(side.data.id) });
    const calls = () => [createMain.mock.calls, createSide.mock.calls];
    const baseline = [[[mainInput]], [[sideInput]]];
    assert.deepEqual(calls(), baseline, '须先确认授权副窗实际调用两项创建服务');
    const records = storage.listAllSessions();
    assert.equal(records.length, 2);
    assert.equal(listChanged.mock.calls.length, 1);
    const assertUnchanged = () => {
      assert.deepEqual(calls(), baseline, '拒绝后不得调用创建服务');
      assert.deepEqual(storage.listAllSessions(), records, '拒绝后会话记录须保持原值');
      assert.equal(listChanged.mock.calls.length, 1, '拒绝后不得新增列表通知');
    };
    const cases = [
      {
        channel: IPC_CHANNELS.SESSION_CREATE, input: mainInput,
        invalid: [
          undefined, null, [], {}, { workspaceRoot: 9 }, { workspaceRoot: ' ' },
          { workspaceRoot: '工作区\0目录' }, { workspaceRoot: 'a'.repeat(4097) },
          { ...mainInput, title: `${title}外` }, { ...mainInput, permissionMode: 'unknown' },
          { ...mainInput, projectId: 4 }, { ...mainInput, unexpected: true },
          { workspaceRoot, parentSessionId: main.data.id },
          { ...mainInput, parentSessionId: main.data.id },
          { workspaceRoot, kind: 'side' }, { ...mainInput, kind: 'side' },
        ],
      },
      {
        channel: IPC_CHANNELS.SESSION_CREATE_SIDE, input: sideInput,
        invalid: [
          undefined, null, [], {}, { parentSessionId: null }, { parentSessionId: 7 },
          { parentSessionId: ' ' }, { parentSessionId: 'a'.repeat(129) },
          { ...sideInput, title: 5 }, { ...sideInput, title: `${title}外` },
          { ...sideInput, workspaceRoot }, { ...sideInput, projectId: null },
          { ...sideInput, permissionMode: 'smart' }, { ...sideInput, providerId: 7 },
          { ...sideInput, modelId: 7 },
        ],
      },
    ];
    for (const { channel, input, invalid } of cases) {
      for (const payload of invalid) {
        const rejected = await h.invoke(channel, payload, allowed);
        assert.ok(!rejected.ok, channel);
        assert.equal(rejected.error.code, 'VALIDATION_ERROR', `会话创建须保留参数拒绝码：${channel}`);
        assert.match(rejected.error.message, /参数校验失败/);
        assertUnchanged();
      }
      const deniedWindow = await h.invoke(channel, input, { sender: outsider, senderFrame: outsider.mainFrame });
      assert.ok(!deniedWindow.ok, channel);
      assert.equal(deniedWindow.error.code, 'APPROVAL_DENIED', '会话创建须保留窗口拒绝码');
      assert.match(deniedWindow.error.message, /不属于受控窗口集合/);
      assertUnchanged();
      const deniedFrame = await h.invoke(channel, input, { sender: peer, senderFrame: { url: peer.getURL() } });
      assert.ok(!deniedFrame.ok, channel);
      assert.equal(deniedFrame.error.code, 'APPROVAL_DENIED');
      assert.match(deniedFrame.error.message, /禁止非主 frame/, '会话创建须保留子帧拒绝消息');
      assertUnchanged();
    }
  } finally {
    createMain.mockRestore();
    createSide.mockRestore();
    h.cleanup();
  }
});

test('SESSION_GET：返回各自持久化的主会话与侧会话详情', async () => {
  const h = createIpcTestHarness();
  const { layout, service, storage } = h.runtime;
  const readDetail = vi.spyOn(service, 'getSessionDetail');
  try {
    const main = service.createSession({ title: '详情主会话', workspaceRoot: layout.defaultWorkspaceDir });
    const side = seedBtwBranch(service, { parentSessionId: main.id, title: '详情侧会话' });
    const seedHistory = (session: Session, content: string, draft: string) => {
      const turn = storage.createTurn({
        id: `turn-${session.id}`, sessionId: session.id, providerId: 'isolated', modelId: 'detail-model',
      });
      const message = storage.upsertMessage({
        id: `message-${session.id}`, sessionId: session.id, turnId: turn.id,
        role: 'assistant', content, status: 'completed',
      });
      const completed = storage.updateTurn(turn.id, { status: 'completed', endedAt: new Date().toISOString() });
      storage.saveDraft(session.id, draft);
      return { turn: completed, message };
    };
    const mainHistory = seedHistory(main, '主会话的回复', '主会话待发送');
    const sideHistory = seedHistory(side, '侧会话的回复', '侧会话待发送');
    const expectedMain = service.getSessionDetail(main.id);
    const expectedSide = service.getSessionDetail(side.id);
    assert.ok(expectedMain && expectedSide);
    assert.deepEqual([expectedMain.session.kind, expectedMain.session.parentSessionId, expectedMain.session.draftText],
      ['main', null, '主会话待发送']);
    assert.deepEqual([expectedSide.session.kind, expectedSide.session.parentSessionId, expectedSide.session.draftText],
      ['side', main.id, '侧会话待发送']);
    assert.deepEqual(expectedMain.turns, [mainHistory.turn]);
    assert.deepEqual(expectedSide.turns, [sideHistory.turn]);
    assert.deepEqual(expectedMain.messages, [mainHistory.message]);
    assert.deepEqual(expectedSide.messages, [sideHistory.message]);
    readDetail.mockClear();

    const peer = h.addWindow(202).webContents;
    const [mainReceipt, sideReceipt] = await Promise.all([
      h.invoke<SessionDetail>(IPC_CHANNELS.SESSION_GET, { sessionId: `  ${main.id}  ` }),
      h.invoke<SessionDetail>(IPC_CHANNELS.SESSION_GET, { sessionId: side.id }, { sender: peer, senderFrame: peer.mainFrame }),
    ]);
    assert.deepEqual(readDetail.mock.calls, [[main.id], [side.id]], '详情须分别查询去首尾空白后的会话标识');
    assert.deepEqual(mainReceipt, { ok: true, data: expectedMain }, '主会话须保留完整详情回执');
    assert.deepEqual(sideReceipt, { ok: true, data: expectedSide }, '侧会话须保留完整详情回执');
  } finally {
    readDetail.mockRestore();
    h.cleanup();
  }
});

test('SESSION_GET：查无会话返回空值，服务异常后可重试', async () => {
  const h = createIpcTestHarness();
  const { layout, service, storage } = h.runtime;
  const readDetail = vi.spyOn(service, 'getSessionDetail');
  try {
    const session = service.createSession({ title: '详情重试', workspaceRoot: layout.defaultWorkspaceDir });
    const expected = service.getSessionDetail(session.id);
    assert.ok(expected && expected.session.id === session.id);
    assert.deepEqual(expected.messages, []);
    readDetail.mockClear();

    const missingId = 'm'.repeat(128);
    assert.equal(storage.getSession(missingId), null);
    const missing = await h.invoke<SessionDetail | null>(IPC_CHANNELS.SESSION_GET, { sessionId: ` ${missingId} ` });
    assert.deepEqual(missing, { ok: true, data: null }, '合法的 128 字会话标识查无结果须返回成功空值');
    assert.deepEqual(readDetail.mock.calls, [[missingId]]);

    const request = { sessionId: session.id };
    readDetail.mockImplementationOnce(() => { throw new Error('隔离详情读取失败'); });
    const failed = await h.invoke(IPC_CHANNELS.SESSION_GET, request);
    assert.deepEqual(failed, {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: '隔离详情读取失败', detail: null, recoverable: false },
    }, '详情须保留完整服务失败回执');
    assert.deepEqual(readDetail.mock.calls, [[missingId], [session.id]]);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_GET, request), { ok: true, data: expected }, '服务异常后原会话须可重试');
    assert.deepEqual(readDetail.mock.calls, [[missingId], [session.id], [session.id]]);
  } finally {
    readDetail.mockRestore();
    h.cleanup();
  }
});

test('SESSION_GET：标识校验和鉴权拒绝后没有新增详情调用', async () => {
  const h = createIpcTestHarness();
  const { layout, service } = h.runtime;
  const readDetail = vi.spyOn(service, 'getSessionDetail');
  try {
    const session = service.createSession({ title: '详情拒绝边界', workspaceRoot: layout.defaultWorkspaceDir });
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const request = { sessionId: session.id };
    const valid = await h.invoke<SessionDetail>(IPC_CHANNELS.SESSION_GET, request, allowed);
    assert.ok(valid.ok && valid.data.session.id === session.id);
    const baseline = [[session.id]];
    assert.deepEqual(readDetail.mock.calls, baseline, '须先确认授权副窗到达实际详情服务');

    const invalidInputs = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['裸字符串', session.id],
      ['缺少标识', {}], ['空标识值', { sessionId: null }], ['数字标识', { sessionId: 9 }],
      ['空字符串', { sessionId: '' }], ['纯空白标识', { sessionId: '  ' }],
      ['129 字标识', { sessionId: 'a'.repeat(129) }], ['额外字段', { ...request, unexpected: true }],
    ] as const;
    for (const [description, input] of invalidInputs) {
      const rejected = await h.invoke(IPC_CHANNELS.SESSION_GET, input, allowed);
      assert.ok(!rejected.ok, `详情须拒绝${description}`);
      assert.equal(rejected.error.code, 'VALIDATION_ERROR', '详情须保留标识校验错误码');
      assert.match(rejected.error.message, /参数校验失败/);
      assert.deepEqual(readDetail.mock.calls, baseline, '标识校验拒绝后不得调用详情服务');
    }

    const outsider = { ...peer };
    const deniedWindow = await h.invoke(IPC_CHANNELS.SESSION_GET, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!deniedWindow.ok);
    assert.equal(deniedWindow.error.code, 'APPROVAL_DENIED', '详情须保留窗口拒绝码');
    assert.match(deniedWindow.error.message, /不属于受控窗口集合/);
    assert.deepEqual(readDetail.mock.calls, baseline, '窗口拒绝后不得调用详情服务');

    const deniedFrame = await h.invoke(IPC_CHANNELS.SESSION_GET, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!deniedFrame.ok);
    assert.equal(deniedFrame.error.code, 'APPROVAL_DENIED');
    assert.match(deniedFrame.error.message, /禁止非主 frame/, '详情须保留子帧拒绝消息');
    assert.deepEqual(readDetail.mock.calls, baseline, '子帧拒绝后不得调用详情服务');
  } finally {
    readDetail.mockRestore();
    h.cleanup();
  }
});


test('SESSION_SAVE_DRAFT：三种请求分别持久化并保留完整回执', async () => {
  const h = createIpcTestHarness();
  const observer = observeStoredDrafts(h);
  const { layout, service } = h.runtime;
  try {
    const main = service.createSession({ title: '草稿主会话', workspaceRoot: layout.defaultWorkspaceDir });
    const side = seedBtwBranch(service, { parentSessionId: main.id, title: '草稿侧会话' });
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const mainRef: AttachmentInput = { id: 'main-image', path: path.join(layout.defaultWorkspaceDir, '主会话.png'), kind: 'image', name: '主会话图片' };
    const sideRef: AttachmentInput = { path: path.join(layout.defaultWorkspaceDir, '侧会话.pdf'), kind: 'pdf', sha256: 'a'.repeat(64) };
    const attachments: AttachmentInput[] = Array.from({ length: 8 }, (_, index) => ({
      path: path.join(layout.defaultWorkspaceDir, `补充-${index}.txt`), kind: 'text',
    }));
    const verifySave = async (input: SaveDraftInput, text: string, refs: AttachmentInput[], action: string) => {
      const sessionId = input.sessionId.trim();
      const result = await h.invoke<SessionDraft>(IPC_CHANNELS.SESSION_SAVE_DRAFT, input, allowed);
      const stored = observer.read(sessionId);
      assert.deepEqual(result, { ok: true, data: { sessionId, text, updatedAt: stored.updatedAt } }, `${action}须保留完整草稿回执`);
      assert.ok(typeof stored.updatedAt === 'string' && Number.isFinite(Date.parse(stored.updatedAt)));
      assert.deepEqual(stored, { text, updatedAt: stored.updatedAt, attachments: refs }, `${action}须持久保存预期正文和附件`);
      return stored;
    };

    await verifySave({ sessionId: main.id, text: '主会话初稿', attachments: [mainRef] }, '主会话初稿', [mainRef], '主会话组合保存');
    const sideText = '侧'.repeat(200_000);
    const sideBefore = await verifySave({
      sessionId: ` ${side.id} `, text: sideText, attachments: [{ ...sideRef, path: ` ${sideRef.path} ` }],
    }, sideText, [sideRef], '侧会话组合保存');

    const mainText = '  保留首尾空白\r\n以及换行  ';
    const mainStored = await verifySave({ sessionId: main.id, text: mainText }, mainText, [mainRef], '纯文本保存');
    assert.deepEqual(observer.read(side.id), sideBefore, '修改主会话草稿不得写到侧会话');

    await verifySave({ sessionId: side.id, attachments }, sideText, attachments, '仅附件保存');
    await verifySave({ sessionId: side.id, attachments: [] }, sideText, [], '清空附件');
    assert.deepEqual(observer.read(main.id), mainStored, '修改侧会话附件不得写到主会话');

    await verifySave({ sessionId: main.id, text: '', attachments: [] }, '', [], '清空草稿');
    const detail = await h.invoke<SessionDetail>(IPC_CHANNELS.SESSION_GET, { sessionId: side.id }, allowed);
    assert.ok(detail.ok && detail.data.session.parentSessionId === main.id);
    assert.equal(detail.data.session.draftText, sideText);
    assert.deepEqual(detail.data.draftAttachments, []);
  } finally {
    observer.close();
    h.cleanup();
  }
});

test('SESSION_SAVE_DRAFT：参数或鉴权拒绝不提交任何写入', async () => {
  const h = createIpcTestHarness();
  const observer = observeStoredDrafts(h);
  const { layout, service } = h.runtime;
  let saveDraft: ReturnType<typeof vi.spyOn>;
  try {
    const main = service.createSession({ title: '草稿拒绝边界', workspaceRoot: layout.defaultWorkspaceDir });
    const side = seedBtwBranch(service, { parentSessionId: main.id, title: '未修改的侧会话' });
    // 夹具准备完成后才开始观测：后续基线只应包含授权副窗真正发出的请求。
    saveDraft = vi.spyOn(service, 'saveDraft');
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const oldRef: AttachmentInput = { kind: 'text', path: path.join(layout.defaultWorkspaceDir, '原附件.txt') };
    const newRef: AttachmentInput = { kind: 'video', path: path.join(layout.defaultWorkspaceDir, '其他片段.mp4') };
    const initialVersion = observer.version();
    const accepted = { sessionId: main.id, text: '授权正文', attachments: [oldRef] };
    const reply = await h.invoke<SessionDraft>(IPC_CHANNELS.SESSION_SAVE_DRAFT, accepted, allowed);
    const baseline = observer.read(main.id);
    const sideBaseline = observer.read(side.id);
    assert.deepEqual(reply, { ok: true, data: { sessionId: main.id, text: '授权正文', updatedAt: baseline.updatedAt } });
    assert.deepEqual(baseline.attachments, [oldRef]);
    const committedVersion = observer.version();
    assert.notEqual(committedVersion, initialVersion, '须先证明只读连接能观测到授权请求的真实提交');
    assert.deepEqual(saveDraft.mock.calls, [[accepted]], '须先确认授权副窗确实到达草稿服务');

    const request = { sessionId: main.id, text: '不允许写入的正文', attachments: [newRef] };
    const assertUntouched = () => {
      assert.deepEqual(saveDraft.mock.calls, [[accepted]], '拒绝后不得新增草稿服务调用');
      assert.deepEqual(observer.read(main.id), baseline, '拒绝后主会话的正文、附件与时间戳须保持原值');
      assert.deepEqual(observer.read(side.id), sideBaseline, '拒绝后侧会话的草稿须保持原值');
      assert.equal(observer.version(), committedVersion, '拒绝后数据库不得产生已提交的写入');
    };
    const invalidInputs = [
      ['空请求', null], ['缺少标识', { text: '正文' }], ['空白标识', { ...request, sessionId: ' ' }],
      ['缺少正文与附件', { sessionId: main.id }], ['错误正文类型', { ...request, text: 7 }],
      ['超长正文', { ...request, text: 'a'.repeat(200_001) }], ['超量附件', { ...request, attachments: Array(9).fill(newRef) }],
      ['错误附件类型', { ...request, attachments: [{ ...newRef, kind: 'unknown' }] }],
      ['非法哈希', { ...request, attachments: [{ ...newRef, sha256: 'short' }] }],
      ['附件额外字段', { ...request, attachments: [{ ...newRef, unexpected: true }] }],
      ['额外参数', { ...request, unexpected: true }],
    ] as const;
    for (const [description, input] of invalidInputs) {
      const denied = await h.invoke(IPC_CHANNELS.SESSION_SAVE_DRAFT, input, allowed);
      assert.ok(!denied.ok, `草稿须拒绝${description}`);
      assert.equal(denied.error.code, 'VALIDATION_ERROR', '草稿须保留参数拒绝码');
      assert.match(denied.error.message, /参数校验失败/);
      assertUntouched();
    }

    const outsider = { ...peer };
    const deniedWindow = await h.invoke(IPC_CHANNELS.SESSION_SAVE_DRAFT, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!deniedWindow.ok);
    assert.equal(deniedWindow.error.code, 'APPROVAL_DENIED', '草稿须保留窗口拒绝码');
    assert.match(deniedWindow.error.message, /不属于受控窗口集合/);
    assertUntouched();

    const deniedFrame = await h.invoke(IPC_CHANNELS.SESSION_SAVE_DRAFT, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!deniedFrame.ok);
    assert.equal(deniedFrame.error.code, 'APPROVAL_DENIED');
    assert.match(deniedFrame.error.message, /禁止非主 frame/, '草稿须保留子帧拒绝消息');
    assertUntouched();
  } finally {
    saveDraft.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_SAVE_DRAFT：组合写入失败时回滚附件，随后可重试', async () => {
  const h = createIpcTestHarness();
  const observer = observeStoredDrafts(h);
  const { layout, storage, service } = h.runtime;
  const setAppState = vi.spyOn(storage, 'setAppState');
  const saveText = vi.spyOn(storage, 'saveDraft');
  try {
    const session = service.createSession({ title: '草稿写入重试', workspaceRoot: layout.defaultWorkspaceDir });
    const original: AttachmentInput = { path: '原附件.txt', kind: 'text' };
    const replacement: AttachmentInput = { path: '新附件.png', kind: 'image' };
    const seeded = await h.invoke(IPC_CHANNELS.SESSION_SAVE_DRAFT, { sessionId: session.id, text: '原正文', attachments: [original] });
    assert.ok(seeded.ok);
    const baseline = observer.read(session.id);
    assert.deepEqual(baseline.attachments, [original]);
    const committedVersion = observer.version();
    const request = { sessionId: session.id, text: '新正文', attachments: [replacement] };
    setAppState.mockClear();
    saveText.mockImplementationOnce(() => { throw new Error('隔离草稿正文写入失败'); });
    const failed = await h.invoke(IPC_CHANNELS.SESSION_SAVE_DRAFT, request);
    assert.deepEqual(failed, {
      ok: false, error: { code: 'INTERNAL_ERROR', message: '隔离草稿正文写入失败', detail: null, recoverable: false },
    }, '组合保存须保留写入失败回执');
    assert.deepEqual(setAppState.mock.calls, [[`session_draft_attachments:${session.id}`, [replacement]]], '须先证明失败前确实尝试保存新附件');
    assert.deepEqual(observer.read(session.id), baseline, '正文失败后须回滚附件和正文');
    assert.deepEqual(service.getQueueSnapshot(session.id).draftAttachments, [original]);
    assert.equal(observer.version(), committedVersion);

    const retried = await h.invoke(IPC_CHANNELS.SESSION_SAVE_DRAFT, request);
    const persisted = observer.read(session.id);
    assert.deepEqual(retried, { ok: true, data: { sessionId: session.id, text: '新正文', updatedAt: persisted.updatedAt } }, '组合保存失败后须可重试');
    assert.deepEqual(persisted, { text: '新正文', updatedAt: persisted.updatedAt, attachments: [replacement] });
    assert.notEqual(observer.version(), committedVersion);
  } finally {
    saveText.mockRestore();
    setAppState.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_RENAME：主侧会话各自落库并在提交后通知列表', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const { layout, service, storage } = h.runtime;
  const db = new sqliteModule.DatabaseSync(path.join(layout.storageDir, 'jiushililu.db'), { readOnly: true });
  const rename = vi.spyOn(service, 'renameSession');
  try {
    const project = service.createProject({ name: '改名项目', rootPath: layout.defaultWorkspaceDir });
    const main = service.createSession({ title: '主会话原名', projectId: project.id, workspaceRoot: project.rootPath });
    const side = seedBtwBranch(service, { parentSessionId: main.id, title: '侧会话原名' });
    storage.saveDraft(main.id, '主会话草稿');
    storage.saveDraft(side.id, '侧会话草稿');
    const originalMain = storage.getSession(main.id);
    const originalSide = storage.getSession(side.id);
    assert.ok(originalMain?.kind === 'main' && originalMain.projectId === project.id);
    assert.ok(originalSide?.kind === 'side' && originalSide.parentSessionId === main.id && originalSide.projectId === project.id);

    const readSession = db.prepare('SELECT title, updated_at FROM sessions WHERE id = ?');
    const observedTitles: unknown[][] = [];
    listChanged.mockImplementation(() => {
      observedTitles.push([readSession.get(main.id)?.title, readSession.get(side.id)?.title]);
    });
    const mainTitle = '主';
    const sideTitle = '侧'.repeat(200);
    const renamedMain = await h.invoke<Session>(IPC_CHANNELS.SESSION_RENAME, { sessionId: ` ${main.id} `, title: `  ${mainTitle}\n` });
    const expectedMain = { ...originalMain, title: mainTitle };
    assert.deepEqual(renamedMain, { ok: true, data: expectedMain }, '主会话改名须保留其完整回执');
    assert.deepEqual(storage.getSession(main.id), expectedMain, '主会话改名只改变本会话的标题');
    assert.deepEqual(storage.getSession(side.id), originalSide, '主会话改名不得修改侧会话');
    assert.deepEqual(observedTitles, [[mainTitle, originalSide.title]], '主会话改名通知须读到已提交标题');

    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const renamedSide = await h.invoke<Session>(IPC_CHANNELS.SESSION_RENAME, { sessionId: ` ${side.id} `, title: ` ${sideTitle} ` }, allowed);
    const expectedSide = { ...originalSide, title: sideTitle };
    assert.deepEqual(renamedSide, { ok: true, data: expectedSide }, '侧会话须接受 200 字标题并返回完整回执');
    assert.deepEqual(storage.getSession(side.id), expectedSide, '侧会话改名只改变本会话的标题');
    assert.deepEqual(storage.getSession(main.id), expectedMain, '侧会话改名不得修改父会话');
    assert.deepEqual(observedTitles, [[mainTitle, originalSide.title], [mainTitle, sideTitle]], '侧会话改名通知须读到已提交标题');
    assert.deepEqual(rename.mock.calls, [[{ sessionId: main.id, title: mainTitle }], [{ sessionId: side.id, title: sideTitle }]], '须向重命名服务传递规范化标题与会话标识');
    assert.equal(readSession.get(main.id)?.updated_at, originalMain.updatedAt, '主会话改名须保留列表排序时间');
    assert.equal(readSession.get(side.id)?.updated_at, originalSide.updatedAt, '侧会话改名须保留列表排序时间');
  } finally {
    rename.mockRestore();
    db.close();
    h.cleanup();
  }
});

test('SESSION_RENAME：参数、鉴权和查无会话均不写入或通知', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const observer = observeStoredDrafts(h);
  const { layout, service, storage } = h.runtime;
  const rename = vi.spyOn(service, 'renameSession');
  try {
    const main = service.createSession({ title: '改名主会话', workspaceRoot: layout.defaultWorkspaceDir });
    const side = seedBtwBranch(service, { parentSessionId: main.id, title: '改名侧会话' });
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const accepted = { sessionId: side.id, title: '授权侧会话新名' };
    const beforeWrite = observer.version();
    const renamed = await h.invoke<Session>(IPC_CHANNELS.SESSION_RENAME, accepted, allowed);
    assert.ok(renamed.ok && renamed.data.title === accepted.title && renamed.data.id === side.id);
    const originalCalls = [[accepted]];
    assert.deepEqual(rename.mock.calls, originalCalls, '须先确认授权副窗到达真实改名服务');
    assert.equal(listChanged.mock.calls.length, 1, '须先确认改名成功通知列表');
    const committed = observer.version();
    assert.notEqual(committed, beforeWrite, '须先证明只读连接可观测到改名提交');
    const originalRecords = storage.listAllSessions();
    assert.ok(originalRecords.some(row => row.id === side.id && row.title === accepted.title));
    const assertUntouched = (expectedCalls = originalCalls) => {
      assert.deepEqual(rename.mock.calls, expectedCalls, '拒绝后的重命名服务调用须与预期一致');
      assert.deepEqual(storage.listAllSessions(), originalRecords, '拒绝后会话记录须保持原值');
      assert.equal(observer.version(), committed, '拒绝后不得出现任何 SQLite 提交');
      assert.equal(listChanged.mock.calls.length, 1, '拒绝后不得新增列表通知');
    };

    const request = { sessionId: side.id, title: '不得写入的新名' };
    const invalid = [
      ['空请求', null], ['数组请求', []], ['缺少标识', { title: request.title }],
      ['空白标识', { ...request, sessionId: ' ' }], ['超长标识', { ...request, sessionId: 'x'.repeat(129) }],
      ['缺少标题', { sessionId: side.id }], ['数字标题', { ...request, title: 7 }],
      ['空标题', { ...request, title: '' }], ['空白标题', { ...request, title: ' \n ' }],
      ['201 字标题', { ...request, title: 'x'.repeat(201) }], ['额外参数', { ...request, extra: true }],
    ] as const;
    for (const [description, payload] of invalid) {
      const rejected = await h.invoke(IPC_CHANNELS.SESSION_RENAME, payload, allowed);
      assert.ok(!rejected.ok, `重命名须拒绝${description}`);
      assert.equal(rejected.error.code, 'VALIDATION_ERROR', '重命名须保留参数拒绝码');
      assertUntouched();
      assert.match(rejected.error.message, /参数校验失败/);
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(IPC_CHANNELS.SESSION_RENAME, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '重命名须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    assertUntouched();
    const wrongFrame = await h.invoke(IPC_CHANNELS.SESSION_RENAME, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '重命名须保留子帧拒绝消息');
    assertUntouched();

    const missing = { sessionId: 'm'.repeat(128), title: request.title };
    assert.equal(storage.getSession(missing.sessionId), null);
    const notFound = await h.invoke(IPC_CHANNELS.SESSION_RENAME, missing, allowed);
    assert.ok(!notFound.ok);
    assert.equal(notFound.error.code, 'NOT_FOUND', '重命名须保留查无会话的业务拒绝码');
    assertUntouched([...originalCalls, [missing]]);
  } finally {
    rename.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_SET_ARCHIVED：主侧会话各自归档和取消归档，提交后通知列表', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const { layout, service, storage, hookEngine } = h.runtime;
  const db = new sqliteModule.DatabaseSync(path.join(layout.storageDir, 'jiushililu.db'), { readOnly: true });
  const setArchived = vi.spyOn(service, 'setSessionArchived');
  const triggerHook = vi.spyOn(hookEngine, 'trigger');
  try {
    const project = service.createProject({ name: '归档验收项目', rootPath: layout.defaultWorkspaceDir });
    const main = service.createSession({ title: '归档主会话', projectId: project.id, workspaceRoot: project.rootPath });
    const side = seedBtwBranch(service, { parentSessionId: main.id, title: '归档侧会话' });
    storage.saveDraft(main.id, '主会话独立草稿');
    storage.saveDraft(side.id, '侧会话独立草稿');
    const originalMain = storage.getSession(main.id);
    const originalSide = storage.getSession(side.id);
    assert.ok(originalMain?.kind === 'main' && originalMain.projectId === project.id);
    assert.ok(originalSide?.kind === 'side' && originalSide.parentSessionId === main.id && originalSide.projectId === project.id);
    assert.equal(originalMain.archivedAt, null);
    assert.equal(originalSide.archivedAt, null);

    const read = db.prepare('SELECT archived_at FROM sessions WHERE id = ?');
    const readArchivedAt = (sessionId: string) => {
      const row = read.get(sessionId);
      assert.ok(row, '只读连接须找到该会话');
      const value = row.archived_at;
      assert.ok(value === null || typeof value === 'string');
      return value;
    };
    const readPair = () => [readArchivedAt(main.id), readArchivedAt(side.id)];
    const notifications: Array<ReturnType<typeof readPair>> = [];
    listChanged.mockImplementation(() => { notifications.push(readPair()); });
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const apply = async (session: Session, archived: boolean, label: string, sender: IpcInvokeEventLike) => {
      const beforeNotices = notifications.length;
      const result = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_ARCHIVED, { sessionId: ` ${session.id} `, archived }, sender);
      const archivedAt = readArchivedAt(session.id);
      if (archived) {
        assert.ok(typeof archivedAt === 'string' && Number.isFinite(Date.parse(archivedAt)), `${label}须持久化归档时间`);
      } else {
        assert.equal(archivedAt, null, `${label}须清除归档时间`);
      }
      const expected = { ...session, archivedAt };
      assert.deepEqual(result, { ok: true, data: expected }, `${label}须保留完整回执`);
      assert.deepEqual(notifications.slice(beforeNotices), [readPair()], `${label}须提交后发出一次列表通知`);
      return expected;
    };
    const verifyLists = async (currentMain: Session, currentSide: Session) => {
      const projectInput = { projectId: project.id };
      assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST, projectInput),
        { ok: true, data: currentMain.archivedAt === null ? [currentMain] : [] }, '主列表须只读到未归档主会话');
      assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_ARCHIVED, projectInput),
        { ok: true, data: currentMain.archivedAt === null ? [] : [currentMain] }, '归档列表须只读到已归档主会话');
      assert.deepEqual(await h.invoke(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: main.id }),
        { ok: true, data: [currentSide] }, '侧会话始终按原父会话读回各自的归档状态');
    };

    await verifyLists(originalMain, originalSide);
    const archivedMain = await apply(originalMain, true, '归档主会话', h.mainEvent);
    await verifyLists(archivedMain, originalSide);
    const archivedSide = await apply(originalSide, true, '归档侧会话', allowed);
    await verifyLists(archivedMain, archivedSide);
    const restoredMain = await apply(archivedMain, false, '取消归档主会话', allowed);
    await verifyLists(restoredMain, archivedSide);
    const restoredSide = await apply(archivedSide, false, '取消归档侧会话', h.mainEvent);
    await verifyLists(restoredMain, restoredSide);
    assert.deepEqual(restoredMain, originalMain);
    assert.deepEqual(restoredSide, originalSide);
    assert.deepEqual(setArchived.mock.calls, [
      [{ sessionId: main.id, archived: true }], [{ sessionId: side.id, archived: true }],
      [{ sessionId: main.id, archived: false }], [{ sessionId: side.id, archived: false }],
    ], '须传递规范标识和原布尔值');
    assert.equal(listChanged.mock.calls.length, 4, '四次状态切换须各发出一次列表通知');
    assert.deepEqual(triggerHook.mock.calls, [
      [{ event: 'SessionEnd', sessionId: main.id, workspaceRoot: main.workspaceRoot, payload: { reason: 'archived' } }],
      [{ event: 'SessionEnd', sessionId: side.id, workspaceRoot: side.workspaceRoot, payload: { reason: 'archived' } }],
    ], '只有成功归档触发对应会话的结束钩子');
  } finally {
    triggerHook.mockRestore();
    setArchived.mockRestore();
    db.close();
    h.cleanup();
  }
});

test('SESSION_SET_ARCHIVED：拒绝不提交写入或通知，授权后可取消归档', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const observer = observeStoredDrafts(h);
  const { layout, service, storage, hookEngine } = h.runtime;
  const setArchived = vi.spyOn(service, 'setSessionArchived');
  const triggerHook = vi.spyOn(hookEngine, 'trigger');
  try {
    const main = service.createSession({ title: '拒绝边界主会话', workspaceRoot: layout.defaultWorkspaceDir });
    const side = seedBtwBranch(service, { parentSessionId: main.id, title: '拒绝边界侧会话' });
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const accepted = { sessionId: side.id, archived: true };
    const beforeWrite = observer.version();
    const archived = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_ARCHIVED, accepted, allowed);
    assert.ok(archived.ok && archived.data.id === side.id && archived.data.archivedAt !== null);
    const calls = [[accepted]];
    assert.deepEqual(setArchived.mock.calls, calls, '须先确认授权副窗到达真实归档服务');
    assert.equal(listChanged.mock.calls.length, 1, '须先确认合法归档发出通知');
    assert.equal(triggerHook.mock.calls.length, 1, '须先确认合法归档触发结束钩子');
    const committed = observer.version();
    assert.notEqual(committed, beforeWrite, '须先证明只读连接可观测到真实归档提交');
    const originalRecords = storage.listAllSessions();
    assert.deepEqual(originalRecords.find(row => row.id === side.id), archived.data);
    const assertUntouched = (expectedCalls = calls) => {
      assert.deepEqual(setArchived.mock.calls, expectedCalls, '拒绝后的归档服务调用须与预期一致');
      assert.deepEqual(storage.listAllSessions(), originalRecords, '拒绝后主侧会话记录须保持原值');
      assert.equal(observer.version(), committed, '拒绝后不得新增 SQLite 提交');
      assert.equal(listChanged.mock.calls.length, 1, '拒绝后不得新增会话列表通知');
      assert.equal(triggerHook.mock.calls.length, 1, '拒绝后不得新增会话结束钩子');
    };

    const request = { sessionId: side.id, archived: false };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['缺少标识', { archived: false }],
      ['空白标识', { ...request, sessionId: ' ' }], ['超长标识', { ...request, sessionId: 'x'.repeat(129) }],
      ['缺少归档状态', { sessionId: side.id }], ['空归档状态', { ...request, archived: null }],
      ['字符串归档状态', { ...request, archived: 'false' }], ['数字归档状态', { ...request, archived: 1 }],
      ['额外参数', { ...request, unexpected: true }],
    ] as const;
    for (const [description, payload] of invalid) {
      const rejected = await h.invoke(IPC_CHANNELS.SESSION_SET_ARCHIVED, payload, allowed);
      assert.ok(!rejected.ok, `归档须拒绝${description}`);
      assert.equal(rejected.error.code, 'VALIDATION_ERROR', '归档须保留参数拒绝码');
      assert.match(rejected.error.message, /参数校验失败/);
      assertUntouched();
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(IPC_CHANNELS.SESSION_SET_ARCHIVED, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '归档须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    assertUntouched();
    const wrongFrame = await h.invoke(IPC_CHANNELS.SESSION_SET_ARCHIVED, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '归档须保留子帧拒绝消息');
    assertUntouched();

    const missing = { sessionId: 'm'.repeat(128), archived: true };
    assert.equal(storage.getSession(missing.sessionId), null);
    const notFound = await h.invoke(IPC_CHANNELS.SESSION_SET_ARCHIVED, missing, allowed);
    assert.ok(!notFound.ok);
    assert.equal(notFound.error.code, 'NOT_FOUND', '归档须保留查无会话的业务拒绝码');
    const withMissing = [...calls, [missing]];
    assertUntouched(withMissing);

    const restored = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_ARCHIVED, request, allowed);
    assert.deepEqual(restored, { ok: true, data: side }, '拒绝后授权请求须能正常取消归档');
    assert.deepEqual(setArchived.mock.calls, [...withMissing, [request]]);
    assert.notEqual(observer.version(), committed);
    assert.equal(listChanged.mock.calls.length, 2);
    assert.equal(triggerHook.mock.calls.length, 1);
  } finally {
    triggerHook.mockRestore();
    setArchived.mockRestore();
    observer.close();
    h.cleanup();
  }
});

function seedSessionDrafts(service: SessionService, observer: ReturnType<typeof observeStoredDrafts>, mainId: string, sideId: string) {
  const inputs = [
    { sessionId: mainId, text: '主会话原草稿', attachments: [{ path: '主会话草稿附件.txt', kind: 'text' }] },
    { sessionId: sideId, text: '侧会话原草稿', attachments: [{ path: '侧会话草稿附件.txt', kind: 'text' }] },
  ] satisfies SaveDraftInput[];
  for (const input of inputs) service.saveDraft(input);
  const read = () => inputs.map(({ sessionId }) => observer.read(sessionId));
  const before = read();
  assert.deepEqual(before.map(({ text, attachments }) => ({ text, attachments })),
    inputs.map(({ text, attachments }) => ({ text, attachments })), '主侧草稿须先确实落库并可独立读回');
  assert.ok(before.every(draft => typeof draft.updatedAt === 'string' && Number.isFinite(Date.parse(draft.updatedAt))));
  return (label: string) => assert.deepEqual(read(), before, label);
}

test('SESSION_SET_PINNED：主侧会话独立置顶与取消置顶，主列表按原规则排序', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service, storage } = h.runtime;
  const db = new sqliteModule.DatabaseSync(path.join(layout.storageDir, 'jiushililu.db'), { readOnly: true });
  const observer = observeStoredDrafts(h);
  const setPinned = vi.spyOn(service, 'setSessionPinned');
  try {
    const project = service.createProject({ name: '置顶排序项目', rootPath: layout.defaultWorkspaceDir });
    const createMain = (title: string) => service.createSession({ title, projectId: project.id, workspaceRoot: project.rootPath });
    const older = createMain('先前的主会话');
    const side = seedBtwBranch(service, { title: '独立侧会话', parentSessionId: older.id });
    const verifyDrafts = seedSessionDrafts(service, observer, older.id, side.id);
    clock.advanceMs(1000);
    const newer = createMain('较新的主会话');
    clock.advanceMs(1000);
    const latest = createMain('最新活动主会话');
    const originalMain = storage.getSession(older.id);
    const originalSide = storage.getSession(side.id);
    assert.ok(originalMain?.kind === 'main' && originalMain.projectId === project.id);
    assert.ok(originalSide?.kind === 'side' && originalSide.parentSessionId === older.id && originalSide.projectId === project.id);
    assert.ok(originalMain.updatedAt < newer.updatedAt && newer.updatedAt < latest.updatedAt, '最近活动时间须严格区分');

    const readPin = db.prepare('SELECT pinned_at FROM sessions WHERE id = ?');
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const applyPin = async (session: Session, pinned: boolean, label: string, sender = h.mainEvent) => {
      clock.advanceMs(1000);
      const pinnedAt = pinned ? clock.nowIso() : null;
      const result = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_PINNED, { sessionId: ` ${session.id} `, pinned }, sender);
      assert.equal(readPin.get(session.id)?.pinned_at, pinnedAt, `${label}须持久化预期置顶时间`);
      const expected = { ...session, pinnedAt };
      assert.deepEqual(result, { ok: true, data: expected }, `${label}须保留完整会话回执`);
      verifyDrafts(`${label}须保留主侧草稿正文、附件和保存时间`);
      return expected;
    };
    const verifyMainList = async (expected: Session[], message: string) => {
      const actual = await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST, { projectId: project.id });
      assert.deepEqual(actual, { ok: true, data: expected }, message);
    };
    const verifySideList = async (expected: Session) => {
      const actual = await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: older.id });
      assert.deepEqual(actual, { ok: true, data: [expected] }, '侧会话须由原父会话列表返回独立置顶状态');
    };

    await verifyMainList([latest, newer, originalMain], '未置顶主会话须按最近活动排序');
    const pinnedNewer = await applyPin(newer, true, '置顶较新主会话');
    await verifyMainList([pinnedNewer, latest, originalMain], '置顶主会话须排在更活跃的未置顶会话之前');
    const pinnedOlder = await applyPin(originalMain, true, '置顶较早主会话', allowed);
    await verifyMainList([pinnedOlder, pinnedNewer, latest], '两条置顶主会话须按置顶时间倒序');
    await verifySideList(originalSide);
    const pinnedSide = await applyPin(originalSide, true, '置顶侧会话', allowed);
    await verifySideList(pinnedSide);
    assert.deepEqual(await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: newer.id }), { ok: true, data: [] });
    await verifyMainList([pinnedOlder, pinnedNewer, latest], '侧会话置顶不得冲入主列表或改变父会话');

    const unpinnedOlder = await applyPin(pinnedOlder, false, '取消置顶较早主会话', allowed);
    await verifyMainList([pinnedNewer, latest, originalMain], '取消置顶后须回到原活动时间对应的位置');
    await verifySideList(pinnedSide);
    const unpinnedSide = await applyPin(pinnedSide, false, '取消置顶侧会话', allowed);
    await verifySideList(originalSide);
    await verifyMainList([pinnedNewer, latest, originalMain], '侧会话取消置顶须保留主列表原顺序和内容');
    const unpinnedNewer = await applyPin(pinnedNewer, false, '取消置顶较新主会话');
    await verifyMainList([latest, newer, originalMain], '全部取消置顶后须恢复活动时间顺序');
    assert.deepEqual([unpinnedOlder, unpinnedSide, unpinnedNewer], [originalMain, originalSide, newer]);
    assert.deepEqual(setPinned.mock.calls, [
      [{ sessionId: newer.id, pinned: true }], [{ sessionId: older.id, pinned: true }], [{ sessionId: side.id, pinned: true }],
      [{ sessionId: older.id, pinned: false }], [{ sessionId: side.id, pinned: false }], [{ sessionId: newer.id, pinned: false }],
    ], '须向置顶服务转发规范会话标识与严格布尔值');
  } finally {
    setPinned.mockRestore();
    observer.close();
    db.close();
    h.cleanup();
  }
});

test('SESSION_SET_PINNED：参数或鉴权拒绝不写入，授权后可取消置顶', async () => {
  const h = createIpcTestHarness();
  const { layout, service, storage } = h.runtime;
  const observer = observeStoredDrafts(h);
  const setPinned = vi.spyOn(service, 'setSessionPinned');
  try {
    const main = service.createSession({ title: '置顶边界主会话', workspaceRoot: layout.defaultWorkspaceDir });
    const side = seedBtwBranch(service, { title: '置顶边界侧会话', parentSessionId: main.id });
    const verifyDrafts = seedSessionDrafts(service, observer, main.id, side.id);
    const originalSide = storage.getSession(side.id);
    assert.ok(originalSide && originalSide.pinnedAt === null);
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const approved = { sessionId: side.id, pinned: true };
    const beforeWrite = observer.version();
    const pinned = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_PINNED, approved, allowed);
    assert.ok(pinned.ok && pinned.data.id === side.id && pinned.data.pinnedAt !== null);
    const calls = [[approved]];
    assert.deepEqual(setPinned.mock.calls, calls, '须先确认授权副窗到达真实置顶服务');
    const committed = observer.version();
    assert.notEqual(committed, beforeWrite, '须先证明独立连接可观测到置顶提交');
    verifyDrafts('授权置顶须保留主侧草稿正文、附件和保存时间');
    const records = storage.listAllSessions();
    assert.deepEqual(records.find(row => row.id === side.id), pinned.data);
    const assertUntouched = (expectedCalls = calls) => {
      assert.deepEqual(setPinned.mock.calls, expectedCalls, '拒绝后的置顶服务调用须与预期一致');
      assert.deepEqual(storage.listAllSessions(), records, '拒绝后主侧会话记录须保持原值');
      assert.equal(observer.version(), committed, '拒绝后不得新增 SQLite 提交');
      verifyDrafts('拒绝后须保留主侧草稿正文、附件和保存时间');
    };

    const request = { sessionId: side.id, pinned: false };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['缺少标识', { pinned: false }],
      ['空白标识', { ...request, sessionId: ' ' }], ['超长标识', { ...request, sessionId: 'x'.repeat(129) }],
      ['缺少置顶状态', { sessionId: side.id }], ['空置顶状态', { ...request, pinned: null }],
      ['字符串置顶状态', { ...request, pinned: 'false' }], ['数字置顶状态', { ...request, pinned: 0 }],
      ['额外参数', { ...request, unexpected: true }],
    ] as const;
    for (const [description, payload] of invalid) {
      const rejected = await h.invoke(IPC_CHANNELS.SESSION_SET_PINNED, payload, allowed);
      assert.ok(!rejected.ok, `置顶须拒绝${description}`);
      assert.equal(rejected.error.code, 'VALIDATION_ERROR', '置顶须保留参数拒绝码');
      assert.match(rejected.error.message, /参数校验失败/);
      assertUntouched();
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(IPC_CHANNELS.SESSION_SET_PINNED, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '置顶须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    assertUntouched();
    const wrongFrame = await h.invoke(IPC_CHANNELS.SESSION_SET_PINNED, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '置顶须保留子帧拒绝消息');
    assertUntouched();

    const missing = { sessionId: 'm'.repeat(128), pinned: true };
    assert.equal(storage.getSession(missing.sessionId), null);
    const notFound = await h.invoke(IPC_CHANNELS.SESSION_SET_PINNED, missing, allowed);
    assert.ok(!notFound.ok);
    assert.equal(notFound.error.code, 'NOT_FOUND', '置顶须保留查无会话的业务拒绝码');
    const withMissing = [...calls, [missing]];
    assertUntouched(withMissing);

    const unpinned = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_PINNED, request, allowed);
    assert.deepEqual(unpinned, { ok: true, data: originalSide }, '拒绝后授权请求须能正常取消置顶');
    assert.deepEqual(setPinned.mock.calls, [...withMissing, [request]]);
    assert.notEqual(observer.version(), committed);
    verifyDrafts('授权重试须保留主侧草稿正文、附件和保存时间');
  } finally {
    setPinned.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_SET_STARRED：主侧会话独立星标与取消星标，保留原列表排序', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service, storage } = h.runtime;
  const db = new sqliteModule.DatabaseSync(path.join(layout.storageDir, 'jiushililu.db'), { readOnly: true });
  const observer = observeStoredDrafts(h);
  const setStarred = vi.spyOn(service, 'setSessionStarred');
  try {
    const project = service.createProject({ name: '星标排序项目', rootPath: layout.defaultWorkspaceDir });
    const createMain = (title: string) => service.createSession({ title, projectId: project.id, workspaceRoot: project.rootPath });
    const first = createMain('较早活动的置顶会话');
    clock.advanceMs(1000);
    const parent = createMain('较早活动的普通会话');
    const side = seedBtwBranch(service, { title: '独立侧会话', parentSessionId: parent.id });
    const verifyDrafts = seedSessionDrafts(service, observer, parent.id, side.id);
    clock.advanceMs(1000);
    const second = createMain('较新活动的置顶会话');
    clock.advanceMs(1000);
    const latest = createMain('活动最新的普通会话');
    clock.advanceMs(1000);
    const pinnedEarlier = service.setSessionPinned({ sessionId: second.id, pinned: true });
    clock.advanceMs(1000);
    const pinnedLater = service.setSessionPinned({ sessionId: first.id, pinned: true });
    const originalParent = storage.getSession(parent.id);
    const originalSide = storage.getSession(side.id);
    assert.ok(originalParent?.kind === 'main' && originalParent.projectId === project.id);
    assert.ok(originalSide?.kind === 'side' && originalSide.parentSessionId === parent.id && originalSide.projectId === project.id);
    assert.ok(pinnedLater.pinnedAt && pinnedEarlier.pinnedAt && pinnedLater.pinnedAt > pinnedEarlier.pinnedAt);
    assert.ok(pinnedLater.updatedAt < pinnedEarlier.updatedAt && originalParent.updatedAt < latest.updatedAt);
    const originalOrder = [pinnedLater, pinnedEarlier, latest, originalParent];
    assert.ok([...originalOrder, originalSide].every(session => session.starredAt === null));

    const read = db.prepare('SELECT starred_at, pinned_at, updated_at FROM sessions WHERE id = ?');
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const applyStar = async (session: Session, starred: boolean, label: string, sender = h.mainEvent) => {
      clock.advanceMs(1000);
      const starredAt = starred ? clock.nowIso() : null;
      const result = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_STARRED, { sessionId: ` ${session.id} `, starred }, sender);
      const row = read.get(session.id);
      assert.equal(row?.starred_at, starredAt, `${label}须持久化预期星标状态`);
      assert.deepEqual([row?.pinned_at, row?.updated_at], [session.pinnedAt, session.updatedAt], `${label}须保留原置顶时间及活动时间`);
      const expected = { ...session, starredAt };
      assert.deepEqual(result, { ok: true, data: expected }, `${label}须保留完整会话回执`);
      verifyDrafts(`${label}须保留主侧草稿正文、附件和保存时间`);
      return expected;
    };
    const verifyMainList = async (expected: Session[], message: string) => {
      const actual = await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST, { projectId: project.id });
      assert.deepEqual(actual, { ok: true, data: expected }, message);
    };
    const verifySideList = async (expected: Session) => {
      const actual = await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: parent.id });
      assert.deepEqual(actual, { ok: true, data: [expected] }, '侧会话须由原父会话列表返回独立星标状态');
    };

    await verifyMainList(originalOrder, '初始主列表须先按置顶时间再按活动时间排序');
    await verifySideList(originalSide);
    const starredPinned = await applyStar(pinnedEarlier, true, '星标已置顶主会话');
    await verifyMainList([pinnedLater, starredPinned, latest, originalParent], '星标已置顶会话须保持原置顶顺序');
    const starredParent = await applyStar(originalParent, true, '星标普通主会话', allowed);
    await verifyMainList([pinnedLater, starredPinned, latest, starredParent], '星标普通会话须保持原活动顺序');
    await verifySideList(originalSide);
    const starredSide = await applyStar(originalSide, true, '星标侧会话', allowed);
    await verifySideList(starredSide);
    assert.deepEqual(await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: first.id }), { ok: true, data: [] });
    await verifyMainList([pinnedLater, starredPinned, latest, starredParent], '侧会话星标须保留父会话与原主列表');

    const unstarredPinned = await applyStar(starredPinned, false, '取消已置顶主会话星标');
    await verifyMainList([pinnedLater, unstarredPinned, latest, starredParent], '取消置顶会话的星标须保持置顶顺序');
    const unstarredParent = await applyStar(starredParent, false, '取消普通主会话星标', allowed);
    await verifyMainList(originalOrder, '取消普通会话的星标须保持活动顺序');
    await verifySideList(starredSide);
    const unstarredSide = await applyStar(starredSide, false, '取消侧会话星标', allowed);
    await verifySideList(originalSide);
    await verifyMainList(originalOrder, '取消侧会话星标须保留原主列表');
    assert.deepEqual([unstarredPinned, unstarredParent, unstarredSide], [pinnedEarlier, originalParent, originalSide]);
    assert.deepEqual(setStarred.mock.calls, [
      [{ sessionId: second.id, starred: true }], [{ sessionId: parent.id, starred: true }], [{ sessionId: side.id, starred: true }],
      [{ sessionId: second.id, starred: false }], [{ sessionId: parent.id, starred: false }], [{ sessionId: side.id, starred: false }],
    ], '须向星标服务转发规范会话标识和原布尔值');
  } finally {
    setStarred.mockRestore();
    observer.close();
    db.close();
    h.cleanup();
  }
});

test('SESSION_SET_STARRED：参数或鉴权拒绝不写入，授权后可取消星标', async () => {
  const h = createIpcTestHarness();
  const { layout, service, storage } = h.runtime;
  const observer = observeStoredDrafts(h);
  const setStarred = vi.spyOn(service, 'setSessionStarred');
  try {
    const main = service.createSession({ title: '星标边界主会话', workspaceRoot: layout.defaultWorkspaceDir });
    const side = seedBtwBranch(service, { title: '星标边界侧会话', parentSessionId: main.id });
    const verifyDrafts = seedSessionDrafts(service, observer, main.id, side.id);
    const originalSide = storage.getSession(side.id);
    assert.ok(originalSide && originalSide.starredAt === null);
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const approved = { sessionId: side.id, starred: true };
    const beforeWrite = observer.version();
    const starred = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_STARRED, approved, allowed);
    assert.ok(starred.ok && starred.data.id === side.id && starred.data.starredAt !== null);
    const calls = [[approved]];
    assert.deepEqual(setStarred.mock.calls, calls, '须先确认授权副窗到达真实星标服务');
    const committed = observer.version();
    assert.notEqual(committed, beforeWrite, '须先证明独立连接可观测到星标提交');
    verifyDrafts('授权星标须保留主侧草稿正文、附件和保存时间');
    const records = storage.listAllSessions();
    assert.deepEqual(records.find(row => row.id === side.id), starred.data);
    const assertUntouched = (expectedCalls = calls) => {
      assert.deepEqual(setStarred.mock.calls, expectedCalls, '拒绝后的星标服务调用须与预期一致');
      assert.deepEqual(storage.listAllSessions(), records, '拒绝后主侧会话记录须保持原值');
      assert.equal(observer.version(), committed, '拒绝后不得新增 SQLite 提交');
      verifyDrafts('拒绝后须保留主侧草稿正文、附件和保存时间');
    };

    const request = { sessionId: side.id, starred: false };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['缺少标识', { starred: false }],
      ['空白标识', { ...request, sessionId: ' ' }], ['超长标识', { ...request, sessionId: 'x'.repeat(129) }],
      ['缺少星标状态', { sessionId: side.id }], ['空星标状态', { ...request, starred: null }],
      ['字符串星标状态', { ...request, starred: 'false' }], ['数字星标状态', { ...request, starred: 0 }],
      ['额外参数', { ...request, unexpected: true }],
    ] as const;
    for (const [description, payload] of invalid) {
      const rejected = await h.invoke(IPC_CHANNELS.SESSION_SET_STARRED, payload, allowed);
      assert.ok(!rejected.ok, `星标须拒绝${description}`);
      assert.equal(rejected.error.code, 'VALIDATION_ERROR', '星标须保留参数拒绝码');
      assert.match(rejected.error.message, /参数校验失败/);
      assertUntouched();
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(IPC_CHANNELS.SESSION_SET_STARRED, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '星标须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    assertUntouched();
    const wrongFrame = await h.invoke(IPC_CHANNELS.SESSION_SET_STARRED, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '星标须保留子帧拒绝消息');
    assertUntouched();

    const missing = { sessionId: 'm'.repeat(128), starred: true };
    assert.equal(storage.getSession(missing.sessionId), null);
    const notFound = await h.invoke(IPC_CHANNELS.SESSION_SET_STARRED, missing, allowed);
    assert.ok(!notFound.ok);
    assert.equal(notFound.error.code, 'NOT_FOUND', '星标须保留查无会话的业务拒绝码');
    const withMissing = [...calls, [missing]];
    assertUntouched(withMissing);

    const unstarred = await h.invoke<Session>(IPC_CHANNELS.SESSION_SET_STARRED, request, allowed);
    assert.deepEqual(unstarred, { ok: true, data: originalSide }, '拒绝后授权请求须能正常取消星标');
    assert.deepEqual(setStarred.mock.calls, [...withMissing, [request]]);
    assert.notEqual(observer.version(), committed);
    verifyDrafts('授权重试须保留主侧草稿正文、附件和保存时间');
  } finally {
    setStarred.mockRestore();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_MOVE_TO_SECTION：主侧会话各自移入、换组和移出，保留完整回执', async () => {
  const clock = new MutableClock();
  const h = createIpcTestHarness({ clock });
  const { layout, service, storage } = h.runtime;
  const observer = observeStoredDrafts(h);
  const db = new sqliteModule.DatabaseSync(path.join(layout.storageDir, 'jiushililu.db'), { readOnly: true });
  const move = vi.spyOn(service, 'moveSessionToSection');
  try {
    const project = service.createProject({ name: '分组验收项目', rootPath: layout.defaultWorkspaceDir });
    const main = service.createSession({ title: '分组主会话', projectId: project.id, workspaceRoot: project.rootPath });
    const side = seedBtwBranch(service, { title: '分组侧会话', parentSessionId: main.id });
    const verifyDrafts = seedSessionDrafts(service, observer, main.id, side.id);
    clock.advanceMs(1000);
    const other = service.createSession({ title: '同项目另一主会话', projectId: project.id, workspaceRoot: project.rootPath });
    const projectSection = service.createSessionSection({ name: '项目分组', projectId: project.id });
    const globalSection = service.createSessionSection({ name: '全局分组' });
    const originalMain = storage.getSession(main.id);
    const originalSide = storage.getSession(side.id);
    assert.ok(originalMain?.kind === 'main' && originalMain.parentSessionId === null && originalMain.projectId === project.id);
    assert.ok(originalSide?.kind === 'side' && originalSide.parentSessionId === main.id && originalSide.projectId === project.id);
    assert.equal(originalMain.sectionId, null);
    assert.equal(originalSide.sectionId, null);
    assert.ok(other.updatedAt > originalMain.updatedAt);

    const readGroups = db.prepare('SELECT * FROM session_sections ORDER BY id');
    const groups = readGroups.all();
    assert.equal(groups.length, 2);
    assert.equal(groups.find(row => row.id === projectSection.id)?.project_id, project.id);
    assert.equal(groups.find(row => row.id === globalSection.id)?.project_id, null);
    const readSession = db.prepare('SELECT section_id, project_id, parent_session_id, kind, updated_at FROM sessions WHERE id = ?');
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const applyMove = async (session: Session, sectionId: string | null, label: string, sender = h.mainEvent) => {
      clock.advanceMs(1000);
      const result = await h.invoke<Session>(IPC_CHANNELS.SESSION_MOVE_TO_SECTION, {
        sessionId: ` ${session.id} `, sectionId: sectionId === null ? null : ` ${sectionId} `,
      }, sender);
      const row = readSession.get(session.id);
      assert.ok(row);
      assert.equal(row.section_id, sectionId, `${label}须持久化目标分组`);
      assert.deepEqual([row.project_id, row.parent_session_id, row.kind, row.updated_at],
        [session.projectId, session.parentSessionId, session.kind, session.updatedAt], `${label}须保留会话归属和活动时间`);
      const expected = { ...session, sectionId };
      assert.deepEqual(result, { ok: true, data: expected }, `${label}须返回完整原回执`);
      verifyDrafts(`${label}须保留主侧草稿正文、附件和保存时间`);
      return expected;
    };
    const verifyLists = async (currentMain: Session, currentSide: Session) => {
      assert.deepEqual(await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST, { projectId: project.id }),
        { ok: true, data: [other, currentMain] }, '主列表须保留原项目、顺序和主会话分组');
      assert.deepEqual(await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: main.id }),
        { ok: true, data: [currentSide] }, '原父会话须读回侧会话的独立分组');
    };

    await verifyLists(originalMain, originalSide);
    const groupedMain = await applyMove(originalMain, projectSection.id, '主会话移入项目分组');
    await verifyLists(groupedMain, originalSide);
    const groupedSide = await applyMove(originalSide, globalSection.id, '侧会话移入全局分组', allowed);
    await verifyLists(groupedMain, groupedSide);
    assert.deepEqual(await h.invoke<Session[]>(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId: other.id }), { ok: true, data: [] });
    const movedMain = await applyMove(groupedMain, globalSection.id, '主会话换组');
    await verifyLists(movedMain, groupedSide);
    const ungroupedMain = await applyMove(movedMain, null, '主会话移出分组');
    await verifyLists(ungroupedMain, groupedSide);
    const ungroupedSide = await applyMove(groupedSide, null, '侧会话移出分组', allowed);
    await verifyLists(ungroupedMain, ungroupedSide);
    assert.deepEqual([ungroupedMain, ungroupedSide], [originalMain, originalSide]);
    assert.deepEqual(readGroups.all(), groups, '移动会话须保留两个分组的原记录');
    assert.deepEqual(move.mock.calls, [
      [{ sessionId: main.id, sectionId: projectSection.id }], [{ sessionId: side.id, sectionId: globalSection.id }],
      [{ sessionId: main.id, sectionId: globalSection.id }], [{ sessionId: main.id, sectionId: null }],
      [{ sessionId: side.id, sectionId: null }],
    ], '须向分组服务转发规范标识和显式空值');
  } finally {
    move.mockRestore();
    db.close();
    observer.close();
    h.cleanup();
  }
});

test('SESSION_MOVE_TO_SECTION：查无会话或分组、参数及鉴权拒绝均无新增写入', async () => {
  const h = createIpcTestHarness();
  const { layout, service, storage } = h.runtime;
  const observer = observeStoredDrafts(h);
  const move = vi.spyOn(service, 'moveSessionToSection');
  try {
    const main = service.createSession({ title: '分组边界主会话', workspaceRoot: layout.defaultWorkspaceDir });
    const side = seedBtwBranch(service, { title: '分组边界侧会话', parentSessionId: main.id });
    const section = service.createSessionSection({ name: '存在的分组' });
    const verifyDrafts = seedSessionDrafts(service, observer, main.id, side.id);
    const originalSide = storage.getSession(side.id);
    assert.ok(originalSide && originalSide.sectionId === null);
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const approved = { sessionId: side.id, sectionId: section.id };
    const beforeWrite = observer.version();
    const grouped = { ...originalSide, sectionId: section.id };
    assert.deepEqual(await h.invoke<Session>(IPC_CHANNELS.SESSION_MOVE_TO_SECTION, approved, allowed), { ok: true, data: grouped });
    const calls = [[approved]];
    assert.deepEqual(move.mock.calls, calls, '须先确认授权副窗到达真实分组服务');
    const committed = observer.version();
    assert.notEqual(committed, beforeWrite, '须先证明独立连接可观测到分组提交');
    const records = storage.listAllSessions();
    assert.deepEqual(records.find(record => record.id === side.id), grouped);
    verifyDrafts('授权移入分组须保留主侧草稿');
    const assertUntouched = (expectedCalls = calls) => {
      assert.deepEqual(move.mock.calls, expectedCalls, '拒绝后的分组服务调用须与预期一致');
      assert.deepEqual(storage.listAllSessions(), records, '拒绝后主侧会话记录须保持原值');
      assert.equal(observer.version(), committed, '拒绝后不得新增 SQLite 提交');
      verifyDrafts('拒绝后须保留主侧草稿正文、附件和保存时间');
    };

    const request = { sessionId: side.id, sectionId: null };
    const invalid = [
      ['缺少请求', undefined], ['空请求', null], ['数组请求', []], ['缺少会话标识', { sectionId: null }],
      ['空会话标识', { ...request, sessionId: null }], ['空白会话标识', { ...request, sessionId: ' ' }],
      ['超长会话标识', { ...request, sessionId: 'x'.repeat(129) }], ['缺少分组字段', { sessionId: side.id }],
      ['数字分组标识', { ...request, sectionId: 0 }], ['空串分组标识', { ...request, sectionId: '' }],
      ['空白分组标识', { ...request, sectionId: ' ' }], ['超长分组标识', { ...request, sectionId: 'x'.repeat(129) }],
      ['额外参数', { ...request, unexpected: true }],
    ] as const;
    for (const [label, payload] of invalid) {
      const rejected = await h.invoke(IPC_CHANNELS.SESSION_MOVE_TO_SECTION, payload, allowed);
      assert.ok(!rejected.ok, `移入分组须拒绝${label}`);
      assert.equal(rejected.error.code, 'VALIDATION_ERROR', '移入分组须保留参数拒绝码');
      assert.match(rejected.error.message, /参数校验失败/);
      assertUntouched();
    }

    const outsider = { ...peer };
    const wrongWindow = await h.invoke(IPC_CHANNELS.SESSION_MOVE_TO_SECTION, request, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!wrongWindow.ok);
    assert.equal(wrongWindow.error.code, 'APPROVAL_DENIED', '移入分组须保留窗口拒绝码');
    assert.match(wrongWindow.error.message, /不属于受控窗口集合/);
    assertUntouched();
    const wrongFrame = await h.invoke(IPC_CHANNELS.SESSION_MOVE_TO_SECTION, request, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!wrongFrame.ok);
    assert.equal(wrongFrame.error.code, 'APPROVAL_DENIED');
    assert.match(wrongFrame.error.message, /禁止非主 frame/, '移入分组须保留子帧拒绝消息');
    assertUntouched();

    const missingGroup = { sessionId: side.id, sectionId: 'g'.repeat(128) };
    assert.ok(storage.listSessionSections().every(row => row.id !== missingGroup.sectionId));
    const groupDenied = await h.invoke(IPC_CHANNELS.SESSION_MOVE_TO_SECTION, missingGroup, allowed);
    assert.deepEqual(groupDenied, {
      ok: false, error: { code: 'NOT_FOUND', message: `未找到 SessionSection：${missingGroup.sectionId}`, recoverable: false, detail: null },
    }, '目标分组不存在须返回原分组错误回执');
    const afterMissingGroup = [...calls, [missingGroup]];
    assertUntouched(afterMissingGroup);

    const missingSession = { sessionId: 'm'.repeat(128), sectionId: section.id };
    assert.equal(storage.getSession(missingSession.sessionId), null);
    const sessionDenied = await h.invoke(IPC_CHANNELS.SESSION_MOVE_TO_SECTION, missingSession, allowed);
    assert.deepEqual(sessionDenied, {
      ok: false, error: { code: 'NOT_FOUND', message: `未找到 Session：${missingSession.sessionId}`, recoverable: false, detail: null },
    }, '会话不存在须返回原会话错误回执');
    const afterMissing = [...afterMissingGroup, [missingSession]];
    assertUntouched(afterMissing);

    assert.deepEqual(await h.invoke<Session>(IPC_CHANNELS.SESSION_MOVE_TO_SECTION, request, allowed),
      { ok: true, data: originalSide }, '授权重试须能移出原分组');
    assert.deepEqual(move.mock.calls, [...afterMissing, [request]]);
    assert.notEqual(observer.version(), committed);
    assert.deepEqual(storage.getSession(side.id), originalSide);
    verifyDrafts('授权重试须保留主侧草稿正文、附件和保存时间');
  } finally {
    move.mockRestore();
    observer.close();
    h.cleanup();
  }
});


test('D3 createSessionInputSchema：只接受 chat/plan/goal', () => {
  for (const mode of ['chat', 'plan', 'goal'] as const) {
    assert.equal(
      createSessionInputSchema.safeParse({ workspaceRoot: 'C:\\ws', workMode: mode }).success,
      true,
    );
  }
  assert.equal(
    createSessionInputSchema.safeParse({ workspaceRoot: 'C:\\ws', workMode: 'invalid' }).success,
    false,
  );
});



test('CREATE_SESSION 拒 member：成员会话只能由团队内核直建（verifier P2-b）', async () => {
  const h = createIpcTestHarness();
  try {
    // ① schema 层就拒（不给「先建出来再说」的机会）
    const refused = await h.invoke(IPC_CHANNELS.SESSION_CREATE, {
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
      kind: 'member',
      parentSessionId: 'sess_any',
    });
    assert.equal(refused.ok, false);
    if (refused.ok) throw new Error('expected failure');
    assert.equal(refused.error.code, 'VALIDATION_ERROR');

    // ② 库里的 member 会话数没变（拒绝发生在建库之前，不留半成品）
    assert.equal(
      h.runtime.storage.listAllSessions().filter((s) => s.kind === 'member').length,
      0,
    );

    // ③ 主会话和正式的 /btw 创建仍可用，通用入口不能创建空白侧会话。
    const coordinator = await createCoordinatorSession(h);
    const before = h.runtime.storage.listAllSessions();
    const legacy = await h.invoke(IPC_CHANNELS.SESSION_CREATE, {
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir, kind: 'side', parentSessionId: coordinator.id,
    });
    assert.ok(!legacy.ok);
    assert.match(legacy.error.message, /btw/);
    assert.deepEqual(h.runtime.storage.listAllSessions(), before);
    const side = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE_SIDE, { parentSessionId: coordinator.id, question: '支线验证' });
    assert.ok(side.ok);
    assert.equal(side.data.kind, 'side');
  } finally {
    h.cleanup();
  }
});
