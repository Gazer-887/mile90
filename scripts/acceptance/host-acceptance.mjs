import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..', '..');
const require = createRequire(import.meta.url);

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 5000,
      });
    } catch {
      // ignore
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
}

async function runHostAcceptance() {
  const cliOnly = process.argv.includes('--cli-only');
  const cliBin = path.join(rootDir, 'out', 'cli', 'bin.js');
  const mainEntry = path.join(rootDir, 'out', 'main', 'index.js');
  const preloadEntry = path.join(rootDir, 'out', 'preload', 'index.cjs');
  const rendererEntry = path.join(rootDir, 'out', 'renderer', 'index.html');
  const electronExe = require('electron');

  assert.ok(fs.existsSync(cliBin), `缺少 CLI 产物：${cliBin}`);
  assert.ok(fs.existsSync(mainEntry), `缺少 Main 产物：${mainEntry}`);
  assert.ok(fs.existsSync(preloadEntry), `缺少 Preload 产物：${preloadEntry}`);
  assert.ok(fs.existsSync(rendererEntry), `缺少 Renderer 产物：${rendererEntry}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-host-accept-'));
  const markedDir = path.join(tmpRoot, 'marked-data');
  const unmarkedDir = path.join(tmpRoot, 'unmarked-data');
  fs.mkdirSync(markedDir, { recursive: true });
  fs.mkdirSync(unmarkedDir, { recursive: true });
  fs.writeFileSync(path.join(markedDir, '.jiushililu-test-dir'), 'accept\n', 'utf8');

  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  delete cleanEnv.ELECTRON_PATH;
  delete cleanEnv.JIUSHILILU_DATA_DIR;
  delete cleanEnv.JIUSHILILU_TEST_MODE;
  delete cleanEnv.DEEPSEEK_API_KEY;

  try {
    // 1. CLI --help
    const helpRes = spawnSync(process.execPath, [cliBin, '--help'], {
      cwd: rootDir,
      env: cleanEnv,
      encoding: 'utf8',
    });
    assert.equal(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('run'));
    assert.ok(helpRes.stdout.includes('stop'));

    // 2. CLI test-mode 拒绝未标记目录
    const cliUnmarked = spawnSync(
      process.execPath,
      [cliBin, 'sessions', '--test-mode', `--data-dir=${unmarkedDir}`],
      { cwd: rootDir, env: cleanEnv, encoding: 'utf8' },
    );
    assert.notEqual(cliUnmarked.status, 0);
    assert.ok(cliUnmarked.stderr.includes('拒绝'));

    // 3. CLI 禁止 --yes
    const cliYes = spawnSync(
      process.execPath,
      [cliBin, 'run', 'hi', '--yes', '--test-mode', `--data-dir=${markedDir}`],
      { cwd: rootDir, env: cleanEnv, encoding: 'utf8' },
    );
    assert.equal(cliYes.status, 2);
    assert.ok(cliYes.stderr.includes('禁止使用 --yes'));

    // 4. CLI sessions 在带标记目录正常初始化并返回
    const cliSessions = spawnSync(
      process.execPath,
      [cliBin, 'sessions', '--test-mode', `--data-dir=${markedDir}`],
      { cwd: rootDir, env: cleanEnv, encoding: 'utf8' },
    );
    assert.equal(cliSessions.status, 0);
    assert.ok(fs.existsSync(path.join(markedDir, 'storage', 'jiushililu.db')));

    // 5. CLI run 未配置 DEEPSEEK_API_KEY 返回非零 VALIDATION_ERROR（已接线真实 ProviderPort，不再假成功）
    const cliRun = spawnSync(
      process.execPath,
      [cliBin, 'run', 'hi', '--test-mode', `--data-dir=${markedDir}`],
      { cwd: rootDir, env: cleanEnv, encoding: 'utf8' },
    );
    assert.equal(cliRun.status, 1);
    assert.ok(
      cliRun.stderr.includes('VALIDATION_ERROR'),
      `期望 stderr 包含 VALIDATION_ERROR，实际 stderr=${cliRun.stderr} stdout=${cliRun.stdout}`,
    );

    if (cliOnly) {
      console.log('[host-acceptance] CLI 隔离冷启动与安全拒绝验收全部通过（--cli-only，未测 Electron 窗口）。');
      return;
    }

    // 6. Electron 主进程拒绝未标记目录
    const electronUnmarked = spawnSync(
      electronExe,
      [rootDir, '--test-mode', `--data-dir=${unmarkedDir}`],
      { cwd: rootDir, env: cleanEnv, encoding: 'utf8', timeout: 10000 },
    );
    assert.notEqual(electronUnmarked.status, 0);

    // 7. Electron 主进程在带标记隔离目录冷启动并隔离 userData/storage
    const coldStartStart = Date.now();
    const electronChild = spawn(
      electronExe,
      [rootDir, '--test-mode', `--data-dir=${markedDir}`],
      {
        cwd: rootDir,
        env: {
          ...cleanEnv,
          JIUSHILILU_TEST_MODE: '1',
          JIUSHILILU_DATA_DIR: markedDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let childStdout = '';
    let childStderr = '';
    electronChild.stdout.on('data', (chunk) => {
      childStdout += String(chunk);
    });
    electronChild.stderr.on('data', (chunk) => {
      childStderr += String(chunk);
    });

    let earlyExit = null;
    electronChild.on('exit', (code) => {
      earlyExit = code;
    });

    const userDataPath = path.join(markedDir, 'electron-userdata');
    const dbFilePath = path.join(markedDir, 'storage', 'jiushililu.db');
    const deadline = Date.now() + 8000;
    while (
      Date.now() < deadline &&
      earlyExit === null &&
      (!fs.existsSync(userDataPath) || !fs.existsSync(dbFilePath))
    ) {
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.equal(
      earlyExit,
      null,
      `Electron 隔离启动意外提前退出 (code=${earlyExit}): stdout=${childStdout} stderr=${childStderr}`,
    );
    assert.ok(
      fs.existsSync(userDataPath),
      `未在隔离目录内创建 electron-userdata (stdout=${childStdout} stderr=${childStderr})`,
    );
    assert.ok(
      fs.existsSync(dbFilePath),
      `未在隔离目录内创建 storage/jiushililu.db (stdout=${childStdout} stderr=${childStderr})`,
    );

    console.log(`coldStartMs=${Date.now() - coldStartStart}`);
    killTree(electronChild.pid);
    await new Promise((r) => setTimeout(r, 300));

    console.log('[host-acceptance] CLI + Electron 宿主隔离冷启动与安全拒绝验收全部通过。');
  } finally {
    fs.rmSync(tmpRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 80,
    });
  }
}

await runHostAcceptance();
