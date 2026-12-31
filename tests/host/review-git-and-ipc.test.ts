import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import type { ProviderPort, ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { spillToolOutput } from '../../src/core/tools/tool-output-spill.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import { registerDesktopIpcHandlers, type IpcMainLike, type IpcTargetWebContents } from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import * as reviewGit from '../../src/host/review-git.js';
import { codeReviewStateKey, type CodeReviewReport, type ReviewProgressEvent } from '../../src/shared/contracts.js';
import { createIpcTestHarness, waitFor } from './ipc-test-harness.js';

const tempDirs: string[] = [];
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const controller = new AbortController();
const { collectReviewGitDiff, getReviewGitContext } = reviewGit;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function removeDirWithRetry(dir: string): Promise<void> {
  const delays = [100, 150, 250, 400, 600, 800, 900, 900];
  for (let attempt = 0; ; attempt++) {
    try {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return;
      await fs.promises.rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const wait = delays[attempt];
      if (process.platform !== 'win32' || wait === undefined) throw error;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') throw error;
      await delay(wait);
    }
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', '-c', 'core.longpaths=true', ...args], {
    cwd,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
}

function initRepo(): string {
  const root = makeTempDir('jsll-review-git-');
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Review Test');
  git(root, 'config', 'user.email', 'review@example.invalid');
  fs.writeFileSync(path.join(root, 'src.ts'), 'export const value = 1;\n', 'utf8');
  git(root, 'add', 'src.ts');
  git(root, 'commit', '-m', 'initial');
  return root;
}

function reviewOutput(): string {
  return JSON.stringify({
    overallVerdict: 'request_changes',
    overallExplanation: 'A confirmed regression needs a fix.',
    overallConfidence: 0.9,
    findings: [{
      title: 'Guard the changed branch',
      body: 'The changed branch returns before releasing the lock.',
      priority: 'P1',
      confidence: 0.92,
      codeLocation: { filePath: 'src.ts', startLine: 1, endLine: 1 },
    }],
  });
}

function createReviewProvider(gate?: Promise<void>): ProviderPort {
  return {
    name: 'isolated-review-test-provider',
    async *streamTurn(request: ProviderTurnRequest, signal: AbortSignal): AsyncIterable<ProviderStreamChunk> {
      if (gate) await gate;
      if (signal.aborted) return;
      yield {
        type: 'usage',
        usage: {
          callId: request.callId,
          role: 'main',
          providerId: request.providerId,
          modelId: request.modelId,
          status: 'completed',
          inputTokens: 8,
          outputTokens: 4,
          createdAt: '2026-12-05T00:00:00.000Z',
        },
      };
      yield { type: 'text-delta', delta: reviewOutput() };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
}

function sseResponse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function toolCallFrame(name: string, args: Record<string, unknown>): Array<Record<string, unknown>> {
  return [
    { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
}

function createReviewHarness(providerPort?: ProviderPort, fetchImpl?: typeof fetch, initGit = true) {
  const tmp = makeTempDir('jsll-review-ipc-');
  const dataDir = path.join(tmp, 'data');
  const workspaceDir = path.join(tmp, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'src.ts'), 'export const value = 1;\n', 'utf8');
  if (initGit) {
    git(workspaceDir, 'init', '-b', 'main');
    git(workspaceDir, 'config', 'user.name', 'Review Test');
    git(workspaceDir, 'config', 'user.email', 'review@example.invalid');
    git(workspaceDir, 'add', 'src.ts');
    git(workspaceDir, 'commit', '-m', 'initial');
  }
  const stubGit = initGit ? null : vi.spyOn(reviewGit, 'collectReviewGitDiff').mockResolvedValue({
    isGitRepo: true, repoTopLevel: workspaceDir, headSha: null, dirtyDigest: null, branch: 'main',
    summary: '', diffText: '', truncatedFiles: [], omittedBinaryFiles: [], untrackedFiles: [],
  });

  const runtime = createTestHostRuntime({
    kind: 'desktop',
    explicitDataDir: dataDir,
    workspaceRoots: [workspaceDir],
    providerPort,
    ...(fetchImpl ? { fetchImpl } : {}),
    credentialPort: {
      hasKey: async () => true,
      getKey: async () => 'review-test-placeholder',
      setKey: async () => {},
      deleteKey: async () => {},
    },
    allowAutoEdit: true,
    env: { ...process.env, JIUSHILILU_TEST_ENV_CREDENTIAL: '0' },
  });
  const rendererHtmlPath = path.join(tmp, 'renderer', 'index.html');
  const rendererFileUrl = new URL(`file://${rendererHtmlPath.replace(/\\/g, '/')}`).href;
  const mainFrame = { url: rendererFileUrl };
  const sentEvents: Array<{ channel: string; payload: unknown }> = [];
  const webContents: IpcTargetWebContents = {
    id: 701,
    mainFrame,
    getURL: () => rendererFileUrl,
    send(channel, payload) { sentEvents.push({ channel, payload }); },
    isDestroyed: () => false,
  };
  const handlers = new Map<string, (event: IpcInvokeEventLike, ...args: unknown[]) => unknown>();
  const ipcMain: IpcMainLike = {
    handle(channel, listener) { handlers.set(channel, listener); },
    removeHandler(channel) { handlers.delete(channel); },
  };
  const router = registerDesktopIpcHandlers({
    ipcMain,
    service: runtime.service,
    team: runtime.teamIpc,
    mcp: runtime.mcpManager,
    getWindowWebContents: () => webContents,
    allowedOriginConfig: { rendererHtmlPath },
    hostActions: {
      getAppInfo: () => runtime.getAppInfo(),
      pickDirectory: async () => ({ canceled: true, path: null }),
      pickWallpaperVideo: async () => ({ canceled: true, token: null }),
      getSettings: () => runtime.getSettings(),
      updateSettings: (patch) => runtime.updateSettings(patch),
      getExtraRoots: () => runtime.getSettings().extraRoots ?? [],
      listAvailableShells: () => runtime.listAvailableShells(),
      listModelMetadata: (providerId) => runtime.listModelMetadata(providerId),
      refreshProviderModels: (providerId) => runtime.refreshProviderModels(providerId),
      testProviderConnection: () => { throw new Error('not needed'); },
      probeProviderProtocols: () => { throw new Error('not needed'); },
      getPendingApprovals: (sessionId) => runtime.getPendingApprovals(sessionId),
      copyText: (text) => runtime.copyText(text),
      copyImage: () => runtime.copyImage({ path: '' }),
      openExternal: async () => {},
      pickAttachmentFiles: async () => ({ canceled: true, paths: [] }),
      savePastedImage: async () => ({ path: null, error: 'not needed' }),
      minimizeWindow: () => {},
      toggleMaximizeWindow: () => false,
      closeWindow: () => {},
      isWindowMaximized: () => false,
      setTitleBarOverlayColors: () => {},
    },
  });
  const session = runtime.service.createSession({ title: '审查会话', workspaceRoot: workspaceDir });
  runtime.storage.setSessionModel(session.id, { providerId: 'deepseek', modelId: 'deepseek-flash' });
  const invoke = <T>(channel: string, arg?: unknown, sender = webContents): Promise<IpcEnvelope<T>> => {
    const handler = handlers.get(channel);
    assert.ok(handler, `未注册通道 ${channel}`);
    return Promise.resolve(handler({ sender, senderFrame: sender.mainFrame }, arg)) as Promise<IpcEnvelope<T>>;
  };
  return {
    runtime,
    workspaceDir,
    sessionId: session.id,
    sentEvents,
    webContents,
    invoke,
    cleanupWindow: router.cleanupWebContentsSubscriptions,
    disposeRouter: router.dispose,
    async cleanup() {
      stubGit?.mockRestore();
      router.dispose();
      runtime.dispose();
      await removeDirWithRetry(tmp);
    },
  };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await removeDirWithRetry(dir);
});

afterAll(() => {
  controller.abort();
  disposeWin32HandleWorker();
});

describe('宿主 Git 审查采集', () => {
  test('采集已跟踪修改、中文未跟踪文件并产生确定性脏摘要', async () => {
    const root = initRepo();
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src.ts'), 'export const value = 2;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'src', '中文模块.ts'), 'export const 中文 = true;\n', 'utf8');

    const first = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: controller.signal });
    const second = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: controller.signal });
    assert.equal(first.isGitRepo, true);
    assert.equal(first.headSha, git(root, 'rev-parse', 'HEAD'));
    assert.match(first.dirtyDigest ?? '', /^v2:[a-f0-9]{64}$/);
    assert.equal(first.dirtyDigest, second.dirtyDigest);
    assert.equal((await getReviewGitContext(root)).dirtyDigest, first.dirtyDigest);
    assert.match(first.diffText, /src\/中文模块\.ts/);
    assert.match(first.diffText, /src\.ts/);
    assert.equal(first.diffText.includes('\\'), false);
    assert.ok(Buffer.byteLength(first.diffText, 'utf8') <= 120 * 1024);
    assert.deepEqual(first.truncatedFiles, []);

    fs.writeFileSync(path.join(root, 'src', '中文模块.ts'), 'export const 中文 = false;\n', 'utf8');
    const changed = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: controller.signal });
    assert.notEqual(changed.dirtyDigest, first.dirtyDigest);
  });

  test('不把无 NUL 的二进制正文当作文本差异', async () => {
    const root = initRepo();
    fs.writeFileSync(path.join(root, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]));
    const tracked = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: controller.signal });
    assert.equal(tracked.diffText.includes('PNG'), false);
    assert.ok(tracked.truncatedFiles.includes('image.png'));
    assert.equal(tracked.changedFiles?.includes('image.png'), false);

    fs.writeFileSync(path.join(root, 'archive.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]));
    const untracked = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: controller.signal });
    assert.equal(untracked.diffText.includes('PK'), false);
    assert.ok(untracked.truncatedFiles.includes('archive.zip'));
    assert.ok(untracked.omittedBinaryFiles.includes('archive.zip'));
  });

  test('单个文件超过 Git 补丁上限时跳过该文件并继续采集普通变更', async () => {
    const root = initRepo();
    fs.writeFileSync(path.join(root, 'src.ts'), 'x'.repeat(9 * 1024 * 1024));
    fs.writeFileSync(path.join(root, 'small.ts'), 'export const small = true;\n');
    const diff = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: controller.signal });
    assert.deepEqual(diff.truncatedFiles, ['src.ts']);
    assert.deepEqual(diff.changedFiles, ['small.ts']);
    assert.match(diff.diffText, /export const small/);
  });

  test('64 KiB 未跟踪文件边界按 UTF-8 字节精确执行', async () => {
    const root = initRepo();
    fs.writeFileSync(path.join(root, 'exact.txt'), 'x'.repeat(64 * 1024), 'utf8');
    const over = 'x'.repeat(64 * 1024 + 1);
    fs.writeFileSync(path.join(root, 'over.txt'), over, 'utf8');
    const multibyte = '界'.repeat(21_846);
    assert.ok(Buffer.byteLength(multibyte, 'utf8') > 64 * 1024);
    fs.writeFileSync(path.join(root, 'multibyte.txt'), multibyte, 'utf8');

    const bundle = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: controller.signal });
    assert.ok(bundle.changedFiles?.includes('exact.txt'));
    assert.ok(bundle.truncatedFiles.includes('over.txt'));
    assert.ok(bundle.truncatedFiles.includes('multibyte.txt'));
    assert.ok(Buffer.byteLength(bundle.diffText, 'utf8') <= 120 * 1024);
  });

  test('工作区为仓库子目录时只采集该子目录改动并对齐相对路径', async () => {
    const root = initRepo();
    const workspaceRoot = path.join(root, 'packages', 'app');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, 'nested.ts'), 'export const nested = 1;\n', 'utf8');
    git(root, 'add', 'packages/app/nested.ts');
    git(root, 'commit', '-m', 'nested');
    fs.writeFileSync(path.join(workspaceRoot, 'nested.ts'), 'export const nested = 2;\n', 'utf8');
    fs.writeFileSync(path.join(workspaceRoot, 'untracked.ts'), 'export const untracked = 3;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'src.ts'), 'export const value = 99;\n', 'utf8');

    const bundle = await collectReviewGitDiff({ workspaceRoot, target: { kind: 'uncommitted' }, signal: controller.signal });
    assert.equal(bundle.isGitRepo, true);
    assert.deepEqual(bundle.changedFiles, ['nested.ts', 'untracked.ts']);
    assert.deepEqual(bundle.untrackedFiles, ['untracked.ts']);
    assert.match(bundle.diffText, /nested = 2/);
    assert.match(bundle.diffText, /untracked = 3/);
    assert.doesNotMatch(bundle.diffText, /value = 99/);
    assert.doesNotMatch(bundle.diffText, /packages\/app\//);
  });

  test('二进制、凭证与符号链接跳过且不泄漏正文', async () => {
    const root = initRepo();
    fs.writeFileSync(path.join(root, 'image.bin'), Buffer.from([0, 1, 2, 3, 0, 9]));
    fs.writeFileSync(path.join(root, '.env'), 'SECRET_TOKEN=do-not-leak\n', 'utf8');
    fs.writeFileSync(path.join(root, 'private.pem'), 'PRIVATE_KEY=do-not-leak\n', 'utf8');
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'secret\n', 'utf8');
    const outside = makeTempDir('jsll-review-link-target-');
    fs.writeFileSync(path.join(outside, 'linked.ts'), 'LINK_SECRET=do-not-leak\n', 'utf8');
    fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

    const bundle = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: controller.signal });
    assert.doesNotMatch(bundle.diffText, /do-not-leak|LINK_SECRET|secret/);
    for (const skipped of ['image.bin', '.env', 'private.pem', 'package-lock.json', 'node_modules/pkg/index.js', 'linked/linked.ts']) {
      assert.ok(bundle.truncatedFiles.includes(skipped), `未记录跳过路径 ${skipped}: ${JSON.stringify(bundle)}`);
    }
    assert.ok(bundle.omittedBinaryFiles.includes('image.bin'));
  });

  test('按分支与提交采集差异并拒绝危险 ref', async () => {
    const root = initRepo();
    git(root, 'checkout', '-b', 'feature');
    fs.writeFileSync(path.join(root, 'src.ts'), 'export const value = 3;\n', 'utf8');
    git(root, 'commit', '-am', 'feature');
    const head = git(root, 'rev-parse', 'HEAD');

    const byBranch = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'baseBranch', baseBranch: 'main' }, signal: controller.signal });
    assert.match(byBranch.diffText, /value = 3/);
    assert.equal(byBranch.headSha, head);
    const byCommit = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'commit', sha: head }, signal: controller.signal });
    assert.match(byCommit.diffText, /value = 3/);
    const byRootCommit = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'commit', sha: git(root, 'rev-list', '--max-parents=0', 'HEAD') }, signal: controller.signal });
    assert.match(byRootCommit.diffText, /value = 1/);

    for (const ref of ['--exec=whoami', 'a..b', 'bad ref', 'bad@{0', 'bad\u0000ref']) {
      await expect(collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'baseBranch', baseBranch: ref }, signal: controller.signal })).rejects.toThrow();
    }
    await expect(collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'commit', sha: '--help' }, signal: controller.signal })).rejects.toThrow();
  });

  test('未出生 HEAD 对比空树并采集暂存与未跟踪改动', async () => {
    const root = makeTempDir('jsll-review-unborn-');
    git(root, 'init', '-b', 'main');
    fs.writeFileSync(path.join(root, 'staged.ts'), 'staged\n', 'utf8');
    git(root, 'add', 'staged.ts');
    fs.writeFileSync(path.join(root, 'untracked.ts'), 'untracked\n', 'utf8');
    const bundle = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: controller.signal });
    assert.equal(bundle.headSha, null);
    assert.match(bundle.diffText, /staged\.ts/);
    assert.match(bundle.diffText, /untracked\.ts/);
    assert.equal(bundle.summary.includes(EMPTY_TREE), false);
  });

  test('非 Git 目录返回空上下文，custom 仍可运行而 uncommitted 被拒', async () => {
    const root = makeTempDir('jsll-review-no-git-');
    fs.writeFileSync(path.join(root, 'a.ts'), 'a\n', 'utf8');
    const context = await getReviewGitContext(root);
    assert.deepEqual(context, {
      isGitRepo: false,
      branch: null,
      defaultBaseBranch: null,
      branches: [],
      recentCommits: [],
      hasUncommitted: false,
    });
    const bundle = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: controller.signal });
    assert.equal(bundle.isGitRepo, false);
    assert.equal(bundle.diffText, '');
    const custom = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'custom', instructions: 'inspect' }, signal: controller.signal });
    assert.equal(custom.isGitRepo, false);
    assert.equal(custom.diffText, '');

    const h = createReviewHarness(createReviewProvider());
    try {
      const nonGit = makeTempDir('jsll-review-ipc-no-git-');
      fs.writeFileSync(path.join(nonGit, 'a.ts'), 'a\n', 'utf8');
      const other = h.runtime.service.createSession({ title: '非 Git', workspaceRoot: nonGit });
      h.runtime.storage.setSessionModel(other.id, { providerId: 'deepseek', modelId: 'deepseek-flash' });
      const rejected = await h.invoke(IPC_CHANNELS.REVIEW_START, { sessionId: other.id, target: { kind: 'uncommitted' } });
      assert.equal(rejected.ok, false);
      const accepted = await h.invoke<CodeReviewReport>(IPC_CHANNELS.REVIEW_START, {
        sessionId: other.id,
        target: { kind: 'custom', instructions: 'Inspect the supplied context.' },
      });
      assert.equal(accepted.ok, true, JSON.stringify(accepted));
    } finally {
      await h.cleanup();
    }
  });

  test('Git 上下文包含分支、默认基线、近期提交与脏状态，分离头分支为 null', async () => {
    const root = initRepo();
    fs.writeFileSync(path.join(root, 'src.ts'), 'dirty\n', 'utf8');
    const dirtyContext = await getReviewGitContext(root);
    assert.equal(dirtyContext.isGitRepo, true);
    assert.equal(dirtyContext.branch, 'main');
    assert.equal(dirtyContext.defaultBaseBranch, 'main');
    assert.ok(dirtyContext.branches.includes('main'));
    assert.equal(dirtyContext.hasUncommitted, true);
    assert.equal(dirtyContext.recentCommits[0]?.subject, 'initial');

    git(root, 'checkout', '--detach', 'HEAD');
    const detached = await getReviewGitContext(root);
    assert.equal(detached.branch, null);
    assert.ok(detached.branches.includes('main'));
    assert.equal(detached.recentCommits.length, 1);
    assert.equal(detached.hasUncommitted, true);
  });

  test('自定义关闭未提交采集时仅保留元数据，开启时与 uncommitted 一致', async () => {
    const root = initRepo();
    fs.writeFileSync(path.join(root, 'src.ts'), 'changed\n', 'utf8');
    const disabled = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'custom', instructions: 'x', includeUncommittedDiff: false }, signal: controller.signal });
    assert.equal(disabled.diffText, '');
    assert.deepEqual(disabled.changedFiles, []);
    assert.equal(disabled.headSha, git(root, 'rev-parse', 'HEAD'));
    assert.match(disabled.dirtyDigest ?? '', /^v2:[a-f0-9]{64}$/);
    const enabled = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'custom', instructions: 'x', includeUncommittedDiff: true }, signal: controller.signal });
    assert.match(enabled.diffText, /changed/);
  });
});

describe('审查 IPC 与隔离运行态', () => {
  test('完整审查回路、进度推送、状态更新与主会话零污染', async () => {
    const provider = createReviewProvider();
    const streamSpy = vi.spyOn(provider, 'streamTurn');
    const h = createReviewHarness(provider);
    try {
      const subscribe = await h.invoke<{ subscribed: boolean }>(IPC_CHANNELS.REVIEW_SUBSCRIBE);
      assert.deepEqual(subscribe, { ok: true, data: { subscribed: true } });
      const started = await h.invoke<CodeReviewReport>(IPC_CHANNELS.REVIEW_START, {
        sessionId: h.sessionId,
        target: { kind: 'uncommitted' },
        replyLocale: 'zh-CN',
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(streamSpy.mock.calls.length, 1, '须经过真实隔离 provider，而非主会话执行链');
      assert.equal(h.runtime.storage.listTurns(h.sessionId).length, 0, '前提校准：主会话本来就没有轮次');
      assert.equal(h.runtime.service.listPendingApprovals(h.sessionId).length, 0, '前提校准：本来没有审批卡');
      const report = started.data;
      assert.equal(report.sessionId, h.sessionId);
      assert.equal(report.model.modelId, 'deepseek-flash');
      assert.equal(report.findings.length, 1);
      assert.equal(h.runtime.storage.listMessages(h.sessionId).length, 0);
      assert.equal(h.runtime.storage.listTurns(h.sessionId).length, 0);
      assert.equal(h.runtime.storage.listApprovalAudits(h.sessionId).length, 0);
      assert.equal(h.runtime.storage.listUsageRecords(h.sessionId).length, 1);
      assert.equal(h.runtime.storage.listUsageRecords(h.sessionId)[0]?.role, 'auxiliary');
      assert.equal(h.runtime.storage.listUsageRecords(h.sessionId)[0]?.turnId, null);
      assert.deepEqual(h.runtime.service.listPendingApprovals(h.sessionId), []);

      await waitFor(() => h.sentEvents.some((item) => item.channel === IPC_CHANNELS.REVIEW_EVENT), '审查事件未推送');
      const events = h.sentEvents
        .filter((item) => item.channel === IPC_CHANNELS.REVIEW_EVENT)
        .flatMap((item) => (item.payload as { events?: ReviewProgressEvent[] }).events ?? []);
      assert.deepEqual(events.map((event) => event.phase), ['collecting_diff', 'inspecting', 'finalizing', 'completed']);
      assert.equal(events.at(-1)?.report?.id, report.id);

      const listed = await h.invoke<CodeReviewReport[]>(IPC_CHANNELS.REVIEW_GET_REPORTS, { sessionId: h.sessionId });
      assert.equal(listed.ok, true);
      if (!listed.ok) throw new Error('报告读取失败');
      assert.equal(listed.data[0]?.id, report.id);
      const findingId = listed.data[0]!.findings[0]!.id;
      const updated = await h.invoke<{ updated: boolean }>(IPC_CHANNELS.REVIEW_UPDATE_FINDING_STATUS, {
        sessionId: h.sessionId,
        reportId: report.id,
        findingId,
        status: 'sent_to_fix',
      });
      assert.deepEqual(updated, { ok: true, data: { updated: true } });
      const after = await h.invoke<CodeReviewReport[]>(IPC_CHANNELS.REVIEW_GET_REPORTS, { sessionId: h.sessionId });
      assert.equal(after.ok, true);
      if (!after.ok) throw new Error('状态更新后报告读取失败');
      assert.equal(after.data[0]?.findings[0]?.status, 'sent_to_fix');
      assert.ok(h.runtime.storage.getAppState(codeReviewStateKey(h.sessionId)));

      const context = await h.invoke<{ isGitRepo: boolean }>(IPC_CHANNELS.REVIEW_GET_GIT_CONTEXT, { sessionId: h.sessionId });
      assert.equal(context.ok, true);
      if (context.ok) assert.equal(context.data.isGitRepo, true);
      const cancelled = await h.invoke<{ cancelled: boolean }>(IPC_CHANNELS.REVIEW_CANCEL, { sessionId: h.sessionId });
      assert.deepEqual(cancelled, { ok: true, data: { cancelled: false } });
    } finally {
      await h.cleanup();
    }
  });

  test('真实隔离 provider 通过 IPC 执行只读工具且不污染主会话', async () => {
    const requests: Array<{ tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: string }> }> = [];
    let mainSpillId: string;
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as (typeof requests)[number];
      requests.push(body);
      if (requests.length === 1) return sseResponse(toolCallFrame('list_dir', { path: '.' }));
      if (body.messages.at(-1)?.role === 'tool') {
        const toolOutput = JSON.parse(body.messages.at(-1)!.content) as { ok?: boolean; entries?: { path: string }[] };
        if (requests.length === 2) {
          assert.equal(toolOutput.ok, true, body.messages.at(-1)!.content);
          assert.ok(toolOutput.entries?.some(entry => entry.path === 'src.ts'));
          return sseResponse(toolCallFrame('read_tool_output', { spillId: mainSpillId }));
        }
        assert.equal(toolOutput.ok, false, '审查不能回查主会话的外置工具输出');
        assert.doesNotMatch(body.messages.at(-1)!.content, /main-only output/);
        return sseResponse([
          { choices: [{ index: 0, delta: { role: 'assistant', content: reviewOutput() }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } },
        ]);
      }
      throw new Error(`非预期的真实审查请求 roles=${body.messages.map((message) => message.role).join(',')}`);
    });
    const h = createReviewHarness(undefined, fetchImpl, false);
    try {
      mainSpillId = spillToolOutput(h.runtime.layout.storageDir, h.sessionId, 'main-only output').spillId;
      h.runtime.storage.saveProviderConfig({
        id: 'review-compat',
        name: 'Review Compatible',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:19887/v1',
        defaultModelId: 'review-model',
      });
      h.runtime.storage.setSessionModel(h.sessionId, { providerId: 'review-compat', modelId: 'review-model' });
      const started = await h.invoke<CodeReviewReport>(IPC_CHANNELS.REVIEW_START, {
        sessionId: h.sessionId,
        target: { kind: 'uncommitted' },
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(requests.length, 3, '必须经过独立 GenericMultiProtocolProvider 的真实工具请求');
      assert.deepEqual(requests[0]?.tools.map((tool) => tool.function.name).sort(), [
        'find_files', 'list_dir', 'read_file', 'read_tool_output', 'search_code',
      ]);
      const usage = h.runtime.storage.listUsageRecords(h.sessionId);
      assert.equal(usage.length, 3);
      assert.ok(usage.every((record) => record.role === 'auxiliary' && record.turnId === null));
      assert.deepEqual(h.runtime.storage.listMessages(h.sessionId), []);
      assert.deepEqual(h.runtime.storage.listTurns(h.sessionId), []);
      assert.deepEqual(h.runtime.storage.listApprovalAudits(h.sessionId), []);
      assert.deepEqual(h.runtime.service.listPendingApprovals(h.sessionId), []);
      assert.equal(fs.readdirSync(h.runtime.layout.storageDir).some(name => name.startsWith('review-output-')), false);
    } finally {
      await h.cleanup();
    }
  });

  test('取消在途审查且不产生报告或主会话轮次', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const provider = createReviewProvider(gate);
    const originalStreamTurn = provider.streamTurn.bind(provider);
    provider.streamTurn = (request, signal) => {
      markStarted();
      return originalStreamTurn(request, signal);
    };
    const h = createReviewHarness(provider, undefined, false);
    try {
      const pending = h.invoke(IPC_CHANNELS.REVIEW_START, { sessionId: h.sessionId, target: { kind: 'uncommitted' } });
      await started;
      assert.equal(h.runtime.storage.listTurns(h.sessionId).length, 0, '前提校准：主会话本来就没有轮次');
      assert.equal(h.runtime.service.listPendingApprovals(h.sessionId).length, 0, '前提校准：本来没有审批卡');
      const cancelled = await h.invoke<{ cancelled: boolean }>(IPC_CHANNELS.REVIEW_CANCEL, { sessionId: h.sessionId });
      assert.deepEqual(cancelled, { ok: true, data: { cancelled: true } });
      const result = await pending;
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, 'ABORTED');
      assert.deepEqual(h.runtime.reviewService.listReports(h.sessionId), []);
      assert.equal(h.runtime.storage.listMessages(h.sessionId).length, 0);
      assert.equal(h.runtime.storage.listTurns(h.sessionId).length, 0);
    } finally {
      release();
      await h.cleanup();
    }
  });

  test('永久删除会话清理审查状态，clearSessionReviews 同时取消并清空', async () => {
    const h = createReviewHarness(createReviewProvider(), undefined, false);
    try {
      const first = await h.invoke<CodeReviewReport>(IPC_CHANNELS.REVIEW_START, { sessionId: h.sessionId, target: { kind: 'uncommitted' } });
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.ok(h.runtime.storage.getAppState(codeReviewStateKey(h.sessionId)));
      h.runtime.service.deleteSession({ sessionId: h.sessionId, permanent: true });
      assert.deepEqual(h.runtime.storage.getAppState(codeReviewStateKey(h.sessionId)), { version: 1, reports: [] });

      const second = h.runtime.service.createSession({ title: '清除验收', workspaceRoot: h.workspaceDir });
      h.runtime.storage.setSessionModel(second.id, { providerId: 'deepseek', modelId: 'deepseek-flash' });
      const started = await h.invoke<CodeReviewReport>(IPC_CHANNELS.REVIEW_START, { sessionId: second.id, target: { kind: 'uncommitted' } });
      assert.equal(started.ok, true);
      h.runtime.clearSessionReviews(second.id);
      assert.deepEqual(h.runtime.reviewService.listReports(second.id), []);
      assert.equal(JSON.stringify(h.runtime.storage.getAppState(codeReviewStateKey(second.id))), JSON.stringify({ version: 1, reports: [] }));
    } finally {
      await h.cleanup();
    }
  });

  test('拒绝未授权发送方、非法 Zod 载荷与缺失会话', async () => {
    const h = createReviewHarness(createReviewProvider());
    try {
      const invalid = await h.invoke(IPC_CHANNELS.REVIEW_START, { sessionId: h.sessionId, target: { kind: 'uncommitted' }, injected: true });
      assert.equal(invalid.ok, false);
      if (!invalid.ok) assert.equal(invalid.error.code, 'VALIDATION_ERROR');
      const missing = await h.invoke(IPC_CHANNELS.REVIEW_START, { sessionId: 'missing-session', target: { kind: 'uncommitted' } });
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.error.code, 'NOT_FOUND');
      const unauthorized = await h.invoke(IPC_CHANNELS.REVIEW_GET_REPORTS, { sessionId: h.sessionId }, {
        ...h.webContents,
        id: 999,
      });
      assert.equal(unauthorized.ok, false);
      if (!unauthorized.ok) assert.equal(unauthorized.error.code, 'APPROVAL_DENIED');
      const badStatus = await h.invoke(IPC_CHANNELS.REVIEW_UPDATE_FINDING_STATUS, {
        sessionId: h.sessionId,
        reportId: 'r',
        findingId: 'f',
        status: 'invented',
      });
      assert.equal(badStatus.ok, false);
      assert.equal(h.runtime.storage.listMessages(h.sessionId).length, 0);
    } finally {
      await h.cleanup();
    }
  });

  test('断网策略关闭且无授权处理器时 fail-closed，不借主会话审批', async () => {
    const tmp = makeTempDir('jsll-review-no-network-');
    const dataDir = path.join(tmp, 'data');
    const workspaceDir = path.join(tmp, 'workspace');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');
    git(workspaceDir, 'init', '-b', 'main');
    const fetchImpl = vi.fn<typeof fetch>();
    const runtime = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: dataDir,
      workspaceRoots: [workspaceDir],
      fetchImpl,
      env: { ...process.env, JIUSHILILU_TEST_ENV_CREDENTIAL: '1' },
    });
    try {
      runtime.updateSettings({ networkAutoApprove: false, networkAllowedProviders: [] });
      const session = runtime.service.createSession({ title: '断网审查', workspaceRoot: workspaceDir });
      runtime.storage.setSessionModel(session.id, { providerId: 'deepseek', modelId: 'deepseek-flash' });
      const events: ReviewProgressEvent[] = [];
      const unsubscribe = runtime.reviewService.subscribe((event) => events.push(event));
      try {
        await expect(runtime.reviewService.startReview({
          sessionId: session.id,
          workspaceRoot: workspaceDir,
          target: { kind: 'custom', instructions: 'Inspect' },
          model: { providerId: 'deepseek', modelId: 'deepseek-flash' },
        })).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
        assert.equal(fetchImpl.mock.calls.length, 0);
        assert.equal(events.at(-1)?.phase, 'failed');
        assert.equal(runtime.storage.listTurns(session.id).length, 0);
        assert.equal(runtime.storage.listApprovalAudits(session.id).length, 0);
      } finally {
        unsubscribe();
      }
    } finally {
      runtime.dispose();
    }
  });

  test('关闭自动联网且没有审批器时拒绝真实审查请求', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => sseResponse([
      { choices: [{ index: 0, delta: { role: 'assistant', content: reviewOutput() }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } },
    ]));
    const h = createReviewHarness(undefined, fetchImpl);
    try {
      h.runtime.storage.saveProviderConfig({
        id: 'review-compat',
        name: 'Review Compatible',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:19887/v1',
        defaultModelId: 'review-model',
      });
      h.runtime.storage.setSessionModel(h.sessionId, { providerId: 'review-compat', modelId: 'review-model' });
      h.runtime.updateSettings({ networkAutoApprove: false, networkAllowedProviders: [] });
      const rejected = await h.invoke(IPC_CHANNELS.REVIEW_START, {
        sessionId: h.sessionId,
        target: { kind: 'uncommitted' },
      });
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      if (!rejected.ok) assert.equal(rejected.error.code, 'APPROVAL_DENIED');
      assert.equal(fetchImpl.mock.calls.length, 0);
      assert.deepEqual(h.runtime.storage.listMessages(h.sessionId), []);
      assert.deepEqual(h.runtime.storage.listTurns(h.sessionId), []);
      assert.equal(h.runtime.storage.listApprovalAudits(h.sessionId).length, 0);
      assert.deepEqual(h.runtime.service.listPendingApprovals(h.sessionId), []);
    } finally {
      await h.cleanup();
    }
  });

  test('命令注册表包含 review 且内置总数为 14', async () => {
    const h = createIpcTestHarness();
    try {
      const result = await h.invoke<{ commands: Array<{ command: string; actionId: string | null }> }>(IPC_CHANNELS.COMMAND_LIST_OVERVIEW, {
        workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.data.commands.filter((item) => item.actionId !== null).length, 14);
      assert.equal(result.data.commands.find((item) => item.command === 'review')?.actionId, 'open_review');
      assert.equal(result.data.commands.find((item) => item.command === 'ext')?.actionId, 'open_external_cli');
    } finally {
      h.cleanup();
    }
  });
});
