import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { createPackage } from '@electron/asar';
import { spawn as spawnPty } from 'node-pty';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'out', 'cli', 'bin.js');
const M90_EXE = path.join(REPO_ROOT, 'build', 'cli', 'm90.exe');
const MILE90_EXE = path.join(REPO_ROOT, 'build', 'cli', 'mile90.exe');
const INSTALLER_NSH = path.join(REPO_ROOT, 'resources', 'installer.nsh');
const ELECTRON_EXE = path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const IS_WINDOWS = process.platform === 'win32';

const PE_MACHINE_AMD64 = 0x8664;
const PE_SUBSYSTEM_WINDOWS_CUI = 3;

function readPeHeader(exePath: string): { machine: number; subsystem: number } {
  const buf = fs.readFileSync(exePath);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error(`not an MZ executable: ${exePath}`);
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 24 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) {
    throw new Error(`missing PE signature: ${exePath}`);
  }
  const optionalHeaderOffset = peOffset + 24;
  if (optionalHeaderOffset + 70 > buf.length) {
    throw new Error(`truncated optional header: ${exePath}`);
  }
  return {
    machine: buf.readUInt16LE(peOffset + 4),
    subsystem: buf.readUInt16LE(optionalHeaderOffset + 68),
  };
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
    'M90_ELECTRON_EXE',
    'M90_CLI_ENTRY',
    'M90_PROBE_OUT',
    'M90_ARGV_OUT',
    'JSLL_PATH_DIR',
  ]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

// NSIS 字符串解码：$$ -> $，$\n / $\r / $\t -> 控制字符（与安装器运行时 FileWrite 结果一致）。
function decodeNsisString(raw: string): string {
  return raw.replace(/\$(?:\$|\\n|\\r|\\t)/g, (match) => {
    if (match === '$$') return '$';
    if (match === '$\\n') return '\n';
    if (match === '$\\r') return '\r';
    if (match === '$\\t') return '\t';
    return match;
  });
}

function extractPathScript(nsh: string): string {
  const start = nsh.indexOf('!macro _writePathScript');
  const end = nsh.indexOf('!macroend', start);
  if (start < 0 || end < 0) {
    throw new Error('Failed to locate _writePathScript macro in resources/installer.nsh');
  }
  const block = nsh.slice(start, end);
  const writes: string[] = [];
  for (const line of block.split('\n')) {
    const match = /^\s*FileWrite \$R7 `(.*)`\s*$/.exec(line);
    if (match) writes.push(decodeNsisString(match[1]));
  }
  if (writes.length === 0) {
    throw new Error('_writePathScript macro contains no FileWrite lines');
  }
  return writes.join('');
}

function findMakensisExe(): string | null {
  const nsisCacheDir = path.join(process.env.LOCALAPPDATA ?? '', 'electron-builder', 'Cache', 'nsis');
  if (!fs.existsSync(nsisCacheDir)) return null;
  const dirs = fs
    .readdirSync(nsisCacheDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('nsis-'))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const dirName of dirs) {
    for (const candidate of [
      path.join(nsisCacheDir, dirName, 'makensis.exe'),
      path.join(nsisCacheDir, dirName, 'Bin', 'makensis.exe'),
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function runPowerShell(command: string) {
  return spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000 },
  );
}

describe.skipIf(!IS_WINDOWS)('Batch 8 CLI-3 原生启动器与安装器 PATH 治理', () => {
  beforeAll(() => {
    // 单独运行测试时可能尚未构建 CLI。
    // 只在本机缺少产物时补建一次，保证测的是真实编译产物而不是伪造夹具。
    if (
      !fs.existsSync(CLI_ENTRY) ||
      !fs.existsSync(M90_EXE) ||
      !fs.existsSync(MILE90_EXE) ||
      !fs.existsSync(ELECTRON_EXE)
    ) {
      const res = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'build', 'run-cli-build.mjs')],
        { cwd: REPO_ROOT, stdio: 'inherit', timeout: 240_000 },
      );
      if (res.status !== 0) {
        throw new Error(`build:cli failed with status ${res.status}`);
      }
    }
  }, 300_000);

  it('build:cli 产出 x64 控制台子系统（IMAGE_SUBSYSTEM_WINDOWS_CUI）的 m90.exe 与 mile90.exe', () => {
    for (const exePath of [M90_EXE, MILE90_EXE]) {
      expect(fs.existsSync(exePath), exePath).toBe(true);
      expect(fs.statSync(exePath).size).toBeGreaterThan(0);
      const { machine, subsystem } = readPeHeader(exePath);
      expect(machine, `${exePath} machine`).toBe(PE_MACHINE_AMD64);
      expect(subsystem, `${exePath} subsystem`).toBe(PE_SUBSYSTEM_WINDOWS_CUI);
    }
    expect(fs.readFileSync(MILE90_EXE).equals(fs.readFileSync(M90_EXE))).toBe(true);
  });

  it('真实执行 build/cli/m90.exe --help：以 Electron-as-Node 拉起 out/cli/bin.js，退出码 0 且 stdout 非空', () => {
    const res = spawnSync(M90_EXE, ['--help'], {
      cwd: REPO_ROOT,
      env: cleanEnv({ M90_ELECTRON_EXE: ELECTRON_EXE, M90_CLI_ENTRY: CLI_ENTRY }),
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
    });
    expect(res.status, `stderr=${res.stderr}`).toBe(0);
    expect((res.stdout ?? '').length).toBeGreaterThan(0);
    expect(res.stdout).toContain('--help');
  });

  it('m90.exe 逐字节透传 Win32 用户参数（空格、引号、尾反斜杠、空串）', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-m90-argv-'));
    const probeEntry = path.join(tmp, 'argv-probe.cjs');
    const argvOut = path.join(tmp, 'argv.json');
    try {
      fs.writeFileSync(
        probeEntry,
        [
          "const fs = require('node:fs');",
          "fs.writeFileSync(process.env.M90_ARGV_OUT, JSON.stringify(process.argv.slice(2)), 'utf8');",
          '',
        ].join('\n'),
        'utf8',
      );
      const userArgs = [
        'alpha',
        'hello world',
        'C:\\path with spaces\\',
        'quote"inside',
        'semi;colon',
        '--flag=value with space',
        '中文 路径\\',
        '',
      ];
      const res = spawnSync(M90_EXE, userArgs, {
        cwd: REPO_ROOT,
        env: cleanEnv({
          M90_ELECTRON_EXE: ELECTRON_EXE,
          M90_CLI_ENTRY: probeEntry,
          M90_ARGV_OUT: argvOut,
        }),
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
      });
      expect(res.status, `stderr=${res.stderr}`).toBe(0);
      expect(fs.existsSync(argvOut), `stderr=${res.stderr}`).toBe(true);
      expect(JSON.parse(fs.readFileSync(argvOut, 'utf8'))).toEqual(userArgs);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('安装布局直接从 ASAR 启动 CLI 并传回退出码', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-m90-asar-'));
    try {
      const source = path.join(tmp, 'source');
      const entryDir = path.join(source, 'out', 'cli');
      const resources = path.join(tmp, 'resources');
      fs.mkdirSync(entryDir, { recursive: true });
      fs.mkdirSync(resources);
      fs.writeFileSync(path.join(source, 'package.json'), '{"type":"module"}\n');
      fs.writeFileSync(path.join(entryDir, 'reply.js'), "export const result = 'asar-entry';\n");
      fs.writeFileSync(
        path.join(entryDir, 'bin.js'),
        "const { result } = await import('./reply.js'); console.log(result); process.exitCode = 23;\n",
      );
      await createPackage(source, path.join(resources, 'app.asar'));
      const launcher = path.join(tmp, 'm90.exe');
      fs.copyFileSync(M90_EXE, launcher);
      const result = spawnSync(launcher, [], {
        env: cleanEnv({ M90_ELECTRON_EXE: ELECTRON_EXE }),
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      });
      expect(result.status, result.stderr).toBe(23);
      expect(result.stdout.trim()).toBe('asar-entry');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it.each(['Ctrl+C', 'SIGINT'] as const)('m90.exe 经真实 ConPTY 恢复终端并传回中断退出码（%s）', async (mode) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-m90-conpty-'));
    const data = path.join(tmp, 'data');
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, '.jiushililu-test-dir'), 'ok\n');
    const child = spawnPty(M90_EXE, ['--test-mode', '--data-dir', data], {
      cwd: tmp, cols: 100, rows: 28, useConpty: true,
      env: cleanEnv({
        M90_ELECTRON_EXE: ELECTRON_EXE, M90_CLI_ENTRY: CLI_ENTRY, LC_ALL: 'zh_CN.UTF-8',
      }),
    });
    let output = '';
    const received = child.onData((data) => { output += data; });
    let stopped = false;
    const exited = new Promise<number>((resolve) => child.onExit(({ exitCode }) => {
      stopped = true;
      resolve(exitCode);
    }));
    const waitFor = async (text: string) => {
      const deadline = Date.now() + 18_000;
      while (!stopped && !output.includes(text) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (stopped) expect(await exited, '启动器应透传 CLI 的中断退出码').toBe(130);
      expect(output).toContain(text);
    };
    try {
      await waitFor('\x1b[?2004h');
      if (mode === 'Ctrl+C') {
        child.resize(60, 24);
        child.write('中文输入');
        await waitFor('中文输入');
        expect(output).not.toContain('粘贴文本');
        child.write('\x1b[200~' + '粘贴内容\n'.repeat(6) + '\x1b[201~');
        await waitFor('粘贴文本');
        child.write('\x03');
        child.write('\x03');
      } else {
        const result = runPowerShell(
          '$ErrorActionPreference="Stop";' +
          '$src=\'[DllImport("kernel32.dll")] public static extern bool FreeConsole();' +
          '[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);' +
          '[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint ev,uint group);' +
          '[DllImport("kernel32.dll", CharSet=CharSet.Unicode)] private static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFile(string name,uint access,uint share,IntPtr attrs,uint creation,uint flags,IntPtr template);' +
          '[DllImport("kernel32.dll")] private static extern bool GetConsoleMode(Microsoft.Win32.SafeHandles.SafeFileHandle handle,out uint mode);' +
          '[DllImport("kernel32.dll")] private static extern bool SetConsoleMode(Microsoft.Win32.SafeHandles.SafeFileHandle handle,uint mode);' +
          'public static bool EnableProcessedInput() { using (var handle = CreateFile("CONIN$",0xC0000000,3,IntPtr.Zero,3,0,IntPtr.Zero)) { uint mode; return GetConsoleMode(handle,out mode) && SetConsoleMode(handle,mode | 1); } }' +
          'private delegate bool Handler(uint code);' +
          'private static readonly Handler Ignore = delegate { return true; };' +
          '[DllImport("kernel32.dll")] private static extern bool SetConsoleCtrlHandler(Handler handler,bool add);' +
          'public static bool Protect() { return SetConsoleCtrlHandler(Ignore,true); }\';' +
          'Add-Type -MemberDefinition $src -Name ConsoleSignals -Namespace Mile90Test;' +
          '[void][Mile90Test.ConsoleSignals]::FreeConsole();' +
          `if(-not [Mile90Test.ConsoleSignals]::AttachConsole(${child.pid})){exit 2};` +
          'if(-not [Mile90Test.ConsoleSignals]::Protect()){exit 3};' +
          'if(-not [Mile90Test.ConsoleSignals]::EnableProcessedInput()){exit 4};' +
          'if(-not [Mile90Test.ConsoleSignals]::GenerateConsoleCtrlEvent(0,0)){exit 5};' +
          'Start-Sleep -Milliseconds 500',
        );
        expect(result.status, result.stderr).toBe(0);
      }
      await waitFor('\x1b[?2004l');
      expect(output).toContain('\x1b[?2026l');
      expect(await exited).toBe(130);
    } finally {
      received.dispose();
      if (!stopped) child.kill();
      await exited;
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 70_000);

  it('ELECTRON_RUN_AS_NODE 只注入 CLI 子进程，bin.js 启动时清除且不泄漏给其子进程', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-m90-env-'));
    const probePath = path.join(tmp, 'env-probe.cjs');
    const probeOut = path.join(tmp, 'env.json');
    try {
      fs.writeFileSync(
        probePath,
        [
          "const fs = require('node:fs');",
          "const cp = require('node:child_process');",
          'process.on("exit", () => {',
          '  const child = cp.spawnSync("cmd.exe", ["/d", "/c", "echo %ELECTRON_RUN_AS_NODE%"], {',
          '    env: process.env,',
          '    encoding: "utf8",',
          '    windowsHide: true,',
          '  });',
          '  fs.writeFileSync(process.env.M90_PROBE_OUT, JSON.stringify({',
          '    selfAtExit: process.env.ELECTRON_RUN_AS_NODE ?? null,',
          '    interruptPipe: process.env.M90_INTERRUPT_PIPE ?? null,',
          '    childEcho: String(child.stdout ?? "").trim(),',
          '  }), "utf8");',
          '});',
          '',
        ].join('\n'),
        'utf8',
      );
      const probeForNodeOptions = probePath.replace(/\\/g, '/');
      const res = spawnSync(M90_EXE, ['--help'], {
        cwd: REPO_ROOT,
        env: cleanEnv({
          M90_ELECTRON_EXE: ELECTRON_EXE,
          M90_CLI_ENTRY: CLI_ENTRY,
          M90_PROBE_OUT: probeOut,
          NODE_OPTIONS: `--require "${probeForNodeOptions}"`,
        }),
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
      });
      expect(res.status, `stderr=${res.stderr}`).toBe(0);
      const probe = JSON.parse(fs.readFileSync(probeOut, 'utf8')) as {
        selfAtExit: string | null;
        interruptPipe: string | null;
        childEcho: string;
      };
      expect(probe.selfAtExit).toBeNull();
      expect(probe.interruptPipe).toBeNull();
      // cmd 未展开变量时原样回显 %VAR% 文本：证明子进程环境里确实不存在该变量。
      expect(probe.childEcho).toBe('%ELECTRON_RUN_AS_NODE%');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('installer.nsh 的 PATH 脚本静态满足 DoNotExpandEnvironmentNames + ExpandString + 幂等增删顺序', () => {
    const nsh = fs.readFileSync(INSTALLER_NSH, 'utf8');
    const macroStart = nsh.indexOf('!macro _writePathScript');
    const macroEnd = nsh.indexOf('!macroend', macroStart);
    expect(macroStart).toBeGreaterThan(-1);
    const macro = nsh.slice(macroStart, macroEnd);
    expect(macro).toContain('JSLL_PATH_DIR');
    expect(macro).toContain("OpenSubKey('${JSLL_PATH_REGISTRY_KEY}', $$true)");
    expect(macro).not.toContain('$$env:JSLL_PATH_KEY');
    expect(macro).toContain('RegistryValueOptions]::DoNotExpandEnvironmentNames');
    expect(macro).toContain('RegistryValueKind]::ExpandString');
    expect(macro).not.toContain('[Environment]::SetEnvironmentVariable');

    const installStart = nsh.indexOf('!macro customInstall');
    const installEnd = nsh.indexOf('!macroend', installStart);
    const installMacro = nsh.slice(installStart, installEnd);
    const addIdx = installMacro.indexOf('-Mode add');
    const installNotifyIdx = installMacro.indexOf('SHChangeNotify');
    expect(addIdx).toBeGreaterThan(-1);
    expect(installNotifyIdx).toBeGreaterThan(addIdx);

    const uninstallStart = nsh.indexOf('!macro customUnInstall');
    const uninstallEnd = nsh.indexOf('!macroend', uninstallStart);
    const uninstallMacro = nsh.slice(uninstallStart, uninstallEnd);
    const labelIdx = uninstallMacro.indexOf('skip_data_cleanup:');
    const removeIdx = uninstallMacro.indexOf('-Mode remove');
    const uninstallNotifyIdx = uninstallMacro.indexOf('SHChangeNotify');
    expect(labelIdx).toBeGreaterThan(-1);
    // 必须位于 skip_data_cleanup 标签之后，才能同时覆盖交互卸载与 /S 静默卸载。
    expect(removeIdx).toBeGreaterThan(labelIdx);
    expect(uninstallNotifyIdx).toBeGreaterThan(removeIdx);
  });

  it('从 installer.nsh 提取的真实 PowerShell 脚本在隔离注册表键上幂等增删 PATH，保留 %USERPROFILE% 与 >1024 字符', () => {
    const nsh = fs.readFileSync(INSTALLER_NSH, 'utf8');
    const script = extractPathScript(nsh);
    expect(script).toContain('param([ValidateSet(');
    expect(script).toContain('DoNotExpandEnvironmentNames');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-path-reg-'));
    const scriptPath = path.join(tmp, 'jsll-path.ps1');
    const keyLeaf = `JsllPathScriptTest_${process.pid}_${Date.now()}`;
    const keyPath = `Software\\JsllPathScriptTests\\${keyLeaf}`;
    const targetDir = path.join(tmp, 'Installed App');
    const filler = `C:\\Tools\\${'x'.repeat(1100)}`;
    const seeded = `%USERPROFILE%\\bin; ${filler} ;C:\\Windows\\System32;;`;

    const createKey = () => {
      const res = runPowerShell(`New-Item -Path 'HKCU:\\${keyPath}' -Force | Out-Null`);
      expect(res.status, res.stderr).toBe(0);
    };
    const setRawPath = (value: string) => {
      const res = runPowerShell(
        `$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${keyPath}');` +
          `$k.SetValue('Path', '${value.replace(/'/g, "''")}', [Microsoft.Win32.RegistryValueKind]::ExpandString);` +
          '$k.Close()',
      );
      expect(res.status, res.stderr).toBe(0);
    };
    const readRawPath = (): string => {
      const res = runPowerShell(
        `$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${keyPath}');` +
          `$v=[string]$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);` +
          '$k.Close();[Console]::Out.Write($v)',
      );
      expect(res.status, res.stderr).toBe(0);
      return res.stdout ?? '';
    };
    const readValueKind = (): string => {
      const res = runPowerShell(
        `$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${keyPath}');` +
          "$k.GetValueKind('Path').ToString();$k.Close()",
      );
      expect(res.status, res.stderr).toBe(0);
      return (res.stdout ?? '').trim();
    };
    const runScript = (mode: 'add' | 'remove', pathDir: string) =>
      spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          scriptPath,
          '-Mode',
          mode,
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 60_000,
          env: { ...process.env, JSLL_PATH_DIR: pathDir },
        },
      );

    try {
      fs.writeFileSync(scriptPath, script.replace('${JSLL_PATH_REGISTRY_KEY}', keyPath), 'utf8');
      createKey();
      setRawPath(seeded);
      expect(seeded.length).toBeGreaterThan(1024);

      // 尾部反斜杠 + 大小写不敏感的归一化：写入的是去掉尾斜杠的原样目录。
      const addRes = runScript('add', `${targetDir}\\`);
      expect(addRes.status, addRes.stderr).toBe(0);
      const afterAdd = readRawPath();
      expect(afterAdd).toContain('%USERPROFILE%');
      expect(afterAdd).toContain(filler);
      expect(afterAdd.length).toBeGreaterThan(1024);
      expect(afterAdd.toLowerCase()).toContain(targetDir.toLowerCase());
      expect(
        afterAdd
          .split(';')
          .map((part) => part.trim())
          .filter((part) => part.toLowerCase() === targetDir.toLowerCase()).length,
      ).toBe(1);
      expect(readValueKind()).toBe('ExpandString');

      const addAgain = runScript('add', targetDir);
      expect(addAgain.status, addAgain.stderr).toBe(0);
      expect(readRawPath()).toBe(afterAdd);

      const removeRes = runScript('remove', targetDir.toUpperCase());
      expect(removeRes.status, removeRes.stderr).toBe(0);
      expect(readRawPath()).toBe(seeded);

      const removeAgain = runScript('remove', targetDir);
      expect(removeAgain.status, removeAgain.stderr).toBe(0);
      expect(readRawPath()).toBe(seeded);
      expect(readValueKind()).toBe('ExpandString');
    } finally {
      runPowerShell(`Remove-Item -Path 'HKCU:\\${keyPath}' -Recurse -Force -ErrorAction SilentlyContinue`);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  it('独立 makensis 编译的安装器与 /S 卸载器原样往返隔离的长用户 PATH', () => {
    const makensis = findMakensisExe();
    expect(makensis, 'makensis.exe not found under electron-builder NSIS cache').toBeTruthy();

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-nsis-path-'));
    const installDir = path.join(tmp, 'Installed App');
    const uninstaller = path.join(installDir, 'uninstall.exe');
    const nsiPath = path.join(tmp, 'path-macro-compile.nsi');
    const outExe = path.join(tmp, 'path-macro-compile.exe');
    const keyPath = `Software\\JsllPathScriptTests\\Nsis_${process.pid}_${Date.now()}`;
    const seeded = `%USERPROFILE%\\bin;C:\\Tools\\${'x'.repeat(1100)};;`;
    const readRawPath = () => {
      const result = runPowerShell(
        `$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${keyPath}');` +
        "$kind=$k.GetValueKind('Path');" +
        "$raw=$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);" +
        "$k.Close();[Console]::Out.Write($kind.ToString()+'|'+$raw)",
      );
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    try {
      const seed = runPowerShell(
        `$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${keyPath}');` +
        `$k.SetValue('Path','${seeded}',[Microsoft.Win32.RegistryValueKind]::ExpandString);$k.Close()`,
      );
      expect(seed.status, seed.stderr).toBe(0);
      fs.writeFileSync(
        nsiPath,
        [
          'Unicode true',
          'Name "JsllPathMacroCompile"',
          `OutFile "${outExe}"`,
          `InstallDir "${installDir}"`,
          'RequestExecutionLevel user',
          '',
          '!include "FileFunc.nsh"',
          '!insertmacro GetParameters',
          '!insertmacro GetOptions',
          `!define JSLL_PATH_REGISTRY_KEY "${keyPath}"`,
          `!include "${INSTALLER_NSH}"`,
          '',
          'Section "Install"',
          '  SetOutPath "$INSTDIR"',
          '  WriteUninstaller "$INSTDIR\\uninstall.exe"',
          '  !insertmacro customInstall',
          'SectionEnd',
          'Section "Uninstall"',
          '  !insertmacro customUnInstall',
          'SectionEnd',
          '',
        ].join('\n'),
        'utf8',
      );
      const compileRes = spawnSync(makensis!, ['/V2', '/INPUTCHARSET', 'UTF8', nsiPath], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120_000,
      });
      expect(compileRes.status, `stdout=${compileRes.stdout} stderr=${compileRes.stderr}`).toBe(0);
      expect(fs.existsSync(outExe)).toBe(true);
      const runOptions = { encoding: 'utf8' as const, windowsHide: true, timeout: 30_000 };
      const installed = spawnSync(outExe, ['/S'], runOptions);
      expect(installed.status, installed.stderr).toBe(0);
      expect(readRawPath()).toBe(`ExpandString|${seeded};${installDir}`);
      expect(fs.existsSync(uninstaller)).toBe(true);
      // _?= 让 NSIS 在当前进程执行卸载，退出码和 PATH 断言均在清理完成后采集。
      const removed = spawnSync(uninstaller, ['/S', `_?=${installDir}`], {
        ...runOptions, windowsVerbatimArguments: true,
      });
      expect(removed.status, removed.stderr).toBe(0);
      expect(readRawPath()).toBe(`ExpandString|${seeded}`);
    } finally {
      runPowerShell(`Remove-Item -LiteralPath 'HKCU:\\${keyPath}' -Force -ErrorAction SilentlyContinue`);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});

it('installer.nsh 卸载守卫走 $SYSDIR 且 $R9 非 0 告警，m90 PATH 页默认勾选', () => {
  const nsh = fs.readFileSync(INSTALLER_NSH, 'utf8');

  const psLines = nsh
    .split('\n')
    .filter((line) => line.includes('nsExec::ExecToStack') && line.includes('powershell'));
  expect(psLines.length).toBeGreaterThanOrEqual(4);
  for (const line of psLines) {
    expect(line).toContain('"$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe"');
  }

  const uninstallMacro = nsh.slice(nsh.indexOf('!macro customUnInstall'));
  const uninstallBody = uninstallMacro.slice(0, uninstallMacro.indexOf('!macroend'));
  expect(uninstallBody).toContain('Warning: appdata cleanup exited with code $R9');
  expect(uninstallBody).toContain('Warning: custom data cleanup exited with code $R9');
  expect(uninstallBody.match(/StrCmp \$R9 "0" \+\d/g)?.length ?? 0).toBeGreaterThanOrEqual(2);

  expect(nsh).toContain('!macro customPageAfterChangeDir');
  expect(nsh).toContain('nsDialogs::Create 1018');
  expect(nsh).toContain('安装 m90 命令行并加入用户 PATH（推荐）');
  const installMacro = nsh.slice(nsh.indexOf('!macro customInstall'));
  const installBody = installMacro.slice(0, installMacro.indexOf('!macroend'));
  expect(installBody).toContain('StrCmp $JsllM90PathState "" 0');
  expect(installBody).toContain('StrCmp $JsllM90PathState "0" jsll_m90_path_skipped');
  expect(installBody).toContain('-Mode add');
});

it.skipIf(!IS_WINDOWS)('makensis /WX 严格告警零错误编译 uninstaller、customInstall 与 customPageAfterChangeDir 三路径', () => {
  const makensis = findMakensisExe();
  expect(makensis, 'makensis.exe not found under electron-builder NSIS cache').toBeTruthy();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-nsis-wx-'));
  try {
    const compileStrict = (name: string, extraArgs: string[], body: string) => {
      const nsiPath = path.join(tmp, `${name}.nsi`);
      fs.writeFileSync(nsiPath, body, 'utf8');
      const res = spawnSync(makensis!, ['/V2', '/WX', '/INPUTCHARSET', 'UTF8', ...extraArgs, nsiPath], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120_000,
      });
      expect(res.status, `${name} makensis failed: stdout=${res.stdout}\nstderr=${res.stderr}`).toBe(0);
    };

    // 1. electron-builder BUILD_UNINSTALLER 阶段仅编译 customUnInstall，严禁顶层未引用 Var 触发 warning 6001
    compileStrict(
      'uninstaller-only',
      ['/DBUILD_UNINSTALLER'],
      [
        'Unicode true',
        'Name "JsllUninstallerStrictTest"',
        `OutFile "${path.join(tmp, 'uninst-host.exe')}"`,
        'SilentInstall silent',
        'RequestExecutionLevel user',
        '!include "FileFunc.nsh"',
        '!insertmacro GetParameters',
        '!insertmacro GetOptions',
        `!include "${INSTALLER_NSH}"`,
        'Function .onInit',
        `  WriteUninstaller "${path.join(tmp, 'uninstall.exe')}"`,
        '  Quit',
        'FunctionEnd',
        'Section "Dummy"',
        'SectionEnd',
        'Section "Uninstall"',
        '  !insertmacro customUnInstall',
        'SectionEnd',
        '',
      ].join('\n'),
    );

    // 2. 仅展开 customInstall（无向导勾选页，如静默/精简脚本）不得因 Checkbox/Dialog 变量未引用报错
    compileStrict(
      'custom-install-only',
      [],
      [
        'Unicode true',
        'Name "JsllCustomInstallOnlyStrictTest"',
        `OutFile "${path.join(tmp, 'custom-install-only.exe')}"`,
        `InstallDir "${path.join(tmp, 'app-a')}"`,
        'RequestExecutionLevel user',
        '!include "FileFunc.nsh"',
        '!insertmacro GetParameters',
        '!insertmacro GetOptions',
        `!include "${INSTALLER_NSH}"`,
        'Section "Install"',
        '  SetOutPath "$INSTDIR"',
        '  WriteUninstaller "$INSTDIR\\uninstall.exe"',
        '  !insertmacro customInstall',
        'SectionEnd',
        'Section "Uninstall"',
        '  !insertmacro customUnInstall',
        'SectionEnd',
        '',
      ].join('\n'),
    );

    // 3. 完整 assistedInstaller 流程（MUI2 + customPageAfterChangeDir + customInstall + customUnInstall）
    compileStrict(
      'assisted-wizard',
      [],
      [
        'Unicode true',
        'Name "JsllAssistedWizardStrictTest"',
        `OutFile "${path.join(tmp, 'assisted-wizard.exe')}"`,
        `InstallDir "${path.join(tmp, 'app-b')}"`,
        'RequestExecutionLevel user',
        '!include "FileFunc.nsh"',
        '!insertmacro GetParameters',
        '!insertmacro GetOptions',
        '!include "MUI2.nsh"',
        `!include "${INSTALLER_NSH}"`,
        '!insertmacro MUI_PAGE_DIRECTORY',
        '!insertmacro customPageAfterChangeDir',
        '!insertmacro MUI_PAGE_INSTFILES',
        '!insertmacro MUI_LANGUAGE "English"',
        'Section "Install"',
        '  SetOutPath "$INSTDIR"',
        '  WriteUninstaller "$INSTDIR\\uninstall.exe"',
        '  !insertmacro customInstall',
        'SectionEnd',
        'Section "Uninstall"',
        '  !insertmacro customUnInstall',
        'SectionEnd',
        '',
      ].join('\n'),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 120_000);
