import fs from 'node:fs';
import type * as ChildProcess from 'node:child_process';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { __testing, resolveSandboxHelperPath } from '../../src/core/security/sandbox-backend.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { createIsolatedTestContext } from './test-helpers.js';

const { spawnSandboxProcess } = vi.hoisted(() => ({ spawnSandboxProcess: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: (executable: string, args: string[], options: ChildProcess.SpawnOptions) =>
      path.win32.basename(executable) === 'jsll-sandbox-exec.exe'
        ? spawnSandboxProcess(executable, args, options)
        : actual.spawn(executable, args, options),
  };
});

test('Windows 启动计划准确区分原生写沙箱、Git Bash 直跑和 WSL', () => {
  const workspace = 'C:\\workspace';
  const runner = new __testing.WindowsNativeSandboxBackend('helper.exe', workspace, 'C:\\scratch');
  const prepare = (executable: string) => runner.prepareSpawn({ executable, cwd: workspace, env: {}, args: [] });

  const native = prepare('powershell.exe');
  expect(native).toMatchObject({ sandboxed: true, mode: 'workspace' });
  expect(native.args).toContain('--allow-write-b64');
  const gitBash = prepare('C:\\Git\\bin\\bash.exe');
  expect(gitBash).toMatchObject({ sandboxed: false, mode: 'direct' });
  expect(gitBash.args.slice(0, 2)).toEqual(['--mode', 'direct-job']);
  expect(gitBash.args).not.toContain('--allow-write-b64');
  expect(() => prepare('C:\\Windows\\System32\\wsl.exe')).toThrow(/WSL/);
  expect(() => prepare('C:\\Windows\\Sysnative\\bash.exe')).toThrow(/WSL/);
});

test.runIf(process.platform === 'win32')('持久命令采用应用默认 Shell，并保留沙箱拒绝、重试目录和后台状态', async () => {
  expect(resolveSandboxHelperPath()).toBeTruthy();
  const files = createIsolatedTestContext('jsll-command-sandbox-');
  const realRoot = fs.realpathSync.native(files.rootDir);
  const realWorkspace = fs.realpathSync.native(files.workspaceDir);
  const bin = path.join(realRoot, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'wsl.exe'), '');
  vi.stubEnv('USERPROFILE', realRoot);
  // 验证宿主到持久 Shell 的完整调用链，替换需要操作 Windows 桌面 ACL 的子进程入口。
  spawnSandboxProcess.mockImplementation((_executable: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: () => true,
    });
    const launch = Buffer.from(args[args.indexOf('--cmdline-b64') + 1], 'base64').toString('utf8');
    if (launch.includes('-OutputFormat Text')) {
      child.stdin.on('data', (data: Buffer) => {
        const frame = Buffer.from(data.toString().trimEnd(), 'base64').toString('utf8');
        const token = frame.match(/JSLL_DONE_[0-9a-f]+_/)?.[0];
        const encodedCommand = frame.match(/FromBase64String\('([^']+)'\)/)?.[1];
        expect(token).toBeDefined();
        expect(encodedCommand).toBeDefined();
        const denied = Buffer.from(encodedCommand!, 'base64').toString('utf8').startsWith('Set-Content');
        child.stdout.write(`${denied ? '' : '5'}\n${token}${denied ? 5 : 0}\n${realWorkspace}\n${token}\n`);
        child.stderr.write(`${denied ? 'Access is denied.' : ''}\n${token}\n`);
      });
    } else {
      queueMicrotask(() => child.emit('close', 0, null));
    }
    return child;
  });
  let runtime: ReturnType<typeof createTestHostRuntime> | undefined;
  try {
    const host = runtime = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: files.dataDir,
      workspaceRoots: [realWorkspace],
      env: {
        ...process.env,
        PATH: bin,
        ProgramFiles: realRoot,
        'ProgramFiles(x86)': realRoot,
        LOCALAPPDATA: realRoot,
      },
    });
    const session = host.service.createSession({
      title: '命令沙箱回归', workspaceRoot: realWorkspace, permissionMode: 'full',
    });
    const turn = host.storage.createTurn({ id: 'turn-shell', sessionId: session.id, providerId: null, modelId: null });
    const execute = (input: Record<string, unknown>, callId: string) => host.toolExecutor.executeTool(
      'run_command', input, { sessionId: session.id, turnId: turn.id, callId },
    );
    const sentinel = path.join(realRoot, 'outside.txt');
    host.updateSettings({ defaultShell: 'powershell', persistentShell: true, commandSandboxMode: 'workspace' });
    expect(host.getAppInfo().commandAvailability).toMatchObject({ available: true, isolated: true });

    const allowed = await execute({ command: 'Write-Output $PSVersionTable.PSVersion.Major' }, 'shell-ok');
    expect(allowed, JSON.stringify(allowed)).toMatchObject({ ok: true, shell: 'powershell', sandboxed: true, sandboxMode: 'workspace', sandboxBlocked: false });
    expect(String((allowed as { stdout: string }).stdout).trim()).toMatch(/^\d+$/);
    const denied = await execute({ command: `Set-Content -LiteralPath '${sentinel.replaceAll("'", "''")}' -Value denied` }, 'shell-denied');
    expect(denied).toMatchObject({
      ok: false, sandboxed: true, sandboxMode: 'workspace', sandboxBlocked: true, effectiveCwd: realWorkspace,
    });
    expect(fs.existsSync(sentinel)).toBe(false);

    expect(spawnSandboxProcess).toHaveBeenCalledTimes(1);
    host.updateSettings({ defaultShell: 'git-bash' });
    expect(await execute({ command: 'echo wsl' }, 'shell-wsl')).toMatchObject({
      ok: false, shell: 'bash', sandboxed: false, sandboxMode: 'workspace',
      sandboxBlocked: true, effectiveCwd: realWorkspace, error: expect.stringContaining('WSL'),
    });
    expect(spawnSandboxProcess).toHaveBeenCalledTimes(1);
    host.updateSettings({ defaultShell: 'powershell' });

    expect(await execute({ command: 'echo explicit', shell: 'cmd', background: true }, 'shell-bg')).toMatchObject({
      ok: true, shell: 'cmd', background: true, sandboxed: true, sandboxMode: 'workspace', sandboxBlocked: null,
    });
    host.updateSettings({ commandSandboxMode: 'direct' });
    expect(host.getAppInfo().commandAvailability).toMatchObject({ available: true, isolated: false });
    expect(await execute({ command: 'Write-Output direct-background', background: true }, 'direct-bg')).toMatchObject({
      ok: true, background: true, sandboxed: false, sandboxMode: 'direct', sandboxBlocked: false,
    });
  } finally {
    runtime?.dispose();
    spawnSandboxProcess.mockReset();
    vi.unstubAllEnvs();
    files.cleanup();
  }
});
