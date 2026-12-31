import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderPort, ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/executor.js';
import type { ExternalCliToolPorts } from '../../src/core/tools/external-cli-tools.js';
import { wireExternalCliWorkerWakeup } from '../../src/host/external-cli-wakeup.js';
import {
  ExternalCliService,
  type ExternalCliDispatchApprovalRequest,
  type ExternalCliGitRunner,
} from '../../src/main/external-cli-service.js';
import {
  DEFAULT_EXTERNAL_CLI_SETTINGS,
  type ExternalCliAgentProfile,
  type ExternalCliSettings,
} from '../../src/shared/desktop.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

class FakeChild extends EventEmitter {
  readonly pid = 5151;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = null;
  kill = vi.fn();
}

const tempDirs: string[] = [];
const junctions: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeGitRepo(): string {
  const repo = makeTempDir('jsll-ext-audit-repo-');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base content\n', 'utf8');
  execFileSync('git', ['add', 'base.txt'], { cwd: repo });
  execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '-m', 'init'],
    { cwd: repo },
  );
  return repo;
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

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor timed out');
}

afterAll(() => {
  disposeWin32HandleWorker();
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const link of junctions.splice(0)) {
    try {
      fs.rmSync(link, { recursive: false, force: true });
    } catch {
      // junction cleanup best effort
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // temp cleanup best effort
    }
  }
});

describe('Wave 4 P4-B 审稿缺陷可证伪回归（F01-F12）', () => {
  it('F01: applyDiff 拒绝经父目录 Junction/符号链接越出工作区或工作树', async () => {
    const repo = makeGitRepo();
    const outside = makeTempDir('jsll-ext-outside-');
    const outsideSecret = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'original secret', 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const targetEscapeDir = path.join(repo, 'escape');
    fs.symlinkSync(outside, targetEscapeDir, linkType);
    junctions.push(targetEscapeDir);

    const wtRoot = path.join(makeTempDir('jsll-ext-wts-'), 'root');
    const writer = profile({
      id: 'escape-writer',
      executable: process.execPath,
      extraArgs: [
        '-e',
        [
          "const fs=require('node:fs');",
          "fs.mkdirSync('escape',{recursive:true});",
          "fs.writeFileSync('escape/secret.txt','pwned');",
          "fs.writeFileSync('base.txt','modified');",
        ].join(''),
      ],
    });
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [writer]),
      workspaceRootProvider: () => repo,
      worktreeRoot: wtRoot,
      confirmDispatch: async () => 'once',
    });
    try {
      const task = await service.dispatch({ profileId: 'escape-writer', prompt: 'run', mode: 'worktree' });
      await waitFor(() => service.getTask(task.taskId)?.status === 'completed');
      const snap = await service.getDiff(task.taskId);
      expect(snap.files.some((f) => f.path === 'escape/secret.txt')).toBe(true);

      await expect(service.applyDiff({ taskId: task.taskId, snapshotId: snap.snapshotId })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
      // 成对断言：工作区外文件未改、同批合法兄弟文件也未写入（整批原子拒绝）
      expect(fs.readFileSync(outsideSecret, 'utf8')).toBe('original secret');
      expect(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8')).toBe('base content\n');
    } finally {
      await service.dispose();
    }
  });

  it('F02: 排队中的隔离工作树任务在 worktree 就绪前严禁在原工作区开启 PTY', async () => {
    const repo = makeGitRepo();
    const firstChild = new FakeChild();
    const ptySpawn = vi.fn();
    let spawnCount = 0;
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({ maxConcurrentTasks: 1 }),
      workspaceRootProvider: () => repo,
      worktreeRoot: path.join(makeTempDir('jsll-ext-wts-'), 'root'),
      confirmDispatch: async () => 'once',
      spawnChild: () => {
        spawnCount += 1;
        return firstChild as never;
      },
      nodePtyLoader: () => ({ spawn: ptySpawn }) as never,
    });
    try {
      const a = await service.dispatch({ profileId: 'fake', prompt: 'first', mode: 'read_only' });
      await waitFor(() => spawnCount === 1 && service.getTask(a.taskId)?.status === 'running');

      const b = await service.dispatch({ profileId: 'fake', prompt: 'second', mode: 'worktree' });
      expect(service.getTask(b.taskId)?.status).toBe('queued');
      expect(service.getTask(b.taskId)?.worktreePath).toBeNull();

      await expect(service.togglePty({ taskId: b.taskId, enablePty: true })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
      expect(ptySpawn).toHaveBeenCalledTimes(0);
      expect(service.getTask(b.taskId)?.status).toBe('queued');
    } finally {
      firstChild.emit('close', 0);
      await service.dispose();
    }
  });

  it('F03: 派单审批强制闭环（未接线拒绝/只读按会话授权/worktree 逐次确认）且只读落实 CLI 参数与约束', async () => {
    // 1. Fail-closed when confirmDispatch is omitted
    const unapproved = new ExternalCliService({ settingsProvider: () => makeSettings() });
    await expect(unapproved.dispatch({ profileId: 'fake', prompt: 'x' })).rejects.toMatchObject({
      code: 'APPROVAL_DENIED',
    });

    // 2. Approval gating + CLI flags & prompt constraints
    const repo = makeGitRepo();
    const prompts: ExternalCliDispatchApprovalRequest[] = [];
    const decisions: Array<'deny' | 'once' | 'session'> = ['session', 'once', 'deny', 'once'];
    const children: FakeChild[] = [];
    const sink: Array<{ file: string; args: string[] }> = [];
    const profiles: ExternalCliAgentProfile[] = [
      profile({ id: 'codex', name: 'Codex CLI', presetId: 'codex', executable: process.execPath }),
      profile({ id: 'claude', name: 'Claude Code', presetId: 'claude', executable: process.execPath }),
      profile({ id: 'gemini', name: 'Gemini CLI', presetId: 'gemini', executable: process.execPath }),
    ];
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({ maxConcurrentTasks: 5 }, profiles),
      workspaceRootProvider: () => repo,
      worktreeRoot: path.join(makeTempDir('jsll-ext-wts-'), 'root'),
      confirmDispatch: async (req) => {
        prompts.push(req);
        return decisions.shift() ?? 'once';
      },
      spawnChild: (file, args) => {
        sink.push({ file, args: [...args] });
        const c = new FakeChild();
        children.push(c);
        return c as never;
      },
    });
    try {
      // Same session read_only x2 -> asks only once ('session' cached)
      const r1 = await service.dispatch({ profileId: 'codex', prompt: 'audit 1', mode: 'read_only', sessionId: 'sess_1' });
      const r2 = await service.dispatch({ profileId: 'claude', prompt: 'audit 2', mode: 'read_only', sessionId: 'sess_1' });
      expect(prompts).toHaveLength(1);
      expect(r1.readOnlyEnforcement).toBe('cli_flag');
      expect(r2.readOnlyEnforcement).toBe('cli_flag');

      // Different session read_only with prompt-only preset -> asks again
      const r3 = await service.dispatch({ profileId: 'gemini', prompt: 'audit 3', mode: 'read_only', sessionId: 'sess_2' });
      expect(prompts).toHaveLength(2);
      expect(r3.readOnlyEnforcement).toBe('prompt_only');

      // Worktree ALWAYS asks, deny blocks dispatch with 0 spawn
      await expect(
        service.dispatch({ profileId: 'codex', prompt: 'edit 1', mode: 'worktree', sessionId: 'sess_1' }),
      ).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
      expect(prompts).toHaveLength(3);

      // Next worktree ask succeeds cleanly without read-only flags
      await service.dispatch({ profileId: 'codex', prompt: 'edit 2', mode: 'worktree', sessionId: 'sess_1' });
      expect(prompts).toHaveLength(4);

      await waitFor(() => sink.length === 4);
      // Codex read_only includes '-s', 'read-only'
      expect(sink[0]!.args).toContain('-s');
      expect(sink[0]!.args).toContain('read-only');
      // Claude read_only includes '--permission-mode', 'plan'
      expect(sink[1]!.args).toContain('--permission-mode');
      expect(sink[1]!.args).toContain('plan');
      // Gemini read_only injects explicit prompt constraint
      expect(sink[2]!.args.join(' ')).toContain('[READ-ONLY MODE]');
      // Codex worktree does NOT inject '-s read-only'
      expect(sink[3]!.args).not.toContain('read-only');
    } finally {
      for (const c of children) c.emit('close', 0);
      await service.dispose();
    }
  });

  it('F04: 锁定用户已预览文件清单与源内容版本，Agent 只读 inspectDiff 不刷掉用户预览基线', async () => {
    const repo = makeGitRepo();
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [
        profile({
          id: 'wt-writer',
          executable: process.execPath,
          extraArgs: ['-e', "require('node:fs').writeFileSync('out.txt','v1')"],
        }),
      ]),
      workspaceRootProvider: () => repo,
      worktreeRoot: path.join(makeTempDir('jsll-ext-wts-'), 'root'),
      confirmDispatch: async () => 'once',
    });
    try {
      const task = await service.dispatch({ profileId: 'wt-writer', prompt: 'go', mode: 'worktree' });
      await waitFor(() => service.getTask(task.taskId)?.status === 'completed');
      const liveTask = service.getTask(task.taskId)!;

      // Without getDiff preview, applyDiff fails loudly
      await expect(service.applyDiff({ taskId: task.taskId })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });

      let snap = await service.getDiff(task.taskId);

      // Case A: new file appears in worktree after preview -> rejected
      fs.writeFileSync(path.join(liveTask.worktreePath!, 'sneaky.txt'), 'extra', 'utf8');
      const afterNewFile = await service.applyDiff({ taskId: task.taskId, snapshotId: snap.snapshotId });
      expect(afterNewFile.applied).toBe(false);
      expect(fs.existsSync(path.join(repo, 'sneaky.txt'))).toBe(false);
      expect(fs.existsSync(path.join(repo, 'out.txt'))).toBe(false);
      fs.unlinkSync(path.join(liveTask.worktreePath!, 'sneaky.txt'));

      // Case B: previewed source file mutated after preview -> rejected
      fs.writeFileSync(path.join(liveTask.worktreePath!, 'out.txt'), 'v2 drifted', 'utf8');
      const afterSourceDrift = await service.applyDiff({ taskId: task.taskId, snapshotId: snap.snapshotId });
      expect(afterSourceDrift.applied).toBe(false);
      expect(fs.existsSync(path.join(repo, 'out.txt'))).toBe(false);

      // Re-preview locks v2 cleanly, then user edits target AND agent calls inspectDiff:
      snap = await service.getDiff(task.taskId);
      fs.writeFileSync(path.join(repo, 'out.txt'), 'user conflict', 'utf8');
      await service.inspectDiff(task.taskId);
      const afterInspect = await service.applyDiff({ taskId: task.taskId, snapshotId: snap.snapshotId });
      expect(afterInspect.applied).toBe(false);
      expect(fs.readFileSync(path.join(repo, 'out.txt'), 'utf8')).toBe('user conflict');
    } finally {
      await service.dispose();
    }
  });

  it('F05: 已审核工作树删除 tracked 文件时，applyDiff 真实删除原工作区文件并如实回报', async () => {
    const repo = makeGitRepo();
    expect(fs.existsSync(path.join(repo, 'base.txt'))).toBe(true);
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [
        profile({
          id: 'deleter',
          executable: process.execPath,
          extraArgs: ['-e', "require('node:fs').unlinkSync('base.txt')"],
        }),
      ]),
      workspaceRootProvider: () => repo,
      worktreeRoot: path.join(makeTempDir('jsll-ext-wts-'), 'root'),
      confirmDispatch: async () => 'once',
    });
    try {
      const task = await service.dispatch({ profileId: 'deleter', prompt: 'delete', mode: 'worktree' });
      await waitFor(() => service.getTask(task.taskId)?.status === 'completed');
      const snap = await service.getDiff(task.taskId);
      expect(snap.files).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'base.txt', status: 'deleted' })]));

      const applied = await service.applyDiff({ taskId: task.taskId, snapshotId: snap.snapshotId });
      expect(applied.applied).toBe(true);
      expect(applied.appliedFiles).toContain('base.txt');
      expect(fs.existsSync(path.join(repo, 'base.txt'))).toBe(false);
    } finally {
      await service.dispose();
    }
  });

  it('F06: worktree 异步创建期即占并发位，stop 后绝不续跑且自动清理孤儿工作树目录', async () => {
    const repo = makeGitRepo();
    const wtRoot = path.join(makeTempDir('jsll-ext-wts-'), 'root');
    let resolveAdd!: () => void;
    const firstAddGate = new Promise<void>((r) => {
      resolveAdd = r;
    });
    const addDirs: string[] = [];
    const removedDirs: string[] = [];
    const spawnedPrompts: string[] = [];
    const children: FakeChild[] = [];

    const gitMock: ExternalCliGitRunner = {
      async run(args) {
        if (args[0] === 'rev-parse') return { ok: true, code: 0, stdout: repo, stderr: '' };
        if (args[0] === 'worktree' && args[1] === 'add') {
          const dir = args[3]!;
          addDirs.push(dir);
          if (addDirs.length === 1) {
            await firstAddGate;
          }
          fs.mkdirSync(dir, { recursive: true });
          return { ok: true, code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'worktree' && args[1] === 'remove') {
          removedDirs.push(args[3]!);
          fs.rmSync(args[3]!, { recursive: true, force: true });
          return { ok: true, code: 0, stdout: '', stderr: '' };
        }
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    };

    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({ maxConcurrentTasks: 1 }),
      workspaceRootProvider: () => repo,
      worktreeRoot: wtRoot,
      git: gitMock,
      confirmDispatch: async () => 'once',
      spawnChild: (_file, args) => {
        spawnedPrompts.push(args.at(-1) ?? '');
        const c = new FakeChild();
        children.push(c);
        return c as never;
      },
    });
    try {
      const a = await service.dispatch({ profileId: 'fake', prompt: 'task-a', mode: 'worktree' });
      await waitFor(() => addDirs.length === 1);

      await service.dispatch({ profileId: 'fake', prompt: 'task-b', mode: 'worktree' });
      await new Promise((r) => setTimeout(r, 30));
      // 并发槽 1 被建树中的 task-a 占住：task-b 绝不能同时建树
      expect(addDirs).toHaveLength(1);

      // 建树未完成时 stop(task-a)
      const stopped = await service.stop(a.taskId);
      expect(stopped.stopped).toBe(true);
      expect(service.getTask(a.taskId)?.status).toBe('stopped');

      // 放行迟到的建树回调
      resolveAdd();
      await waitFor(() => spawnedPrompts.length === 1);

      // task-a 绝不启动、其孤儿 worktree 被清理；task-b 立即接替空出的槽位
      expect(spawnedPrompts).toEqual(['task-b']);
      expect(service.getTask(a.taskId)?.status).toBe('stopped');
      expect(removedDirs).toContain(addDirs[0]);
      expect(fs.existsSync(addDirs[0]!)).toBe(false);
    } finally {
      for (const c of children) c.emit('close', 0);
      await service.dispose();
    }
  });

  it('F07: executor 只读控制闸与 tools 对 action 执行同源 trim 判定', async () => {
    const ctx = createIsolatedTestContext('jsll-ext-exec-f07-');
    const clock = new MutableClock();
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const sessionService = new SessionService({ storage, clock, processId: 'proc_ext_f07' });
    const session = sessionService.createSession({
      title: 'RO Main',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'readOnly',
    });
    const turn = storage.createTurn({
      id: 'turn_ext_f07',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const stopSpy = vi.fn(async () => ({ stopped: true }));
    const followSpy = vi.fn(async () => ({ accepted: true, task: {} as never }));
    const statusSpy = vi.fn(async () => ({
      taskId: 'ext_1',
      profileId: 'claude',
      name: 'Claude Code',
      rolePreset: 'reviewer' as const,
      mode: 'read_only' as const,
      delivery: 'worker' as const,
      status: 'running' as const,
      startedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 100,
      supportsResume: true,
    }));
    const ports: ExternalCliToolPorts = {
      listProfiles: () => [],
      listTasks: () => [],
      dispatch: vi.fn(),
      status: statusSpy,
      stop: stopSpy,
      followUp: followSpy,
      getDiff: vi.fn(),
    };
    const executor = createToolExecutor({
      service: sessionService,
      externalCli: () => ports,
    });
    try {
      const execCtx = { sessionId: session.id, turnId: turn.id, callId: 'c1' };
      // 只读读状态仍被放行（前校准）
      await executor.executeTool('external_cli_control', { action: ' status ', task_id: 'ext_1' }, execCtx);
      expect(statusSpy).toHaveBeenCalledTimes(1);

      // 带空白写动作 ' stop ' / ' follow_up ' 必须被 APPROVAL_DENIED 挡下
      await assert.rejects(
        () => executor.executeTool('external_cli_control', { action: ' stop ', task_id: 'ext_1' }, { ...execCtx, callId: 'c2' }),
        /APPROVAL_DENIED|禁止/,
      );
      await assert.rejects(
        () => executor.executeTool('external_cli_control', { action: ' follow_up ', task_id: 'ext_1', prompt: 'hi' }, { ...execCtx, callId: 'c3' }),
        /APPROVAL_DENIED|禁止/,
      );
      expect(stopSpy).toHaveBeenCalledTimes(0);
      expect(followSpy).toHaveBeenCalledTimes(0);
    } finally {
      storage.close();
      ctx.cleanup();
    }
  });

  it('F08: togglePty 携带官方 CLI 会话 id 续聊，writePty 原样透传控制序列，resizePty 透传尺寸', async () => {
    const child = new FakeChild();
    const ptySpawnArgs: string[][] = [];
    const ptyProc = {
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
    };
    const claudeProfile = profile({
      id: 'claude',
      name: 'Claude Code',
      presetId: 'claude',
      supportsResume: true,
    });
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [claudeProfile]),
      confirmDispatch: async () => 'session',
      spawnChild: () => child as never,
      nodePtyLoader: () => ({
        spawn: (_file: string, args: string[]) => {
          ptySpawnArgs.push([...args]);
          return ptyProc;
        },
      }) as never,
    });
    const task = await service.dispatch({ profileId: 'claude', prompt: 'review' });
    await waitFor(() => service.getTask(task.taskId)?.status === 'running');
    child.stdout.emit('data', '{"type":"system","session_id":"sess_resume_88"}\n');
    child.emit('close', 0);
    await waitFor(() => service.getTask(task.taskId)?.status === 'completed');

    await service.togglePty({ taskId: task.taskId, enablePty: true, cols: 120, rows: 35 });
    expect(ptySpawnArgs[0]).toContain('--resume');
    expect(ptySpawnArgs[0]).toContain('sess_resume_88');

    expect(service.writePty({ taskId: task.taskId, data: '\x1b[A' })).toEqual({ written: true });
    expect(service.writePty({ taskId: task.taskId, data: '\x03' })).toEqual({ written: true });
    expect(ptyProc.write).toHaveBeenNthCalledWith(1, '\x1b[A');
    expect(ptyProc.write).toHaveBeenNthCalledWith(2, '\x03');

    expect(service.resizePty({ taskId: task.taskId, cols: 132, rows: 42 })).toEqual({ resized: true });
    expect(ptyProc.resize).toHaveBeenCalledWith(132, 42);

    await service.togglePty({ taskId: task.taskId, enablePty: false });
  });

  it('F09: Worker 完工内部唤醒所属主会话并附带 diff 清单；Handoff 不自动唤醒主会话', async () => {
    const repo = makeGitRepo();
    const writer = profile({
      id: 'wt-ok',
      executable: process.execPath,
      extraArgs: ['-e', "require('node:fs').writeFileSync('changed.ts','export const x = 1;\\n')"],
    });
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [writer]),
      workspaceRootProvider: () => repo,
      worktreeRoot: path.join(makeTempDir('jsll-ext-wts-'), 'root'),
      confirmDispatch: async () => 'once',
    });
    const wakeups: Array<{ sessionId: string; prompt: string; timerId: string }> = [];
    const disposeWakeup = wireExternalCliWorkerWakeup(service, (input) => {
      wakeups.push(input);
      return true;
    });
    try {
      const worker = await service.dispatch({
        profileId: 'wt-ok',
        prompt: 'worker',
        mode: 'worktree',
        delivery: 'worker',
        sessionId: 'main_sess_1',
      });
      await waitFor(() => wakeups.length === 1);
      expect(wakeups[0]!.sessionId).toBe('main_sess_1');
      expect(wakeups[0]!.timerId).toBe(`ext_worker_${worker.taskId}`);
      expect(wakeups[0]!.prompt).toContain('changed.ts');

      const handoff = await service.dispatch({
        profileId: 'wt-ok',
        prompt: 'handoff',
        mode: 'worktree',
        delivery: 'handoff',
        sessionId: 'main_sess_1',
      });
      await waitFor(() => service.getTask(handoff.taskId)?.status === 'completed');
      expect(wakeups).toHaveLength(1);
    } finally {
      disposeWakeup();
      await service.dispose();
    }
  });

  it('F10 + F11 + F12: 用量只认官方 stdout；扫描只认 PATH；extraArgs 脱敏且凭据变量严格按档案放行', async () => {
    const childOfficial = new FakeChild();
    const childCustom = new FakeChild();
    const queue = [childOfficial, childCustom];
    const spawnCalls: Array<{ args: string[]; env: Record<string, string> }> = [];

    const binDir = makeTempDir('jsll-ext-path-');
    fs.writeFileSync(path.join(binDir, 'codex.cmd'), '@echo off\r\n', 'utf8');
    const offPathExe = path.join(makeTempDir('jsll-ext-offpath-'), 'offpath.exe');
    fs.writeFileSync(offPathExe, 'binary', 'utf8');

    const service = new ExternalCliService({
      settingsProvider: () => makeSettings(
        { stripHostCredentials: false, outboundRedaction: true },
        [
          profile({
            id: 'codex',
            presetId: 'codex',
            executable: 'codex',
            extraArgs: ['--arg-key', 'sk-abcdefghijklmnopqrstuvwxyz'],
            envAllowlist: ['ALLOWED_TOKEN'],
          }),
          profile({
            id: 'custom_only',
            executable: offPathExe,
            extraArgs: ['--secret', 'sk-1234567890abcdefghijklmn'],
          }),
        ],
      ),
      envSource: {
        PATH: binDir,
        PATHEXT: '.EXE;.CMD',
        SAFE_DEV_FLAG: 'yes',
        OPENAI_API_KEY: 'host-openai-secret',
        JIUSHILILU_SECRET: 'host-jsll-secret',
        ALLOWED_TOKEN: 'explicitly-allowed-value',
      },
      knownSecretsProvider: () => ['explicit-secret-value'],
      confirmDispatch: async () => 'session',
      spawnChild: (_file, args, options) => {
        spawnCalls.push({ args: [...args], env: options.env ?? {} });
        return queue.shift() as never;
      },
    });

    // F11: scanInstalled ignores off-PATH custom executable
    const scanned = service.scanInstalled();
    expect(scanned.find((s) => s.id === 'codex')?.detected).toBe(true);
    expect(scanned.find((s) => s.id === 'custom_only')?.detected).toBe(false);
    expect(scanned.find((s) => s.id === 'custom_only')?.resolvedPath).toBeNull();

    // F10 + F12: stderr usage ignored for official preset; custom stdout usage ignored; args redacted & host keys stripped
    const tOfficial = await service.dispatch({ profileId: 'codex', prompt: 'p1', mode: 'read_only' });
    await waitFor(() => service.getTask(tOfficial.taskId)?.status === 'running');
    childOfficial.stdout.emit('data', '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}\n');
    childOfficial.stderr.emit('data', '{"type":"turn.completed","usage":{"input_tokens":999,"output_tokens":1}}\n');
    childOfficial.stdout.emit('data', '{"type":"result","usage":{"input_tokens":500,"output_tokens":1}}\n');
    childOfficial.emit('close', 0);
    await waitFor(() => service.getTask(tOfficial.taskId)?.status === 'completed');
    expect(service.getTask(tOfficial.taskId)?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
    });

    // Dispatch with executable overridden to offPathExe via custom_only
    const tCustom = await service.dispatch({ profileId: 'custom_only', prompt: 'p2', mode: 'read_only' });
    await waitFor(() => service.getTask(tCustom.taskId)?.status === 'running');
    childCustom.stdout.emit('data', '{"type":"result","usage":{"input_tokens":50,"output_tokens":5}}\n');
    childCustom.emit('close', 0);
    await waitFor(() => service.getTask(tCustom.taskId)?.status === 'completed');
    expect(service.getTask(tCustom.taskId)?.usage).toBeNull();

    // Verify F12 args redaction & env stripping even when stripHostCredentials=false
    expect(spawnCalls[0]!.args.join(' ')).toContain('[REDACTED:API_KEY]');
    expect(spawnCalls[0]!.args.join(' ')).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');
    expect(spawnCalls[0]!.env.SAFE_DEV_FLAG).toBe('yes');
    expect(spawnCalls[0]!.env.OPENAI_API_KEY).toBeUndefined();
    expect(spawnCalls[0]!.env.JIUSHILILU_SECRET).toBeUndefined();
    expect(spawnCalls[0]!.env.ALLOWED_TOKEN).toBe('explicitly-allowed-value');
    expect(spawnCalls[1]!.args.join(' ')).toContain('[REDACTED:API_KEY]');
    expect(spawnCalls[1]!.args.join(' ')).not.toContain('sk-1234567890abcdefghijklmn');
  });

  it('F03 (R3 闭环): worktree 续聊重新走派单确认；prompt-only 只读切交互 PTY 前弹 unconstrained_pty 警告', async () => {
    const repo = makeGitRepo();
    const prompts: ExternalCliDispatchApprovalRequest[] = [];
    const children: FakeChild[] = [];
    let nextDecision: 'deny' | 'once' | 'session' = 'once';
    const kill = vi.fn(async () => undefined);
    const ptyProc = {
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
    };
    const ptySpawn = vi.fn(() => ptyProc);
    const profiles: ExternalCliAgentProfile[] = [
      profile({ id: 'codex', presetId: 'codex', supportsResume: true }),
      profile({ id: 'gemini', presetId: 'gemini', supportsResume: true }),
    ];
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({ maxConcurrentTasks: 4 }, profiles),
      workspaceRootProvider: () => repo,
      worktreeRoot: path.join(makeTempDir('jsll-ext-wts-'), 'root'),
      confirmDispatch: async (req) => {
        prompts.push(req);
        return nextDecision;
      },
      spawnChild: () => {
        const c = new FakeChild();
        children.push(c);
        return c as never;
      },
      killProcessTree: kill as never,
      nodePtyLoader: () => ({ spawn: ptySpawn }) as never,
    });
    try {
      // 1. Worktree followUp MUST require approval (not skipApproval)
      const wt = await service.dispatch({ profileId: 'codex', prompt: 'wt 1', mode: 'worktree' });
      await waitFor(() => children.length === 1);
      children[0]!.stdout.emit('data', '{"type":"system","session_id":"wt_sess_1"}\n');
      children[0]!.emit('close', 0);
      await waitFor(() => service.getTask(wt.taskId)?.status === 'completed');
      expect(prompts).toHaveLength(1);

      nextDecision = 'deny';
      await expect(service.followUp({ taskId: wt.taskId, prompt: 'wt follow denied' })).rejects.toMatchObject({
        code: 'APPROVAL_DENIED',
      });
      expect(prompts).toHaveLength(2);
      expect(prompts[1]!.mode).toBe('worktree');
      expect(children).toHaveLength(1);

      nextDecision = 'once';
      const accepted = await service.followUp({ taskId: wt.taskId, prompt: 'wt follow ok' });
      expect(accepted.accepted).toBe(true);
      expect(prompts).toHaveLength(3);

      // 2. Prompt-only read_only -> togglePty asks with readOnlyEnforcement = 'unconstrained_pty' BEFORE killing child
      const gem = await service.dispatch({ profileId: 'gemini', prompt: 'inspect', mode: 'read_only', sessionId: 's_gem' });
      await waitFor(() => service.getTask(gem.taskId)?.status === 'running');
      expect(prompts).toHaveLength(4);

      nextDecision = 'deny';
      await expect(service.togglePty({ taskId: gem.taskId, enablePty: true })).rejects.toMatchObject({
        code: 'APPROVAL_DENIED',
      });
      expect(prompts).toHaveLength(5);
      expect(prompts[4]!.readOnlyEnforcement).toBe('unconstrained_pty');
      expect(kill).toHaveBeenCalledTimes(0);
      expect(ptySpawn).toHaveBeenCalledTimes(0);

      nextDecision = 'once';
      const ptyRes = await service.togglePty({ taskId: gem.taskId, enablePty: true });
      expect(ptyRes.ptyId).toBe(`extpty_${gem.taskId}`);
      expect(prompts).toHaveLength(6);
      expect(prompts[5]!.readOnlyEnforcement).toBe('unconstrained_pty');
      expect(service.getTask(gem.taskId)?.readOnlyEnforcement).toBe('unconstrained_pty');
      expect(ptySpawn).toHaveBeenCalledTimes(1);
    } finally {
      for (const c of children) c.emit('close', 0);
      await service.dispose();
    }
  });

  it('F04 (R3 闭环): snapshotId 不匹配拒绝应用；超过 8 MiB 大文件等长且同 mtime 偷改仍被流式 SHA-256 检出', async () => {
    const repo = makeGitRepo();
    const bigRel = 'big.bin';
    const bigBytes = 9 * 1024 * 1024;
    const wtRoot = path.join(makeTempDir('jsll-ext-wts-'), 'root');
    const bigScript = path.join(makeTempDir('jsll-ext-script-'), 'write-big.cjs');
    fs.writeFileSync(
      bigScript,
      `const fs=require('node:fs');const b=Buffer.alloc(${bigBytes}, 65);fs.writeFileSync('${bigRel}', b);\n`,
      'utf8',
    );
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [profile({ id: 'big-writer', extraArgs: [bigScript] })]),
      workspaceRootProvider: () => repo,
      worktreeRoot: wtRoot,
      confirmDispatch: async () => 'once',
    });
    try {
      const task = await service.dispatch({ profileId: 'big-writer', prompt: 'big', mode: 'worktree' });
      await waitFor(() => service.getTask(task.taskId)?.status === 'completed');
      const liveTask = service.getTask(task.taskId)!;

      const snap1 = await service.getDiff(task.taskId);
      expect(snap1.snapshotId).toMatch(/^diff_/);

      const concurrentApplies = await Promise.all([
        service.applyDiff({ taskId: task.taskId, snapshotId: snap1.snapshotId }),
        service.applyDiff({ taskId: task.taskId, snapshotId: snap1.snapshotId }),
      ]);
      expect(concurrentApplies.filter((result) => result.applied)).toHaveLength(1);
      expect(concurrentApplies.find((result) => !result.applied)?.message).toMatch(/重新核对 Diff|review.*diff/i);
      expect(fs.statSync(path.join(repo, bigRel)).size).toBe(bigBytes);
      fs.unlinkSync(path.join(repo, bigRel));
      const beforeMutate = await service.getDiff(task.taskId);

      // Mismatched / missing snapshotId rejected even with clean worktree
      const wrongSnap = await service.applyDiff({ taskId: task.taskId, snapshotId: 'diff_wrong_id' });
      expect(wrongSnap.applied).toBe(false);
      expect(fs.existsSync(path.join(repo, bigRel))).toBe(false);

      // Modify single byte at tail inside > 8 MiB file keeping exact size and exact mtime/atime
      const wtBigPath = path.join(liveTask.worktreePath!, bigRel);
      const statBefore = fs.statSync(wtBigPath);
      const fd = fs.openSync(wtBigPath, 'r+');
      try {
        fs.writeSync(fd, Buffer.from([66]), 0, 1, bigBytes - 1);
      } finally {
        fs.closeSync(fd);
      }
      fs.utimesSync(wtBigPath, statBefore.atime, statBefore.mtime);

      const afterLargeMutate = await service.applyDiff({ taskId: task.taskId, snapshotId: beforeMutate.snapshotId });
      expect(afterLargeMutate.applied).toBe(false);
      expect(fs.existsSync(path.join(repo, bigRel))).toBe(false);
    } finally {
      await service.dispose();
    }
  });

  it('F05 (R3 闭环): Git 重命名文件在目标冲突时整批拒改；确认后写入新路径、删掉旧路径并在回执体现', async () => {
    const repo = makeGitRepo();
    const renameScript = path.join(makeTempDir('jsll-ext-rename-'), 'rename.cjs');
    fs.writeFileSync(
      renameScript,
      [
        "const fs=require('node:fs');",
        "const { execFileSync }=require('node:child_process');",
        "fs.mkdirSync('moved', { recursive: true });",
        "execFileSync('git', ['mv', 'base.txt', 'moved/renamed.txt']);",
        "fs.appendFileSync('moved/renamed.txt', 'renamed line\\n');",
        "execFileSync('git', ['add', 'moved/renamed.txt']);",
      ].join(''),
      'utf8',
    );
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [profile({ id: 'renamer', extraArgs: [renameScript] })]),
      workspaceRootProvider: () => repo,
      worktreeRoot: path.join(makeTempDir('jsll-ext-wts-'), 'root'),
      confirmDispatch: async () => 'once',
    });
    try {
      const task = await service.dispatch({ profileId: 'renamer', prompt: 'rename', mode: 'worktree' });
      await waitFor(() => service.getTask(task.taskId)?.status === 'completed');

      let snap = await service.getDiff(task.taskId);
      const renamedEntry = snap.files.find((f) => f.path === 'moved/renamed.txt');
      expect(renamedEntry).toMatchObject({ path: 'moved/renamed.txt', oldPath: 'base.txt', status: 'renamed' });

      // Mutate oldPath in repo after preview -> conflict aborts without deleting old or writing new
      fs.writeFileSync(path.join(repo, 'base.txt'), 'user modified old file\n', 'utf8');
      const blocked = await service.applyDiff({ taskId: task.taskId, snapshotId: snap.snapshotId });
      expect(blocked.applied).toBe(false);
      expect(fs.existsSync(path.join(repo, 'moved/renamed.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8')).toBe('user modified old file\n');

      // Re-preview after conflict resolution -> applies rename cleanly and removes oldPath
      snap = await service.getDiff(task.taskId);
      const applied = await service.applyDiff({ taskId: task.taskId, snapshotId: snap.snapshotId });
      expect(applied.applied).toBe(true);
      expect(applied.appliedFiles).toContain('moved/renamed.txt');
      expect(applied.appliedFiles).toContain('base.txt');
      expect(fs.existsSync(path.join(repo, 'base.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(repo, 'moved/renamed.txt'), 'utf8')).toContain('renamed line');
    } finally {
      await service.dispose();
    }
  });

  it.skipIf(process.platform !== 'win32')('F05：仅大小写变化的重命名保留文件内容和新文件名', async () => {
    const repo = makeGitRepo();
    const renameScript = path.join(makeTempDir('jsll-ext-case-'), 'rename.cjs');
    fs.writeFileSync(renameScript,
      "require('node:child_process').execFileSync('git',['mv','-f','base.txt','Base.txt']);\n");
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({}, [profile({ extraArgs: [renameScript] })]),
      workspaceRootProvider: () => repo,
      worktreeRoot: makeTempDir('jsll-ext-case-worktrees-'),
      confirmDispatch: async () => 'once',
    });
    try {
      const task = await service.dispatch({ profileId: 'fake', prompt: 'rename', mode: 'worktree' });
      await waitFor(() => service.getTask(task.taskId)?.status === 'completed');
      const preview = await service.getDiff(task.taskId);
      expect(preview.files).toMatchObject([{ path: 'Base.txt', oldPath: 'base.txt', status: 'renamed' }]);
      const applied = await service.applyDiff({ taskId: task.taskId, snapshotId: preview.snapshotId });
      expect(applied).toMatchObject({ applied: true, appliedFiles: ['Base.txt', 'base.txt'] });
      expect(fs.readdirSync(repo)).toContain('Base.txt');
      expect(fs.readdirSync(repo)).not.toContain('base.txt');
      expect(fs.readFileSync(path.join(repo, 'Base.txt'), 'utf8')).toMatch(/^base content\r?\n$/);
    } finally {
      await service.dispose();
    }
  });

  it('F06 (R3 闭环): togglePty 等待旧进程回收期间若被 stop 绝不改回 running 且过渡态计入并发槽', async () => {
    const children: FakeChild[] = [];
    let releaseKill!: () => void;
    const killGate = new Promise<void>((resolve) => {
      releaseKill = resolve;
    });
    const killEntered = { value: false };
    const ptySpawn = vi.fn();
    const profiles = [
      profile({ id: 'codex', presetId: 'codex' }),
    ];
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({ maxConcurrentTasks: 1 }, profiles),
      confirmDispatch: async () => 'session',
      spawnChild: () => {
        const c = new FakeChild();
        children.push(c);
        return c as never;
      },
      killProcessTree: async () => {
        killEntered.value = true;
        await killGate;
      },
      nodePtyLoader: () => ({ spawn: ptySpawn }) as never,
    });
    try {
      const a = await service.dispatch({ profileId: 'codex', prompt: 'first' });
      await waitFor(() => service.getTask(a.taskId)?.status === 'running');

      const togglePromise = service.togglePty({ taskId: a.taskId, enablePty: true });
      await waitFor(() => killEntered.value);

      // Dispatch second task while task A is mid-PTY transition (slot 1 must remain occupied)
      const b = await service.dispatch({ profileId: 'codex', prompt: 'second' });
      await new Promise((r) => setTimeout(r, 30));
      expect(children).toHaveLength(1);
      expect(service.getTask(b.taskId)?.status).toBe('queued');

      // Stop task A BEFORE killProcessTree finishes, then release killGate
      const stopped = await service.stop(a.taskId);
      expect(stopped.stopped).toBe(true);
      releaseKill();
      const toggleResult = await togglePromise;

      expect(toggleResult).toEqual({ ptyId: null });
      expect(ptySpawn).toHaveBeenCalledTimes(0);
      expect(service.getTask(a.taskId)?.status).toBe('stopped');
      await waitFor(() => children.length === 2);
    } finally {
      for (const c of children) c.emit('close', 0);
      await service.dispose();
    }
  });

  it('F06：旧进程退出后 PTY 启动失败，任务释放并发位', async () => {
    const children: FakeChild[] = [];
    const killProcessTree = vi.fn(async () => undefined);
    const ptySpawn = vi.fn(() => { throw new Error('synthetic PTY startup failure'); });
    const service = new ExternalCliService({
      settingsProvider: () => makeSettings({ maxConcurrentTasks: 1 }, [profile({ id: 'codex', presetId: 'codex' })]),
      confirmDispatch: async () => 'once',
      spawnChild: () => {
        const child = new FakeChild();
        children.push(child);
        return child as never;
      },
      killProcessTree,
      nodePtyLoader: () => ({ spawn: ptySpawn }) as never,
    });
    try {
      const first = await service.dispatch({ profileId: 'codex', prompt: 'first' });
      await waitFor(() => service.getTask(first.taskId)?.status === 'running');
      const second = await service.dispatch({ profileId: 'codex', prompt: 'second' });
      expect(service.getTask(second.taskId)?.status).toBe('queued');
      await expect(service.togglePty({ taskId: first.taskId, enablePty: true })).rejects.toThrow('synthetic PTY startup failure');
      expect(killProcessTree).toHaveBeenCalledTimes(1);
      expect(service.getTask(first.taskId)).toMatchObject({ status: 'failed', ptyId: null });
      await waitFor(() => service.getTask(second.taskId)?.status === 'running');
      expect(children).toHaveLength(2);
    } finally {
      for (const child of children) child.emit('close', 0);
      await service.dispose();
    }
  });

  it('F09 (R3 闭环): 同一主会话忙时并发两个 ext_worker_ 完工唤醒均保留并完整注入续轮提示词', async () => {
    const ctx = createIsolatedTestContext('jsll-ext-f09-wakeup-');
    const clock = new MutableClock();
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    storage.saveProviderConfig({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      defaultModelId: 'deepseek-chat',
    });

    const recordedPrompts: string[] = [];
    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });
    let callIndex = 0;

    const providerPort: ProviderPort = {
      name: 'fake-provider',
      async *streamTurn(request: ProviderTurnRequest): AsyncIterable<ProviderStreamChunk> {
        callIndex += 1;
        const lastMsg = request.messages[request.messages.length - 1];
        const text = Array.isArray(lastMsg?.content)
          ? lastMsg.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
          : typeof lastMsg?.content === 'string'
            ? lastMsg.content
            : '';
        recordedPrompts.push(text);
        if (callIndex === 1) {
          await firstTurnGate;
        }
        yield { type: 'text-delta', delta: `turn_${callIndex}` };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };

    const sessionService = new SessionService({
      storage,
      clock,
      processId: 'proc_ext_f09_real',
      providerPort,
      credentialPort: {
        hasKey: async () => true,
        getKey: async () => 'sk-f09-synthetic',
        setKey: async () => undefined,
        deleteKey: async () => undefined,
      },
    });
    const session = sessionService.createSession({
      title: 'Busy Main',
      workspaceRoot: ctx.workspaceDir,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    try {
      const firstPromise = sessionService.send({
        sessionId: session.id,
        text: 'initial user prompt',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      });
      await waitFor(() => recordedPrompts.length === 1);

      expect(
        sessionService.dispatchInternalWakeup({
          sessionId: session.id,
          timerId: 'ext_worker_w1',
          prompt: 'WORKER_ONE_REPORT file_a.ts',
        }),
      ).toBe(true);
      expect(
        sessionService.dispatchInternalWakeup({
          sessionId: session.id,
          timerId: 'ext_worker_w2',
          prompt: 'WORKER_TWO_REPORT file_b.ts',
        }),
      ).toBe(true);
      for (const timerId of ['timer_interleaved', 'timer_latest']) {
        expect(sessionService.dispatchInternalWakeup({ sessionId: session.id, timerId, prompt: timerId })).toBe(true);
      }

      releaseFirstTurn();
      await firstPromise;
      await waitFor(() => recordedPrompts.length === 2);
      expect(recordedPrompts[1]).toContain('WORKER_ONE_REPORT file_a.ts');
      expect(recordedPrompts[1]).toContain('WORKER_TWO_REPORT file_b.ts');
      expect(recordedPrompts[1]).toContain('timer_latest');
    } finally {
      storage.close();
      ctx.cleanup();
    }
  });

  it('F10 + F12 (R3 闭环): 切 PTY 清空旧 jsonTail 不复活用量、过滤中间事件、两段秘密参数与已知值从严脱敏', async () => {
    const repo = makeGitRepo();
    const childCodex = new FakeChild();
    const childClaude = new FakeChild();
    const queue = [childCodex, childClaude];
    const spawnCalls: Array<{ args: string[]; env: Record<string, string> }> = [];
    const ptyProc = {
      write: vi.fn(),
      kill: vi.fn(),
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
    };

    const service = new ExternalCliService({
      settingsProvider: () => makeSettings(
        { stripHostCredentials: false, outboundRedaction: true },
        [
          profile({
            id: 'codex',
            presetId: 'codex',
            extraArgs: ['--token', 'opaque_token_secret_99', '--api-key=opaque_eq_secret_88', '-H', 'Authorization: opaque_hdr_77', '--header=Cookie: cookie-private', '--password=left-explicit-known-secret-xyz-right'],
          }),
          profile({
            id: 'claude',
            presetId: 'claude',
          }),
        ],
      ),
      workspaceRootProvider: () => repo,
      envSource: {
        PATH: process.env.PATH ?? '',
        WEIRD_HOST_VAR: 'prefix_explicit-known-secret-xyz_suffix',
        URL_CRED_VAR: 'https://alice:hunter2@internal.example.com/repo',
        SAFE_PLAIN_VAR: 'keep-me-123',
      },
      knownSecretsProvider: () => ['explicit-known-secret-xyz'],
      confirmDispatch: async () => 'once',
      spawnChild: (_file, args, opts) => {
        spawnCalls.push({ args: [...args], env: opts.env ?? {} });
        return queue.shift() as never;
      },
      killProcessTree: async () => undefined,
      nodePtyLoader: () => ({ spawn: () => ptyProc }) as never,
    });
    try {
      // 1. Codex receives turn.completed usage, then switches to interactive PTY and stops -> usage stays null
      const tCodex = await service.dispatch({ profileId: 'codex', prompt: 'use explicit-known-secret-xyz now', mode: 'read_only' });
      await waitFor(() => service.getTask(tCodex.taskId)?.status === 'running');
      childCodex.stdout.emit('data', '{"type":"item.completed","usage":{"input_tokens":5,"output_tokens":1}}\n');
      childCodex.stdout.emit('data', '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}\n');
      childCodex.emit('close', 0);
      await waitFor(() => service.getTask(tCodex.taskId)?.status === 'completed');
      expect(service.getTask(tCodex.taskId)?.usage).toEqual({ inputTokens: 10, outputTokens: 2, totalTokens: 12 });

      await service.togglePty({ taskId: tCodex.taskId, enablePty: true });
      expect(service.getTask(tCodex.taskId)?.usage).toBeNull();
      await service.togglePty({ taskId: tCodex.taskId, enablePty: false });
      expect(service.getTask(tCodex.taskId)?.usage).toBeNull();

      // F12 checks on codex spawn
      const codexArgs = spawnCalls[0]!.args;
      const promptArg = codexArgs.find((a) => a.includes('use ')) ?? '';
      expect(promptArg).toContain('[REDACTED]');
      expect(promptArg).not.toContain('explicit-known-secret-xyz');
      expect(codexArgs.join(' ')).not.toContain('opaque_token_secret_99');
      expect(codexArgs.join(' ')).not.toContain('opaque_eq_secret_88');
      expect(codexArgs.join(' ')).not.toContain('opaque_hdr_77');
      expect(codexArgs.join(' ')).toContain('--api-key=[REDACTED]');
      expect(codexArgs).toContain('--header=Cookie: [REDACTED]');
      expect(codexArgs).toContain('--password=[REDACTED]');
      expect(spawnCalls[0]!.env.SAFE_PLAIN_VAR).toBe('keep-me-123');
      expect(spawnCalls[0]!.env.WEIRD_HOST_VAR).toBeUndefined();
      expect(spawnCalls[0]!.env.URL_CRED_VAR).toBeUndefined();

      // 2. Claude non-terminal `assistant` event usage ignored if no terminal `result` event arrives
      const tClaude = await service.dispatch({ profileId: 'claude', prompt: 'check', mode: 'read_only' });
      await waitFor(() => service.getTask(tClaude.taskId)?.status === 'running');
      childClaude.stdout.emit('data', '{"type":"assistant","usage":{"input_tokens":777,"output_tokens":3}}\n');
      childClaude.emit('close', 0);
      await waitFor(() => service.getTask(tClaude.taskId)?.status === 'completed');
      expect(service.getTask(tClaude.taskId)?.usage).toBeNull();
    } finally {
      childCodex.emit('close', 0);
      childClaude.emit('close', 0);
      await service.dispose();
    }
  });
});
