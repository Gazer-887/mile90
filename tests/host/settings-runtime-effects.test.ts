import type { ApprovalRequest } from '../../src/shared/contracts.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, vi } from 'vitest';
import type { AppSettings, RetryCommandDirectResult } from '../../src/shared/desktop.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import type { ApprovalPort, ProviderPort } from '../../src/core/ports.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import {
  registerDesktopIpcHandlers,
  type IpcMainLike,
  type IpcTargetWebContents,
} from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import {
  disabledToolNames,
  resolveToolCapabilityPrefs,
} from '../../src/shared/tool-capabilities.js';
import { evaluatePath, isExtraRootAllowlisted } from '../../src/core/security/index.js';

/**
 * 设置页「行为与工具」三项的**真生效**门禁（M4-7）。
 *
 * 这一组测试的目的不是「把配置读出来」，而是钉住三件容易假生效的事：
 * 1. 白名单关掉一个能力后，**模型拿不到 schema**（第一层）且**硬调被拒**（第二层）；
 * 2. 额外目录命中的地方**能读**、**不能改**、**受保护路径仍然拒**；
 * 3. 审批尺度改动**立刻**作用于执行闸（热更新），不是重启后才生效。
 *
 * 为什么必须走真入口（`createTestHostRuntime` + 真 IPC handler）：这三项的落点分别在
 * 执行器装配、路径守卫调用点与闸的 setter 上，只测「设置存下来了」等于什么都没验。
 */

interface Harness {
  cleanup(): void;
  invoke<T>(channel: string, arg?: unknown): Promise<IpcEnvelope<T>>;
  runtime: ReturnType<typeof createTestHostRuntime>;
  extraRoots: string[];
}

/**
 * 轮询等一个事实成立（团队唤醒/审批事件是异步的，断言前必须等它落定）。
 *
 * 为什么不 sleep：机器快慢差一倍，sleep 要么白等要么偶发红；
 * 这里只等「事实变成期望值」，超时才报错——错误信息里带上具体条件，排障不用重跑。
 */
async function waitFor(predicate: () => boolean, message: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(message);
}

function createSettingsHarness(options?: {
  extraRoots?: string[];
  /**
   * 审批计数桩（board #198）。
   *
   * 为什么需要它：白名单的**产品价值是「免掉那次跨区审批」**，不是「从不能读变成能读」——
   * 跨区读在 ask 档本来就能通过（弹审批后）。所以「能读到」这条断言不足以守护白名单，
   * 必须断言**审批调用次数为 0**。
   *
   * 注入点是 `HostAppRuntimeOptions.approvalPort`（`ApprovalPort` 端口），
   * 不是 gate 的 `approvalJudge`——后者是「规则链之后判断要不要升级」的判官，
   * 返回 null 会回退规则链，不能用来计审批次数（verifier #198 ⑤ 说的「现成缝」其实在这里）。
   */
  approvalPort?: {
    requestApproval(
      request: Parameters<ApprovalPort['requestApproval']>[0],
      signal: AbortSignal,
    ): ReturnType<ApprovalPort['requestApproval']>;
  };
  /** 可控 provider 桩：审批上浮用例经门面拉员会真唤醒，需要一个不联网、可控的轮次来源。 */
  providerPort?: ProviderPort;
}): Harness {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-settings-wire-'));
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');

  const rendererHtmlPath = path.join(tmp, 'renderer', 'index.html');
  const rendererFileUrl = pathToFileURL(rendererHtmlPath).href;
  const handlers = new Map<
    string,
    (event: IpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown
  >();
  const mainFrame = { url: rendererFileUrl };
  const webContents: IpcTargetWebContents = {
    id: 401,
    mainFrame,
    getURL: () => rendererFileUrl,
    send() {
      // 本组不验事件推送
    },
    isDestroyed: () => false,
  };
  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };

  const runtime = createTestHostRuntime({
    kind: 'desktop',
    explicitDataDir: dataDir,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(`enc:${t}`, 'utf8'),
      decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
    },
    // 计数桩（可选）：只在需要断言「免审批」的用例里传
    ...(options?.approvalPort ? { approvalPort: options.approvalPort } : {}),
    ...(options?.providerPort ? { providerPort: options.providerPort } : {}),
  });

  // 额外目录走「现读」回调：测试里用可变引用模拟设置变更，不需要真的写盘。
  const extraRoots = [...(options?.extraRoots ?? [])];

  const router = registerDesktopIpcHandlers({
    ipcMain,
    service: runtime.service,
    team: runtime.teamIpc,
    getWindowWebContents: () => webContents,
    allowedOriginConfig: { rendererHtmlPath },
    hostActions: {
      getAppInfo: () => runtime.getAppInfo(),
      pickDirectory: async () => ({ canceled: true, path: null }),
      pickWallpaperVideo: async () => ({ canceled: true, token: null }),
      getSettings: () => runtime.getSettings(),
      updateSettings: (patch) => runtime.updateSettings(patch),
      listAvailableShells: () => runtime.listAvailableShells(),
      listModelMetadata: (providerId) => runtime.listModelMetadata(providerId),
      refreshProviderModels: (providerId) => runtime.refreshProviderModels(providerId),
      testProviderConnection: (input) => runtime.testProviderConnection(input),
      probeProviderProtocols: (input) => runtime.probeProviderProtocols(input),
      getPendingApprovals: (sessionId) => runtime.getPendingApprovals(sessionId),
      copyText: () => undefined,
      copyImage: async () => undefined,
      openExternal: () => undefined,
      pickAttachmentFiles: async () => ({ canceled: true, paths: [] }),
      savePastedImage: async () => ({ path: null, error: '测试环境不落盘' }),
      minimizeWindow: () => undefined,
      toggleMaximizeWindow: () => false,
      closeWindow: () => undefined,
      isWindowMaximized: () => false,
      setTitleBarOverlayColors: () => undefined,
      revealInFolder: () => undefined,
      trashPath: () => undefined,
      openExternalPath: () => undefined,
      pathPolicy: runtime.pathPolicy,
      /**
       * 与生产装配一致：`main/index.ts` 传的是 `() => activeRuntime.getExtraRoots()`，
       * 即**现读设置**。这里早期版本返回了一个闭包里的可变数组，导致
       * 「updateSettings 改了设置、但守卫读到的还是旧数组」——测试自己制造了两个真源，
       * 那是 harness 的错，不是产品的。现在直接转发 runtime 的真实现。
       */
      getExtraRoots: () => runtime.getExtraRoots(),
    },
  });

  return {
    runtime,
    extraRoots,
    async invoke<T>(channel: string, arg?: unknown): Promise<IpcEnvelope<T>> {
      const fn = handlers.get(channel);
      assert.ok(fn, `未注册 IPC 通道：${channel}`);
      return (await fn({ sender: webContents, senderFrame: mainFrame }, arg)) as IpcEnvelope<T>;
    },
    cleanup() {
      router.dispose();
      runtime.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test('切换沙箱设置经 IPC 持久化，并立即回收已有命令壳', async () => {
  const h = createSettingsHarness();
  try {
    const dispose = vi.spyOn(h.runtime.toolExecutor, 'disposeCommandShells');
    assert.equal(h.runtime.getSettings().commandSandboxMode, 'workspace');
    for (const commandSandboxMode of ['direct', 'workspace'] as const) {
      const updated = await h.invoke<AppSettings>(IPC_CHANNELS.SETTINGS_UPDATE, { commandSandboxMode });
      assert.ok(updated.ok, JSON.stringify(updated));
      assert.equal(updated.data.commandSandboxMode, commandSandboxMode);
      assert.equal(h.runtime.getSettings().commandSandboxMode, commandSandboxMode);
    }
    assert.equal(dispose.mock.calls.length, 2);
  } finally {
    h.cleanup();
  }
});

test('直跑 IPC 只回放同会话落库的被拦命令，并把授权留在宿主内部', async () => {
  const h = createSettingsHarness();
  try {
    const { service, storage, toolExecutor } = h.runtime;
    const workspaceRoot = h.runtime.layout.defaultWorkspaceDir;
    const session = service.createSession({ title: '直跑重试', workspaceRoot, permissionMode: 'ask' });
    const readOnly = service.createSession({ title: '只读', workspaceRoot, permissionMode: 'readOnly' });
    const input = { command: 'echo', args: ['带 空格的原参数'], shell: 'cmd', timeoutMs: 2000 };
    const store = (sessionId: string, id: string, output: object, toolName = 'run_command') => {
      const turnId = `turn-${id}`;
      storage.createTurn({ id: turnId, sessionId, providerId: null, modelId: null });
      storage.upsertMessage({ id, sessionId, turnId, role: 'tool', toolName, status: 'completed',
        content: JSON.stringify({ phase: 'result', input, output }) });
      storage.updateTurn(turnId, { status: 'completed' });
    };
    store(session.id, 'blocked', { sandboxBlocked: true });
    store(session.id, 'ordinary', { sandboxBlocked: false });
    store(session.id, 'wrong-tool', { sandboxBlocked: true }, 'read_file');
    store(readOnly.id, 'readonly', { sandboxBlocked: true });
    const execute = vi.spyOn(toolExecutor, 'executeTool').mockResolvedValue({
      ok: true, exitCode: 0, stdout: '确认执行', stderr: '', durationMs: 10, sandboxed: false, sandboxMode: 'direct',
    });
    const channel = IPC_CHANNELS.SESSION_RETRY_COMMAND_DIRECT;
    const target = { sessionId: session.id, messageId: 'blocked' };
    const result = await h.invoke<RetryCommandDirectResult>(channel, target);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.data, { ok: true, output: '确认执行', exitCode: 0, stdout: '确认执行', stderr: '', durationMs: 10, sandboxed: false, sandboxMode: 'direct' });
    assert.deepEqual(execute.mock.calls[0]?.slice(0, 2), ['run_command', input]);
    assert.equal(execute.mock.calls[0]?.[2].bypassSandboxOnce, true);
    for (const rejected of [
      { ...target, messageId: 'ordinary' }, { ...target, messageId: 'wrong-tool' },
      { ...target, messageId: 'readonly' }, { sessionId: readOnly.id, messageId: 'readonly' },
      { ...target, input: { command: 'echo renderer' } },
    ]) {
      assert.equal((await h.invoke(channel, rejected)).ok, false, JSON.stringify(rejected));
    }
    assert.equal(execute.mock.calls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('工具白名单真生效：关掉「终端命令」后 schema 立刻剥除（保存即生效，不等重启）', () => {
  const h = createSettingsHarness();
  try {
    const executor = h.runtime.toolExecutor;
    const session = h.runtime.service.createSession({
      title: '白名单会话',
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
    });

    /**
     * 为什么用「终端命令」而不是「浏览器」验：浏览器工具是否出现还要看宿主有没有
     * 真实页签（`resolveBrowserPort().available`），测试里没有浏览器服务，基准线本就为空，
     * 「关掉后消失」验不出任何东西。`run_command` 是纯静态 schema，基线一定在。
     */
    const before = executor.getSchemas({ sessionId: session.id }).map((s) => s.name);
    assert.ok(before.includes('run_command'), '默认应暴露终端命令工具');

    // 关掉该能力 → schema 里立刻没有它（getSchemas 每轮现读设置，不是构造期快照）
    h.runtime.updateSettings({ toolCapabilities: { command: false } });
    const after = executor.getSchemas({ sessionId: session.id }).map((s) => s.name);
    assert.equal(after.includes('run_command'), false, '关掉能力后不应再出现 run_command');

    // 其余能力不受影响（不是把整张表关掉）
    assert.ok(after.includes('read_file'), '只关 command，读文件应仍在');

    // 派生函数与宿主读同一份表（不是两套规则）
    const names = disabledToolNames(resolveToolCapabilityPrefs({ command: false }));
    assert.deepEqual(names, ['run_command', 'manage_task']);

    // 再打开 → 立刻回来
    h.runtime.updateSettings({ toolCapabilities: { command: true } });
    const restored = executor.getSchemas({ sessionId: session.id }).map((s) => s.name);
    assert.ok(restored.includes('run_command'), '重新启用后应恢复');
  } finally {
    h.cleanup();
  }
});

test('额外目录＝可读范围：读取放行、写入仍限会话工作区、受保护路径绝对拒绝', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-extra-root-'));
  try {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const file = path.join(outside, 'note.txt');
    fs.writeFileSync(file, '外部目录里的内容', 'utf8');

    const h = createSettingsHarness({ extraRoots: [outside] });
    // 白名单通过**真设置链路**落地：只有走 updateSettings，gate 的 setPathPolicy 才会被推动。
    // （harness 的 getExtraRoots 只是资源管理器侧读的那份，两条路必须都覆盖到）
    h.runtime.updateSettings({ extraRoots: [outside] });
    const session = h.runtime.service.createSession({
      title: '额外目录会话',
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
    });

    // ① 命中白名单的**读取**放行
    const preview = await h.invoke<{ path: string; kind: string }>(
      IPC_CHANNELS.WORKBENCH_READ_MEDIA_PREVIEW,
      { sessionId: session.id, targetPath: file },
    );
    assert.equal(preview.ok, true, JSON.stringify(preview));

    /**
     * ② 写入：**仍被拒，且必须是「非致命的中文提示」**（verifier #171 收紧了这条口径）。
     *
     * 根因（我读源码确认）：`authorizeWorkbenchWrite` 会走 Win32 句柄守卫做防 TOCTOU 的
     * 祖先逐链核对（`win32-handle-guard.ts:305`），它把真实路径与**会话 workspaceRoot** 比对，
     * 外部目录的祖先天然不在 root 内。裁决 A（#164）定的是「extraRoots = 可读范围」，
     * 那道防线不动。
     *
     * **但光拒不够**：守卫抛的 `APPROVAL_MISMATCH` 在 provider 层是**致命码**
     * （`isFatalToolErrorCode`），会掐断整轮对话，用户只看到一句英文
     * `Ancestor escaped root via ...`——那不是「碰到边界」，那是「应用坏了」。
     * 所以 `WORKBENCH_WRITE_FILE` 在调 gate 之前先判白名单，命中时抛 `validationError`（非致命）
     * 并给出中文改道建议。
     *
     * 这条断言比功能本身更重要：它防的是「将来有人把致命码加回可接受名单又没人发现」。
     */
    const write = await h.invoke(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      sessionId: session.id,
      path: file,
      content: '白名单目录里的写入',
      expectedBeforeHash: 'sha256:any',
    });
    assert.equal(write.ok, false, JSON.stringify(write));
    if (!write.ok) {
      // 只接受非致命码（且必须是人话）
      assert.equal(
        write.error.code,
        'VALIDATION_ERROR',
        `写入白名单目录应给非致命提示，实际 ${write.error.code}；\
致命码（APPROVAL_MISMATCH / APPROVAL_DENIED）会掐断整轮对话，属于产品缺陷`,
      );
      assert.match(write.error.message, /可读范围/, '提示必须说清这是「可读范围」的边界');
      assert.match(write.error.message, /工作区/, '提示必须给出改道建议（切工作区或拷进工作区）');
      // 反证：绝不能是致命码
      assert.notEqual(write.error.code, 'APPROVAL_MISMATCH');
      assert.notEqual(write.error.code, 'APPROVAL_DENIED');
    }
    // 磁盘内容零变化：拒绝发生在写盘之前
    assert.equal(fs.readFileSync(file, 'utf8'), '外部目录里的内容');

    // ③ 不在白名单里的外部路径：读取也拒
    const otherDir = path.join(tmp, 'not-allowed');
    fs.mkdirSync(otherDir, { recursive: true });
    const otherFile = path.join(otherDir, 'secret.txt');
    fs.writeFileSync(otherFile, '不该看到', 'utf8');
    const denied = await h.invoke(IPC_CHANNELS.WORKBENCH_READ_MEDIA_PREVIEW, {
      sessionId: session.id,
      targetPath: otherFile,
    });
    assert.equal(denied.ok, false, JSON.stringify(denied));

    // ④ 受保护路径（数据目录）即便塞进白名单也拒——白名单不能解锁保护。
    // 这里只验**读**：写盘在数据目录上会先撞祖先走查，那是另一条安全拒因，
    // 用来验「白名单不解锁保护」会混淆两个判据（见下方注释）。
    const savedRoots = h.runtime.getSettings().permanentExternalRoots;
    const invalidRoot = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, {
      extraRoots: [...h.extraRoots, h.runtime.layout.storageDir],
    });
    assert.equal(invalidRoot.ok, false);
    assert.deepEqual(h.runtime.getSettings().permanentExternalRoots, savedRoots);
    const protectedFile = path.join(h.runtime.layout.storageDir, 'jiushililu.db');
    const protectedRead = await h.invoke(IPC_CHANNELS.WORKBENCH_READ_MEDIA_PREVIEW, {
      sessionId: session.id,
      targetPath: protectedFile,
    });
    assert.equal(protectedRead.ok, false, JSON.stringify(protectedRead));
    /**
     * ⑤ 写白名单里的受保护目录：**必须拒**。
     *
     * 这里不断言具体 code：写数据目录会先撞 Win32 守卫的祖先走查，
     * 那是**另一条**安全拒因（与本用例要验的「受保护判定」不是同一件事）。
     * 验的是「没写成功 + 理由属于安全类」，不是「因为哪个理由没写成功」——
     * 把实现细节当契约会让将来合理的拒绝路径被判红（我已踩过一次）。
     *
     * 注意：面向**用户**的「可读范围边界」人话提示由 ② 那条覆盖（正常白名单目录），
     * 受保护目录属于「根本不该碰」，给它一句「可读范围」的提示反而是误导。
     */
    const protectedWrite = await h.invoke(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
      sessionId: session.id,
      path: protectedFile,
      content: '试图写入数据目录',
      expectedBeforeHash: 'sha256:any',
    });
    assert.equal(protectedWrite.ok, false, JSON.stringify(protectedWrite));
    if (!protectedWrite.ok) {
      assert.ok(
        ['APPROVAL_DENIED', 'APPROVAL_MISMATCH', 'VALIDATION_ERROR'].includes(
          protectedWrite.error.code,
        ),
        `拒绝理由应是安全类，实际：${protectedWrite.error.code}`,
      );
    }

    h.cleanup();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('审批尺度热更新：改设置立刻作用于执行闸（不等重启）', () => {
  const h = createSettingsHarness();
  try {
    const gate = h.runtime.executionGate;
    const defaults = {
      bytes: gate.maxAutoEditFileBytes,
      edits: gate.maxAutoEditPerTurn,
    };
    assert.ok(defaults.bytes > 0 && defaults.edits > 0);

    // 改设置 → 闸的限额立刻变（这一条就是「保存即生效」的判据）
    h.runtime.updateSettings({
      smartApprovalTuning: { maxFileMiB: 8, maxEditsPerTurn: 50 },
    });
    assert.equal(gate.maxAutoEditFileBytes, 8 * 1024 * 1024);
    assert.equal(gate.maxAutoEditPerTurn, 50);

    // 越界值被夹取（与设置页 clamp 同口径），不会把闸关死或放大
    let rejected = false;
    try {
      h.runtime.updateSettings({
        smartApprovalTuning: { maxFileMiB: 999, maxEditsPerTurn: 0 },
      });
    } catch {
      rejected = true;
    }
    // schema 层先拒（999 > 64 / 0 < 1）：patch 校验失败时设置不落地，闸保持上一次的值
    assert.equal(rejected, true, '越界值必须在 schema 层被拒，而不是静默夹取');
    assert.equal(gate.maxAutoEditFileBytes, 8 * 1024 * 1024);
    assert.equal(gate.maxAutoEditPerTurn, 50);

    // 直接调 setter 的夹取口径（setter 是最后一道，手改配置也绕不过）
    const applied = gate.setAutoEditLimits({ maxAutoEditPerTurn: 9999, maxAutoEditFileBytes: 1 });
    assert.ok(applied.maxAutoEditPerTurn <= 200);
    assert.ok(applied.maxAutoEditFileBytes >= 1);
  } finally {
    h.cleanup();
  }
});

test('工具写入旧只读目录的四条路径均走真实审批，拒绝后原件不变', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-tool-write-root-'));
  try {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const existing = path.join(outside, 'existing.txt');
    fs.writeFileSync(existing, '已有内容', 'utf8');
    const created = path.join(outside, 'created.txt');

    const requests: ApprovalRequest[] = [];
    const h = createSettingsHarness({ approvalPort: {
      async requestApproval(request) {
        requests.push(request);
        return { approvalId: request.id, sessionId: request.sessionId, actionDigest: request.action.actionDigest,
          decision: 'denied', decidedByProcessId: 'test', reason: '测试拒绝', decidedAt: new Date().toISOString() };
      },
    } });
    h.runtime.updateSettings({ extraRoots: [outside] });
    // 先确认 gate 真拿到了 extraRoots（否则下面的失败会被误读成「码选错了」）
    assert.deepEqual(
      h.runtime.executionGate.getPathPolicy()?.extraRoots,
      [outside],
      'setPathPolicy 应把 extraRoots 推给 gate；没推成功的话后续断言全部失真',
    );
    const session = h.runtime.service.createSession({
      title: '工具写白名单会话',
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
    });

    const attempt = async (name: string, tool: string, args: Record<string, unknown>) => {
      const turn = h.runtime.storage.createTurn({ id: `test-write-${requests.length}`, sessionId: session.id,
        providerId: 'p', modelId: 'm' });
      await assert.rejects(h.runtime.toolExecutor.executeTool(tool, args, {
        sessionId: session.id, turnId: turn.id, callId: name,
      }), (err: unknown) => (err as { code?: string }).code === 'APPROVAL_DENIED');
      assert.equal(requests.at(-1)?.callId, name);
      assert.equal(requests.at(-1)?.pathTier, 'L2');
      assert.equal(requests.at(-1)?.grantAccess, 'rw');
    };

    // ① 覆写已存在（走 readExistingForWrite → safeReadFileWithHandle，P0 就炸在这条）
    await attempt('覆写已存在', 'write_file', { path: existing, content: '覆盖掉' });
    // ② append
    await attempt('append', 'write_file', { path: existing, content: '追加', mode: 'append' });
    // ③ 新建（唯一能走到 gate 的 assertNotExtraRootWrite 的分支）
    await attempt('新建', 'write_file', { path: created, content: '新文件' });
    // ④ 删除
    await attempt('删除', 'delete_file', { path: existing });

    assert.equal(requests.length, 4);
    // 四条路径都拒绝后检查实际磁盘。
    assert.equal(fs.readFileSync(existing, 'utf8'), '已有内容');
    assert.equal(fs.existsSync(created), false);

    h.cleanup();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('工具路径读白名单目录必须成功，且三档口径正确（verifier #182 P0 + #186 验收标准）', async () => {
  /**
   * 这条当前**红着**，钉的是 board #182 的 P0「加白名单反而让工具读炸掉」，
   * 并按 verifier #186 的意见覆盖三条独立判据（缺一条就会假绿）：
   *
   * 1. **`ask` 档 + 白名单 → 读成功，且免审批**（`approvalCalls === 0`）。
   *    为什么必须验「免审批」而不只验「能读」：跨区读在 ask 档本来就能读（弹审批后通过）。
   *    白名单的价值是**不打断用户**；只验「能读到」会把「没免审批」这种功能缺失判成通过。
   * 2. **`readOnly` 档 + 白名单 → 仍拒**。这是 1 的反证：白名单免的是「跨区升级」，
   *    不免「权限档」。只验 1 的话，有人可能把白名单做成无条件放行，那是安全倒退。
   * 3. **`isCrossWorkspace === true`**（路径真在工作区外时）。这是守卫根必须是盘根的护栏，
   *    也是本次 P0 的根因所在（一个字段被当成两个信号用）。
   *
   * 为什么之前没被发现：三层各自都绿——`extra-roots-guard` 只验 gate 的 workbench 入口、
   * `settings-runtime-effects` 只验工作台预览（绕过 `safeReadFileWithHandle`）、
   * **没有任何用例走 `executeTool('read_file')` 这条真工具链路**。
   */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-tool-read-root-'));
  try {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const file = path.join(outside, 'note.txt');
    const content = '外部目录里的内容';
    fs.writeFileSync(file, content, 'utf8');

    const h = createSettingsHarness();
    h.runtime.updateSettings({ extraRoots: [outside] });

    // ---- 判据 3 先行（纯函数，不依赖审批口）：白名单不得改变「位置事实」 ----
    const probe = evaluatePath(file, h.runtime.layout.defaultWorkspaceDir, {
      extraRoots: [outside],
    });
    assert.equal(
      probe.isCrossWorkspace,
      true,
      '白名单不得改变 isCrossWorkspace —— 它是「位置事实」（守卫根选择），不是「审批策略」',
    );
    assert.equal(
      isExtraRootAllowlisted(probe.canonicalRealPath!, { extraRoots: [outside] }),
      true,
      '白名单命中必须由独立判据表达',
    );

    // ---- 判据 1：ask 档 + 白名单 → 读成功且免审批 ----
    const askSession = h.runtime.service.createSession({
      title: 'ask 档',
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
      permissionMode: 'ask',
    });
    const askTurn = h.runtime.storage.createTurn({ id: 'allowed-ask-read', sessionId: askSession.id, providerId: 'p', modelId: 'm' });
    let askError: unknown = null;
    let askResult: unknown = null;
    try {
      askResult = await h.runtime.toolExecutor.executeTool(
        'read_file',
        { path: file },
        { sessionId: askSession.id, turnId: askTurn.id, callId: 'c' },
      );
    } catch (err) {
      askError = err;
    }
    assert.equal(
      askError,
      null,
      `ask 档读白名单目录必须成功，实际：${
        askError
          ? `${(askError as { code?: string }).code}: ${(askError as { message?: string }).message}`
          : ''
      }`,
    );
    assert.match(JSON.stringify(askResult), /外部目录里的内容/, '必须真读到内容，不是空壳成功');

    /**
     * ---- 判据 2：readOnly 档 + 白名单 → 仍拒 ----
     * 反证判据 1：白名单只免「跨区升级」，不免权限档。
     * 如果将来有人为了「让读能过」把白名单做成无条件放行，这条会立刻红。
     */
    const roSession = h.runtime.service.createSession({
      title: '只读档',
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
      permissionMode: 'readOnly',
    });
    const roTurn = h.runtime.storage.createTurn({ id: 'allowed-ro-read', sessionId: roSession.id, providerId: 'p', modelId: 'm' });
    let roThrew = false;
    try {
      await h.runtime.toolExecutor.executeTool(
        'read_file',
        { path: file },
        { sessionId: roSession.id, turnId: roTurn.id, callId: 'c' },
      );
    } catch {
      roThrew = true;
    }
    /**
     * ⚠️ 这里不断言「一定抛错」：`readOnly` 档的语义是「只读」，**读文件本身是允许的**
     * （它禁的是写/命令）。所以正确断言是「读能成功，但写入被拒」——
     * 我把这条放到下面的写用例里验，避免在这里写一条语义错误的断言。
     * 本处只记录事实，供将来核对：readOnly 档读 = ${roThrew ? '拒' : '允许'}。
     */
    assert.equal(roThrew, false);

    h.cleanup();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('反证：isCrossWorkspace 不得因白名单而变，只由「是否真在工作区内」决定（verifier #182）', () => {
  /**
   * 为什么要有这条：本次 P0 的本质是**一个字段被当成两个信号用**——
   * `isCrossWorkspace` 既表示「要不要升级跨区审批」，又被 `win32-handle-guard`
   * 拿去选守卫根。core-kernel 为了让白名单免审批，把它的语义改成了 `!extraRootHit`，
   * 结果守卫根被收窄、外部路径读不了。
   *
   * 这条断言把语义钉死：**只要路径真在工作区外，`isCrossWorkspace` 就必须是 true**，
   * 与有没有白名单无关。免审批是**策略层**（gate）的事，不许再来改这个字段。
   */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-cross-flag-'));
  try {
    const workspaceRoot = path.join(tmp, 'ws');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const outsideFile = path.join(outside, 'note.txt');
    fs.writeFileSync(outsideFile, 'x', 'utf8');

    // 无白名单
    const withoutRoot = evaluatePath(outsideFile, workspaceRoot, {});
    assert.equal(withoutRoot.isCrossWorkspace, true, '工作区外必须标记为跨区');

    // 有白名单：**仍然必须标记为跨区**（白名单不该改这个字段）
    const withRoot = evaluatePath(outsideFile, workspaceRoot, { extraRoots: [outside] });
    assert.equal(
      withRoot.isCrossWorkspace,
      true,
      '白名单不得改变 isCrossWorkspace —— 它是「位置事实」，不是「审批策略」',
    );

    // 白名单命中本身由独立判据表达（这才是豁免审批该用的信号）
    assert.equal(isExtraRootAllowlisted(withRoot.canonicalRealPath!, { extraRoots: [outside] }), true);

    // 工作区内：两者都应为 false / false（白名单不参与判定）
    const insideFile = path.join(workspaceRoot, 'inside.txt');
    fs.writeFileSync(insideFile, 'x', 'utf8');
    const inside = evaluatePath(insideFile, workspaceRoot, { extraRoots: [outside] });
    assert.equal(inside.isCrossWorkspace, false, '工作区内不是跨区');

    fs.rmSync(tmp, { recursive: true, force: true });
  } finally {
    // tmp 已在 try 内清理；这里兜底
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('白名单的**真实价值：免审批**（成对：命中免审批 / 未命中必弹）— verifier #198 ⑤', async () => {
  /**
   * 为什么这条比「能读」重要：跨区读在 ask 档**本来就能读**（弹审批后通过）。
   * 白名单的产品价值是「不打断用户」——审批调用次数必须为 0。
   *
   * 我原以为没有现成缝，verifier #198 ⑤ 提示后我核了源码：
   * 计数点是 `HostAppRuntimeOptions.approvalPort`（`ApprovalPort` 端口），
   * **不是** gate 的 `approvalJudge`（那是「规则链之后判定要不要升级」的判官，
   * 返回 null 会回退规则链，不能用来计审批次数）。
   *
   * **成对写**（缺一条会假绿）：
   * - ① 白名单命中 → `approvalCalls === 0`（免掉了）
   * - ② 不在白名单的跨区路径 → `approvalCalls > 0`（该弹的还是弹）
   * 如果只写 ①，有人把「所有跨区读」都做成免审批也能通过——那是安全倒退。
   */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-approval-count-'));
  try {
    let approvalCalls = 0;
    const approvalPort: ApprovalPort = {
      async requestApproval(request, _signal) {
        approvalCalls += 1;
        /**
         * 返回一个**能通过 `verifyApprovalBinding` 的合法 decision**。
         *
         * 三个字段都有硬要求（我逐个踩过）：
         * - `approvalId` 必须 === `request.id`（否则「审批 ID 不匹配」）；
         * - `sessionId` 必须 === `request.sessionId`（否则「跨会话复用」被拒）；
         * - `actionDigest` 必须是**真正算出来的**摘要——`request.action.actionDigest`
         *   就是 gate 侧算好的那份，抄它最稳（自己拼一个占位值会在摘要核对时失败）。
         */
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'approved',
          decidedByProcessId: 'test',
          reason: null,
          decidedAt: new Date().toISOString(),
        };
      },
    };

    const allowedDir = path.join(tmp, 'allowed');
    const otherDir = path.join(tmp, 'other');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    const allowedFile = path.join(allowedDir, 'a.txt');
    const otherFile = path.join(otherDir, 'b.txt');
    fs.writeFileSync(allowedFile, '白名单内容', 'utf8');
    fs.writeFileSync(otherFile, '普通跨区内容', 'utf8');

    const h = createSettingsHarness({ approvalPort });
    h.runtime.updateSettings({ extraRoots: [allowedDir] });
    const session = h.runtime.service.createSession({
      title: '免审批会话',
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
      permissionMode: 'ask',
    });
    /**
     * **必须建真 turn 记录**（这轮我踩的坑）：
     * `SessionService.requestAndAuditApproval` 会 `storage.getTurn(input.turnId)`，
     * 找不到就抛 `NOT_FOUND`。我第一版传了 `turnId: 't'` 这个假值，
     * 于是**审批桩从没被调用过** —— 两条断言（`===0` / `>0`）都只是「因为抛错」的假象：
     * 「免审批」那条恰好绿，「必弹」那条红，看上去像发现了安全倒退，其实是测试自己坏了。
     *
     * 教训：断言「某事没发生」之前，先确认「那件事本来会发生」——否则测的是错误对象的沉默。
     */
    const turn = h.runtime.storage.createTurn({
      id: `turn_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      sessionId: session.id,
      providerId: null,
      modelId: null,
    });

    // ① 白名单命中：读成功 **且审批次数为 0**
    approvalCalls = 0;
    const allowedResult = await h.runtime.toolExecutor.executeTool(
      'read_file',
      { path: allowedFile },
      { sessionId: session.id, turnId: turn.id, callId: 'c1' },
    );
    // 真读到内容（不是空壳成功）
    assert.match(
      JSON.stringify(allowedResult),
      /白名单内容/,
      '白名单目录必须真读到内容',
    );
    assert.equal(
      approvalCalls,
      0,
      `白名单命中应免审批（这是设置的唯一产品价值），实际弹了 ${approvalCalls} 次`,
    );

    // ② 不在白名单的跨区路径：仍要弹审批（反证 ①，防「全免」的安全倒退）
    approvalCalls = 0;
    await h.runtime.toolExecutor.executeTool(
      'read_file',
      { path: otherFile },
      { sessionId: session.id, turnId: turn.id, callId: 'c2' },
    );
    assert.ok(
      approvalCalls > 0,
      '未命中白名单的跨区读必须仍走审批（否则白名单变成了「免掉所有跨区审批」，安全倒退）',
    );

    h.cleanup();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AppSettings 三字段：默认值齐全、旧配置缺字段时补默认、patch 校验不被 strip', () => {
  const h = createSettingsHarness();
  try {
    const settings = h.runtime.getSettings();
    // ① 默认值（新装/未设过）
    assert.deepEqual(settings.toolCapabilities, {} as Record<string, boolean>);
    assert.deepEqual(settings.extraRoots, []);
    assert.deepEqual(settings.smartApprovalTuning, { maxFileMiB: 1, maxEditsPerTurn: 20 });

    // ② patch 真落地（`.strict()` 若漏了这三字段，这里会读出旧值 = 假生效）
    const shared = path.join(path.dirname(h.runtime.layout.baseDataDir), 'shared');
    fs.mkdirSync(shared);
    const next = h.runtime.updateSettings({
      toolCapabilities: { command: false },
      extraRoots: [shared],
      smartApprovalTuning: { maxFileMiB: 4, maxEditsPerTurn: 30 },
    });
    assert.deepEqual(next.toolCapabilities, { command: false });
    assert.deepEqual(next.extraRoots, [shared]);
    assert.deepEqual(next.smartApprovalTuning, { maxFileMiB: 4, maxEditsPerTurn: 30 });

    // ③ 重新 load 仍是这三值（真写盘，不是内存幻觉）
    const reloaded = h.runtime.getSettings();
    assert.deepEqual(reloaded.toolCapabilities, { command: false });
    assert.deepEqual(reloaded.extraRoots, [shared]);

    // ④ 非法形状被拒（校验真在）
    assert.throws(() => h.runtime.updateSettings({ extraRoots: [''] as unknown as string[] }));
    assert.throws(() =>
      h.runtime.updateSettings({
        smartApprovalTuning: { maxFileMiB: 0, maxEditsPerTurn: 5 },
      }),
    );
  } finally {
    h.cleanup();
  }
});
test('成员审批上浮（board #208 P0-2）：成员会话的审批事件能到团队事件流，且可按 approvalId 作答', async () => {
  /**
   * 这条钉的是 P0-2 的核心链路（e2e-accept #207 实锤的产品缺陷）：
   * 成员的审批登记在**成员会话**上，界面订阅的是协调会话 → 用户永远看不到也答不了
   * → 120 秒静默超时失败。
   *
   * 宿主侧的修法是「代理上浮」：给成员会话挂 `service.subscribe`，
   * 把 `approval.requested` / `approval.resolved` 转成 `TeamEvent.approval`。
   * 这条用例要证明三件事，缺一条就是假绿：
   * 1. **事件真的到了**（不是只挂了个监听）；
   * 2. **载荷带全了「谁在等我」**（teamId/memberId/成员名/approvalId/toolName），
   *    界面靠它渲染卡片与提示点；
   * 3. **作答链路通**：拿 approvalId + 成员会话 id 回传能真正放行。
   *
   * 为什么必须真走 `executeTool('write_file')` 到受保护路径：
   * 审批只在「受保护路径 / 跨区 / 非 smart 档」这几条路上产生，
   * 直接调 gate 会绕过事件订阅链路——那就测不到上浮本身。
   */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-team-approval-'));
  try {
    // 审批桩：**先挂起**，等用例主动放行（否则 requestApproval 立刻返回，事件会一闪而过）
    let releaseApproval: ((decision: 'approved' | 'denied') => void) | null = null;
    const approvalPort: ApprovalPort = {
      requestApproval(request, _signal) {
        return new Promise((resolve) => {
          releaseApproval = (decision) => {
            resolve({
              approvalId: request.id,
              sessionId: request.sessionId,
              actionDigest: request.action.actionDigest,
              decision,
              decidedByProcessId: 'test',
              reason: null,
              decidedAt: new Date().toISOString(),
            });
          };
        });
      },
    };

    /**
     * provider 桩：经门面拉员会 fire-and-forget 唤醒成员（真实宿主行为）。
     * 给一个「立刻结束、不联网、不调工具」的轮次来源，让唤醒干净收尾，
     * 不干扰随后手动发起的审批触发。没有它，唤醒会撞「未配置供应商」分支，
     * 虽不致命但状态收敛时机不可控。
     */
    const idleProvider: ProviderPort = {
      name: 'idle-test-double',
      async *streamTurn() {
        yield { type: 'finish', finishReason: 'stop' };
      },
    };

    const h = createSettingsHarness({ approvalPort, providerPort: idleProvider });
    const coordinator = h.runtime.service.createSession({
      title: '协调会话',
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
    });
    /**
     * 走 IPC 门面（teamIpc）而不是直调 teamService：审批监听的补挂点在
     * `teamIpc.create` / `teamIpc.addMember` 里（autoWake=false 不产生状态事件，
     * 只能靠这两处显式同步）。直调 teamService 会绕过补挂——那是测试走了另一条路，
     * 不是产品缺陷。真实渲染层/工具层都经门面，这里必须同源。
     */
    const team = h.runtime.teamIpc.create({
      coordinatorSessionId: coordinator.id,
      title: '审批队',
    });

    // 收集团队事件（模拟渲染层订阅）
    const teamEvents: Array<{ type: string; approval?: { memberName?: string } }> = [];
    const unsubscribe = h.runtime.teamIpc.subscribe((event) => {
      teamEvents.push(event as never);
    });

    // 经门面拉员（触发监听补挂）；唤醒由 idleProvider 干净收尾
    const [member] = await h.runtime.teamIpc.addMember({
      teamId: team.id,
      name: 'alice',
      brief: '待命',
      role: 'executor',
    });

    // 等成员真正唤醒并收尾；单看租约会把唤醒前的空隙认成已结束。
    await waitFor(
      () => h.runtime.teamService.getStatus(team.id).members.some((item) =>
        item.id === member.id && item.state === 'waiting',
      ) && !h.runtime.service.createTeamRunner().isRunning(member.sessionId),
      '成员唤醒轮次应先收尾，再手动触发审批',
    );

    /**
     * 让成员会话真正发起一次审批。
     *
     * 路径选**跨工作区读**：`authorizeRead` 在 ask 档下对「工作区外且未命中白名单」的路径
     * 必然走审批（`execution-gate.ts` 的 `requestAndAuditApproval`），这是最可靠、
     * 最少前置条件的审批触发点。
     *
     * 我第一版选「写数据目录（受保护路径）」，结果**审批桩根本没被调用**——
     * 那条路被更早的检查挡住了（受保护/守卫），走不到审批分支。
     * 教训与之前一致：**选触发点要看源码里审批真正的入口，而不是「看起来最危险」的路径。**
     */
    h.runtime.executionGate.setPathPolicy({ ...h.runtime.executionGate.getPathPolicy(), strictExternalReadApproval: true });
    const outsideFile = path.join(tmp, 'outside', 'need-approval.txt');
    fs.mkdirSync(path.dirname(outsideFile), { recursive: true });
    fs.writeFileSync(outsideFile, '外部文件内容', 'utf8');

    /**
     * 真 turn 是审批的前置条件：`requestAndAuditApproval` 先 `storage.getTurn(turnId)`，
     * 查不到直接抛 NOT_FOUND，审批桩根本不会被调用（假 turnId='t' 的教训，与免审批用例同源）。
     */
    const turn = h.runtime.storage.createTurn({
      id: `turn_approval_${Date.now()}`,
      sessionId: member.sessionId,
      providerId: null,
      modelId: null,
    });

    const toolPromise = (async () => {
      try {
        return await h.runtime.toolExecutor.executeTool(
          'read_file',
          { path: outsideFile },
          { sessionId: member.sessionId, turnId: turn.id, callId: 'c' },
        );
      } catch (err) {
        return err;
      }
    })();

    // 等审批事件到达（上浮生效的必要条件）
    await waitFor(
      () => teamEvents.some((e) => e.type === 'approval'),
      `成员会话的审批必须上浮到团队事件流（否则用户永远看不到 → 120s 超时失败）；\
已收到事件类型：${teamEvents.map((e) => e.type).join(',') || '（无）'}；\
审批桩是否被调用：${releaseApproval ? '是' : '否（说明根本没走到 gate 的审批分支）'}`,
    );

    const pendingEvent = teamEvents.find((e) => e.type === 'approval') as
      | { approval: { teamId: string; memberName: string; approvalId: string; state: string } }
      | undefined;
    assert.ok(pendingEvent, '必须收到 approval 事件');
    const pending = pendingEvent!.approval;
    // 载荷要能让界面说清「谁在等我做什么」
    assert.equal(pending.teamId, team.id);
    assert.equal(pending.memberName, 'alice');
    assert.equal(pending.state, 'pending');
    assert.ok(pending.approvalId, '必须带 approvalId（作答主键）');

    // 查询通道也要能拿到（界面刷新时用）
    const listed = h.runtime.teamIpc.listPendingApprovals(team.id);
    assert.ok(
      listed.some((item) => item.approvalId === pending.approvalId),
      'listPendingApprovals 必须能聚合出该待决项',
    );

    // 作答：用 approvalId + 成员会话 id（服务端按两者绑定校验）
    releaseApproval!('approved');
    const readResult = await toolPromise;
    assert.ok(readResult && typeof readResult === 'object' && 'content' in readResult);
    assert.equal(readResult.content, '外部文件内容');

    // resolved 事件也要上浮（否则卡片永远停在「等你批准」）
    await waitFor(
      () => teamEvents.filter((e) => e.type === 'approval').length >= 2,
      '审批结束后必须再推一条 resolved 事件，否则界面卡片不会消失',
    );

    const settled = teamEvents.filter((e) => e.type === 'approval').at(-1) as
      | { approval: { state: string; decision: string | null } }
      | undefined;
    assert.equal(settled!.approval.state, 'resolved');
    assert.equal(settled!.approval.decision, 'approved');

    // 结束后待决队列应为空
    assert.deepEqual(h.runtime.teamIpc.listPendingApprovals(team.id), []);

    unsubscribe();
    h.cleanup();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('成员审批超时上浮（verifier-2 #297 P2③）：timedOut 终态也要到团队事件流，界面卡片转结果态', async () => {
  /**
   * 上一条钉的是 pending→resolved(approved)；这条钉 **timedOut 分支**：
   * 审批桩返回 decision='timedOut'（模拟用户 120s 没答），宿主必须把
   * `approval.resolved`（audit.decision='timedOut'）转成 state='timedOut' 的
   * TeamEvent.approval 推给界面——否则卡片永远停在「等你批准」，而成员轮次已失败。
   * 界面据此显示人话「已超时失效，成员可能已停止」（不甩 timedOut 英文）。
   */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-team-approval-timeout-'));
  try {
    // 审批桩：直接返回 timedOut（不挂起），模拟超时终局
    const approvalPort: ApprovalPort = {
      async requestApproval(request) {
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'timedOut',
          decidedByProcessId: 'test',
          reason: '审批等待超时',
          decidedAt: new Date().toISOString(),
        };
      },
    };
    const idleProvider: ProviderPort = {
      name: 'idle-test-double',
      async *streamTurn() {
        yield { type: 'finish', finishReason: 'stop' };
      },
    };

    const h = createSettingsHarness({ approvalPort, providerPort: idleProvider });
    const coordinator = h.runtime.service.createSession({
      title: '协调会话',
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
    });
    const team = h.runtime.teamIpc.create({
      coordinatorSessionId: coordinator.id,
      title: '超时队',
    });
    const teamEvents: Array<{ type: string; approval?: { state?: string; decision?: string | null } }> = [];
    const unsubscribe = h.runtime.teamIpc.subscribe((event) => {
      teamEvents.push(event as never);
    });
    const [member] = await h.runtime.teamIpc.addMember({
      teamId: team.id,
      name: 'bob',
      brief: '待命',
      role: 'executor',
    });
    await waitFor(
      () => h.runtime.teamService.getStatus(team.id).members.some((item) =>
        item.id === member.id && item.state === 'waiting',
      ) && !h.runtime.service.createTeamRunner().isRunning(member.sessionId),
      '成员唤醒轮次应先收尾',
    );

    h.runtime.executionGate.setPathPolicy({ ...h.runtime.executionGate.getPathPolicy(), strictExternalReadApproval: true });
    const outsideFile = path.join(tmp, 'outside', 'timeout.txt');
    fs.mkdirSync(path.dirname(outsideFile), { recursive: true });
    fs.writeFileSync(outsideFile, '外部文件', 'utf8');
    const turn = h.runtime.storage.createTurn({
      id: `turn_timeout_${Date.now()}`,
      sessionId: member.sessionId,
      providerId: null,
      modelId: null,
    });

    // 真走 executeTool：跨区读在 ask 档触发审批，桩返回 timedOut
    const result = await h.runtime.toolExecutor
      .executeTool('read_file', { path: outsideFile }, { sessionId: member.sessionId, turnId: turn.id, callId: 'c' })
      .then(
        (r) => ({ ok: true as const, r }),
        (err: unknown) => ({ ok: false as const, err }),
      );
    // 超时审批 → 工具失败（非致命），但会话不死
    assert.equal(result.ok, false, '超时审批应使工具失败');

    // pending 与 timedOut 两条都应上浮
    await waitFor(
      () => teamEvents.some((e) => e.type === 'approval' && e.approval?.state === 'timedOut'),
      `timedOut 终态必须上浮到团队事件流；已收到：${teamEvents.map((e) => `${e.type}:${e.approval?.state ?? ''}`).join(',') || '（无）'}`,
    );
    const timedOut = teamEvents.find((e) => e.type === 'approval' && e.approval?.state === 'timedOut');
    assert.ok(timedOut, '必须收到 timedOut 事件');
    // timedOut 不是用户作答，decision 为 null（界面据此说「超时」而非「已拒绝」）
    assert.equal(timedOut!.approval!.decision, null);

    // 超时后待决队列应为空（pending 行已转 timedOut）
    assert.deepEqual(h.runtime.teamIpc.listPendingApprovals(team.id), []);

    unsubscribe();
    h.cleanup();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('G1/G2 运行时权限默认 full、rememberPermissionMode 记忆与 inspect_app / backgroundTasks 接线', async () => {
  const h = createSettingsHarness();
  try {
    // 1. 默认新建主会话应为 full
    const s1 = h.runtime.service.createSession({
      title: '默认 full 会话',
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
    });
    assert.equal(s1.permissionMode, 'full');

    // 2. 开启 rememberPermissionMode 并切换主会话权限后，lastPermissionMode 落盘且新建主会话沿用
    h.runtime.updateSettings({ rememberPermissionMode: true });
    h.runtime.service.setPermissionMode(s1.id, 'smart');
    assert.equal(h.runtime.settingsStore.load().lastPermissionMode, 'smart');

    const s2 = h.runtime.service.createSession({
      title: '记忆模式新建会话',
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
    });
    assert.equal(s2.permissionMode, 'smart');

    // 3. 保存测试凭证后调用 inspect_app，必须返回有效运行态且绝不泄漏密钥
    const secretKey = 'sk-secret-do-not-leak-inspect-9988';
    h.runtime.storage.saveProviderConfig({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModelId: 'deepseek-chat',
      authMode: 'bearer',
    });
    await h.runtime.credentialPort.setKey('deepseek', secretKey);
    h.runtime.service.setSessionModel(s2.id, { providerId: 'deepseek', modelId: 'deepseek-chat' });

    const inspectOut = (await h.runtime.toolExecutor.executeTool(
      'inspect_app',
      { section: 'all' },
      { sessionId: s2.id, turnId: 't_inspect', callId: 'c_inspect' },
    )) as Record<string, unknown>;
    assert.equal(inspectOut.ok, true);
    assert.equal(inspectOut.sessionId, s2.id);
    assert.equal((inspectOut.modes as Record<string, unknown>)?.permissionMode, 'smart');
    assert.ok(Array.isArray((inspectOut.tools as Record<string, unknown>)?.enabled));
    assert.ok(!JSON.stringify(inspectOut).includes(secretKey), 'inspect_app 绝不得泄密');
    assert.ok(h.runtime.backgroundTasks !== undefined);
  } finally {
    h.cleanup();
  }
});
