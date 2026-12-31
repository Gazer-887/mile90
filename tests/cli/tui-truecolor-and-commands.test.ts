import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { expect, test, vi } from 'vitest';
import { runInteractiveTui } from '../../src/cli/tui/app.js';
import { runCli } from '../../src/cli/index.js';
import { ComposerDraft } from '../../src/cli/tui/input-engine.js';
import { formatTuiStatus, TuiRenderer } from '../../src/cli/tui/renderer.js';
import { displayWidth } from '../../src/cli/tui/terminal-width.js';
import {
  parseSandboxBlockedToolMessage, resolveInitialWorkspace,
} from '../../src/cli/tui/workspace.js';
import { MODEL_METADATA_CACHE_APP_STATE_KEY } from '../../src/core/provider/generic-provider.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { createTestHostRuntime, type HostAppRuntime } from '../../src/host/app-runtime.js';
import type {
  Message, RunEvent, Session, SessionDetail, SessionUsageSummary, Turn,
} from '../../src/shared/contracts.js';
import { createChunkedSseResponse, InMemoryCredentialPort } from '../provider/sse-fixtures.js';

const status = {
  session: '新会话', workspace: 'project (main)', model: 'deepseek-v4.1-flash', effort: 'high',
  permission: 'full' as const, context: 0.35, contextMax: 1_000_000, tokens: 1_000,
  cost: null, cache: 0.94, outputRate: 68, state: 'idle' as const,
};

test('开场首屏：居中双色 MILE90、居中标语与分割线、紧凑三行摘要与回退提示', () => {
  const frames: string[] = [];
  const renderer = new TuiRenderer((text) => frames.push(text), () => ({ columns: 120, rows: 30 }),
    { colorMode: 'truecolor' });
  renderer.appendWelcome({
    workspace: 'D:\\demo-workspace',
    git: ' (feat/local-workbench)',
    mcp: 2,
    skills: 14,
    lastSession: '全站界面精修',
    notes: ['已从 C:\\Windows\\System32 回退到默认工作区启动（--cwd 可指定工作区）'],
  });
  renderer.render({ draft: new ComposerDraft(), status });
  const output = frames.join('');
  const plain = stripVTControlCharacters(output);
  expect(output).toContain('\x1b[38;2;242;238;238m');
  expect(output).toContain('\x1b[38;2;201;181;194m');
  expect(plain).toContain('███╗   ███╗');
  const lines = plain.split(/\r?\n/);
  const logo = lines.find((line) => line.includes('███╗   ███╗'))!;
  expect(logo.length - logo.trimStart().length)
    .toBe(Math.floor((120 - displayWidth(logo.trim())) / 2));
  const slogan = lines.find((line) => line.includes('九十里路  ·  一切都会越来越好'))!;
  expect(slogan.length - slogan.trimStart().length).toBe(Math.floor((120 - displayWidth(slogan.trim())) / 2));
  const divider = lines.find((line) => line.trim().startsWith('──────'))!;
  expect(divider.trim()).toHaveLength(54);
  expect(divider.length - divider.trimStart().length).toBe(Math.floor((120 - 54) / 2));
  expect(plain).toContain('目录  D:\\demo-workspace (feat/local-workbench)');
  expect(plain).toContain('环境  2 MCP · 14 技能');
  expect(plain).toContain('上次会话  全站界面精修 (/resume)');
  expect(plain).toContain('开始  直接输入任务 · /model · /resume · /guide · Ctrl+/ 速查');
  expect(plain).toContain('回退到默认工作区');
  expect(plain).toContain('› 输入任务，/ 命令，@ 文件或子智能体');
});

test('NO_COLOR 与 ANSI-16 优雅降级，不输出真彩序列也不依赖 ⚡ 图标', () => {
  for (const mode of ['none', 'ansi16'] as const) {
    const frames: string[] = [];
    const renderer = new TuiRenderer((text) => frames.push(text), () => ({ columns: 120, rows: 8 }),
      { colorMode: mode });
    renderer.render({ draft: new ComposerDraft(), status });
    const output = frames.join('');
    expect(output).not.toContain('\x1b[38;2;');
    expect(output).not.toContain('\x1b[48;2;');
    expect(output).toContain('68 t/s');
    expect(output).not.toContain('⚡');
    if (mode === 'none') {
      expect(output).not.toMatch(new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m'));
    } else {
      expect(output).toContain('\x1b[95m');
      expect(output).toContain('● 极速');
    }
  }
});

test('System32 启动安全回退默认工作区，显式 --cwd 始终尊重用户', () => {
  const resolution = resolveInitialWorkspace({
    processCwd: 'C:\\Windows\\System32',
    defaultWorkspaceDir: 'D:\\Jiushililu\\default-workspace',
    platform: 'win32',
    systemRoot: 'C:\\Windows',
  });
  expect(resolution.workspace).toBe(path.resolve('D:\\Jiushililu\\default-workspace'));
  expect(resolution.fallbackFrom).toBe(path.resolve('C:\\Windows\\System32'));
  expect(resolveInitialWorkspace({
    explicitCwd: 'C:\\Windows\\System32',
    processCwd: 'C:\\Windows\\System32',
    defaultWorkspaceDir: 'D:\\Jiushililu\\default-workspace',
    platform: 'win32',
    systemRoot: 'C:\\Windows',
  })).toEqual({ workspace: path.resolve('C:\\Windows\\System32') });
  expect(resolveInitialWorkspace({
    processCwd: 'D:\\demo-workspace',
    defaultWorkspaceDir: 'D:\\Jiushililu\\default-workspace',
    platform: 'win32',
    systemRoot: 'C:\\Windows',
  })).toEqual({ workspace: path.resolve('D:\\demo-workspace') });
  expect(resolveInitialWorkspace({
    processCwd: '/home/alice/project',
    defaultWorkspaceDir: '/home/alice/default-workspace',
    platform: 'linux',
  })).toEqual({ workspace: path.resolve('/home/alice/project') });
});

test('只把明确标注 sandboxBlocked 的 run_command 结果视为可直跑重试', () => {
  const content = JSON.stringify({
    phase: 'result',
    input: { command: 'npm', args: ['install'], cwd: 'D:\\demo-workspace' },
    output: { sandboxBlocked: true, effectiveCwd: 'D:\\demo-workspace' },
  });
  expect(parseSandboxBlockedToolMessage(content)).toEqual({
    command: 'npm install', cwd: 'D:\\demo-workspace',
  });
  expect(parseSandboxBlockedToolMessage(JSON.stringify({ output: { sandboxBlocked: false } }))).toBeUndefined();
  expect(parseSandboxBlockedToolMessage(JSON.stringify({ output: { sandboxBlocked: true } }))).toBeUndefined();
  expect(parseSandboxBlockedToolMessage('not-json')).toBeUndefined();
});

interface TerminalOptions {
  prepare?: (runtime: HostAppRuntime, workspace: string) => string | void;
  model?: string;
  env?: NodeJS.ProcessEnv;
  columns?: number;
}

function startTerminal(options: TerminalOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-tui-visual-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'work');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n');
  let sessionId: string | undefined;
  const runtime = createTestHostRuntime({ kind: 'desktop', explicitDataDir: dataDir });
  try {
    const model = options.model ?? 'normal';
    runtime.storage.saveProviderConfig({
      id: 'local', name: '离线测试', protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:19999/v1', defaultModelId: model, models: [model],
    });
    sessionId = options.prepare?.(runtime, workspace) || undefined;
  } finally {
    runtime.dispose();
  }
  const stdin = Object.assign(new PassThrough(), { setRawMode: vi.fn(), isRaw: false });
  const stdout = Object.assign(new PassThrough(), { columns: options.columns ?? 180, rows: 24 });
  const signals = new EventEmitter();
  let output = '';
  let errors = '';
  stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'zh_CN.UTF-8' };
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const credentialPort = new InMemoryCredentialPort();
  void credentialPort.setKey('local', 'fake-key');
  const argv = ['tui', '--data-dir', dataDir, '--cwd', workspace,
    '--provider', 'local', '--model', options.model ?? 'normal'];
  if (sessionId) argv.push('--session', sessionId);
  const done = runCli(argv, {
    io: { isTTY: true, stderr: (text) => { errors += text; } },
    tui: { stdin, stdout, signals },
    testMode: true,
    env,
    credentialPort,
    fetchImpl: async () => createChunkedSseResponse([
      { data: { choices: [{ delta: { content: '收到' }, finish_reason: 'stop' }] } },
      { data: '[DONE]' },
    ]),
  });
  return {
    workspace, stdin, signals, done,
    read: () => output,
    errors: () => errors,
    key: (text: string) => stdin.write(text),
    wait: (text: string, since = 0) => vi.waitFor(() => expect(output.slice(since), errors).toContain(text), {
      interval: 20, timeout: 8_000,
    }),
    async cleanup() {
      stdin.end();
      await done;
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    },
  };
}

test('/model 从持久化模型元数据缓存列出真实模型、上下文窗口与思考档', async () => {
  const terminal = startTerminal({
    prepare: (runtime) => {
      runtime.storage.setAppState(MODEL_METADATA_CACHE_APP_STATE_KEY, {
        version: 1,
        providers: {
          local: [
            {
              providerId: 'local', modelId: 'deepseek-v4.1-flash', displayName: 'DeepSeek V4.1 Flash',
              contextWindowTokens: 1_000_000, reasoningEfforts: ['low', 'medium', 'high'],
              defaultReasoningEffort: 'high', supportsStreaming: true, supportsReasoning: true,
              supportsToolCalling: true, pricing: null,
            },
            {
              providerId: 'local', modelId: 'small-model', displayName: 'Small',
              contextWindowTokens: 128_000, reasoningEfforts: null,
              defaultReasoningEffort: null, supportsStreaming: true, supportsReasoning: false,
              supportsToolCalling: true, pricing: null,
            },
          ],
        },
      });
    },
  });
  try {
    await terminal.wait('● 极速');
    terminal.key('/model\r');
    await terminal.wait('DeepSeek V4.1 Flash (deepseek-v4.1-flash)');
    const output = stripVTControlCharacters(terminal.read());
    expect(output).toContain('1M');
    expect(output).toContain('low/medium/high');
    expect(output).toContain('Small (small-model)');
    expect(output).toContain('128K');
    expect(output).toContain('无思考');
    terminal.key('\x1b');
    terminal.key('/quit\r');
    expect(await terminal.done, terminal.errors()).toBe(0);
  } finally {
    await terminal.cleanup();
  }
});

test('/cost 无定价显示未定价，CNY 按配置汇率换算', async () => {
  const unpriced = startTerminal({
    prepare: (runtime, workspace) => {
      const session = runtime.service.createSession({
        workspaceRoot: workspace, permissionMode: 'ask', title: '未定价会话',
      });
      const turn = runtime.storage.createTurn({
        id: 'turn_unpriced', sessionId: session.id, providerId: 'local', modelId: 'normal',
      });
      runtime.service.recordUsage({
        callId: 'call_unpriced', sessionId: session.id, turnId: turn.id, role: 'main',
        providerId: 'local', modelId: 'normal', status: 'completed',
        inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500,
        contextInputTokens: 1_000, contextWindowTokens: 128_000, createdAt: new Date().toISOString(),
      });
      return session.id;
    },
  });
  try {
    await unpriced.wait('已打开会话');
    unpriced.key('/cost\r');
    await unpriced.wait('未定价');
    expect(unpriced.read()).not.toContain('$0.0000');
    unpriced.key('/quit\r');
    expect(await unpriced.done, unpriced.errors()).toBe(0);
  } finally {
    await unpriced.cleanup();
  }

  const cny = startTerminal({
    model: 'deepseek-v4.1-flash',
    prepare: (runtime, workspace) => {
      runtime.updateSettings({
        usageMonthlyBudget: { amount: null, currency: 'CNY' },
        usdToCnyRate: 7.2,
      });
      const session = runtime.service.createSession({
        workspaceRoot: workspace, permissionMode: 'ask', title: '人民币会话',
      });
      const turn = runtime.storage.createTurn({
        id: 'turn_cny', sessionId: session.id, providerId: 'local', modelId: 'deepseek-v4.1-flash',
      });
      runtime.service.recordUsage({
        callId: 'call_cny', sessionId: session.id, turnId: turn.id, role: 'main',
        providerId: 'local', modelId: 'deepseek-v4.1-flash', status: 'completed',
        inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000,
        contextInputTokens: 10_000, contextWindowTokens: 1_000_000, createdAt: new Date().toISOString(),
      });
      return session.id;
    },
  });
  try {
    await cny.wait('已打开会话');
    cny.key('/cost\r');
    await cny.wait('¥');
    const output = stripVTControlCharacters(cny.read());
    expect(output).toMatch(/¥0\.0[0-9]/);
    expect(output).not.toContain('未定价');
    cny.key('/quit\r');
    expect(await cny.done, cny.errors()).toBe(0);
  } finally {
    await cny.cleanup();
  }
});

test('窄终端底栏折叠缓存率、输出速率与思考档，保留权限与上下文', () => {
  const frames: string[] = [];
  const renderer = new TuiRenderer((text) => frames.push(text), () => ({ columns: 60, rows: 12 }),
    { colorMode: 'truecolor' });
  renderer.render({ draft: new ComposerDraft(), status });
  const plain = stripVTControlCharacters(frames.at(-1)!).split('\n')
    .map((line) => line.includes('\u0007') ? line.slice(line.indexOf('\u0007') + 1) : line);
  const bar = plain.find((line) => line.includes('极速'))!;
  expect(bar).toContain('● 极速');
  expect(bar).toContain('○ 35%');
  expect(bar).not.toContain('≡');
  expect(bar).not.toContain('t/s');
  expect(bar).not.toContain('高');
  for (const line of plain) expect(displayWidth(line)).toBeLessThanOrEqual(59);
});

function createRetryRuntime(workspace: string, directStdout = 'installed') {
  const iso = new Date().toISOString();
  const session: Session = {
    id: 'session-retry', projectId: null, title: '沙箱重试', workspaceRoot: workspace,
    status: 'idle', permissionMode: 'ask', activeTurnId: null, draftText: '', draftUpdatedAt: null,
    kind: 'main', parentSessionId: null, providerId: 'local', modelId: 'normal',
    routeGroupId: null, workMode: 'chat', archivedAt: null, pinnedAt: null, starredAt: null,
    sectionId: null, deletedAt: null, createdAt: iso, updatedAt: iso,
  };
  const turn: Turn = {
    id: 'turn_retry', sessionId: session.id, seq: 1, status: 'running',
    providerId: 'local', modelId: 'normal', startedAt: iso, endedAt: null, error: null,
  };
  const message: Message = {
    id: 'msg_tool_turn_retry_call_1', sessionId: session.id, turnId: turn.id, seq: 1,
    role: 'tool', content: JSON.stringify({
      phase: 'result', toolName: 'run_command',
      input: { command: 'npm', args: ['install'], cwd: workspace },
      output: { sandboxBlocked: true, effectiveCwd: workspace },
    }), reasoning: null, reasoningVisible: false, toolCallId: 'call_1',
    toolName: 'run_command', status: 'completed', createdAt: iso, updatedAt: iso,
  };
  const total = {
    callCount: 0, inputTokens: null, outputTokens: null, cacheReadTokens: null,
    cacheWriteTokens: null, reasoningTokens: null, totalTokens: null, cacheHitRate: null,
  };
  const usage: SessionUsageSummary = {
    sessionId: session.id, total, main: total, auxiliary: total,
    latestMainTokensPerSecond: null, averageMainTokensPerSecond: null,
    contextWindow: {
      modelId: null, providerId: null, usedTokens: null, maxTokens: null,
      utilizationRatio: null, cacheReadTokens: null, uncachedInputTokens: null,
    },
    byTurn: {},
  };
  const detail: SessionDetail = {
    session, orchestrator: null, turns: [], messages: [], events: [], fileChanges: [],
    approvalAudits: [], usage, todos: [], goal: null, genuiPanels: [], queuedMessages: [],
    queuePaused: null, messageFeedback: {},
  };
  let listener: ((event: RunEvent) => void) | undefined;
  let retried = 0;
  let stops = 0;
  const stoppedIds: string[] = [];
  const storage = {
    getAppState: () => null,
    setAppState: () => undefined,
    listUsageRecords: () => [],
    listProviderConfigs: () => [],
    getProviderConfig: () => null,
    getSessionLease: () => null,
    getSession: (id: string) => id === session.id ? session : null,
    listMessages: (id: string) => id === session.id ? [message] : [],
    acquireSessionLease: () => ({
      acquired: true,
      lease: {
        sessionId: session.id, holderProcessId: 'fake-process', leaseToken: 'lease-token',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      },
    }),
    heartbeatSessionLease: () => true,
    releaseSessionLease: () => undefined,
  };
  const service = {
    processId: 'fake-process',
    listSessions: () => [session],
    getSession: (id: string) => id === session.id ? session : null,
    getSessionDetail: () => detail,
    subscribe: (_id: string, callback: (event: RunEvent) => void) => {
      listener = callback;
      return () => { listener = undefined; };
    },
    getSessionUsage: () => usage,
    listQueuedMessages: () => [],
    listTodos: () => [],
    stop: (id: string) => {
      stops += 1;
      stoppedIds.push(id);
      return { stopped: false, activeTurnId: null };
    },
    executeCommandDirect: async () => {
      retried += 1;
      return {
        ok: true, exitCode: 0, stdout: directStdout, stderr: '', durationMs: 12,
        sandboxed: true, sandboxMode: 'direct',
      };
    },
  };
  const settings = {
    locale: 'zh-CN', defaultPermissionMode: 'ask', defaultProviderId: 'local', defaultModelId: 'normal',
    defaultReasoningEffort: null, modelRouteGroups: [], usdToCnyRate: 7.2,
    usageMonthlyBudget: { amount: null, currency: 'USD' }, defaultWorkspaceDir: null,
    orchestrator: { enabled: false, planner: null, executor: null },
  };
  const runtime = {
    layout: { baseDataDir: path.join(workspace, '..', 'data'), defaultWorkspaceDir: workspace },
    storage, service,
    getSettings: () => settings,
    getDefaultWorkspaceDir: () => workspace,
    mcpManager: { listOverview: () => ({ servers: [] }) },
    skillRegistry: { listAvailableSkills: () => [] },
    backgroundTasks: { list: () => [] },
    respondApproval: () => undefined,
  } as unknown as HostAppRuntime;
  return {
    runtime, sessionId: session.id,
    turn, message,
    emit: (event: RunEvent) => listener?.(event),
    retried: () => retried,
    stops: () => stops,
    stoppedIds: () => stoppedIds.slice(),
  };
}

test('沙箱拦截命令在框上弹出 Ctrl+R 直跑重试并回写输出', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-tui-retry-'));
  const workspace = path.join(root, 'work');
  fs.mkdirSync(workspace);
  const fake = createRetryRuntime(workspace);
  const stdin = Object.assign(new PassThrough(), { setRawMode: vi.fn(), isRaw: false });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 20 });
  const signals = new EventEmitter();
  let output = '';
  const errors = '';
  stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const done = runInteractiveTui({
    runtime: fake.runtime,
    stdin, stdout, signals, env: { ...process.env, LC_ALL: 'zh_CN.UTF-8' },
    sessionId: fake.sessionId,
  });
  try {
    await vi.waitFor(() => expect(output, errors).toContain('已打开会话'), { interval: 20, timeout: 8_000 });
    fake.emit({
      id: 'evt_turn_started', seq: 1, sessionId: fake.sessionId, turnId: fake.turn.id,
      callId: null, owner: { kind: 'main', id: null, label: null },
      type: 'turn.started', payload: { turn: fake.turn }, createdAt: new Date().toISOString(),
    });
    fake.emit({
      id: 'evt_tool_done', seq: 2, sessionId: fake.sessionId, turnId: fake.turn.id,
      callId: 'call_1', owner: { kind: 'main', id: 'call_1', label: 'run_command' },
      type: 'message.completed', payload: { message: fake.message },
      createdAt: new Date().toISOString(),
    });
    await vi.waitFor(() => expect(output.slice(-6_000), errors).toContain('Ctrl+R 直跑重试'),
      { interval: 20, timeout: 8_000 });
    stdin.write('\x12');
    await vi.waitFor(() => expect(output.slice(-6_000), errors).toContain('installed'),
      { interval: 20, timeout: 8_000 });
    expect(fake.retried()).toBe(1);
    fake.emit({
      id: 'evt_turn_completed', seq: 3, sessionId: fake.sessionId, turnId: fake.turn.id,
      callId: null, owner: { kind: 'main', id: null, label: null },
      type: 'turn.completed',
      payload: { turn: { ...fake.turn, status: 'completed', endedAt: new Date().toISOString() } },
      createdAt: new Date().toISOString(),
    });
    stdin.write('/quit\r');
    expect(await done, errors).toBe(0);
  } finally {
    stdin.end();
    await done.catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  }
});

test('/status 在超大列宽下也不会抛 RangeError，内部按 4K 列封顶', () => {
  const text = formatTuiStatus(status, Number.MAX_SAFE_INTEGER, false);
  expect(displayWidth(text)).toBeLessThanOrEqual(4095);
  expect(stripVTControlCharacters(text)).toContain('35%');
  expect(() => formatTuiStatus(status, Number.NaN)).not.toThrow();
  expect(() => formatTuiStatus(status, -1)).not.toThrow();
});

test('/status 用真实窗口宽度渲染非空上下文比例而不崩', async () => {
  const terminal = startTerminal({
    columns: 100,
    prepare: (runtime, workspace) => {
      const session = runtime.service.createSession({
        workspaceRoot: workspace, permissionMode: 'full', title: '状态栏会话',
      });
      const turn = runtime.storage.createTurn({
        id: 'turn_status', sessionId: session.id, providerId: 'local', modelId: 'normal',
      });
      runtime.service.recordUsage({
        callId: 'call_status', sessionId: session.id, turnId: turn.id, role: 'main',
        providerId: 'local', modelId: 'normal', status: 'completed',
        inputTokens: 350_000, outputTokens: 500, totalTokens: 350_500,
        contextInputTokens: 350_000, contextWindowTokens: 1_000_000,
        createdAt: new Date().toISOString(),
      });
      return session.id;
    },
  });
  try {
    await terminal.wait('已打开会话');
    const start = terminal.read().length;
    terminal.key('/status\r');
    await terminal.wait('极速', start);
    const output = stripVTControlCharacters(terminal.read().slice(start));
    expect(output).toContain('○ 35%');
    const bar = output.split(/\r?\n/).find((line) => line.includes('极速'));
    expect(bar).toBeTruthy();
    expect(displayWidth(bar!)).toBeLessThanOrEqual(99);
    terminal.key('/quit\r');
    expect(await terminal.done, terminal.errors()).toBe(0);
  } finally {
    await terminal.cleanup();
  }
});

test('Ctrl+R 直跑重试输出会剥离 ANSI 控制序列', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-tui-retry-ansi-'));
  const workspace = path.join(root, 'work');
  fs.mkdirSync(workspace);
  const fake = createRetryRuntime(workspace, '\x1b[31mRED\x1b[0m\x1b[2Jdone');
  const stdin = Object.assign(new PassThrough(), { setRawMode: vi.fn(), isRaw: false });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 20 });
  const signals = new EventEmitter();
  let output = '';
  const errors = '';
  stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const done = runInteractiveTui({
    runtime: fake.runtime,
    stdin, stdout, signals, env: { ...process.env, LC_ALL: 'zh_CN.UTF-8' },
    sessionId: fake.sessionId,
  });
  try {
    await vi.waitFor(() => expect(output, errors).toContain('已打开会话'), { interval: 20, timeout: 8_000 });
    fake.emit({
      id: 'evt_turn_started_ansi', seq: 1, sessionId: fake.sessionId, turnId: fake.turn.id,
      callId: null, owner: { kind: 'main', id: null, label: null },
      type: 'turn.started', payload: { turn: fake.turn }, createdAt: new Date().toISOString(),
    });
    fake.emit({
      id: 'evt_tool_done_ansi', seq: 2, sessionId: fake.sessionId, turnId: fake.turn.id,
      callId: 'call_1', owner: { kind: 'main', id: 'call_1', label: 'run_command' },
      type: 'message.completed', payload: { message: fake.message },
      createdAt: new Date().toISOString(),
    });
    await vi.waitFor(() => expect(output.slice(-6_000), errors).toContain('Ctrl+R 直跑重试'),
      { interval: 20, timeout: 8_000 });
    stdin.write('\x12');
    await vi.waitFor(() => expect(stripVTControlCharacters(output.slice(-6_000)), errors).toContain('RED'),
      { interval: 20, timeout: 8_000 });
    expect(output.slice(-6_000)).not.toContain('\x1b[31m');
    expect(output.slice(-6_000)).not.toContain('\x1b[2J');
    fake.emit({
      id: 'evt_turn_completed_ansi', seq: 3, sessionId: fake.sessionId, turnId: fake.turn.id,
      callId: null, owner: { kind: 'main', id: null, label: null },
      type: 'turn.completed',
      payload: { turn: { ...fake.turn, status: 'completed', endedAt: new Date().toISOString() } },
      createdAt: new Date().toISOString(),
    });
    stdin.write('/quit\r');
    expect(await done, errors).toBe(0);
  } finally {
    stdin.end();
    await done.catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  }
});

test('重试横幅存在时 Esc 仍立即停止运行中的轮次，空闲时才清除横幅', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-tui-esc-stop-'));
  const workspace = path.join(root, 'work');
  fs.mkdirSync(workspace);
  const fake = createRetryRuntime(workspace);
  const stdin = Object.assign(new PassThrough(), { setRawMode: vi.fn(), isRaw: false });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 20 });
  const signals = new EventEmitter();
  let output = '';
  const errors = '';
  stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const done = runInteractiveTui({
    runtime: fake.runtime,
    stdin, stdout, signals, env: { ...process.env, LC_ALL: 'zh_CN.UTF-8' },
    sessionId: fake.sessionId,
  });
  try {
    await vi.waitFor(() => expect(output, errors).toContain('已打开会话'), { interval: 20, timeout: 8_000 });
    fake.emit({
      id: 'evt_turn_started_esc', seq: 1, sessionId: fake.sessionId, turnId: fake.turn.id,
      callId: null, owner: { kind: 'main', id: null, label: null },
      type: 'turn.started', payload: { turn: fake.turn }, createdAt: new Date().toISOString(),
    });
    fake.emit({
      id: 'evt_tool_done_esc', seq: 2, sessionId: fake.sessionId, turnId: fake.turn.id,
      callId: 'call_1', owner: { kind: 'main', id: 'call_1', label: 'run_command' },
      type: 'message.completed', payload: { message: fake.message },
      createdAt: new Date().toISOString(),
    });
    await vi.waitFor(() => expect(output.slice(-6_000), errors).toContain('Ctrl+R 直跑重试'),
      { interval: 20, timeout: 8_000 });
    stdin.write('\x1b');
    await vi.waitFor(() => expect(fake.stops(), errors).toBe(1), { interval: 20, timeout: 8_000 });
    expect(fake.stoppedIds()).toEqual([fake.sessionId]);
    fake.emit({
      id: 'evt_turn_stopped_esc', seq: 3, sessionId: fake.sessionId, turnId: fake.turn.id,
      callId: null, owner: { kind: 'main', id: null, label: null },
      type: 'turn.stopped',
      payload: { turn: { ...fake.turn, status: 'stopped', endedAt: new Date().toISOString() }, reason: null },
      createdAt: new Date().toISOString(),
    });
    await vi.waitFor(() => expect(stripVTControlCharacters(output.slice(-6_000)), errors).toContain('已停止当前轮次'),
      { interval: 20, timeout: 8_000 });
    // 空闲时第二次 Esc 清除横幅；此后 Ctrl+R 不得再触发直跑。
    stdin.write('\x1b');
    await vi.waitFor(() => expect(fake.stops(), errors).toBe(1), { interval: 20, timeout: 2_000 });
    stdin.write('\x12');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fake.retried()).toBe(0);
    stdin.write('/quit\r');
    expect(await done, errors).toBe(0);
  } finally {
    stdin.end();
    await done.catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  }
});

