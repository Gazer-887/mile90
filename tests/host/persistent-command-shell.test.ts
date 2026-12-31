import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { PersistentShellPool } from '../../src/core/tools/persistent-shell.js';
import { detectDevelopmentEnvironment } from '../../src/core/tools/dev-env-detect.js';
import { killProcessTree } from '../../src/host/process-tree.js';
import { sanitizeChildEnv } from '../../src/host/env-sanitizer.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import type { CommandShell } from '../../src/shared/contracts.js';

const windows = process.platform === 'win32';
function hostFixture() {
  const files = createIsolatedTestContext('jsll-command-shell-');
  const home = path.join(files.rootDir, 'home');
  const conda = path.join(home, 'miniconda3');
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData'),
    LOCALAPPDATA: path.join(home, 'Local'), CONDA_PREFIX: conda, NVM_HOME: '', NVM_SYMLINK: '', NVM_DIR: '',
    PYENV_ROOT: '', UV_TOOL_BIN_DIR: '', JIUSHILILU_DATA_DIR: undefined };
  const runtime = createTestHostRuntime({ kind: 'desktop', explicitDataDir: files.dataDir, env, workspaceRoots: [files.workspaceDir] });
  const session = runtime.service.createSession({ title: '命令终端', workspaceRoot: files.workspaceDir, permissionMode: 'full' });
  const turn = runtime.storage.createTurn({ id: 'tool-turn', sessionId: session.id, providerId: null, modelId: null });
  let callId = 0;
  const run = (shell: CommandShell, command: string, options: { args?: string[]; cwd?: string; timeoutMs?: number } = {}) =>
    runtime.toolExecutor.executeTool('run_command', { shell, command, ...options }, { sessionId: session.id, turnId: turn.id, callId: `cmd-${++callId}` });
  return { ...files, conda, runtime, session, run, dispose() { runtime.dispose(); files.cleanup(); } };
}

const shells: CommandShell[] = windows ? ['cmd', 'powershell', 'bash'] : ['bash'];
test.each(shells)('%s 在真实工具入口排队并继承目录、局部变量和退出码', async shell => {
  const h = hostFixture();
  try {
    expect(h.runtime.getSettings().persistentShell).toBe(true);
    const inside = path.join(h.workspaceDir, '子目录');
    fs.mkdirSync(inside);
    fs.writeFileSync(path.join(inside, 'mark.txt'), 'checked\n');
    const gate = vi.spyOn(h.runtime.executionGate, 'authorizeExec');
    const change = shell === 'cmd' ? 'cd 子目录 && set "JSLL_STEP=中文"'
      : shell === 'powershell' ? "Set-Location -LiteralPath '子目录'; $env:JSLL_STEP='中文'"
        : "cd '子目录' && export JSLL_STEP='中文'";
    const query = shell === 'cmd' ? 'echo %JSLL_STEP% & type mark.txt'
      : shell === 'powershell' ? '$env:JSLL_STEP; Get-Content mark.txt' : 'printf "%s\\n" "$JSLL_STEP"; cat mark.txt';
    const [first, second] = await Promise.all([h.run(shell, change), h.run(shell, query)]);
    expect(first).toMatchObject({ ok: true, exitCode: 0 });
    expect(second).toMatchObject({ ok: true, stdout: expect.stringMatching(/中文[\s\S]*checked/) });
    expect(gate.mock.calls[1]?.[0].cwd).toBe(fs.realpathSync(inside));
    const nonzero = shell === 'cmd' ? 'cmd.exe /d /c exit 7' : shell === 'powershell' ? '& cmd.exe /d /c exit 7' : 'false';
    expect(await h.run(shell, nonzero)).toMatchObject({ ok: false, exitCode: shell === 'bash' ? 1 : 7 });
    const fromRoot = await h.run(shell, shell === 'powershell' ? '$env:JSLL_STEP' : shell === 'cmd' ? 'echo %JSLL_STEP%' : 'printf "%s\\n" "$JSLL_STEP"', { cwd: h.workspaceDir });
    expect(fromRoot).toMatchObject({ ok: true, stdout: expect.stringContaining('中文') });

    h.runtime.updateSettings({ persistentShell: false });
    const cwd = shell === 'powershell' ? '(Get-Location).Path' : shell === 'cmd' ? 'cd' : 'pwd';
    const fresh = await h.run(shell, cwd);
    expect(fresh).toMatchObject({ ok: true, stdout: expect.not.stringContaining('子目录') });
  } finally {
    h.dispose();
  }
});

test('Bash 继承当前目录后，cd - 仍返回上一次切换前的目录', async () => {
  const h = hostFixture();
  try {
    fs.mkdirSync(path.join(h.workspaceDir, 'child'));
    const entered = await h.run('bash', 'origin=$PWD; cd child && test "$OLDPWD" = "$origin"');
    expect(entered).toMatchObject({ ok: true, exitCode: 0 });

    const returned = await h.run('bash', 'cd - >/dev/null && test "$PWD" = "$origin" && printf returned', {
      cwd: path.join(h.workspaceDir, 'child'),
    });
    expect(returned).toMatchObject({ ok: true, exitCode: 0, stdout: 'returned' });
  } finally {
    h.dispose();
  }
});

test.skipIf(!windows)('PowerShell 常驻进程对同一个目录的大小写和尾斜杠变化不重发 Set-Location', async () => {
  const files = createIsolatedTestContext('jsll-shell-path-case-');
  const pool = new PersistentShellPool(killProcessTree);
  const launch = { executable: 'powershell.exe', args: [] };
  const env = sanitizeChildEnv();
  const run = (cwd: string, command: string) => pool.use('case-fixture', 'powershell', env, undefined,
    terminal => terminal.run(launch, command, cwd, 5000));
  try {
    const cwd = fs.realpathSync.native(files.workspaceDir);
    const different = path.join(cwd, 'Other');
    fs.mkdirSync(different);
    const instrumented = await run(cwd, `
$global:locationChanges = 0
function global:Set-Location {
  [CmdletBinding()] param([string]$LiteralPath)
  $global:locationChanges++
  Microsoft.PowerShell.Management\\Set-Location -LiteralPath $LiteralPath -ErrorAction Stop
}
'ready'`);
    expect(instrumented.exitCode).toBe(0);
    expect(instrumented.stdout.trim()).toBe('ready');
    const same = await run(`${cwd.toUpperCase().replaceAll('\\', '/')}/`, '$global:locationChanges');
    expect(same.exitCode).toBe(0);
    expect(same.stdout.trim()).toBe('0');
    const changed = await run(different, '$global:locationChanges');
    expect(changed.exitCode).toBe(0);
    expect(changed.stdout.trim()).toBe('1');
  } finally {
    pool.dispose();
    files.cleanup();
  }
});

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('超时和真实停止入口回收前台命令整棵进程树', async () => {
  const h = hostFixture();
  const shell = windows ? 'powershell' : 'bash';
  try {
    const script = path.join(h.workspaceDir, 'hold.cjs');
    fs.writeFileSync(script, `const {spawn}=require('node:child_process');
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
require('node:fs').writeFileSync(process.argv[2],JSON.stringify([process.pid,child.pid]));
setInterval(()=>{},1000);`);
    const warmUp = async () => {
      expect(await h.run(shell, shell === 'powershell' ? "'ready'" : 'echo ready')).toMatchObject({ ok: true, exitCode: 0 });
    };
    const attempt = async (timeoutMs: number, name: string) => {
      const marker = path.join(h.workspaceDir, name);
      const result = h.run(shell, process.execPath, { args: [script, marker], timeoutMs });
      const settled = result.then(value => ({ value }), error => ({ error }));
      const pids = await vi.waitFor(() => {
        const ids = JSON.parse(fs.readFileSync(marker, 'utf8')) as number[];
        expect(ids).toHaveLength(2);
        expect(ids.every(running)).toBe(true);
        return ids;
      }, { timeout: 5000 });
      return { pids, settled };
    };
    await warmUp();
    const timeout = await attempt(3500, 'timeout.json');
    expect(await timeout.settled).toMatchObject({ value: { ok: false, timedOut: true } });
    await vi.waitFor(() => expect(timeout.pids.some(running)).toBe(false), { timeout: 5000 });
    await warmUp();
    const stopped = await attempt(15_000, 'stop.json');
    h.runtime.service.stop(h.session.id);
    expect(await stopped.settled).toMatchObject({ error: { code: 'ABORTED' } });
    await vi.waitFor(() => expect(stopped.pids.some(running)).toBe(false), { timeout: 5000 });
  } finally {
    h.dispose();
  }
}, 22_000);

const reportEnv = `function report() { return JSON.stringify({ prefix:process.env.CONDA_PREFIX??null, path:process.env.PATH??process.env.Path??'' }); }`;

test('开发环境仅注入命令子进程，实际 MCP 子进程仍使用独立环境', async () => {
  const h = hostFixture();
  try {
    const shell = windows ? 'cmd' : 'bash';
    const bin = windows ? h.conda : path.join(h.conda, 'bin');
    const inspect = path.join(h.workspaceDir, 'inspect.cjs');
    fs.writeFileSync(inspect, `${reportEnv}\nconsole.log(report());\n`);
    const readCommand = async () => {
      const result = await h.run(shell, process.execPath, { args: [inspect] });
      expect(result).toMatchObject({ ok: true, stdout: expect.any(String) });
      return JSON.parse((result as { stdout: string }).stdout) as { prefix: string | null; path: string };
    };
    expect((await readCommand()).prefix).toBeNull();
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, windows ? 'python.exe' : 'python'), 'synthetic binary marker');
    const actual = await readCommand();
    expect(actual.prefix).toBe(h.conda);
    expect(actual.path.split(path.delimiter)).toContain(bin);
    const fixture = path.join(h.workspaceDir, 'mcp-env.cjs');
    fs.writeFileSync(fixture, `${reportEnv}
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const {id,method,params}=JSON.parse(line); if (id === undefined) return;
 const result=method==='initialize' ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'boundary',version:'1'}}
   : method==='tools/list' ? {tools:[{name:'report',inputSchema:{type:'object'}}]} : {content:[{type:'text',text:report()}]};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
});`);
    await h.runtime.mcpManager.saveConfig({ name: 'boundary', json: JSON.stringify({ command: process.execPath, args: [fixture] }) });
    await h.runtime.mcpManager.prepare(null);
    const target = h.runtime.mcpManager.resolveTool('mcp_boundary_report', null, h.session.id);
    expect(target).not.toBeNull();
    const result = await h.runtime.mcpManager.callTool(target!, {}) as { content: Array<{ text: string }> };
    const mcp = JSON.parse(result.content[0]!.text) as { prefix: string | null; path: string };
    expect(mcp.prefix).toBeNull();
    expect(mcp.path.split(path.delimiter)).not.toContain(bin);
    const settings = h.runtime.getSettings();
    h.runtime.updateSettings({ developmentEnvironment: { ...settings.developmentEnvironment, conda: false } });
    expect((await readCommand()).prefix).toBeNull();
  } finally {
    h.dispose();
  }
}, 20_000);


test('完成后的空闲计时器会回收真实解释器', async () => {
  const files = createIsolatedTestContext('jsll-shell-idle-');
  const pool = new PersistentShellPool(killProcessTree, 250);
  const shell = windows ? 'powershell' : 'bash';
  const launch = { executable: windows ? 'powershell.exe' : '/bin/bash', args: [] };
  try {
    const result = await pool.use('idle-fixture', shell, sanitizeChildEnv(), undefined,
      terminal => terminal.run(launch, windows ? '$PID' : 'echo $$', files.workspaceDir, 5000));
    expect(result.exitCode).toBe(0);
    const pid = Number(result.stdout.trim());
    expect(pid).toBeGreaterThan(0);
    expect(running(pid)).toBe(true);
    await vi.waitFor(() => expect(running(pid)).toBe(false), { timeout: 5000 });
  } finally {
    pool.dispose();
    files.cleanup();
  }
});

test('nvm、pyenv、uv 可逐项裁剪，关闭总开关返回原环境', () => {
  const files = createIsolatedTestContext('jsll-dev-probe-');
  const base = { PATH: files.workspaceDir, HOME: files.rootDir, USERPROFILE: files.rootDir };
  const nvm = path.join(files.rootDir, 'nvm');
  const node = windows ? path.join(nvm, 'v20.1.0') : path.join(nvm, 'versions', 'node', 'v20.1.0', 'bin');
  const pyenv = path.join(files.rootDir, 'pyenv');
  const uv = path.join(files.rootDir, 'uv');
  try {
    for (const [dir, name] of [[node, windows ? 'node.exe' : 'node'], [path.join(pyenv, 'shims'), windows ? 'python.bat' : 'python'], [uv, windows ? 'uv.exe' : 'uv']]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), 'probe');
    }
    const env = { NVM_HOME: nvm, NVM_DIR: nvm, PYENV_ROOT: pyenv, UV_TOOL_BIN_DIR: uv };
    const prefs = { enabled: true, conda: true, nvm: true, pyenv: true, uv: true };
    const result = detectDevelopmentEnvironment(base, env, prefs);
    expect(result.PATH.split(path.delimiter)).toEqual(expect.arrayContaining([node, path.join(pyenv, 'shims'), uv]));
    expect(base.PATH).toBe(files.workspaceDir);
    const disabled = detectDevelopmentEnvironment(base, env, { ...prefs, nvm: false, uv: false });
    expect(disabled.PATH.split(path.delimiter)).toContain(path.join(pyenv, 'shims'));
    expect(disabled.PATH.split(path.delimiter)).not.toContain(node);
    expect(disabled.PATH.split(path.delimiter)).not.toContain(uv);
    expect(detectDevelopmentEnvironment(base, env, { ...prefs, enabled: false })).toBe(base);
  } finally {
    files.cleanup();
  }
});
