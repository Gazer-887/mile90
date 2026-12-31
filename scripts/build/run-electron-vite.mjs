import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureVaultPromptBuilt } from './build-vault-prompt.mjs';
import { ensureSandboxHelperBuilt } from './build-sandbox-helper.mjs';
import { ensureHandleGuardBuilt } from './build-handle-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

const mode = process.argv[2] ?? 'build';
const allowedModes = new Set(['dev', 'build', 'preview']);
if (!allowedModes.has(mode)) {
  console.error(`[build] Unsupported electron-vite mode: ${mode}`);
  process.exit(1);
}

const requiredEntries = [
  'src/main/index.ts',
  'src/preload/index.ts',
  'src/renderer/index.html',
  ...(mode === 'build' ? ['src/cli/bin.ts'] : [])
];

const missing = requiredEntries.filter((rel) => !fs.existsSync(path.join(rootDir, rel)));
if (missing.length > 0) {
  console.error('[build] Cannot run electron-vite: application source entries are not yet delivered:');
  for (const item of missing) {
    console.error(`  - missing: ${item}`);
  }
  console.error('[build] Refusing to report false success while source is missing.');
  process.exit(2);
}

const viteTempDir = path.join(rootDir, 'node_modules', '.vite-temp');
if (fs.existsSync(viteTempDir)) {
  fs.rmSync(viteTempDir, { recursive: true, force: true });
}

const electronViteBin = path.join(rootDir, 'node_modules', 'electron-vite', 'dist', 'cli.js');
if (!fs.existsSync(electronViteBin)) {
  console.error(`[build] Missing electron-vite CLI at ${electronViteBin}`);
  process.exit(1);
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
delete cleanEnv.ELECTRON_PATH;

const extraArgs = process.argv.slice(3);
// 全检独立记录 CLI 步骤，普通 build 和打包入口仍一次生成全部产物。
const desktopOnly = mode === 'build' && extraArgs[0] === '--desktop-only';
if (desktopOnly) extraArgs.shift();
const res = spawnSync(
  process.execPath,
  [electronViteBin, mode, '--config', 'electron.vite.config.ts', ...extraArgs],
  {
    cwd: rootDir,
    env: cleanEnv,
    stdio: 'inherit'
  }
);

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

if (mode === 'build') {
  // 打包收集 extraResources 前必须先编译好 Windows 原生沙箱启动器、句柄守护程序与凭证录入窗。
  ensureSandboxHelperBuilt();
  ensureHandleGuardBuilt();
  ensureVaultPromptBuilt();
  const expectedOutputs = [
    'out/main/index.js',
    'out/preload/index.cjs',
    'out/renderer/index.html'
  ];
  for (const rel of expectedOutputs) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).size === 0) {
      console.error(`[build] Expected build output missing or empty: ${rel}`);
      process.exit(1);
    }
  }
  console.log('[build] electron-vite build verified non-empty outputs.');
  if (desktopOnly) process.exit(0);
  const cliRes = spawnSync(
    process.execPath,
    [path.join(rootDir, 'scripts', 'build', 'run-cli-build.mjs')],
    { cwd: rootDir, env: cleanEnv, stdio: 'inherit' }
  );
  if (cliRes.status !== 0) {
    process.exit(cliRes.status ?? 1);
  }
}
