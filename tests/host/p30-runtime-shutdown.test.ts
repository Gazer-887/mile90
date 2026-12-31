import { expect, test, vi } from 'vitest';
import { HostAppRuntime } from '../../src/host/app-runtime.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import { InMemoryCredentialPort } from '../provider/sse-fixtures.js';

test('退出等待 SessionEnd 再关库，并清理团队巡检定时器', async () => {
  const ctx = createIsolatedTestContext('jsll-p30-shutdown-');
  const schedule = vi.spyOn(globalThis, 'setInterval');
  const clear = vi.spyOn(globalThis, 'clearInterval');
  const runtime = HostAppRuntime.create({
    kind: 'cli', explicitDataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir],
    testMode: true, credentialPort: new InMemoryCredentialPort(),
  });
  try {
    const session = runtime.service.createSession({ workspaceRoot: ctx.workspaceDir });
    const turn = runtime.storage.createTurn({ id: 'turn-shutdown', sessionId: session.id, providerId: 'p', modelId: 'm' });
    runtime.storage.updateSessionStatus(session.id, 'running', turn.id);
    const teamsTimer = schedule.mock.results[schedule.mock.calls.findIndex(([, ms]) => ms === 30_000)]?.value;
    expect(teamsTimer).toBeDefined();
    const close = vi.spyOn(runtime.storage, 'close');
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let hookFinished = false;
    const trigger = runtime.hookEngine.trigger.bind(runtime.hookEngine);
    const hook = vi.spyOn(runtime.hookEngine, 'trigger').mockImplementation(async (input) => {
      if (input.event === 'SessionEnd') {
        await pending;
        expect(runtime.storage.getSession(session.id)?.id).toBe(session.id);
        hookFinished = true;
      }
      return trigger(input);
    });
    const shutdown = runtime.flushBeforeDispose().then(() => runtime.dispose());
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ event: 'SessionEnd', sessionId: session.id }));
    expect(close).not.toHaveBeenCalled();
    release();
    await shutdown;
    expect(hookFinished).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith(teamsTimer);
  } finally {
    runtime.dispose();
    schedule.mockRestore();
    clear.mockRestore();
    ctx.cleanup();
  }
});


test('设置文件保留零工具步上限和自定义 Goal 轮次，已有 Goal 不改写', () => {
  const ctx = createIsolatedTestContext('jsll-p30-settings-');
  const runtime = HostAppRuntime.create({
    kind: 'cli', explicitDataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir],
    testMode: true, credentialPort: new InMemoryCredentialPort(),
  });
  try {
    const previous = runtime.service.createSession({ workspaceRoot: ctx.workspaceDir });
    runtime.service.setSessionGoal({ sessionId: previous.id, objective: '既有目标', maxRounds: 10 });
    expect(runtime.updateSettings({ maxToolSteps: 0, goalMaxRounds: 37 })).toMatchObject({ maxToolSteps: 0, goalMaxRounds: 37 });
    expect(runtime.getSettings()).toMatchObject({ maxToolSteps: 0, goalMaxRounds: 37 });
    const next = runtime.service.createSession({ workspaceRoot: ctx.workspaceDir });
    expect(runtime.service.setSessionGoal({ sessionId: next.id, objective: '新目标' })?.maxRounds).toBe(37);
    expect(runtime.service.setSessionGoal({ sessionId: previous.id, objective: '既有目标', status: 'paused' })?.maxRounds).toBe(10);
  } finally {
    runtime.dispose();
    ctx.cleanup();
  }
});


test('等待 TurnStart 的请求不能在退出快照之后创建新轮次', async () => {
  const ctx = createIsolatedTestContext('jsll-p30-drain-');
  const runtime = HostAppRuntime.create({
    kind: 'cli', explicitDataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir],
    testMode: true, credentialPort: new InMemoryCredentialPort(), providerPort: {
      name: 'fixture',
      async *streamTurn() {
        yield { type: 'finish', finishReason: 'stop' } as const;
      },
    },
  });
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  try {
    const session = runtime.service.createSession({ workspaceRoot: ctx.workspaceDir });
    runtime.storage.saveProviderConfig({
      id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:9980/v1', defaultModelId: 'm',
    });
    const trigger = runtime.hookEngine.trigger.bind(runtime.hookEngine);
    vi.spyOn(runtime.hookEngine, 'trigger').mockImplementation(async (input) => {
      if (input.event === 'TurnStart') { entered(); await pending; }
      return trigger(input);
    });
    const run = runtime.service.send({ sessionId: session.id, text: '排队启动', providerId: 'p', modelId: 'm' });
    await Promise.race([started, run.then(() => { throw new Error('尚未进入 TurnStart'); })]);
    await runtime.flushBeforeDispose();
    release();
    await expect(run).rejects.toMatchObject({ code: 'ABORTED' });
    expect(runtime.storage.listTurns(session.id)).toHaveLength(0);
    expect(runtime.storage.getSessionLease(session.id)).toBeNull();
  } finally {
    release();
    runtime.dispose();
    ctx.cleanup();
  }
});
