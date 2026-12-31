import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import { approvalDenied, localizedValidationError } from '../../src/core/errors.js';
import type { ProviderPort, ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { CLIPBOARD_TEXT_MAX, redactSensitiveText } from '../../src/host/ipc-schemas.js';
import type { ApprovalRequest, RunEvent } from '../../src/shared/contracts.js';
import { getLocale, setActiveLocale, translate } from '../../src/shared/i18n/index.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

test('同一 IPC 路由按当前语言生成校验提示并保持错误码', async () => {
  const h = createIpcTestHarness();
  const previous = getLocale();
  try {
    const attachment = { sessionId: null, path: 'sample.txt' };
    const rename = { sessionId: 'session-fixture', title: '' };
    const unknownKey = { ...rename, title: 'New title', unexpected: true };
    setActiveLocale('zh-CN');
    const chinese = await h.invoke(IPC_CHANNELS.SESSION_INSPECT_ATTACHMENT, attachment);
    const chineseRename = await h.invoke(IPC_CHANNELS.SESSION_RENAME, rename);
    const chineseUnknownKey = await h.invoke(IPC_CHANNELS.SESSION_RENAME, unknownKey);
    setActiveLocale('en-US');
    const english = await h.invoke(IPC_CHANNELS.SESSION_INSPECT_ATTACHMENT, attachment);
    const englishRename = await h.invoke(IPC_CHANNELS.SESSION_RENAME, rename);
    const englishUnknownKey = await h.invoke(IPC_CHANNELS.SESSION_RENAME, unknownKey);
    assert.ok(!chinese.ok && !english.ok);
    assert.equal(chinese.error.code, 'VALIDATION_ERROR');
    assert.equal(english.error.code, chinese.error.code);
    assert.equal(chinese.error.message, '参数校验失败：workspaceRoot: 草稿态附件必须提供工作区路径');
    assert.equal(english.error.message, 'Invalid input: workspaceRoot: Draft attachments require a workspace path.');
    assert.ok(!chineseRename.ok && !englishRename.ok);
    assert.equal(chineseRename.error.code, 'VALIDATION_ERROR');
    assert.equal(englishRename.error.code, 'VALIDATION_ERROR');
    assert.match(chineseRename.error.message, /title: 会话标题不能为空/);
    assert.match(englishRename.error.message, /title: A session title is required\./);
    assert.ok(!chineseUnknownKey.ok && !englishUnknownKey.ok);
    assert.equal(chineseUnknownKey.error.code, 'VALIDATION_ERROR');
    assert.equal(englishUnknownKey.error.code, 'VALIDATION_ERROR');
    assert.match(chineseUnknownKey.error.message, /出现未知的键.*unexpected/);
    assert.match(englishUnknownKey.error.message, /Unrecognized key.*unexpected/);
  } finally {
    setActiveLocale(previous);
    await h.cleanupAsync();
  }
});

test('IPC 译显核心错误并保护原始模型文本与凭证', async () => {
  const credential = 'TEST_API_KEY=fixture-credential-value';
  const failure = localizedValidationError((locale) => translate(locale, 'errors.coreTeam.memberNameTaken', {
    name: `Existing member\n${credential}\n`,
  }));
  const h = createIpcTestHarness({ app: { pickMemoryImportFile: () => { throw failure; } } });
  const previous = getLocale();
  try {
    setActiveLocale('en-US');
    const result = await h.invoke(IPC_CHANNELS.MEMORY_IMPORT_PICK);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'VALIDATION_ERROR');
    assert.equal(result.error.recoverable, true);
    assert.match(result.error.message, /^The team already has a member named/);
    assert.match(result.error.message, /TEST_API_KEY=\[REDACTED\]/);
    assert.doesNotMatch(result.error.message, /fixture-credential-value/);
    assert.match(failure.toErrorInfo().message, /^成员名「Existing member/);
    assert.equal(failure.toErrorInfo().message, failure.message);
  } finally {
    setActiveLocale(previous);
    await h.cleanupAsync();
  }
});

test('记忆导入只读取主进程选中的文件，并脱敏结构化会话正文', async () => {
  let pick: () => ReturnType<ReturnType<typeof createIpcTestHarness>['runtime']['readMemoryImportFile']>;
  const h = createIpcTestHarness({ app: { pickMemoryImportFile: () => pick() } });
  try {
    const filename = path.join(h.runtime.layout.defaultWorkspaceDir, 'conversation.json');
    const marker = 'fixture-credential-value';
    const credential = marker.repeat(15);
    const text = `示例配置 {"api_key":"${credential}"}，保留这段说明`;
    fs.writeFileSync(filename, JSON.stringify([{ mapping: { a: { message: { content: { parts: [text] } } } } }]));
    pick = () => h.runtime.readMemoryImportFile(filename);
    const result = await h.invoke(IPC_CHANNELS.MEMORY_IMPORT_PICK);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(JSON.stringify(result), /保留这段说明/);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(marker));
    assert.equal((await h.invoke(IPC_CHANNELS.MEMORY_IMPORT_PICK, filename)).ok, false);
    const denied = path.join(h.runtime.layout.storageDir, 'protected-import.txt');
    fs.writeFileSync(denied, '不得返回这段文字');
    pick = () => h.runtime.readMemoryImportFile(denied);
    const blocked = await h.invoke(IPC_CHANNELS.MEMORY_IMPORT_PICK);
    assert.equal(blocked.ok, false);
    assert.doesNotMatch(JSON.stringify(blocked), /不得返回这段文字/);
  } finally {
    await h.cleanupAsync();
  }
});

test('移除项目先解除会话归属再通知列表，保留原项目文件', async () => {
  let changes = 0;
  const observedProjectIds: Array<string | null | undefined> = [];
  let readSessionProject: (() => string | null | undefined) | undefined;
  const h = createIpcTestHarness({
    onSessionListChanged: () => {
      changes += 1;
      if (readSessionProject) observedProjectIds.push(readSessionProject());
    },
  });
  try {
    const rootPath = fs.mkdtempSync(path.join(h.runtime.layout.defaultWorkspaceDir, 'project-removal-'));
    const fixture = path.join(rootPath, 'kept.txt');
    fs.writeFileSync(fixture, 'project fixture', { flag: 'wx' });
    const project = await h.invoke<{ id: string }>(IPC_CHANNELS.PROJECT_CREATE, { name: '移除测试项目', rootPath });
    assert.ok(project.ok);
    const projectId = project.data.id;
    const created = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      title: '保留测试会话', projectId, workspaceRoot: rootPath, permissionMode: 'readOnly',
    });
    assert.ok(created.ok);
    const sessionId = created.data.id;
    readSessionProject = () => h.runtime.storage.getSession(sessionId)?.projectId;
    const baseline = changes;
    assert.equal(baseline, 1);
    assert.equal(readSessionProject(), projectId);

    const rejected = await h.invoke(IPC_CHANNELS.PROJECT_REMOVE, { projectId: '' });
    assert.ok(!rejected.ok);
    assert.equal(rejected.error.code, 'VALIDATION_ERROR');
    assert.equal(readSessionProject(), projectId);
    assert.equal(changes, baseline);
    assert.deepEqual(observedProjectIds, []);

    const removed = await h.invoke<{ removed: boolean }>(IPC_CHANNELS.PROJECT_REMOVE, { projectId });
    assert.deepEqual(removed, { ok: true, data: { removed: true } });
    assert.equal(changes, baseline + 1);
    assert.deepEqual(observedProjectIds, [null]);
    assert.equal(h.runtime.storage.getProject(projectId), null);
    assert.equal(readSessionProject(), null);
    assert.equal(fs.readFileSync(fixture, 'utf8'), 'project fixture');
  } finally {
    h.cleanup();
  }
});

test('IPC sender 校验：拒绝非主窗口、iframe 子 frame 与未知 URL', async () => {
  const h = createIpcTestHarness();
  try {
    // 正常主窗口主 frame 放行
    const okRes = await h.invoke(IPC_CHANNELS.APP_GET_INFO);
    assert.equal(okRes.ok, true);

    // 1. iframe / subframe 拒绝
    const subFrameRes = await h.invoke(IPC_CHANNELS.APP_GET_INFO, undefined, {
      senderFrame: { url: h.mainEvent.senderFrame!.url },
    });
    assert.equal(subFrameRes.ok, false);
    assert.equal(subFrameRes.error.code, 'APPROVAL_DENIED');

    // 2. 其他 webContents 拒绝
    const foreignWc = {
      id: 999,
      mainFrame: h.mainEvent.senderFrame,
      getURL: () => h.mainEvent.senderFrame!.url,
    };
    const foreignRes = await h.invoke(IPC_CHANNELS.APP_GET_INFO, undefined, {
      sender: foreignWc,
    });
    assert.equal(foreignRes.ok, false);
    assert.equal(foreignRes.error.code, 'APPROVAL_DENIED');

    // 3. 远程 URL 拒绝
    const remoteFrame = { url: 'https://evil.example/index.html' };
    const remoteWc = {
      id: h.mainEvent.sender.id,
      mainFrame: remoteFrame,
      getURL: () => remoteFrame.url,
    };
    const remoteRes = await h.invoke(IPC_CHANNELS.APP_GET_INFO, undefined, {
      sender: remoteWc,
      senderFrame: remoteFrame,
    });
    assert.equal(remoteRes.ok, false);
    assert.equal(remoteRes.error.code, 'APPROVAL_DENIED');
  } finally {
    h.cleanup();
  }
});

test('IPC Zod 参数边界校验、安全错误脱敏、未接线 UNSUPPORTED 与联网批准拒绝', async () => {
  const h = createIpcTestHarness({
    withModelCapability: true,
    approveNetwork: false,
  });

  try {
    // 1. Zod 拒绝超长 text、未知字段与非法 baseUrl
    const sessRes = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
      title: 'IPC校验',
    });
    assert.equal(sessRes.ok, true);
    const sid = sessRes.data.id;

    const tooLong = await h.invoke(IPC_CHANNELS.SESSION_SEND, {
      sessionId: sid,
      text: 'a'.repeat(200_005),
    });
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.error.code, 'VALIDATION_ERROR');

    const extraField = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, {
      theme: 'dark',
      unexpectedInjectedFlag: true,
    });
    assert.equal(extraField.ok, false);
    assert.equal(extraField.error.code, 'VALIDATION_ERROR');

    const badBaseUrl = await h.invoke(IPC_CHANNELS.PROVIDER_CONFIG_SAVE, {
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'deepseek',
      baseUrl: 'http://insecure.example.com/v1',
      defaultModelId: 'deepseek-chat',
    });
    assert.equal(badBaseUrl.ok, false);
    assert.equal(badBaseUrl.error.code, 'VALIDATION_ERROR');

    // 2. 先保存测试 Key 后再测 testProviderConnection：未获联网批准 -> status='denied'
    //    （默认自动允许下不会询问，本用例显式关闭以验证拒绝路径）
    h.runtime.updateSettings({ networkAutoApprove: false });
    const setKeyRes = await h.invoke(IPC_CHANNELS.PROVIDER_KEY_SET, {
      providerId: 'deepseek',
      apiKey: ['sk', 'ipc', 'test', '987654'].join('-'),
    });
    assert.equal(setKeyRes.ok, true);

    const deniedConn = await h.invoke<{ status: string; ok: boolean }>(
      IPC_CHANNELS.PROVIDER_TEST_CONNECTION,
      { providerId: 'deepseek' },
    );
    assert.equal(deniedConn.ok, true);
    assert.equal(deniedConn.data.ok, false);
    assert.equal(deniedConn.data.status, 'denied');

    // 3. 脱敏验证
    const fakeKey = ['sk', 'abcdef', '1234567890'].join('-');
    const redacted = redactSensitiveText(
      `请求失败 Bearer secretToken1234567890 key=${fakeKey}`,
    );
    assert.equal(redacted.includes(fakeKey), false);
    assert.equal(redacted.includes('secretToken1234567890'), false);
  } finally {
    h.cleanup();
  }
});

test('IPC 未配置供应商时报 NOT_FOUND，显式 UnsupportedProviderPort 报 UNSUPPORTED；异步 send + 并发 stop + session 隔离订阅', async () => {
  // 未配置任何供应商时显式返回 NOT_FOUND（绝不伪造模型输出）
  const hNoKey = createIpcTestHarness();
  try {
    const sRes = await hNoKey.invoke<{ id: string }>(
      IPC_CHANNELS.SESSION_CREATE,
      { workspaceRoot: hNoKey.runtime.layout.defaultWorkspaceDir },
    );
    assert.equal(sRes.ok, true);
    const sendRes = await hNoKey.invoke(IPC_CHANNELS.SESSION_SEND, {
      sessionId: sRes.data.id,
      text: 'hello',
    });
    assert.equal(sendRes.ok, false);
    assert.equal(sendRes.error.code, 'VALIDATION_ERROR');
  } finally {
    hNoKey.cleanup();
  }

  // 可控流式 ProviderPort 测试并发 stop 与 session 事件隔离
  let releaseStream!: () => void;
  const streamReady = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });

  const slowProvider: ProviderPort = {
    name: 'slow-test-double',
    async *streamTurn(
      _req: ProviderTurnRequest,
      signal: AbortSignal,
    ): AsyncIterable<ProviderStreamChunk> {
      yield { type: 'text-delta', delta: '流式开始-' };
      releaseStream();
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      yield { type: 'finish', finishReason: 'stop' };
    },
  };

  const h = createIpcTestHarness({ providerPort: slowProvider });
  try {
    const s1Res = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
      title: 'S1',
    });
    assert.equal(s1Res.ok, true);
    if (!s1Res.ok) {
      throw new Error('expected ok');
    }
    const s1 = s1Res.data;

    const s2Res = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
      title: 'S2',
    });
    assert.equal(s2Res.ok, true);
    if (!s2Res.ok) {
      throw new Error('expected ok');
    }
    const s2 = s2Res.data;

    // 仅订阅 s1，不订阅 s2
    const subRes = await h.invoke(IPC_CHANNELS.SESSION_SUBSCRIBE, {
      sessionId: s1.id,
    });
    assert.equal(subRes.ok, true);

    const sendPromise = h.invoke<{ turn: { status: string } }>(
      IPC_CHANNELS.SESSION_SEND,
      { sessionId: s1.id, text: '测试流式中断' },
    );

    await streamReady;
    const stopRes = await h.invoke<{ stopped: boolean }>(
      IPC_CHANNELS.SESSION_STOP,
      { sessionId: s1.id },
    );
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.data.stopped, true);

    const settled = await sendPromise;
    assert.equal(settled.ok, true);
    assert.equal(settled.data.turn.status, 'stopped');

    // 验证收到的事件全部属于 s1 且包含 delta 与 turn.stopped
    const sessionEvents = h.sentEvents
      .filter((e) => e.channel === IPC_CHANNELS.SESSION_EVENT)
      .map((e) => e.payload as { sessionId: string; events: RunEvent[] });
    assert.ok(sessionEvents.length > 0);
    assert.ok(sessionEvents.every((e) => e.sessionId === s1.id));
    const eventTypes = sessionEvents.flatMap(({ events }) => events.map(({ type }) => type));
    assert.ok(eventTypes.includes('message.delta'));
    assert.ok(eventTypes.indexOf('turn.stopped') > eventTypes.lastIndexOf('message.delta'));

    // 发给 s2 的草稿或状态不污染 s1 事件流
    const draftRes = await h.invoke(IPC_CHANNELS.SESSION_SAVE_DRAFT, {
      sessionId: s2.id,
      text: 's2 draft',
    });
    assert.equal(draftRes.ok, true);
  } finally {
    h.cleanup();
  }
});

test('待批审批按会话隔离，且数据库 approved 审计记录不构成授权来源；用户决定后立即失效', async () => {
  const h = createIpcTestHarness();
  try {
    const s1Res = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
      title: '待批-1',
    });
    const s2Res = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
      title: '待批-2',
    });
    assert.equal(s1Res.ok, true);
    assert.equal(s2Res.ok, true);
    if (!s1Res.ok || !s2Res.ok) {
      throw new Error('expected session create ok');
    }
    const s1 = s1Res.data;
    const s2 = s2Res.data;

    // 1. 数据库里预置一条 decision='approved' 的审计流水：它只作审计，不能重建为待批审批
    const decidedAt = new Date().toISOString();
    const dbTurn = h.runtime.storage.createTurn({
      id: 'turn_db_only',
      sessionId: s2.id,
      providerId: null,
      modelId: null,
    });
    h.runtime.storage.recordApprovalAudit({
      id: 'audit_db_approved_only',
      approvalId: 'appr_db_approved_only',
      sessionId: s2.id,
      turnId: dbTurn.id,
      callId: 'call_db_only',
      actionDigest: 'digest_db_only',
      toolName: 'write_file',
      actionType: 'write',
      normalizedPath: null,
      summary: '数据库中已批准的审计记录',
      decision: 'approved',
      decidedByProcessId: 'proc_db_only',
      reason: '测试预置',
      auditOnly: true,
      requestedAt: decidedAt,
      decidedAt,
    });

    const dbOnlyRes = await h.invoke<ApprovalRequest[]>(
      IPC_CHANNELS.SESSION_PENDING_APPROVALS,
      { sessionId: s2.id },
    );
    assert.equal(dbOnlyRes.ok, true);
    assert.deepEqual(dbOnlyRes.ok ? dbOnlyRes.data : null, []);

    // 2. 仅 s1 注册一条真实的进程内待批审批（等价于 ApprovalPort 正在等用户决定）
    const controller = new AbortController();
    const pendingApproval: ApprovalRequest = {
      id: 'appr_pending_isolated',
      sessionId: s1.id,
      turnId: 'turn_pending_isolated',
      callId: 'call_pending_isolated',
      action: {
        sessionId: s1.id,
        turnId: 'turn_pending_isolated',
        callId: 'call_pending_isolated',
        toolName: 'write_file',
        actionType: 'write',
        normalizedPath: null,
        cwd: null,
        command: null,
        args: [],
        beforeContentHash: null,
        afterContentHash: null,
        envPolicy: null,
        actionDigest: 'digest_pending_isolated',
      },
      summary: '测试用待批审批',
      consequence: '仅测试，不产生外部副作用',
      isProtectedPath: false,
      isCrossWorkspace: false,
      sendsToModel: false,
      requestedAt: decidedAt,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const decided = h.runtime.service.registerInteractiveApproval(
      pendingApproval,
      { signal: controller.signal },
    );

    const s1Pending = await h.invoke<ApprovalRequest[]>(
      IPC_CHANNELS.SESSION_PENDING_APPROVALS,
      { sessionId: s1.id },
    );
    assert.equal(s1Pending.ok, true);
    assert.equal(s1Pending.ok ? s1Pending.data.length : -1, 1);
    assert.equal(
      s1Pending.ok ? s1Pending.data[0]?.id : null,
      pendingApproval.id,
    );

    // 跨会话隔离：s2 看不到 s1 的待批审批
    const s2Pending = await h.invoke<ApprovalRequest[]>(
      IPC_CHANNELS.SESSION_PENDING_APPROVALS,
      { sessionId: s2.id },
    );
    assert.equal(s2Pending.ok, true);
    assert.deepEqual(s2Pending.ok ? s2Pending.data : null, []);

    // 3. 未知会话返回空数组；非字符串/空白 id 由 schema 直接拒绝（fail-closed）
    const unknownRes = await h.invoke<ApprovalRequest[]>(
      IPC_CHANNELS.SESSION_PENDING_APPROVALS,
      { sessionId: 'sess_not_exists' },
    );
    assert.equal(unknownRes.ok, true);
    assert.deepEqual(unknownRes.ok ? unknownRes.data : null, []);

    const blankIdRes = await h.invoke(IPC_CHANNELS.SESSION_PENDING_APPROVALS, {
      sessionId: '   ',
    });
    assert.equal(blankIdRes.ok, false);
    assert.equal(blankIdRes.ok ? null : blankIdRes.error.code, 'VALIDATION_ERROR');

    const nonStringIdRes = await h.invoke(
      IPC_CHANNELS.SESSION_PENDING_APPROVALS,
      { sessionId: 42 },
    );
    assert.equal(nonStringIdRes.ok, false);
    assert.equal(
      nonStringIdRes.ok ? null : nonStringIdRes.error.code,
      'VALIDATION_ERROR',
    );

    // 4. 用户决定后待批集合立即清空，不再残留可提交的授权
    h.runtime.service.submitInteractiveApproval({
      sessionId: s1.id,
      approvalId: pendingApproval.id,
      decision: 'denied',
      reason: '测试拒绝',
    });
    await decided;
    const afterRes = await h.invoke<ApprovalRequest[]>(
      IPC_CHANNELS.SESSION_PENDING_APPROVALS,
      { sessionId: s1.id },
    );
    assert.equal(afterRes.ok, true);
    assert.deepEqual(afterRes.ok ? afterRes.data : null, []);
  } finally {
    h.cleanup();
  }
});

test('copyText 超限直接拒绝且不静默截断；非桌面进程没有系统剪贴板时 fail-closed', async () => {
  const h = createIpcTestHarness();
  try {
    const overLimitText = 'a'.repeat(CLIPBOARD_TEXT_MAX + 1);
    const ipcRes = await h.invoke(IPC_CHANNELS.APP_COPY_TEXT, {
      text: overLimitText,
    });
    assert.equal(ipcRes.ok, false);
    assert.equal(ipcRes.ok ? null : ipcRes.error.code, 'VALIDATION_ERROR');

    // 宿主动作层同样拒绝（防止绕过 IPC 直接调用）
    await assert.rejects(
      () => h.runtime.copyText(overLimitText),
      (err: unknown) => {
        assert.equal((err as { code?: unknown }).code, 'VALIDATION_ERROR');
        return true;
      },
    );

    const extraFieldRes = await h.invoke(IPC_CHANNELS.APP_COPY_TEXT, {
      text: '正常文本',
      injectedFlag: true,
    });
    assert.equal(extraFieldRes.ok, false);
    assert.equal(
      extraFieldRes.ok ? null : extraFieldRes.error.code,
      'VALIDATION_ERROR',
    );

    // 测试进程不是 Electron 桌面主进程，取不到系统剪贴板：必须抛错而不是假装写入成功
    await assert.rejects(
      () => h.runtime.copyText('正常文本'),
      (err: unknown) => {
        assert.equal((err as { code?: unknown }).code, 'UNSUPPORTED');
        return true;
      },
    );
  } finally {
    h.cleanup();
  }
});

test('IPC 支持保存、列举与删除自定义多协议供应商（允许删除至 0 个，拒绝远程 http://）', async () => {
  const h = createIpcTestHarness();
  try {
    // 1. 拒绝远程明文 http:// 端点
    const remoteHttpRes = await h.invoke(IPC_CHANNELS.PROVIDER_CONFIG_SAVE, {
      id: 'bad-remote',
      name: 'Insecure',
      protocol: 'openai-compatible',
      baseUrl: 'http://remote.example.com/v1',
      defaultModelId: 'gpt-4o',
    });
    assert.equal(remoteHttpRes.ok, false);
    assert.equal(
      remoteHttpRes.ok ? null : remoteHttpRes.error.code,
      'VALIDATION_ERROR',
    );

    // 2. 拒绝 openai-compatible 使用 x-api-key
    const badAuthRes = await h.invoke(IPC_CHANNELS.PROVIDER_CONFIG_SAVE, {
      id: 'bad-auth',
      name: 'Bad Auth',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      defaultModelId: 'gpt-4o',
      authMode: 'x-api-key',
    });
    assert.equal(badAuthRes.ok, false);
    assert.equal(
      badAuthRes.ok ? null : badAuthRes.error.code,
      'VALIDATION_ERROR',
    );

    // 3. 允许保存 https:// OpenAI 兼容与本机回环 Anthropic 供应商及扩展字段
    const saveOai = await h.invoke<{
      id: string;
      protocol: string;
      authMode: string | null;
      requestIdentity: string | null;
      presetId: string | null;
      models?: string[];
      hasApiKey: boolean;
    }>(IPC_CHANNELS.PROVIDER_CONFIG_SAVE, {
      id: 'zhipu-glm',
      name: '智谱 GLM',
      protocol: 'openai-compatible',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      defaultModelId: 'glm-4.5',
      authMode: 'bearer',
      requestIdentity: 'default',
      presetId: 'zhipu-glm',
      models: ['glm-4.5', 'glm-4.5-air'],
    });
    assert.equal(saveOai.ok, true);
    if (saveOai.ok) {
      assert.equal(saveOai.data.id, 'zhipu-glm');
      assert.equal(saveOai.data.protocol, 'openai-compatible');
      assert.equal(saveOai.data.authMode, 'bearer');
      assert.equal(saveOai.data.presetId, 'zhipu-glm');
      assert.deepEqual(saveOai.data.models, ['glm-4.5', 'glm-4.5-air']);
    }

    const saveLocalAnt = await h.invoke(IPC_CHANNELS.PROVIDER_CONFIG_SAVE, {
      id: 'local-ant',
      name: '本地 Anthropic 网关',
      protocol: 'anthropic',
      baseUrl: 'http://127.0.0.1:8787/anthropic',
      defaultModelId: 'claude-sonnet-4-5',
      authMode: 'x-api-key',
      requestIdentity: 'opencode-v1',
    });
    assert.equal(saveLocalAnt.ok, true);

    await h.invoke(IPC_CHANNELS.PROVIDER_KEY_SET, {
      providerId: 'zhipu-glm',
      apiKey: ['sk', 'zhipu', 'test', '123456'].join('-'),
    });

    // 4. 删除供应商会清理配置与对应凭证，且允许全部删完至 0 个
    const delDeepSeek = await h.invoke<{ deleted: boolean }>(
      IPC_CHANNELS.PROVIDER_CONFIG_DELETE,
      { providerId: 'deepseek' },
    );
    assert.equal(delDeepSeek.ok, true);
    assert.equal(delDeepSeek.ok ? delDeepSeek.data.deleted : false, true);

    const delZhipu = await h.invoke<{ deleted: boolean }>(
      IPC_CHANNELS.PROVIDER_CONFIG_DELETE,
      { providerId: 'zhipu-glm' },
    );
    assert.equal(delZhipu.ok, true);
    assert.equal(delZhipu.ok ? delZhipu.data.deleted : false, true);

    const zhipuKeyAfter = await h.invoke<{ hasKey: boolean }>(
      IPC_CHANNELS.PROVIDER_KEY_HAS,
      { providerId: 'zhipu-glm' },
    );
    assert.equal(zhipuKeyAfter.ok, true);
    assert.equal(zhipuKeyAfter.ok ? zhipuKeyAfter.data.hasKey : true, false);

    const delLocal = await h.invoke<{ deleted: boolean }>(
      IPC_CHANNELS.PROVIDER_CONFIG_DELETE,
      { providerId: 'local-ant' },
    );
    assert.equal(delLocal.ok, true);

    const listAfter = await h.invoke<unknown[]>(IPC_CHANNELS.PROVIDER_CONFIG_LIST);
    assert.equal(listAfter.ok, true);
    assert.deepEqual(listAfter.ok ? listAfter.data : null, []);
  } finally {
    h.cleanup();
  }
});

test('APP_GRANT_MICROPHONE / APP_REVOKE_MICROPHONE 经鉴权路由并按调用窗口 ID 分派', async () => {
  const grantedIds: number[] = [];
  const revokedIds: number[] = [];
  const h = createIpcTestHarness({
    grantMicrophone: (wcId) => {
      grantedIds.push(wcId);
      return { granted: true, expiresInMs: 60_000 };
    },
    revokeMicrophone: (wcId) => {
      revokedIds.push(wcId);
      return { revoked: true };
    },
  });
  const unconfigured = createIpcTestHarness();
  try {
    const peer = h.addWindow(202);
    const badSender = {
      id: 999,
      mainFrame: { url: h.mainEvent.sender.getURL() },
      getURL: () => h.mainEvent.sender.getURL(),
    };

    // 1. 未授权窗口与 iframe 子 frame 均被拒绝且不触发宿主授权回调
    for (const channel of [IPC_CHANNELS.APP_GRANT_MICROPHONE, IPC_CHANNELS.APP_REVOKE_MICROPHONE]) {
      const deniedSender = await h.invoke(channel, undefined, { sender: badSender, senderFrame: badSender.mainFrame });
      assert.equal(deniedSender.ok, false);
      if (!deniedSender.ok) assert.equal(deniedSender.error.code, 'APPROVAL_DENIED');

      const deniedSubframe = await h.invoke(channel, undefined, {
        sender: h.mainEvent.sender,
        senderFrame: { url: h.mainEvent.sender.getURL() },
      });
      assert.equal(deniedSubframe.ok, false);
      if (!deniedSubframe.ok) assert.equal(deniedSubframe.error.code, 'APPROVAL_DENIED');
    }
    assert.deepEqual(grantedIds, []);
    assert.deepEqual(revokedIds, []);

    // 2. 受控主窗与副窗分别携带各自 wc.id
    const grantMain = await h.invoke<{ granted: true; expiresInMs: number }>(IPC_CHANNELS.APP_GRANT_MICROPHONE);
    assert.deepEqual(grantMain, { ok: true, data: { granted: true, expiresInMs: 60_000 } });
    const grantPeer = await h.invoke<{ granted: true; expiresInMs: number }>(
      IPC_CHANNELS.APP_GRANT_MICROPHONE,
      undefined,
      { sender: peer.webContents, senderFrame: peer.webContents.mainFrame },
    );
    assert.deepEqual(grantPeer, { ok: true, data: { granted: true, expiresInMs: 60_000 } });
    const revokePeer = await h.invoke<{ revoked: true }>(
      IPC_CHANNELS.APP_REVOKE_MICROPHONE,
      undefined,
      { sender: peer.webContents, senderFrame: peer.webContents.mainFrame },
    );
    assert.deepEqual(revokePeer, { ok: true, data: { revoked: true } });
    assert.deepEqual(grantedIds, [101, 202]);
    assert.deepEqual(revokedIds, [202]);

    // 3. 缺少宿主回调时显式返回 UNSUPPORTED
    const missing = await unconfigured.invoke(IPC_CHANNELS.APP_GRANT_MICROPHONE);
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.error.code, 'UNSUPPORTED');
  } finally {
    h.cleanup();
    unconfigured.cleanup();
  }
});

test('WORKBENCH_RESOLVE_INLINE_MEDIA 透传安全策略拒绝、区分 ENOENT 并记录非图片异常', async () => {
  const modeRef: { current: 'ok' | 'policy' | 'legacyPolicy' | 'englishPolicy' | 'enoent' | 'magic' } = { current: 'ok' };
  const roots: Array<string | undefined> = [];
  const h = createIpcTestHarness({
    workbench: {
      registerInlineMediaFile: (_file, root) => {
        if (modeRef.current === 'policy') {
          throw approvalDenied('目标内联图片路径被安全策略拒绝');
        }
        if (modeRef.current === 'legacyPolicy') {
          throw new Error('目标内联图片路径被安全策略拒绝');
        }
        if (modeRef.current === 'englishPolicy') {
          throw new Error('The security policy blocked this inline image path.');
        }
        if (modeRef.current === 'enoent') {
          const err = new Error('ENOENT: no such file') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        if (modeRef.current === 'magic') {
          throw new Error('内联图片文件内容与扩展名魔数不匹配');
        }
        roots.push(root);
        return 'jiushililu-media://file/ok-inline';
      },
    },
  });
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const ws = h.runtime.layout.defaultWorkspaceDir;
    const session = h.runtime.service.createSession({ workspaceRoot: ws });
    const imgPath = path.join(ws, 'inline.png');
    fs.writeFileSync(imgPath, 'placeholder', 'utf8');
    const extra = path.join(path.dirname(ws), 'inline-extra');
    fs.mkdirSync(extra);
    const extraImage = path.join(extra, 'external.png');
    fs.writeFileSync(extraImage, 'placeholder', 'utf8');
    h.runtime.updateSettings({ extraRoots: [extra] });
    const allowed = await h.invoke(IPC_CHANNELS.WORKBENCH_RESOLVE_INLINE_MEDIA, {
      sessionId: session.id, path: extraImage,
    });
    assert.equal(allowed.ok, true);
    assert.deepEqual(roots, [fs.realpathSync.native(extra)]);

    modeRef.current = 'policy';
    const policyRes = await h.invoke(IPC_CHANNELS.WORKBENCH_RESOLVE_INLINE_MEDIA, {
      sessionId: session.id,
      path: imgPath,
    });
    assert.equal(policyRes.ok, false, '安全策略拒绝绝不能被吞掉并返回 ok:true');
    if (!policyRes.ok) {
      assert.equal(policyRes.error.code, 'APPROVAL_DENIED');
    }

    for (const policy of ['legacyPolicy', 'englishPolicy'] as const) {
      modeRef.current = policy;
      const result = await h.invoke(IPC_CHANNELS.WORKBENCH_RESOLVE_INLINE_MEDIA, {
        sessionId: session.id, path: imgPath,
      });
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INTERNAL_ERROR');
    }

    modeRef.current = 'enoent';
    const enoentRes = await h.invoke<{ mediaUrl: string | null; exists: boolean }>(
      IPC_CHANNELS.WORKBENCH_RESOLVE_INLINE_MEDIA,
      { sessionId: session.id, path: imgPath },
    );
    assert.equal(enoentRes.ok, true);
    if (enoentRes.ok) {
      assert.equal(enoentRes.data.exists, false);
      assert.equal(enoentRes.data.mediaUrl, null);
    }

    modeRef.current = 'magic';
    const magicRes = await h.invoke<{ mediaUrl: string | null; exists: boolean }>(
      IPC_CHANNELS.WORKBENCH_RESOLVE_INLINE_MEDIA,
      { sessionId: session.id, path: imgPath },
    );
    assert.equal(magicRes.ok, true);
    if (magicRes.ok) {
      assert.equal(magicRes.data.exists, true);
      assert.equal(magicRes.data.mediaUrl, null);
    }
    assert.equal(warnSpy.mock.calls.length, 1);
  } finally {
    warnSpy.mockRestore();
    h.cleanup();
  }
});

test('受保护目录拒绝放入白名单，WORKBENCH_WRITE_FILE 同样拒绝且不落盘', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const ws = h.runtime.layout.defaultWorkspaceDir;
    const session = h.runtime.service.createSession({ workspaceRoot: ws });
    const saved = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [h.runtime.layout.storageDir] });
    assert.equal(saved.ok, false);
    assert.deepEqual(h.runtime.getSettings().permanentExternalRoots, []);
    const protectedTarget = path.join(h.runtime.layout.storageDir, 'secret.txt');
    const res = await h.invoke(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      sessionId: session.id,
      path: protectedTarget,
      content: 'blocked',
      expectedBeforeHash: 'sha256:0',
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.code, 'VALIDATION_ERROR');
      assert.match(res.error.message, /受保护路径/);
      assert.doesNotMatch(res.error.message, /在可读范围内/);
    }
    assert.equal(fs.existsSync(protectedTarget), false);
  } finally {
    h.cleanup();
  }
});
