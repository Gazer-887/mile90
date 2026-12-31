import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import type {
  ProviderPort,
  ProviderStreamChunk,
  ProviderTurnRequest,
} from '../../src/core/ports.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import {
  CliApprovalPort,
  formatCliHelp,
  parseCliArgs,
  runCli,
} from '../../src/cli/index.js';
import { EnvCredentialPort } from '../../src/host/credential-cli.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';

function createTempCliEnv(): {
  root: string;
  dataDir: string;
  workspaceDir: string;
  cleanup(): void;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-cli-test-'));
  const dataDir = path.join(root, 'data');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');
  return {
    root,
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

test('CLI 参数校验、--help 不伪列、禁止 --yes 自动批准、不引入 Electron/DOM', async () => {
  const helpText = formatCliHelp();
  assert.ok(helpText.includes('run'));
  assert.ok(helpText.includes('status'));
  assert.ok(helpText.includes('sessions'));
  assert.ok(helpText.includes('resume'));
  assert.ok(helpText.includes('result'));
  assert.ok(helpText.includes('stop'));
  assert.equal(helpText.includes('plugin'), false);
  assert.equal(helpText.includes('--yes'), false);

  for (const forbidden of ['--yes', '-y', '--auto-approve']) {
    assert.throws(
      () => parseCliArgs(['run', 'hello', forbidden]),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
  }

  const parsed = parseCliArgs([
    'run',
    '测试目标',
    '--thinking',
    'disabled',
    '--effort',
    'low',
    '--mode',
    'readOnly',
  ]);
  assert.equal(parsed.thinkingMode, 'disabled');
  assert.equal(parsed.reasoningEffort, 'low');
  assert.equal(parsed.mode, 'readOnly');

  // 静态检查 src/cli 不依赖 electron 或 DOM
  const cliSrc = fs.readFileSync(
    path.resolve('src/cli/index.ts'),
    'utf8',
  );
  assert.equal(/\bfrom\s+['"]electron['"]/.test(cliSrc), false);
  assert.equal(/\bwindow\./.test(cliSrc), false);

  // 不支持的子命令显式报错退出非 0
  let stderr = '';
  const badCmdCode = await runCli(['approve', 'appr_1'], {
    io: {
      stdout: () => {},
      stderr: (t) => {
        stderr += t;
      },
      isTTY: false,
    },
  });
  assert.equal(badCmdCode, 2);
  assert.ok(stderr.includes('不支持'));
});

test('CLI 真实 run/status/sessions/resume/result/cross-process stop(UNSUPPORTED)/SIGINT 闭环', async () => {
  const envCtx = createTempCliEnv();
  try {
    // 1. 未配置任何供应商时 run 返回非零且不伪造输出（NOT_FOUND）
    let outNoKey = '';
    let errNoKey = '';
    const noKeyCode = await runCli(
      ['run', 'hello', '--data-dir', envCtx.dataDir, '--cwd', envCtx.workspaceDir],
      {
        testMode: true,
        env: {},
        io: {
          stdout: (t) => {
            outNoKey += t;
          },
          stderr: (t) => {
            errNoKey += t;
          },
          isTTY: false,
        },
      },
    );
    assert.equal(noKeyCode, 1);
    assert.ok(errNoKey.includes('未指定模型 ID'), errNoKey);
    assert.equal(errNoKey.includes('VALIDATION_ERROR'), false);
    assert.equal(outNoKey.includes('模拟'), false);

    // 2. 仅在 tests 中注入 ProviderPort 测试替身跑通真实数据库与状态查询
    const testProvider: ProviderPort = {
      name: 'cli-test-double',
      async *streamTurn(
        req: ProviderTurnRequest,
      ): AsyncIterable<ProviderStreamChunk> {
        yield {
          type: 'reasoning-delta',
          delta: `thinking:${req.thinkingMode ?? 'default'}:${req.reasoningEffort ?? 'default'}`,
        };
        yield { type: 'text-delta', delta: 'CLI真实库回复完成' };
        yield {
          type: 'usage',
          usage: {
            callId: req.callId,
            role: 'main',
            providerId: req.providerId,
            modelId: req.modelId,
            status: 'completed',
            inputTokens: 120,
            outputTokens: 20,
            cacheReadTokens: 60,
            cacheInclusion: 'inclusive',
            outputDurationMs: 1000,
          },
        };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };

    let runOut = '';
    const runCode = await runCli(
      [
        'run',
        '请检查环境',
        '--data-dir',
        envCtx.dataDir,
        '--cwd',
        envCtx.workspaceDir,
        '--thinking',
        'enabled',
        '--effort',
        'low',
      ],
      {
        testMode: true,
        providerPort: testProvider,
        credentialPort: new EnvCredentialPort({ DEEPSEEK_API_KEY: 'sk-test' }),
        io: {
          stdout: (t) => {
            runOut += t;
          },
          stderr: () => {},
          isTTY: false,
        },
      },
    );
    assert.equal(runCode, 0);
    assert.ok(runOut.includes('thinking:enabled:low'));
    assert.ok(runOut.includes('CLI真实库回复完成'));

    const sessionIdMatch = runOut.match(/\[session\]\s+(sess_[a-zA-Z0-9]+)/);
    assert.ok(sessionIdMatch?.[1]);
    const sessionId = sessionIdMatch[1];

    // 3. 独立 CLI sessions / status / result 从真实库读取
    let sessionsOut = '';
    assert.equal(
      await runCli(['sessions', '--data-dir', envCtx.dataDir], {
        testMode: true,
        io: {
          stdout: (t) => {
            sessionsOut += t;
          },
          stderr: () => {},
          isTTY: false,
        },
      }),
      0,
    );
    assert.ok(sessionsOut.includes(sessionId));

    let statusOut = '';
    assert.equal(
      await runCli(['status', '--session', sessionId, '--data-dir', envCtx.dataDir], {
        testMode: true,
        io: {
          stdout: (t) => {
            statusOut += t;
          },
          stderr: () => {},
          isTTY: false,
        },
      }),
      0,
    );
    assert.ok(statusOut.includes('状态：completed'));
    assert.ok(statusOut.includes('50.0%'));

    let resultOut = '';
    assert.equal(
      await runCli(['result', sessionId, '--data-dir', envCtx.dataDir], {
        testMode: true,
        io: {
          stdout: (t) => {
            resultOut += t;
          },
          stderr: () => {},
          isTTY: false,
        },
      }),
      0,
    );
    assert.ok(resultOut.includes('CLI真实库回复完成'));

    // 4. 模拟另一进程持有写入租约时，CLI status 显示租约，CLI stop 返回不支持跨进程停止
    const otherRuntime = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
    });
    try {
      const leaseRes = otherRuntime.storage.acquireSessionLease({
        sessionId,
        holderProcessId: 'desktop_proc_999',
        leaseToken: 'lease_ext',
        ttlMs: 30_000,
      });
      assert.equal(leaseRes.acquired, true);

      let crossStatusOut = '';
      assert.equal(
        await runCli(['status', '--session', sessionId, '--data-dir', envCtx.dataDir], {
          testMode: true,
          io: {
            stdout: (t) => {
              crossStatusOut += t;
            },
            stderr: () => {},
            isTTY: false,
          },
        }),
        0,
      );
      assert.ok(crossStatusOut.includes('desktop_proc_999'));

      let crossStopErr = '';
      const crossStopCode = await runCli(
        ['stop', sessionId, '--data-dir', envCtx.dataDir],
        {
          testMode: true,
          io: {
            stdout: () => {},
            stderr: (t) => {
              crossStopErr += t;
            },
            isTTY: false,
          },
        },
      );
      assert.equal(crossStopCode, 1);
      assert.ok(crossStopErr.includes('不支持') && crossStopErr.includes('跨进程停止会话'), crossStopErr);
      assert.equal(crossStopErr.includes('UNSUPPORTED'), false);
      otherRuntime.storage.releaseSessionLease({
        sessionId,
        leaseToken: 'lease_ext',
      });
    } finally {
      otherRuntime.dispose();
    }

    // 5. SIGINT 停止运行并安全关闭 DB（无挂起、无租约泄漏）
    const signalListeners = new Set<() => void>();
    let releaseSlow!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slowProvider: ProviderPort = {
      name: 'cli-slow-sigint',
      async *streamTurn(
        _req: ProviderTurnRequest,
        signal: AbortSignal,
      ): AsyncIterable<ProviderStreamChunk> {
        yield { type: 'text-delta', delta: 'partial' };
        releaseSlow();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };

    const sigRunPromise = runCli(
      ['run', '等待中断', '--data-dir', envCtx.dataDir],
      {
        testMode: true,
        providerPort: slowProvider,
        io: {
          stdout: () => {},
          stderr: () => {},
          isTTY: false,
        },
        processSignalTarget: {
          on(_ev, fn) {
            signalListeners.add(fn);
          },
          off(_ev, fn) {
            signalListeners.delete(fn);
          },
        },
      },
    );
    await startedPromise;
    for (const fn of signalListeners) {
      fn();
    }
    const sigExitCode = await sigRunPromise;
    assert.equal(sigExitCode, 130);

    // 确认重新打开 SQLite 库完整可读且租约已释放
    const reopen = new SqliteStorage({
      dataDir: path.join(envCtx.dataDir, 'storage'),
      requireTestMarker: true,
    });
    try {
      const sessionsAfter = reopen.listSessions();
      assert.equal(sessionsAfter.length, 3);
      assert.equal(
        sessionsAfter.every((s) => reopen.getSessionLease(s.id) === null),
        true,
      );
    } finally {
      reopen.close();
    }
  } finally {
    envCtx.cleanup();
  }
});

test('CliApprovalPort 非 TTY 默认拒绝；TTY 根据当场输入批准/拒绝，不读数据库审批记录', async () => {
  const sampleRequest: ApprovalRequest = {
    id: 'appr_cli_1',
    sessionId: 'sess_1',
    turnId: 'turn_1',
    callId: 'call_1',
    action: {
      sessionId: 'sess_1',
      turnId: 'turn_1',
      callId: 'call_1',
      toolName: 'write_file',
      actionType: 'write',
      normalizedPath: 'a.txt',
      cwd: null,
      command: null,
      args: [],
      beforeContentHash: null,
      afterContentHash: 'abc',
      envPolicy: null,
      actionDigest: 'digest_1',
    },
    summary: '写入 a.txt',
    consequence: '修改文件',
    isProtectedPath: false,
    isCrossWorkspace: false,
    sendsToModel: false,
    requestedAt: '2026-11-13T10:00:00.000Z',
    expiresAt: '2026-11-13T10:05:00.000Z',
  };

  const nonTty = new CliApprovalPort({
    processId: 'cli_non_tty',
    io: { stdout: () => {}, stderr: () => {}, isTTY: false },
  });
  const nonTtyDecision = await nonTty.requestApproval(
    sampleRequest,
    new AbortController().signal,
  );
  assert.equal(nonTtyDecision.decision, 'denied');

  const ttyApprove = new CliApprovalPort({
    processId: 'cli_tty_yes',
    io: {
      stdout: () => {},
      stderr: () => {},
      isTTY: true,
      promptLine: async () => 'yes',
    },
  });
  const yesDecision = await ttyApprove.requestApproval(
    sampleRequest,
    new AbortController().signal,
  );
  assert.equal(yesDecision.decision, 'approved');

  const ttyDeny = new CliApprovalPort({
    processId: 'cli_tty_no',
    io: {
      stdout: () => {},
      stderr: () => {},
      isTTY: true,
      promptLine: async () => 'n',
    },
  });
  const noDecision = await ttyDeny.requestApproval(
    sampleRequest,
    new AbortController().signal,
  );
  assert.equal(noDecision.decision, 'denied');
});

test('H2-3 非 TTY autoEdit fail-closed：显式 --mode 与预置 autoEdit 会话均被拒，TTY 不受影响', async () => {
  const envCtx = createTempCliEnv();
  try {
    // 只产文本、不调用工具的测试替身：用于验证守卫在真正执行前就拦截。
    const textProvider: ProviderPort = {
      name: 'cli-autoedit-guard-double',
      async *streamTurn(
        req: ProviderTurnRequest,
      ): AsyncIterable<ProviderStreamChunk> {
        yield { type: 'text-delta', delta: 'ok' };
        yield {
          type: 'usage',
          usage: {
            callId: req.callId,
            role: 'main',
            providerId: req.providerId,
            modelId: req.modelId,
            status: 'completed',
            inputTokens: 10,
            outputTokens: 2,
            cacheReadTokens: 0,
            cacheInclusion: 'inclusive',
            outputDurationMs: 100,
          },
        };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const cred = new EnvCredentialPort({ DEEPSEEK_API_KEY: 'sk-test' });

    // 1. 显式 --mode autoEdit + 非 TTY：退出码 2，且未创建/启动任何会话（stdout 无 [session]）。
    let out1 = '';
    let err1 = '';
    const code1 = await runCli(
      [
        'run',
        '写点东西',
        '--mode',
        'autoEdit',
        '--data-dir',
        envCtx.dataDir,
        '--cwd',
        envCtx.workspaceDir,
      ],
      {
        testMode: true,
        providerPort: textProvider,
        credentialPort: cred,
        io: {
          stdout: (t) => {
            out1 += t;
          },
          stderr: (t) => {
            err1 += t;
          },
          isTTY: false,
        },
      },
    );
    assert.equal(code1, 2);
    assert.ok(err1.includes('autoEdit'));
    assert.ok(err1.includes('非交互') || err1.includes('fail-closed'));
    assert.equal(out1.includes('[session]'), false, '拒绝必须发生在创建/启动会话之前');

    // 2. 预置一个 autoEdit 会话（模拟桌面端已设置），非 TTY run --session 复用 → 拒绝。
    const rt = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
    });
    const autoSession = rt.service.createSession({
      title: 'autoEdit 会话',
      workspaceRoot: envCtx.workspaceDir,
      permissionMode: 'autoEdit',
    });
    rt.dispose();

    let err2 = '';
    const code2 = await runCli(
      [
        'run',
        '继续写',
        '--session',
        autoSession.id,
        '--data-dir',
        envCtx.dataDir,
        '--cwd',
        envCtx.workspaceDir,
      ],
      {
        testMode: true,
        providerPort: textProvider,
        credentialPort: cred,
        io: {
          stdout: () => {},
          stderr: (t) => {
            err2 += t;
          },
          isTTY: false,
        },
      },
    );
    assert.equal(code2, 2);
    assert.ok(err2.includes('autoEdit'));

    // 3. 非 TTY resume 同一 autoEdit 会话 → 同样拒绝。
    let err3 = '';
    const code3 = await runCli(
      ['resume', autoSession.id, '--data-dir', envCtx.dataDir],
      {
        testMode: true,
        providerPort: textProvider,
        credentialPort: cred,
        io: {
          stdout: () => {},
          stderr: (t) => {
            err3 += t;
          },
          isTTY: false,
        },
      },
    );
    assert.equal(code3, 2);
    assert.ok(err3.includes('autoEdit'));

    // 4. TTY + autoEdit 不被本守卫拦截（文本替身不触发工具审批，应正常完成）。
    let out4 = '';
    const code4 = await runCli(
      [
        'run',
        '你好',
        '--mode',
        'autoEdit',
        '--data-dir',
        envCtx.dataDir,
        '--cwd',
        envCtx.workspaceDir,
      ],
      {
        testMode: true,
        providerPort: textProvider,
        credentialPort: cred,
        io: {
          stdout: (t) => {
            out4 += t;
          },
          stderr: () => {},
          isTTY: true,
          promptLine: async () => 'n',
        },
      },
    );
    assert.equal(code4, 0);
    assert.ok(out4.includes('[session]'));
  } finally {
    envCtx.cleanup();
  }
});

test('非 TTY 下 smart / full 与 autoEdit 一样 fail-closed', async () => {
  const envCtx = createTempCliEnv();
  const stub: ProviderPort = {
    name: 'cli-mode-guard-double',
    async *streamTurn(
      _request: ProviderTurnRequest,
    ): AsyncIterable<ProviderStreamChunk> {
      yield { type: 'text-delta', delta: 'ok' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  try {
    for (const mode of ['smart', 'full'] as const) {
      let stderr = '';
      const code = await runCli(
        ['run', '写点东西', '--mode', mode, '--cwd', envCtx.workspaceDir, '--data-dir', envCtx.dataDir],
        {
          providerPort: stub,
          credentialPort: new EnvCredentialPort({ DEEPSEEK_API_KEY: 'sk-test' }),
          io: {
            stdout: () => {},
            stderr: (text) => {
              stderr += text;
            },
            isTTY: false,
            promptLine: async () => 'n',
          },
        },
      );
      assert.equal(code, 2, `${mode} 非 TTY 应以退出码 2 拒绝`);
      assert.ok(stderr.includes(mode), `${mode} 拒绝原因应点名该模式`);
    }
  } finally {
    envCtx.cleanup();
  }
});
