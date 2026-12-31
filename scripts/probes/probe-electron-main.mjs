import { app, safeStorage } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { streamText } from 'ai';
import { rgPath } from '@vscode/ripgrep';

const require = createRequire(import.meta.url);

function getArgValue(prefix) {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

const userDataDir = getArgValue('--user-data=');
const tempRoot = getArgValue('--temp-root=');
const outFile = getArgValue('--out-file=');

if (!userDataDir || !tempRoot || !outFile) {
  console.error('Missing --user-data=, --temp-root=, or --out-file=');
  process.exit(2);
}

process.on('uncaughtException', (err) => {
  try {
    fs.writeFileSync(outFile, JSON.stringify({ fatalError: err instanceof Error ? err.stack || err.message : String(err) }), 'utf8');
  } catch {
    // ignore
  }
  app.exit(1);
});

const markerPath = path.join(userDataDir, '.jiushililu-probe-marker');
if (!fs.existsSync(markerPath)) {
  console.error(`Refusing to start without probe marker in ${userDataDir}`);
  process.exit(2);
}

app.setPath('userData', userDataDir);
app.disableHardwareAcceleration();

function findGitBash() {
  const candidates = [];
  try {
    const whereOut = execFileSync('where.exe', ['bash'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    for (const line of whereOut.split(/\r?\n/)) {
      const p = line.trim();
      if (p && !p.toLowerCase().includes('\\system32\\bash.exe') && fs.existsSync(p)) {
        candidates.push({ path: p, source: 'PATH' });
      }
    }
  } catch {
    // not in PATH
  }

  try {
    const regOut = execFileSync(
      'reg.exe',
      ['query', 'HKLM\\SOFTWARE\\GitForWindows', '/v', 'InstallPath'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const match = regOut.match(/InstallPath\s+REG_SZ\s+(.+)/i);
    if (match?.[1]) {
      const bashExe = path.join(match[1].trim(), 'bin', 'bash.exe');
      if (fs.existsSync(bashExe)) {
        candidates.push({ path: bashExe, source: 'registry:HKLM\\SOFTWARE\\GitForWindows' });
      }
    }
  } catch {
    // registry key absent
  }

  for (const envName of ['ProgramFiles', 'ProgramFiles(x86)', 'LocalAppData']) {
    const base = process.env[envName];
    if (!base) continue;
    const p = path.join(base, 'Git', 'bin', 'bash.exe');
    if (fs.existsSync(p)) {
      candidates.push({ path: p, source: `env:${envName}` });
    }
  }

  const seen = new Set();
  return candidates.filter((c) => {
    const key = c.path.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function runPtyEchoTest(pty, shellExe, args, commandText) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const proc = pty.spawn(shellExe, args, {
      name: 'xterm-256color',
      cols: 100,
      rows: 24,
      cwd: tempRoot,
      env: {
        PATH: process.env.PATH || '',
        SystemRoot: process.env.SystemRoot || 'C:\\Windows',
        COMSPEC: process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe',
        TEMP: process.env.TEMP || tempRoot,
        TMP: process.env.TMP || tempRoot,
        LANG: 'en_US.UTF-8'
      }
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill();
      } catch {
        // ignore
      }
      resolve({ ok: false, error: 'timeout', outputSnippet: output.slice(-400) });
    }, 12000);

    proc.onData((chunk) => {
      output += chunk;
    });

    proc.onExit(({ exitCode, signal }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: exitCode === 0,
        exitCode,
        signal: signal ?? null,
        pid: proc.pid,
        outputLength: output.length,
        outputContainsToken: output.includes('JSLL_PTY_OK') && output.includes('中文九十里路')
      });
    });

    setTimeout(() => {
      proc.write(`${commandText}\r`);
    }, 250);
  });
}

app.whenReady().then(async () => {
const report = {
  runtime: {
    node: process.versions.node,
    electron: process.versions.electron,
    modules: process.versions.modules,
    chrome: process.versions.chrome,
    v8: process.versions.v8,
    arch: process.arch,
    platform: process.platform
  },
  sqlite: null,
  safeStorage: null,
  nodePty: null,
  aiSdk: null,
  ripgrep: null
};

// 1. SQLite (node:sqlite)
try {
  const memDb = new DatabaseSync(':memory:');
  memDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT);');
  memDb.prepare('INSERT INTO t (name) VALUES (?)').run('mem-ok');
  const memRow = memDb.prepare('SELECT name FROM t WHERE id = 1').get();
  memDb.close();

  const dbFile = path.join(tempRoot, 'electron-probe.sqlite');
  const fileDb = new DatabaseSync(dbFile);
  const walMode = fileDb.prepare('PRAGMA journal_mode = WAL;').get();
  fileDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL);');
  fileDb.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('e1', 'Electron内置SQLite可用');
  const fileRow = fileDb.prepare('SELECT id, val FROM items WHERE id = ?').get('e1');
  fileDb.close();

  report.sqlite = {
    driver: 'node:sqlite',
    ok: memRow?.name === 'mem-ok' && fileRow?.val === 'Electron内置SQLite可用',
    walMode,
    memRow,
    fileRow
  };
} catch (err) {
  report.sqlite = { driver: 'node:sqlite', ok: false, error: err instanceof Error ? err.message : String(err) };
}

// 2. safeStorage (synthetic test value only)
try {
  const available = safeStorage.isEncryptionAvailable();
  const backend = typeof safeStorage.getSelectedStorageBackend === 'function'
    ? safeStorage.getSelectedStorageBackend()
    : 'unknown';
  const syntheticInput = 'synthetic-probe-token-not-a-real-key-001';
  let roundTripOk = false;
  let cipherBase64 = null;
  if (available) {
    const encrypted = safeStorage.encryptString(syntheticInput);
    cipherBase64 = encrypted.toString('base64');
    const decrypted = safeStorage.decryptString(encrypted);
    roundTripOk = decrypted === syntheticInput;
  }
  report.safeStorage = {
    ok: available && roundTripOk,
    isEncryptionAvailable: available,
    backend,
    roundTripOk,
    cipherByteLength: cipherBase64 ? Buffer.from(cipherBase64, 'base64').length : 0,
    cipherBase64
  };
} catch (err) {
  report.safeStorage = { ok: false, error: err instanceof Error ? err.message : String(err) };
}

// 3. node-pty
try {
  const pty = require('node-pty');
  const psRes = await runPtyEchoTest(
    pty,
    'powershell.exe',
    ['-NoLogo', '-NoProfile'],
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Write-Output "JSLL_PTY_OK_中文九十里路"; exit 0'
  );
  const gitBashes = findGitBash();
  let gitBashRes = null;
  if (gitBashes.length > 0) {
    gitBashRes = await runPtyEchoTest(
      pty,
      gitBashes[0].path,
      ['--noprofile', '--norc'],
      'printf "JSLL_PTY_OK_中文九十里路\\n"; exit 0'
    );
  }
  report.nodePty = {
    ok: psRes.ok && (gitBashes.length === 0 || Boolean(gitBashRes?.ok)),
    powershell: psRes,
    gitBashCandidates: gitBashes,
    gitBash: gitBashRes
  };
} catch (err) {
  report.nodePty = { ok: false, error: err instanceof Error ? err.message : String(err) };
}

// 4. AI SDK loading (no API call)
try {
  const deepseek = createDeepSeek({ apiKey: 'sk-synthetic-probe-only' });
  const model = deepseek('deepseek-chat');
  report.aiSdk = {
    ok: model.modelId === 'deepseek-chat' && typeof streamText === 'function',
    modelId: model.modelId,
    provider: model.provider
  };
} catch (err) {
  report.aiSdk = { ok: false, error: err instanceof Error ? err.message : String(err) };
}

// 5. Ripgrep
try {
  const rgSampleDir = path.join(tempRoot, 'rg-sample');
  fs.mkdirSync(rgSampleDir, { recursive: true });
  fs.writeFileSync(path.join(rgSampleDir, 'a.txt'), 'probe_marker_alpha\n', 'utf8');
  const out = execFileSync(rgPath, ['--no-ignore', 'probe_marker_alpha', rgSampleDir], { encoding: 'utf8' });
  report.ripgrep = {
    ok: out.includes('probe_marker_alpha'),
    rgPathExists: fs.existsSync(rgPath)
  };
} catch (err) {
  report.ripgrep = { ok: false, error: err instanceof Error ? err.message : String(err) };
}

fs.writeFileSync(outFile, JSON.stringify(report), 'utf8');
console.log(`__PROBE_JSON__:${JSON.stringify(report)}`);
app.quit();
setTimeout(() => app.exit(0), 300);
}).catch((err) => {
  try {
    fs.writeFileSync(outFile, JSON.stringify({ fatalError: err instanceof Error ? err.stack || err.message : String(err) }), 'utf8');
  } catch {
    // ignore
  }
  app.exit(1);
});
