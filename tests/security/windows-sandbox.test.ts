import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, test, vi } from 'vitest';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import {
  resolveSandboxHelperPath,
  sandboxScratchDirForWorkspace,
} from '../../src/core/security/sandbox-backend.js';
import { resolveBashExecutable } from '../../src/core/tools/file-tools.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import type { CommandShell } from '../../src/shared/contracts.js';
// @ts-expect-error 构建脚本以 ESM 提供，无单独类型声明；测试里显式编译以便失败信息可读。
import { ensureSandboxHelperBuilt } from '../../scripts/build/build-sandbox-helper.mjs';

const windows = process.platform === 'win32';

function shellQuote(value: string, quote: string): string {
  return value.replaceAll(quote, quote + quote);
}

function bashAvailable(): boolean {
  try {
    resolveBashExecutable(process.env as Record<string, string>);
    return true;
  } catch {
    return false;
  }
}

function sandboxFixture() {
  const files = createIsolatedTestContext('jsll-sandbox-win-');
  const outsideDir = path.join(files.rootDir, 'outside');
  const homeDir = path.join(files.rootDir, 'home');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  const env = {
    ...process.env,
    USERPROFILE: homeDir,
    HOME: homeDir,
    APPDATA: path.join(homeDir, 'AppData'),
    LOCALAPPDATA: path.join(homeDir, 'Local'),
    CONDA_PREFIX: path.join(homeDir, 'miniconda3'),
    NVM_HOME: '',
    NVM_SYMLINK: '',
    NVM_DIR: '',
    PYENV_ROOT: '',
    UV_TOOL_BIN_DIR: '',
    JIUSHILILU_DATA_DIR: undefined,
  };
  const runtime = createTestHostRuntime({
    kind: 'desktop',
    explicitDataDir: files.dataDir,
    env,
    workspaceRoots: [files.workspaceDir],
  });
  const session = runtime.service.createSession({
    title: 'Windows 沙箱',
    workspaceRoot: files.workspaceDir,
    permissionMode: 'full',
  });
  const turn = runtime.storage.createTurn({
    id: 'turn-sandbox',
    sessionId: session.id,
    providerId: null,
    modelId: null,
  });
  let callId = 0;
  const run = async (
    shell: CommandShell,
    command: string,
    options: {
      args?: string[];
      cwd?: string;
      timeoutMs?: number;
      bypassSandboxOnce?: boolean;
    } = {},
  ): Promise<Record<string, unknown>> => {
    const { bypassSandboxOnce, ...toolArgs } = options;
    return await runtime.toolExecutor.executeTool(
      'run_command',
      { shell, command, ...toolArgs },
      {
        sessionId: session.id,
        turnId: turn.id,
        callId: `sandbox-${++callId}`,
        ...(bypassSandboxOnce === true ? { bypassSandboxOnce: true } : {}),
      },
    ) as Record<string, unknown>;
  };
  const workspaceReal = fs.realpathSync.native(files.workspaceDir);
  return {
    ...files,
    outsideDir,
    homeDir,
    runtime,
    session,
    run,
    workspaceReal,
    scratchDir: sandboxScratchDirForWorkspace(workspaceReal, { scratchBaseDir: path.join(files.dataDir, 'sandbox-scratch') }),
    dispose() {
      runtime.dispose();
      files.cleanup();
    },
  };
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  if (!windows) return;
  ensureSandboxHelperBuilt({ quiet: true });
  expect(resolveSandboxHelperPath()).toBeTruthy();
});

describe.runIf(windows)('Windows 原生沙箱（M8 / B9-1）', () => {
  const writableShells: CommandShell[] = bashAvailable()
    ? ['cmd', 'powershell', 'bash']
    : ['cmd', 'powershell'];

  test.each(writableShells)('%s 在 workspace 沙箱下可写工作区与 scratch 目录', async (shell) => {
    const h = sandboxFixture();
    try {
      const existing = path.join(h.workspaceDir, 'existing.txt');
      fs.writeFileSync(existing, 'before\n', 'utf8');
      const workspaceTarget = path.join(h.workspaceDir, `probe-${shell}.txt`);
      const scratchName = `scratch-${shell}.txt`;
      const scratchTarget = path.join(h.scratchDir, 'temp', scratchName);
      const command = shell === 'cmd'
        ? `echo ws> "${workspaceTarget}" & echo more>> "${existing}" & echo scratch> "%TEMP%\\${scratchName}"`
        : shell === 'powershell'
          ? `Set-Content -LiteralPath '${shellQuote(workspaceTarget, "'")}' -Value ws; Add-Content -LiteralPath '${shellQuote(existing, "'")}' -Value more; Set-Content -LiteralPath (Join-Path $env:TEMP '${scratchName}') -Value scratch`
          : `printf 'ws\\n' > '${shellQuote(workspaceTarget, "'")}' && printf 'more\\n' >> '${shellQuote(existing, "'")}' && printf 'scratch\\n' > "$TMPDIR/${scratchName}"`;
      const result = await h.run(shell, command);
      expect(result, JSON.stringify(result)).toMatchObject({
        ok: true,
        sandboxed: shell !== 'bash',
        sandboxMode: shell === 'bash' ? 'direct' : 'workspace',
        sandboxBlocked: false,
      });
      expect(fs.readFileSync(workspaceTarget, 'utf8')).toContain('ws');
      expect(fs.readFileSync(existing, 'utf8')).toContain('more');
      expect(fs.readFileSync(scratchTarget, 'utf8')).toContain('scratch');
    } finally {
      h.dispose();
    }
  }, 30_000);

  test('写工作区外的哨兵目录被 WRITE_RESTRICTED 令牌拒绝且不落盘', async () => {
    const h = sandboxFixture();
    try {
      for (const shell of ['cmd', 'powershell'] as const) {
        const sentinel = path.join(h.outsideDir, `escape-${shell}.txt`);
        const command = shell === 'cmd'
          ? `echo escape> "${sentinel}"`
          : `Set-Content -LiteralPath '${shellQuote(sentinel, "'")}' -Value escape`;
        const result = await h.run(shell, command);
        expect(result, `${shell}: ${JSON.stringify(result)}`).toMatchObject({
          ok: false,
          sandboxed: true,
          sandboxMode: 'workspace',
          sandboxBlocked: true,
        });
        expect(fs.existsSync(sentinel), `${shell} 不得在工作区外落盘`).toBe(false);
      }
    } finally {
      h.dispose();
    }
  }, 30_000);

  test('bypassSandboxOnce 走 direct-job：可写工作区外且超时回收整棵进程树', async () => {
    const h = sandboxFixture();
    try {
      const sentinel = path.join(h.outsideDir, 'direct.txt');
      const direct = await h.run('cmd', `echo direct> "${sentinel}"`, { bypassSandboxOnce: true });
      expect(direct, JSON.stringify(direct)).toMatchObject({
        ok: true,
        sandboxed: false,
        sandboxMode: 'direct',
      });
      expect(fs.readFileSync(sentinel, 'utf8')).toContain('direct');

      const script = path.join(h.workspaceDir, 'hold.cjs');
      fs.writeFileSync(script, `const {spawn}=require('node:child_process');
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
require('node:fs').writeFileSync(process.argv[2],JSON.stringify([process.pid,child.pid]));
setInterval(()=>{},1000);`);
      const marker = path.join(h.workspaceDir, 'pids.json');
      const settled = h.run('cmd', process.execPath, {
        args: [script, marker],
        timeoutMs: 2500,
        bypassSandboxOnce: true,
      });
      const pids = await vi.waitFor(() => {
        const ids = JSON.parse(fs.readFileSync(marker, 'utf8')) as number[];
        expect(ids).toHaveLength(2);
        expect(ids.every(running)).toBe(true);
        return ids;
      }, { timeout: 5000 });
      expect(await settled).toMatchObject({ ok: false, timedOut: true, sandboxed: false });
      await vi.waitFor(() => expect(pids.some(running)).toBe(false), { timeout: 5000 });
    } finally {
      h.dispose();
    }
  }, 30_000);

  test('detectDevelopmentEnvironment 先于沙箱环境重定向，假 Conda 仍被发现', async () => {
    const h = sandboxFixture();
    try {
      const conda = path.join(h.homeDir, 'miniconda3');
      fs.mkdirSync(conda, { recursive: true });
      fs.writeFileSync(path.join(conda, 'python.exe'), 'synthetic binary marker');
      const prefix = await h.run('cmd', 'echo %CONDA_PREFIX%');
      expect(prefix, JSON.stringify(prefix)).toMatchObject({ ok: true, sandboxed: true });
      expect(String(prefix.stdout).trim()).toBe(conda);
      const temp = await h.run('cmd', 'echo %TEMP%');
      expect(temp, JSON.stringify(temp)).toMatchObject({ ok: true, sandboxed: true });
      expect(path.normalize(String(temp.stdout).trim())).toBe(path.join(h.scratchDir, 'temp'));
    } finally {
      h.dispose();
    }
  }, 30_000);

  test('工作区与直跑设置热切换，历史重试按人工操作审计且保持轮次终态', async () => {
    const h = sandboxFixture();
    try {
      const { runtime } = h;
      const sentinel = path.join(h.outsideDir, 'mode-switch.txt');
      const command = `echo direct> "${sentinel}"`;
      expect(await h.run('cmd', command)).toMatchObject({ sandboxMode: 'workspace', sandboxBlocked: true });
      expect(fs.existsSync(sentinel)).toBe(false);
      runtime.updateSettings({ commandSandboxMode: 'direct' });
      expect(await h.run('cmd', command)).toMatchObject({ ok: true, sandboxMode: 'direct', sandboxed: false });
      expect(fs.readFileSync(sentinel, 'utf8')).toContain('direct');
      runtime.updateSettings({ commandSandboxMode: 'workspace' });
      expect(await h.run('cmd', command)).toMatchObject({ sandboxMode: 'workspace', sandboxBlocked: true });

      const session = runtime.service.createSession({ title: '人工重试', workspaceRoot: h.workspaceDir, permissionMode: 'ask' });
      const turnId = 'finished-sandbox-turn';
      runtime.storage.createTurn({ id: turnId, sessionId: session.id, providerId: null, modelId: null });
      runtime.storage.updateTurn(turnId, { status: 'completed' });
      const retryTarget = path.join(h.outsideDir, 'manual-retry.txt');
      expect(fs.existsSync(retryTarget)).toBe(false);
      const output = await runtime.service.executeCommandDirect?.(
        { shell: 'cmd', command: `echo retry> "${retryTarget}"` },
        { sessionId: session.id, turnId, callId: 'manual-retry' },
      );
      expect(output).toMatchObject({ ok: true, exitCode: 0, sandboxMode: 'direct', sandboxed: false });
      expect(fs.readFileSync(retryTarget, 'utf8')).toContain('retry');
      expect(runtime.storage.getTurn(turnId)?.status).toBe('completed');
      expect(runtime.storage.getSession(session.id)?.status).toBe(session.status);
      expect(runtime.storage.listApprovalAudits(session.id)).toMatchObject([{ callId: 'manual-retry', origin: 'manual', decision: 'approved' }]);
      expect(runtime.getSettings().commandSandboxMode).toBe('workspace');
    } finally {
      h.dispose();
    }
  }, 30_000);

  test('沙箱下 cmd 原样命令行逐字保留空格与中文参数', async () => {
    const h = sandboxFixture();
    try {
      const script = path.join(h.workspaceDir, 'argv.cjs');
      fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
      const result = await h.run('cmd', process.execPath, {
        args: [script, '中文 提交 信息', 'plain'],
      });
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sandboxed: true });
      expect(JSON.parse(String(result.stdout).trim())).toEqual(['中文 提交 信息', 'plain']);
    } finally {
      h.dispose();
    }
  }, 30_000);
});
