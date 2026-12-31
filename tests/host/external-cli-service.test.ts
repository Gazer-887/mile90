import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_CLI_OFFICIAL_PRESETS,
  ExternalCliService,
  normalizeRelativePath,
  type ExternalCliEvent,
} from '../../src/main/external-cli-service.js';
import {
  DEFAULT_EXTERNAL_CLI_SETTINGS,
  type ExternalCliAgentProfile,
  type ExternalCliSettings,
} from '../../src/shared/desktop.js';

class FakeChild extends EventEmitter {
  readonly pid = 4242;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = null;
  kill = vi.fn();
}

interface SpawnCall {
  file: string;
  args: string[];
  options: { cwd?: string; env?: Record<string, string>; windowsVerbatimArguments?: boolean };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function profile(overrides: Partial<ExternalCliAgentProfile> = {}): ExternalCliAgentProfile {
  return {
    id: 'fake',
    name: 'Fake CLI',
    executable: process.execPath,
    presetId: null,
    rolePreset: 'builder',
    extraArgs: [],
    supportsResume: false,
    envAllowlist: [],
    enabled: true,
    ...overrides,
  };
}

function makeSettings(
  overrides: Partial<ExternalCliSettings> = {},
  profiles: ExternalCliAgentProfile[] = [profile()],
): ExternalCliSettings {
  return { ...DEFAULT_EXTERNAL_CLI_SETTINGS, profiles, ...overrides };
}

function makeSpawn(sink: SpawnCall[], child: FakeChild): (
  file: string,
  args: readonly string[],
  options: SpawnCall['options'],
) => never {
  return (file, args, options) => {
    sink.push({ file, args: [...args], options });
    return child as never;
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor timed out');
}

function serviceFor(options: {
  settings?: ExternalCliSettings;
  sink?: SpawnCall[];
  child?: FakeChild;
  envSource?: NodeJS.ProcessEnv;
  clock?: { now(): number };
  events?: ExternalCliEvent[];
  workspaceRoot?: string;
  worktreeRoot?: string;
  progressThrottleMs?: number;
  killProcessTree?: (pid: number, child: never) => Promise<void>;
  confirmDispatch?: () => Promise<'deny' | 'once' | 'session'>;
} = {}): { service: ExternalCliService; sink: SpawnCall[]; child: FakeChild; events: ExternalCliEvent[] } {
  const sink = options.sink ?? [];
  const child = options.child ?? new FakeChild();
  const events = options.events ?? [];
  const service = new ExternalCliService({
    settingsProvider: () => options.settings ?? makeSettings(),
    ...(options.workspaceRoot ? { workspaceRootProvider: () => options.workspaceRoot! } : {}),
    ...(options.worktreeRoot ? { worktreeRoot: options.worktreeRoot } : {}),
    envSource: options.envSource ?? { PATH: process.env.PATH ?? '', PATHEXT: process.env.PATHEXT ?? '.EXE' },
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.progressThrottleMs ? { progressThrottleMs: options.progressThrottleMs } : {}),
    ...(options.killProcessTree ? { killProcessTree: options.killProcessTree as never } : {}),
    confirmDispatch: options.confirmDispatch ?? (async () => 'session'),
    spawnChild: makeSpawn(sink, child),
    onEvent: (event) => events.push(event),
  });
  return { service, sink, child, events };
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响断言
    }
  }
});

describe('官方注册表与本地扫描', () => {
  it('七个官方预设齐全，扫描只查文件存在性、绝不执行被扫描的程序', async () => {
    expect(EXTERNAL_CLI_OFFICIAL_PRESETS.map((preset) => preset.id)).toEqual([
      'codex', 'claude', 'gemini', 'kimi', 'minimax', 'zcode', 'opencode',
    ]);

    const binDir = makeTempDir('jsll-ext-bin-');
    const marker = path.join(binDir, 'executed.marker');
    // 若扫描执行了这个 .bat，marker 就会被写出来。
    fs.writeFileSync(
      path.join(binDir, 'claude.bat'),
      `@echo off\r\n echo executed > "${marker}"\r\n`,
      'utf8',
    );
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings(),
      envSource: { PATH: binDir, PATHEXT: '.EXE;.BAT;.CMD' },
      spawnChild: () => {
        throw new Error('scan must never spawn');
      },
    });

    const items = service.scanInstalled();
    const claude = items.find((item) => item.id === 'claude');
    const codex = items.find((item) => item.id === 'codex');
    expect(items.filter((item) => item.official)).toHaveLength(7);
    expect(claude?.detected).toBe(true);
    expect(claude?.resolvedPath?.toLowerCase()).toBe(path.join(binDir, 'claude.bat').toLowerCase());
    expect(codex?.detected).toBe(false);
    expect(codex?.resolvedPath).toBeNull();
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('自定义档案也出现在扫描结果里且标记为非官方：scanInstalled 只查 PATH 不认 PATH 外绝对路径', () => {
    const binDir = makeTempDir('jsll-ext-custom-bin-');
    fs.writeFileSync(path.join(binDir, 'custom-on-path.cmd'), '@echo off\r\n', 'utf8');
    const outsideDir = makeTempDir('jsll-ext-custom-out-');
    const outsideExe = path.join(outsideDir, 'outside.exe');
    fs.writeFileSync(outsideExe, 'dummy', 'utf8');

    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [
        profile({ id: 'custom_a', name: 'Custom Path', executable: 'custom-on-path' }),
        profile({ id: 'custom_b', name: 'Custom Outside', executable: outsideExe }),
      ]),
      envSource: { PATH: binDir, PATHEXT: '.EXE;.CMD' },
      spawnChild: () => {
        throw new Error('scan must never spawn');
      },
    });
    const customA = service.scanInstalled().find((item) => item.id === 'custom_a');
    const customB = service.scanInstalled().find((item) => item.id === 'custom_b');
    expect(customA?.official).toBe(false);
    expect(customA?.detected).toBe(true);
    expect(customB?.official).toBe(false);
    expect(customB?.detected).toBe(false);
    expect(customB?.resolvedPath).toBeNull();
    // 档案显式绝对路径仍可用于启动解析
    expect(service.resolveExecutable(outsideExe)).toBe(path.resolve(outsideExe));
  });
});

describe('非阻塞派发与三轨隔离', () => {
  it('spawn 同步阻塞 250ms 时，dispatch 仍在 100ms 内返回任务句柄', async () => {
    const child = new FakeChild();
    const sink: SpawnCall[] = [];
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings(),
      confirmDispatch: async () => 'session',
      spawnChild: (file, args, options) => {
        const started = Date.now();
        while (Date.now() - started < 250) {
          // 故意同步阻塞：若 dispatch 在返回前就 spawn，这里会把它拖过 100ms。
        }
        sink.push({ file, args: [...args], options });
        return child as never;
      },
    });

    const before = Date.now();
    const task = await service.dispatch({ profileId: 'fake', prompt: 'do it' });
    const elapsed = Date.now() - before;
    expect(elapsed).toBeLessThan(100);
    expect(task.taskId).toMatch(/^ext_/);
    expect(task.worktreePath).toBeNull();
    expect(task.status).toBe('queued');

    await waitFor(() => sink.length === 1);
    await waitFor(() => service.getTask(task.taskId)?.status === 'running');
    child.emit('close', 0);
    await waitFor(() => service.getTask(task.taskId)?.status === 'completed');
  });

  it('事件类型封闭为 task/output/completed，完成事件带 internal 标记', async () => {
    const { service, child, events } = serviceFor();
    const task = await service.dispatch({ profileId: 'fake', prompt: 'x' });
    await waitFor(() => service.getTask(task.taskId)?.status === 'running');
    child.stdout.emit('data', 'hello\n');
    child.emit('close', 0);
    await waitFor(() => service.getTask(task.taskId)?.status === 'completed');

    const types = new Set(events.map((event) => event.type));
    for (const type of types) {
      expect(['task', 'output', 'completed']).toContain(type);
    }
    const completed = events.find((event) => event.type === 'completed');
    expect(completed?.visibility).toBe('internal');
    expect(completed?.internalSummary).toContain('Fake CLI');
    // 只读任务没有工作树，完成事件就不带 diff 清单。
    expect(completed?.diffManifest).toBeUndefined();
  });

  it('进度事件按窗口节流，输出事件一条不丢', async () => {
    let now = 1_000;
    const { service, child, events } = serviceFor({
      clock: { now: () => now },
      progressThrottleMs: 10_000,
    });
    const task = await service.dispatch({ profileId: 'fake', prompt: 'x' });
    await waitFor(() => service.getTask(task.taskId)?.status === 'running');
    for (let i = 0; i < 20; i += 1) {
      now += 1;
      child.stdout.emit('data', `line-${i}\n`);
    }
    child.emit('close', 0);
    await waitFor(() => service.getTask(task.taskId)?.status === 'completed');

    const taskEvents = events.filter((event) => event.type === 'task');
    const outputEvents = events.filter((event) => event.type === 'output');
    expect(outputEvents.filter((event) => event.entry?.text.startsWith('line-'))).toHaveLength(20);
    // 只有派发、启动、收尾三个强制点；中间 20 行输出全部被节流。
    expect(taskEvents).toHaveLength(3);
  });
});

describe('安全边界', () => {
  it('外发前做脱敏：密钥与带口令网址都遮掉', async () => {
    const { service, sink } = serviceFor();
    await service.dispatch({
      profileId: 'fake',
      prompt: 'use sk-abcdefghijklmnopqrstuvwxyz and postgres://user:{{PASSWORD_cn4wg5lm}}@db.local/app',
    });
    await waitFor(() => sink.length === 1);
    const sent = sink[0]!.args.at(-1)!;
    expect(sent).toContain('[REDACTED:API_KEY]');
    expect(sent).toContain('[REDACTED]');
    expect(sent).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');
    expect(sent).not.toContain('{{PASSWORD_cn4wg5lm}}');
  });

  it('关闭外发脱敏时保留原文（用户显式选择）', async () => {
    const { service, sink } = serviceFor({ settings: makeSettings({ outboundRedaction: false }) });
    await service.dispatch({ profileId: 'fake', prompt: 'use sk-abcdefghijklmnopqrstuvwxyz' });
    await waitFor(() => sink.length === 1);
    expect(sink[0]!.args.at(-1)).toContain('sk-abcdefghijklmnopqrstuvwxyz');
  });

  it('子进程环境剥离宿主凭证，只有 allowlist 点名的变量才补回', async () => {
    const envSource: NodeJS.ProcessEnv = {
      PATH: 'C:\\Windows\\System32',
      PATHEXT: '.EXE;.BAT',
      DEEPSEEK_API_KEY: 'host-deepseek',
      OPENAI_API_KEY: 'host-openai',
      ANTHROPIC_API_KEY: 'host-anthropic',
      GEMINI_API_KEY: 'host-gemini',
      JIUSHILILU_DATA_DIR: 'D:\\demo-data-dir',
      APIVAULT_HOME: 'D:\\demo-vault-home',
      CUSTOM_VISIBLE: 'visible-value',
      CUSTOM_HIDDEN: 'hidden-value',
    };
    const { service, sink } = serviceFor({
      envSource,
      settings: makeSettings({}, [profile({ envAllowlist: ['CUSTOM_VISIBLE'] })]),
    });
    await service.dispatch({ profileId: 'fake', prompt: 'x' });
    await waitFor(() => sink.length === 1);
    const env = sink[0]!.options.env!;
    expect(env.PATH).toBe('C:\\Windows\\System32');
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.JIUSHILILU_DATA_DIR).toBeUndefined();
    expect(env.APIVAULT_HOME).toBeUndefined();
    expect(env.CUSTOM_HIDDEN).toBeUndefined();
    expect(env.CUSTOM_VISIBLE).toBe('visible-value');
  });

  it('零额度抓取：整个生命周期不发起任何网络请求', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('network must not be used');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const { service, child } = serviceFor();
    const task = await service.dispatch({ profileId: 'fake', prompt: 'x' });
    await waitFor(() => service.getTask(task.taskId)?.status === 'running');
    child.stdout.emit('data', '{"type":"result","usage":{"input_tokens":3,"output_tokens":1}}\n');
    child.emit('close', 0);
    await waitFor(() => service.getTask(task.taskId)?.status === 'completed');
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    const serialized = JSON.stringify(service.getTask(task.taskId));
    expect(serialized).not.toMatch(/balance|quota|credit|billing/i);
  });

  it('单次 tokens 与 resume 会话只从公开 JSON 流尾部取', async () => {
    const claudeProfile = profile({
      id: 'claude',
      name: 'Claude Code',
      executable: process.execPath,
      presetId: 'claude',
      supportsResume: true,
    });
    const { service, child, sink } = serviceFor({ settings: makeSettings({}, [claudeProfile]) });
    const task = await service.dispatch({ profileId: 'claude', prompt: 'first' });
    await waitFor(() => service.getTask(task.taskId)?.status === 'running');
    child.stdout.emit('data', '{"type":"system","session_id":"sess_abc"}\n');
    child.stdout.emit('data', '{"type":"result","usage":{"input_tokens":10,"output_tokens":5},"duration_ms":1234,"total_cost_usd":0.02}\n');
    child.emit('close', 0);
    await waitFor(() => service.getTask(task.taskId)?.status === 'completed');

    const done = service.getTask(task.taskId)!;
    expect(done.externalSessionId).toBe('sess_abc');
    expect(done.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    expect(Object.keys(done.usage ?? {})).toEqual(['inputTokens', 'outputTokens', 'totalTokens']);
    expect(done.durationMs).toBe(1234);
    // 原始 JSON 行仍会作为输出被镜像（那是 CLI 自己的公开流）；但结构化字段里没有任何金额/额度。

    const followUp = await service.followUp({ taskId: task.taskId, prompt: 'second' });
    expect(followUp.accepted).toBe(true);
    expect(followUp.task.taskId).not.toBe(task.taskId);
    await waitFor(() => sink.length === 2);
    expect(sink[1]!.args).toContain('--resume');
    expect(sink[1]!.args).toContain('sess_abc');
  });

  it('不支持的 CLI 追问时如实拒绝', async () => {
    const { service, child } = serviceFor();
    const task = await service.dispatch({ profileId: 'fake', prompt: 'x' });
    await waitFor(() => service.getTask(task.taskId)?.status === 'running');
    child.emit('close', 0);
    await waitFor(() => service.getTask(task.taskId)?.status === 'completed');
    const result = await service.followUp({ taskId: task.taskId, prompt: 'again' });
    expect(result.accepted).toBe(false);
  });
});

describe('并发与运行方式', () => {
  it('超过并发上限的任务排队，前一个收尾后自动开始', async () => {
    const first = new FakeChild();
    const second = new FakeChild();
    const queue = [first, second];
    const sink: SpawnCall[] = [];
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({ maxConcurrentTasks: 1 }),
      confirmDispatch: async () => 'session',
      spawnChild: (file, args, options) => {
        sink.push({ file, args: [...args], options });
        return queue.shift() as never;
      },
    });
    const a = await service.dispatch({ profileId: 'fake', prompt: 'a' });
    await waitFor(() => sink.length === 1);
    await waitFor(() => service.getTask(a.taskId)?.status === 'running');
    const b = await service.dispatch({ profileId: 'fake', prompt: 'b' });
    expect(b.status).toBe('queued');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sink).toHaveLength(1);

    first.emit('close', 0);
    await waitFor(() => sink.length === 2);
    await waitFor(() => service.getTask(b.taskId)?.status === 'running');
  });

  it('read_only 不带工作树，子进程 cwd 用工作区', async () => {
    const workspace = makeTempDir('jsll-ext-ws-');
    const { service, sink } = serviceFor({ workspaceRoot: workspace });
    const task = await service.dispatch({ profileId: 'fake', prompt: 'x', mode: 'read_only' });
    await waitFor(() => sink.length === 1);
    expect(task.worktreePath).toBeNull();
    expect(sink[0]!.options.cwd).toBe(workspace);
  });

  it('worktree 模式要求工作区是 git 仓库', async () => {
    const workspace = makeTempDir('jsll-ext-nogit-');
    const { service, child } = serviceFor({ workspaceRoot: workspace });
    const task = await service.dispatch({ profileId: 'fake', prompt: 'x', mode: 'worktree' });
    await waitFor(() => service.getTask(task.taskId)?.status === 'failed');
    expect(service.getTask(task.taskId)?.error).toContain('git');
    child.emit('close', 0);
  });

  it('stop 干净停止运行中的任务', async () => {
    const kill = vi.fn(async () => undefined);
    const { service, child } = serviceFor({ killProcessTree: kill });
    const task = await service.dispatch({ profileId: 'fake', prompt: 'x' });
    await waitFor(() => service.getTask(task.taskId)?.status === 'running');
    const result = await service.stop(task.taskId);
    expect(result.stopped).toBe(true);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(service.getTask(task.taskId)?.status).toBe('stopped');
    child.emit('close', 1);
    expect(service.getTask(task.taskId)?.status).toBe('stopped');
  });
});

describe('隔离工作树与手动应用', () => {
  function makeRepo(): string {
    const repo = makeTempDir('jsll-ext-repo-');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n', 'utf8');
    execFileSync('git', ['add', 'base.txt'], { cwd: repo });
    execFileSync(
      'git',
      ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '-m', 'init'],
      { cwd: repo },
    );
    return repo;
  }

  function nodeWriterProfile(): ExternalCliAgentProfile {
    return profile({
      id: 'node-writer',
      name: 'Node Writer',
      executable: process.execPath,
      extraArgs: ['-e', "require('node:fs').writeFileSync(process.argv[1], 'hello')"],
    });
  }

  it('两路并行各占一棵工作树，互不覆盖；diff 与手动应用只搬指定的那一棵', async () => {
    const repo = makeRepo();
    const worktreeRoot = path.join(makeTempDir('jsll-ext-wts-'), 'root');
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [nodeWriterProfile()]),
      workspaceRootProvider: () => repo,
      worktreeRoot,
      confirmDispatch: async () => 'once',
    });
    const events: ExternalCliEvent[] = [];
    service.subscribe((event) => events.push(event));
    try {
      const a = await service.dispatch({ profileId: 'node-writer', prompt: 'out1.txt', mode: 'worktree' });
      const b = await service.dispatch({ profileId: 'node-writer', prompt: 'out2.txt', mode: 'worktree' });
      await waitFor(() => service.getTask(a.taskId)?.status === 'completed' && service.getTask(b.taskId)?.status === 'completed');
      // 状态先落、Diff 清单后到：完成事件要等清单读完才算发齐。
      await waitFor(() => events.filter((event) => event.type === 'completed').length >= 2);

      const taskA = service.getTask(a.taskId)!;
      const taskB = service.getTask(b.taskId)!;
      expect(taskA.worktreePath).toBeTruthy();
      expect(taskB.worktreePath).toBeTruthy();
      expect(taskA.worktreePath).not.toBe(taskB.worktreePath);
      expect(fs.existsSync(path.join(taskA.worktreePath!, 'out1.txt'))).toBe(true);
      expect(fs.existsSync(path.join(taskB.worktreePath!, 'out1.txt'))).toBe(false);

      const completedA = events.find(
        (event) => event.type === 'completed' && event.task.taskId === a.taskId,
      );
      expect(completedA?.visibility).toBe('internal');
      expect(completedA?.diffManifest?.map((file) => file.path)).toEqual(['out1.txt']);

      const diffA = await service.getDiff(a.taskId);
      expect(diffA.files.map((file) => file.path)).toEqual(['out1.txt']);
      expect(diffA.snapshotId).toMatch(/^diff_/);

      const applied = await service.applyDiff({ taskId: a.taskId, snapshotId: diffA.snapshotId });
      expect(applied.applied).toBe(true);
      expect(fs.readFileSync(path.join(repo, 'out1.txt'), 'utf8')).toBe('hello');
      expect(fs.existsSync(path.join(repo, 'out2.txt'))).toBe(false);
    } finally {
      await service.dispose();
    }
  });

  it('目标文件在看完 diff 后被手改：整批拒绝，绝不覆盖', async () => {
    const repo = makeRepo();
    const worktreeRoot = path.join(makeTempDir('jsll-ext-wts-'), 'root');
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [nodeWriterProfile()]),
      workspaceRootProvider: () => repo,
      worktreeRoot,
      confirmDispatch: async () => 'once',
    });
    try {
      const task = await service.dispatch({ profileId: 'node-writer', prompt: 'out.txt', mode: 'worktree' });
      await waitFor(() => service.getTask(task.taskId)?.status === 'completed');
      const snap = await service.getDiff(task.taskId);

      fs.writeFileSync(path.join(repo, 'out.txt'), 'user edit', 'utf8');
      const result = await service.applyDiff({ taskId: task.taskId, snapshotId: snap.snapshotId });
      expect(result.applied).toBe(false);
      expect(result.message).toContain('out.txt');
      expect(fs.readFileSync(path.join(repo, 'out.txt'), 'utf8')).toBe('user edit');
    } finally {
      await service.dispose();
    }
  });

  it('应用变更拒绝路径穿越与绝对路径', async () => {
    const repo = makeRepo();
    const worktreeRoot = path.join(makeTempDir('jsll-ext-wts-'), 'root');
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [nodeWriterProfile()]),
      workspaceRootProvider: () => repo,
      worktreeRoot,
      confirmDispatch: async () => 'once',
    });
    try {
      const task = await service.dispatch({ profileId: 'node-writer', prompt: 'out.txt', mode: 'worktree' });
      await waitFor(() => service.getTask(task.taskId)?.status === 'completed');
      for (const bad of ['../evil.txt', '..\\evil.txt', 'C:/Windows/evil.txt', '/etc/passwd']) {
        await expect(service.applyDiff({ taskId: task.taskId, paths: [bad] })).rejects.toMatchObject({
          code: 'VALIDATION_ERROR',
        });
      }
      expect(fs.existsSync(path.join(repo, '..', 'evil.txt'))).toBe(false);
    } finally {
      await service.dispose();
    }
  });

  it('归一化路径规则：拒绝越界，保留工作树内的相对路径', () => {
    expect(normalizeRelativePath('src/app.ts')).toBe('src/app.ts');
    expect(normalizeRelativePath('src\\app.ts')).toBe('src/app.ts');
    expect(normalizeRelativePath('./a/./b.ts')).toBe('a/b.ts');
    expect(normalizeRelativePath('../a.ts')).toBeNull();
    expect(normalizeRelativePath('C:\\a.ts')).toBeNull();
    expect(normalizeRelativePath('/a.ts')).toBeNull();
    expect(normalizeRelativePath('a/../../b.ts')).toBeNull();
    expect(normalizeRelativePath('')).toBeNull();
  });
});

describe('真实 PTY 切换', () => {
  function makeFakePty(): {
    proc: {
      write: ReturnType<typeof vi.fn>;
      kill: ReturnType<typeof vi.fn>;
      onData: (listener: (data: string) => void) => { dispose(): void };
      onExit: (listener: (event: { exitCode: number }) => void) => { dispose(): void };
    };
    emitData: (data: string) => void;
    emitExit: (code: number) => void;
  } {
    const dataListeners = new Set<(data: string) => void>();
    const exitListeners = new Set<(event: { exitCode: number }) => void>();
    return {
      proc: {
        write: vi.fn(),
        kill: vi.fn(),
        onData: (listener) => {
          dataListeners.add(listener);
          return { dispose: () => dataListeners.delete(listener) };
        },
        onExit: (listener) => {
          exitListeners.add(listener);
          return { dispose: () => exitListeners.delete(listener) };
        },
      },
      emitData: (data) => {
        for (const listener of dataListeners) listener(data);
      },
      emitExit: (code) => {
        for (const listener of exitListeners) listener({ exitCode: code });
      },
    };
  }

  it('切到真实 PTY 不误杀任务；PTY 输出进流，追问写进 PTY 标准输入', async () => {
    const child = new FakeChild();
    const sink: SpawnCall[] = [];
    const kill = vi.fn(async () => undefined);
    const pty = makeFakePty();
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings(),
      confirmDispatch: async () => 'session',
      spawnChild: makeSpawn(sink, child),
      killProcessTree: kill as never,
      nodePtyLoader: () => ({ spawn: () => pty.proc }) as never,
    });
    const task = await service.dispatch({ profileId: 'fake', prompt: 'x' });
    await waitFor(() => service.getTask(task.taskId)?.status === 'running');

    const toggled = await service.togglePty({ taskId: task.taskId, enablePty: true });
    expect(toggled.ptyId).toBe(`extpty_${task.taskId}`);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(service.getTask(task.taskId)?.status).toBe('running');

    // 被替换的管道子进程即使退出，也不能把任务判成失败。
    child.emit('close', 1);
    expect(service.getTask(task.taskId)?.status).toBe('running');

    pty.emitData('interactive output\n');
    expect(service.getTaskOutput(task.taskId).some((entry) => entry.text.includes('interactive output'))).toBe(true);

    const follow = await service.followUp({ taskId: task.taskId, prompt: '/status' });
    expect(follow.accepted).toBe(true);
    expect(pty.proc.write).toHaveBeenCalledWith('/status' + String.fromCharCode(13));

    // PTY 追问同样过外发脱敏。
    await service.followUp({ taskId: task.taskId, prompt: 'key sk-abcdefghijklmnopqrstuvwxyz' });
    const lastWrite = pty.proc.write.mock.calls.at(-1)?.[0] as string;
    expect(lastWrite).toContain('[REDACTED:API_KEY]');
    expect(lastWrite).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');

    const closed = await service.togglePty({ taskId: task.taskId, enablePty: false });
    expect(closed.ptyId).toBeNull();
    expect(pty.proc.kill).toHaveBeenCalledTimes(1);
    expect(service.getTask(task.taskId)?.status).toBe('stopped');

    // 关闭后 PTY 的退出回调已被摘掉，不能再改状态。
    pty.emitExit(0);
    expect(service.getTask(task.taskId)?.status).toBe('stopped');
  });

  it('运行中的任务不允许追问（会变成第二个进程抢同一棵工作树）', async () => {
    const { service } = serviceFor();
    const task = await service.dispatch({ profileId: 'fake', prompt: 'x' });
    await waitFor(() => service.getTask(task.taskId)?.status === 'running');
    const result = await service.followUp({ taskId: task.taskId, prompt: 'again' });
    expect(result.accepted).toBe(false);
  });
});

describe('不落库的静态守卫', () => {
  it('服务与进度卡都不接触 SQLite 消息表或会话服务', () => {
    const serviceSource = fs.readFileSync('src/main/external-cli-service.ts', 'utf8');
    const cardSource = fs.readFileSync('src/renderer/src/components/chat/ExternalCliProgressCard.tsx', 'utf8');
    for (const source of [serviceSource, cardSource]) {
      expect(source).not.toContain('sqlite-storage');
      expect(source).not.toContain('session-service');
      expect(source).not.toContain('appendMessage');
      expect(source).not.toContain('INSERT INTO messages');
    }
    // 零额度抓取的结构性保证：服务不引入任何 HTTP 客户端。
    expect(serviceSource).not.toContain("from 'node:http");
    expect(serviceSource).not.toContain("from 'node:https");
    expect(serviceSource).not.toContain("from 'undici'");
    expect(serviceSource).not.toContain('fetch(');
    // 不读第三方登录凭据：没有 OAuth/credentials 文件访问。
    expect(serviceSource).not.toContain('oauth.json');
    expect(serviceSource).not.toContain('.oauth');
    expect(serviceSource).not.toContain('credentials.json');
    expect(serviceSource).not.toContain('.claude.json');
    // 不与子代理/团队状态机混用。
    expect(serviceSource).not.toContain('team-service');
    expect(serviceSource).not.toContain('subagent-service');
    expect(serviceSource).not.toContain('TeamService');
    expect(serviceSource).not.toContain('SubagentService');
  });
});