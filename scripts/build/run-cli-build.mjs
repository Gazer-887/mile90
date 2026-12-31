import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSandboxHelperBuilt } from './build-sandbox-helper.mjs';
import { ensureHandleGuardBuilt } from './build-handle-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

// 原生沙箱启动器与句柄守护程序必须在收集前就位；非 Windows 平台由构建脚本跳过。
ensureSandboxHelperBuilt();
ensureHandleGuardBuilt();

const cliEntry = path.join(rootDir, 'src', 'cli', 'bin.ts');
if (!fs.existsSync(cliEntry)) {
  console.error('[build:cli] Cannot build CLI: missing source entry src/cli/bin.ts');
  console.error('[build:cli] Refusing to report false success while CLI source is missing.');
  process.exit(2);
}

const tscBin = path.join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');
const res = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.cli.json'], {
  cwd: rootDir,
  stdio: 'inherit'
});
if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

const cliOut = path.join(rootDir, 'out', 'cli', 'bin.js');
if (!fs.existsSync(cliOut) || fs.statSync(cliOut).size === 0) {
  console.error('[build:cli] Expected CLI output missing or empty: out/cli/bin.js');
  process.exit(1);
}

// tsc 只编译 TS，不复制运行时资产：vendored CEL bundle 与公开参考数据须随 CLI 产物落盘。
const runtimeAssets = [
  ['src/shared/model-config/vendor/cel-engine.mjs', 'out/shared/model-config/vendor/cel-engine.mjs'],
  ['src/shared/model-config/vendor/cel-engine.LICENSE.txt', 'out/shared/model-config/vendor/cel-engine.LICENSE.txt'],
  ['src/shared/model-config/model-reference.json', 'out/shared/model-config/model-reference.json']
];
for (const [from, to] of runtimeAssets) {
  const src = path.join(rootDir, from);
  const dest = path.join(rootDir, to);
  if (!fs.existsSync(src)) {
    console.error(`[build:cli] Missing runtime asset: ${from}`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  if (fs.statSync(dest).size !== fs.statSync(src).size) {
    console.error(`[build:cli] Runtime asset copy size mismatch: ${to}`);
    process.exit(1);
  }
}

console.log('[build:cli] Compiled CLI to out/cli/bin.js.');

// 原生启动器：Windows 控制台子系统 PE（IMAGE_SUBSYSTEM_WINDOWS_CUI = 3），
// 以系统自带 .NET Framework 4.0 csc.exe（C# 5）编译，产出 m90.exe 与同内容别名 mile90.exe。
// 产物落在 gitignored 的 build/cli/，绝不进入 resources/cli/（会弄脏 m655-install 的干净树检查）
// 或 out/（会被打进 app.asar 白白膨胀安装体积）。
const PE_SUBSYSTEM_WINDOWS_CUI = 3;

function readPeSubsystem(exePath) {
  const buf = fs.readFileSync(exePath);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error(`not an MZ executable: ${exePath}`);
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 24 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) {
    throw new Error(`missing PE signature: ${exePath}`);
  }
  const optionalHeaderOffset = peOffset + 4 + 20;
  if (optionalHeaderOffset + 70 > buf.length) {
    throw new Error(`truncated optional header: ${exePath}`);
  }
  return buf.readUInt16LE(optionalHeaderOffset + 68);
}

function compileWindowsLaunchers() {
  if (process.platform !== 'win32') {
    console.log('[build:cli] Skipped native launcher compilation (non-Windows host).');
    return;
  }

  const launcherSource = path.join(rootDir, 'resources', 'cli', 'm90-launcher.cs');
  if (!fs.existsSync(launcherSource)) {
    console.error('[build:cli] Missing native launcher source: resources/cli/m90-launcher.cs');
    process.exit(1);
  }

  const cscPath = path.join(
    process.env.WINDIR || 'C:\\Windows',
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  if (!fs.existsSync(cscPath)) {
    console.error(`[build:cli] Missing .NET Framework 4.0 C# compiler: ${cscPath}`);
    process.exit(1);
  }

  const launcherDir = path.join(rootDir, 'build', 'cli');
  const m90Path = path.join(launcherDir, 'm90.exe');
  const mile90Path = path.join(launcherDir, 'mile90.exe');
  fs.mkdirSync(launcherDir, { recursive: true });
  // 先清掉旧产物，编译失败时不会让过期 exe 冒充本次成功。
  fs.rmSync(m90Path, { force: true });
  fs.rmSync(mile90Path, { force: true });

  const cscArgs = [
    '/nologo',
    '/target:exe',
    '/platform:x64',
    '/codepage:65001',
    '/optimize+',
    `/out:${path.join('build', 'cli', 'm90.exe')}`,
  ];
  const iconPath = path.join(rootDir, 'resources', 'icon.ico');
  if (fs.existsSync(iconPath)) {
    cscArgs.push(`/win32icon:${path.join('resources', 'icon.ico')}`);
  }
  cscArgs.push(path.join('resources', 'cli', 'm90-launcher.cs'));

  const compileRes = spawnSync(cscPath, cscArgs, { cwd: rootDir, stdio: 'inherit' });
  if (compileRes.status !== 0) {
    console.error('[build:cli] Native launcher compilation failed.');
    process.exit(compileRes.status ?? 1);
  }

  if (!fs.existsSync(m90Path) || fs.statSync(m90Path).size === 0) {
    console.error('[build:cli] Expected native launcher missing or empty: build/cli/m90.exe');
    process.exit(1);
  }
  fs.copyFileSync(m90Path, mile90Path);
  for (const [exePath, label] of [
    [m90Path, 'build/cli/m90.exe'],
    [mile90Path, 'build/cli/mile90.exe'],
  ]) {
    if (!fs.existsSync(exePath) || fs.statSync(exePath).size === 0) {
      console.error(`[build:cli] Expected native launcher missing or empty: ${label}`);
      process.exit(1);
    }
    const subsystem = readPeSubsystem(exePath);
    if (subsystem !== PE_SUBSYSTEM_WINDOWS_CUI) {
      console.error(
        `[build:cli] ${label} PE subsystem is ${subsystem}, expected ${PE_SUBSYSTEM_WINDOWS_CUI} (IMAGE_SUBSYSTEM_WINDOWS_CUI).`,
      );
      process.exit(1);
    }
  }

  console.log('[build:cli] Compiled native launchers to build/cli/m90.exe and build/cli/mile90.exe.');
}

compileWindowsLaunchers();
