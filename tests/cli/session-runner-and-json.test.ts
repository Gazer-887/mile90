import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, vi } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { parseCliArgs, runCli } from '../../src/cli/index.js';
import { createTestHostRuntime, HostAppRuntime } from '../../src/host/app-runtime.js';
import {
  createChunkedSseResponse,
  InMemoryCredentialPort,
} from '../provider/sse-fixtures.js';

interface WireRequest {
  model: string;
  stream?: boolean;
  reasoning_effort?: string;
  tools?: Array<{ function: { name: string } }>;
  messages: Array<{ role: string; content: unknown }>;
}

function createTempCliEnv(): {
  dataDir: string;
  workspaceDir: string;
  cleanup(): void;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-cli-print-'));
  const dataDir = path.join(root, 'data');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');
  return {
    dataDir,
    workspaceDir,
    cleanup: () =>
      fs.rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      }),
  };
}

function seedLocalProvider(dataDir: string): void {
  const runtime = createTestHostRuntime({ kind: 'desktop', explicitDataDir: dataDir });
  try {
    runtime.storage.saveProviderConfig({
      id: 'local',
      name: '离线测试',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:19999/v1',
      defaultModelId: 'normal',
      models: ['normal'],
    });
  } finally {
    runtime.dispose();
  }
}

function respondText(content: string): Response {
  return createChunkedSseResponse([
    { data: { choices: [{ delta: { content }, finish_reason: 'stop' }] } },
    { data: '[DONE]' },
  ]);
}

function respondToolCall(name: string, args: Record<string, unknown>): Response {
  return createChunkedSseResponse([
    {
      data: {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'tool-0',
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
    },
    { data: '[DONE]' },
  ]);
}

function createFetch(
  answer: (request: WireRequest, streamStep: number) => Response,
): typeof globalThis.fetch {
  let streamSteps = 0;
  return async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as WireRequest;
    if (!request.stream) {
      return Response.json({ choices: [{ message: { content: '[]' }, finish_reason: 'stop' }] });
    }
    const step = streamSteps;
    streamSteps += 1;
    return answer(request, step);
  };
}

async function runPrint(
  args: readonly string[],
  options: {
    dataDir: string;
    fetchImpl: typeof globalThis.fetch;
    isTTY?: boolean;
    promptLine?: () => Promise<string>;
    io?: { stdout?: (text: string) => void; stderr?: (text: string) => void };
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const credentialPort = new InMemoryCredentialPort();
  await credentialPort.setKey('local', 'sk-cli-test-local');
  let stdout = '';
  let stderr = '';
  const code = await runCli([...args, '--data-dir', options.dataDir], {
    testMode: true,
    credentialPort,
    fetchImpl: options.fetchImpl,
    io: {
      stdout: (text) => {
        stdout += text;
        options.io?.stdout?.(text);
      },
      stderr: (text) => {
        stderr += text;
        options.io?.stderr?.(text);
      },
      isTTY: options.isTTY ?? false,
      promptLine: options.promptLine,
    },
  });
  return { code, stdout, stderr };
}

function readSessions(dataDir: string) {
  const storage = new SqliteStorage({
    dataDir: path.join(dataDir, 'storage'),
    requireTestMarker: true,
  });
  try {
    return storage.listSessions();
  } finally {
    storage.close();
  }
}

test.each(['autoEdit', 'full'] as const)('-p 默认 readOnly 拒绝写盘；显式 --permission-mode %s 允许写盘', async (mode) => {
  const ctx = createTempCliEnv();
  try {
    seedLocalProvider(ctx.dataDir);
    const targetFile = path.join(ctx.workspaceDir, 'out.txt');

    let readOnlySteps = 0;
    const readOnlyFetch = createFetch(() => {
      readOnlySteps += 1;
      return readOnlySteps === 1
        ? respondToolCall('write_file', { path: 'out.txt', content: 'should-not-exist' })
        : respondText('只读模式已结束');
    });
    const readOnlyRun = await runPrint(
      ['-p', '写一个文件', '--cwd', ctx.workspaceDir, '--provider', 'local', '--model', 'normal'],
      { dataDir: ctx.dataDir, fetchImpl: readOnlyFetch },
    );
    assert.equal(readOnlyRun.code, 1, '只读模式写盘必须失败并返回非零');
    assert.ok(
      readOnlyRun.stderr.includes('禁止所有文件写入与修改'),
      `只读模式应明确拒绝写盘，实际 stderr：${readOnlyRun.stderr}`,
    );
    assert.equal(fs.existsSync(targetFile), false, '默认 readOnly 必须拒绝写盘');
    const readOnlySessions = readSessions(ctx.dataDir);
    assert.equal(readOnlySessions.length, 1);
    assert.equal(readOnlySessions[0]!.permissionMode, 'readOnly');

    let fullSteps = 0;
    const fullFetch = createFetch(() => {
      fullSteps += 1;
      return fullSteps === 1
        ? respondToolCall('write_file', { path: 'out2.txt', content: 'written-by-full' })
        : respondText('全权限模式已结束');
    });
    const fullRun = await runPrint(
      [
        '-p',
        '写一个文件',
        '--cwd',
        ctx.workspaceDir,
        '--provider',
        'local',
        '--model',
        'normal',
        '--permission-mode',
        mode,
      ],
      { dataDir: ctx.dataDir, fetchImpl: fullFetch },
    );
    assert.equal(fullRun.code, 0, fullRun.stderr);
    assert.equal(
      fs.readFileSync(path.join(ctx.workspaceDir, 'out2.txt'), 'utf8'),
      'written-by-full',
      '显式 full 在非 TTY 下必须真正写盘',
    );
    const fullSessions = readSessions(ctx.dataDir);
    assert.equal(fullSessions.length, 2);
    assert.equal(
      fullSessions.some((session) => session.permissionMode === mode),
      true,
    );
  } finally {
    ctx.cleanup();
  }
});

test('-p 在 TTY 中也不会为了写盘打开交互审批', async () => {
  const ctx = createTempCliEnv();
  try {
    seedLocalProvider(ctx.dataDir);
    let writesRequested = 0;
    let approvals = 0;
    const fetchImpl = createFetch((_request, step) => {
      if (step !== 0) return respondText('结束');
      writesRequested += 1;
      return respondToolCall('write_file', { path: 'out.txt', content: 'denied' });
    });
    const run = await runPrint(
      ['-p', '写文件', '--permission-mode', 'ask', '--cwd', ctx.workspaceDir, '--provider', 'local', '--json'],
      {
        dataDir: ctx.dataDir, fetchImpl, isTTY: true,
        promptLine: async () => { approvals += 1; return 'yes'; },
      },
    );
    assert.equal(writesRequested, 1);
    assert.equal(approvals, 0);
    assert.match(run.stdout, /"type":"approval.auto_denied"/);
    assert.equal(fs.existsSync(path.join(ctx.workspaceDir, 'out.txt')), false);
  } finally {
    ctx.cleanup();
  }
});

test.each([
  ['y', 'autoEdit'],
  ['n', 'ask'],
] as const)('m90 run 的 TTY 审批输入 %s 后会话权限为 %s', async (answer, expectedMode) => {
  const ctx = createTempCliEnv();
  try {
    seedLocalProvider(ctx.dataDir);
    const credentialPort = new InMemoryCredentialPort();
    await credentialPort.setKey('local', 'sk-cli-test-local');
    const promptLine = vi.fn(async () => answer);
    const fetchImpl = createFetch((_request, step) => step === 0
      ? respondToolCall('request_permission_grant', {
        scope: 'session_permission_mode', duration: 'session', mode: 'autoEdit', reason: '验证会话授权',
      })
      : respondText('结束'));

    const code = await runCli(['run', '申请会话权限', '--data-dir', ctx.dataDir,
      '--cwd', ctx.workspaceDir, '--provider', 'local', '--permission-mode', 'ask'], {
      testMode: true, credentialPort, fetchImpl,
      io: { isTTY: true, stdout: () => {}, stderr: () => {}, promptLine },
    });

    assert.equal(code, 0);
    assert.equal(promptLine.mock.calls.length, 1);
    assert.deepEqual(readSessions(ctx.dataDir).map((session) => session.permissionMode), [expectedMode]);
  } finally {
    ctx.cleanup();
  }
});

test('-p 的提示词与子命令同名时仍走无头入口', () => {
  assert.equal(parseCliArgs(['-p', 'status']).command, 'print');
  assert.deepEqual(parseCliArgs(['-p', 'auth', 'delete', 'local']).positionals, ['auth', 'delete', 'local']);
});

test('-p 不会临时改写已有会话的权限档位', async () => {
  const ctx = createTempCliEnv();
  try {
    const runtime = createTestHostRuntime({ kind: 'desktop', explicitDataDir: ctx.dataDir });
    const session = runtime.service.createSession({ workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' });
    runtime.dispose();
    let calls = 0;
    const run = await runPrint(
      ['-p', '写一个文件', '--session', session.id, '--permission-mode', 'full', '--json'],
      {
        dataDir: ctx.dataDir,
        fetchImpl: createFetch(() => { calls += 1; return respondText('不应进入模型'); }),
      },
    );
    assert.equal(run.code, 1);
    assert.match(run.stderr, /权限为 ask/);
    assert.equal(calls, 0);
    assert.equal(readSessions(ctx.dataDir)[0]?.permissionMode, 'ask');
  } finally {
    ctx.cleanup();
  }
});

test('-p --json --help 将帮助发送到 stderr，stdout 保持可逐行解析', async () => {
  const ctx = createTempCliEnv();
  try {
    const run = await runPrint(['-p', '--json', '--help'], {
      dataDir: ctx.dataDir, fetchImpl: createFetch(() => respondText('不应进入模型')),
    });
    assert.equal(run.code, 0);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /--help/);
  } finally {
    ctx.cleanup();
  }
});

test('-p --json 输出纯 schemaVersion=1 NDJSON，杂散 console.log / process.stdout.write 全部改道 stderr', async () => {
  const ctx = createTempCliEnv();
  const create = HostAppRuntime.create.bind(HostAppRuntime);
  const createSpy = vi.spyOn(HostAppRuntime, 'create');
  try {
    seedLocalProvider(ctx.dataDir);
    createSpy.mockImplementation((options) => {
      console.log('stray-log-during-bootstrap');
      const runtime = create(options);
      const dispose = runtime.dispose.bind(runtime);
      runtime.dispose = () => {
        process.stdout.write('stray-log-during-dispose\n');
        dispose();
      };
      return runtime;
    });
    let steps = 0;
    const fetchImpl = createFetch(() => {
      steps += 1;
      if (steps === 1) {
        console.log('stray-console-log-from-provider');
        process.stdout.write('stray-process-stdout-from-provider\n');
        return respondText('纯净的 JSON 答案');
      }
      return respondText('纯净的 JSON 答案');
    });

    const run = await runPrint(
      ['-p', '请回答', '--cwd', ctx.workspaceDir, '--provider', 'local', '--model', 'normal', '--json'],
      { dataDir: ctx.dataDir, fetchImpl },
    );

    assert.equal(run.code, 0, run.stderr);
    const lines = run.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
    assert.ok(lines.length >= 4, `应有 session.start / turn / text / turn.end 等事件，实际 ${lines.length} 行`);
    const events = lines.map((line) => {
      const parsed = JSON.parse(line) as {
        schemaVersion?: number;
        type?: string;
        timestamp?: string;
        delta?: string;
      };
      assert.equal(parsed.schemaVersion, 1);
      assert.equal(typeof parsed.type, 'string');
      assert.equal(typeof parsed.timestamp, 'string');
      return parsed;
    });
    const types = events.map((event) => event.type);
    assert.ok(types.includes('session.start'));
    assert.ok(types.includes('text.delta'));
    assert.ok(types.includes('turn.end'));
    assert.equal(
      events
        .filter((event) => event.type === 'text.delta')
        .map((event) => event.delta ?? '')
        .join('')
        .includes('纯净的 JSON 答案'),
      true,
    );
    assert.equal(run.stdout.includes('stray-console-log-from-provider'), false);
    assert.equal(run.stdout.includes('stray-process-stdout-from-provider'), false);
    assert.ok(run.stderr.includes('stray-console-log-from-provider'));
    assert.ok(run.stderr.includes('stray-process-stdout-from-provider'));
    assert.ok(run.stderr.includes('stray-log-during-bootstrap'));
    assert.ok(run.stderr.includes('stray-log-during-dispose'));
  } finally {
    createSpy.mockRestore();
    ctx.cleanup();
  }
});

test('-p 无头模式对 question.requested 自动取消并继续，不悬挂等待', async () => {
  const ctx = createTempCliEnv();
  try {
    seedLocalProvider(ctx.dataDir);
    let steps = 0;
    const fetchImpl = createFetch(() => {
      steps += 1;
      if (steps === 1) {
        return respondToolCall('ask_user_question', {
          questions: [
            {
              question: '颜色选哪个？',
              options: [{ label: '红' }, { label: '蓝' }],
            },
          ],
        });
      }
      return respondText('已按默认继续完成');
    });

    const run = await runPrint(
      ['-p', '问个问题再继续', '--cwd', ctx.workspaceDir, '--provider', 'local', '--model', 'normal', '--json'],
      { dataDir: ctx.dataDir, fetchImpl },
    );

    assert.equal(run.code, 0, run.stderr);
    const events = run.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { type?: string; delta?: string });
    const types = events.map((event) => event.type);
    assert.ok(types.includes('question.auto_cancelled'), '必须发出 question.auto_cancelled 事件');
    assert.equal(
      events
        .filter((event) => event.type === 'text.delta')
        .map((event) => event.delta ?? '')
        .join('')
        .includes('已按默认继续完成'),
      true,
    );
  } finally {
    ctx.cleanup();
  }
});

test('src/cli/bin.ts 在启动 CLI 前清除 ELECTRON_RUN_AS_NODE', () => {
  const binSource = fs.readFileSync(path.resolve('src/cli/bin.ts'), 'utf8');
  assert.ok(
    binSource.includes('delete process.env.ELECTRON_RUN_AS_NODE'),
    'bin.ts 必须删除 ELECTRON_RUN_AS_NODE，避免子 shell 继承 Electron 纯 Node 模式',
  );
  const deleteIndex = binSource.indexOf('delete process.env.ELECTRON_RUN_AS_NODE');
  const runIndex = binSource.indexOf('runCli(');
  assert.ok(deleteIndex !== -1 && runIndex !== -1 && deleteIndex < runIndex, '删除动作必须发生在运行 CLI 之前');
});
