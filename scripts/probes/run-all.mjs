import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runElectronViteWindowProbe } from './probe-electron-vite-window.mjs';
import { runNodeRuntimeProbe } from './probe-node-runtime.mjs';
import { runOsIsolationProbe } from './probe-os-isolation.mjs';
import { runPathGuardProbe } from './probe-path-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const evidenceDir = path.join(rootDir, 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const logLines = [];
function log(line) {
  const ts = new Date().toISOString();
  const msg = `[${ts}] ${line}`;
  logLines.push(msg);
  console.log(msg);
}

function runElectronMainProbe() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-em-probe-'));
  const userDataDir = path.join(tmpDir, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(path.join(userDataDir, '.jiushililu-probe-marker'), 'synthetic-probe-only\n', 'utf8');

  try {
    const electronExe = path.join(rootDir, 'node_modules', 'electron', 'dist', 'electron.exe');
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    delete cleanEnv.ELECTRON_PATH;

    const probeScript = path.join(__dirname, 'probe-electron-main.mjs');
    const outFile = path.join(tmpDir, 'electron-main-result.json');
    const res = spawnSync(
      electronExe,
      [probeScript, `--user-data=${userDataDir}`, `--temp-root=${tmpDir}`, `--out-file=${outFile}`],
      { cwd: rootDir, env: cleanEnv, encoding: 'utf8', timeout: 40000 }
    );

    let data = null;
    if (fs.existsSync(outFile)) {
      data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    } else {
      const jsonLine = (res.stdout || '')
        .split(/\r?\n/)
        .find((l) => l.startsWith('__PROBE_JSON__:'));
      data = jsonLine ? JSON.parse(jsonLine.slice('__PROBE_JSON__:'.length)) : null;
    }

    return {
      ok: res.status === 0 && Boolean(data),
      exitCode: res.status,
      data,
      stderr: res.stderr?.trim() || null
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

log('Starting Slice 0 probes (all temp-isolated, zero real secrets or real DB access)...');

log('1/5 Running Electron main runtime probe (versions, node:sqlite, safeStorage, node-pty, ai-sdk, ripgrep)...');
const electronMain = runElectronMainProbe();
const cipherBase64 = electronMain.data?.safeStorage?.cipherBase64 ?? null;
if (electronMain.data?.safeStorage && 'cipherBase64' in electronMain.data.safeStorage) {
  delete electronMain.data.safeStorage.cipherBase64;
}
log(`1/5 Electron main probe ok=${electronMain.ok} (exitCode=${electronMain.exitCode})`);

log('2/5 Running System Node + ELECTRON_RUN_AS_NODE probe...');
const nodeRuntime = await runNodeRuntimeProbe(cipherBase64);
log(`2/5 Node runtime probe sqlite.ok=${nodeRuntime.sqlite?.ok}, pty.ok=${nodeRuntime.nodePty?.ok}, aiSdk.ok=${nodeRuntime.aiSdk?.ok}`);

log('3/5 Running Electron-Vite + React + Tailwind v4 + Lucide + Radix + xterm cold-start window probe...');
const electronViteWindow = await runElectronViteWindowProbe();
log(`3/5 Electron-Vite window probe ok=${electronViteWindow.ok} (buildMs=${electronViteWindow.buildMs ?? 'n/a'}, launchMs=${electronViteWindow.launchMs ?? 'n/a'})`);

log('4/5 Running Windows PathGuard prototype probe...');
const pathGuard = runPathGuardProbe();
log(`4/5 PathGuard probe ok=${pathGuard.ok} (${pathGuard.passedCount}/${pathGuard.totalCount})`);

log('5/5 Running read-only OS isolation & toolchain probe...');
const osIsolation = runOsIsolationProbe();
log(`5/5 OS isolation probe ok=${osIsolation.ok} (clInPath=${osIsolation.toolchain.clInPath}, wslAvailable=${osIsolation.isolationCapabilities.wsl2.osFeatureAvailable})`);

const summary = {
  generatedAt: new Date().toISOString(),
  checks: {
    electronMainRuntime: electronMain.ok && Boolean(electronMain.data?.sqlite?.ok) && Boolean(electronMain.data?.safeStorage?.ok) && Boolean(electronMain.data?.nodePty?.ok) && Boolean(electronMain.data?.aiSdk?.ok) && Boolean(electronMain.data?.ripgrep?.ok),
    nodeRuntime: Boolean(nodeRuntime.sqlite?.ok) && Boolean(nodeRuntime.electronRunAsNodeSqlite?.ok) && Boolean(nodeRuntime.nodePty?.ok) && Boolean(nodeRuntime.aiSdk?.ok) && Boolean(nodeRuntime.ripgrep?.ok),
    electronViteColdStartWindow: electronViteWindow.ok,
    pathGuard: pathGuard.ok,
    osIsolationReadOnly: osIsolation.ok
  },
  probes: {
    electronMain,
    nodeRuntime,
    electronViteWindow,
    pathGuard,
    osIsolation
  }
};

const allPassed = Object.values(summary.checks).every(Boolean);
summary.allPassed = allPassed;

const jsonPath = path.join(evidenceDir, 'slice0-probe.json');
const logPath = path.join(evidenceDir, 'slice0-probe.log');
fs.writeFileSync(jsonPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
fs.writeFileSync(logPath, logLines.join('\n') + '\n', 'utf8');

log(`Probe artifacts written to ${jsonPath} and ${logPath}`);
log(`Overall Slice 0 probe status: ${allPassed ? 'PASS' : 'FAIL'}`);

process.exit(allPassed ? 0 : 1);
