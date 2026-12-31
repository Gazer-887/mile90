import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { streamText } from 'ai';
import { rgPath } from '@vscode/ripgrep';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const require = createRequire(import.meta.url);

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
    // ignore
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
    // ignore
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

function runPtyEchoTest(pty, shellExe, args, commandText, cwd) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const proc = pty.spawn(shellExe, args, {
      name: 'xterm-256color',
      cols: 100,
      rows: 24,
      cwd,
      env: {
        PATH: process.env.PATH || '',
        SystemRoot: process.env.SystemRoot || 'C:\\Windows',
        COMSPEC: process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe',
        TEMP: process.env.TEMP || cwd,
        TMP: process.env.TMP || cwd,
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
      resolve({ ok: false, error: 'timeout' });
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
        outputContainsToken: output.includes('JSLL_NODE_PTY_OK') && output.includes('中文')
      });
    });

    setTimeout(() => {
      proc.write(`${commandText}\r`);
    }, 250);
  });
}

function runPtyTreeKillTest(pty, cwd) {
  return new Promise((resolve) => {
    let settled = false;
    const proc = pty.spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', 'Start-Sleep -Seconds 30'], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd,
      env: {
        PATH: process.env.PATH || '',
        SystemRoot: process.env.SystemRoot || 'C:\\Windows',
        TEMP: process.env.TEMP || cwd
      }
    });

    const pid = proc.pid;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, pid, error: 'kill_timeout' });
    }, 8000);

    proc.onExit(({ exitCode, signal }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let stillAlive;
      try {
        process.kill(pid, 0);
        stillAlive = true;
      } catch {
        stillAlive = false;
      }
      resolve({
        ok: !stillAlive,
        pid,
        exitCode,
        signal: signal ?? null,
        processGoneAfterKill: !stillAlive
      });
    });

    setTimeout(() => {
      try {
        execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore'
        });
      } catch {
        proc.kill();
      }
    }, 400);
  });
}

export async function runNodeRuntimeProbe(electronCipherBase64 = null) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-node-probe-'));
  try {
    const result = {
      runtime: {
        node: process.versions.node,
        modules: process.versions.modules,
        v8: process.versions.v8,
        arch: process.arch,
        platform: process.platform
      },
      sqlite: null,
      electronRunAsNodeSqlite: null,
      nodePty: null,
      aiSdk: null,
      ripgrep: null,
      crossRuntimeCredentialCheck: null
    };

    // 1. node:sqlite in System Node
    try {
      const memDb = new DatabaseSync(':memory:');
      memDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT);');
      memDb.prepare('INSERT INTO t (val) VALUES (?)').run('node-mem-ok');
      const memRow = memDb.prepare('SELECT val FROM t WHERE id = 1').get();
      memDb.close();

      const dbPath = path.join(tmpDir, 'node-probe.sqlite');
      const fileDb = new DatabaseSync(dbPath);
      const walMode = fileDb.prepare('PRAGMA journal_mode = WAL;').get();
      fileDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL);');
      fileDb.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('n1', 'Node内置SQLite可用');
      const fileRow = fileDb.prepare('SELECT id, val FROM items WHERE id = ?').get('n1');
      fileDb.close();

      result.sqlite = {
        driver: 'node:sqlite',
        ok: memRow?.val === 'node-mem-ok' && fileRow?.val === 'Node内置SQLite可用',
        walMode,
        memRow,
        fileRow
      };
    } catch (err) {
      result.sqlite = { driver: 'node:sqlite', ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    // 2. node:sqlite under ELECTRON_RUN_AS_NODE=1
    try {
      const electronExe = path.join(rootDir, 'node_modules', 'electron', 'dist', 'electron.exe');
      const cleanEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
      delete cleanEnv.ELECTRON_PATH;
      const script = [
        "const { DatabaseSync } = require('node:sqlite');",
        "const db = new DatabaseSync(':memory:');",
        "db.exec('CREATE TABLE t (v TEXT);');",
        "db.prepare('INSERT INTO t VALUES (?)').run('run-as-node-ok');",
        "console.log(JSON.stringify(db.prepare('SELECT v FROM t').get()));"
      ].join(' ');
      const res = spawnSync(electronExe, ['-e', script], { env: cleanEnv, encoding: 'utf8' });
      const parsed = res.status === 0 ? JSON.parse(res.stdout.trim()) : null;
      result.electronRunAsNodeSqlite = {
        ok: res.status === 0 && parsed?.v === 'run-as-node-ok',
        exitCode: res.status,
        row: parsed
      };
    } catch (err) {
      result.electronRunAsNodeSqlite = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    // 3. node-pty in System Node
    try {
      const pty = require('node-pty');
      const psRes = await runPtyEchoTest(
        pty,
        'powershell.exe',
        ['-NoLogo', '-NoProfile'],
        '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Write-Output "JSLL_NODE_PTY_OK_中文"; exit 0',
        tmpDir
      );
      const gitBashes = findGitBash();
      let gitBashRes = null;
      if (gitBashes.length > 0) {
        gitBashRes = await runPtyEchoTest(
          pty,
          gitBashes[0].path,
          ['--noprofile', '--norc'],
          'printf "JSLL_NODE_PTY_OK_中文\\n"; exit 0',
          tmpDir
        );
      }
      const treeKillRes = await runPtyTreeKillTest(pty, tmpDir);
      result.nodePty = {
        ok: psRes.ok && (gitBashes.length === 0 || Boolean(gitBashRes?.ok)) && treeKillRes.ok,
        powershell: psRes,
        gitBashCandidates: gitBashes,
        gitBash: gitBashRes,
        treeKill: treeKillRes
      };
    } catch (err) {
      result.nodePty = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    // 4. AI SDK in System Node
    try {
      const deepseek = createDeepSeek({ apiKey: 'sk-synthetic-probe-only' });
      const model = deepseek('deepseek-reasoner');
      result.aiSdk = {
        ok: model.modelId === 'deepseek-reasoner' && typeof streamText === 'function',
        modelId: model.modelId
      };
    } catch (err) {
      result.aiSdk = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    // 5. Ripgrep in System Node
    try {
      const sampleFile = path.join(tmpDir, 'rg.txt');
      fs.writeFileSync(sampleFile, 'node_rg_probe_token\n', 'utf8');
      const out = execFileSync(rgPath, ['--no-ignore', 'node_rg_probe_token', tmpDir], { encoding: 'utf8' });
      result.ripgrep = { ok: out.includes('node_rg_probe_token') };
    } catch (err) {
      result.ripgrep = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    // 6. Cross-runtime safeStorage decryption capability check
    let systemNodeCanRequireElectronSafeStorage = false;
    let systemNodeError = null;
    try {
      const electronModule = require('electron');
      systemNodeCanRequireElectronSafeStorage = typeof electronModule === 'object' && Boolean(electronModule?.safeStorage);
      if (!systemNodeCanRequireElectronSafeStorage) {
        systemNodeError = `require('electron') in Node returns executable path string (${typeof electronModule}), not Electron API`;
      }
    } catch (err) {
      systemNodeError = err instanceof Error ? err.message : String(err);
    }

    const electronExe = path.join(rootDir, 'node_modules', 'electron', 'dist', 'electron.exe');
    const runAsNodeEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete runAsNodeEnv.ELECTRON_PATH;
    const runAsNodeCheck = spawnSync(
      electronExe,
      ['-e', "const e = require('electron'); console.log(typeof e);"],
      { env: runAsNodeEnv, encoding: 'utf8' }
    );

    result.crossRuntimeCredentialCheck = {
      receivedCipherFromElectron: Boolean(electronCipherBase64),
      systemNodeCanDecryptElectronSafeStorage: systemNodeCanRequireElectronSafeStorage,
      systemNodeDetail: systemNodeError,
      electronRunAsNodeRequireElectronType: runAsNodeCheck.stdout?.trim() || null,
      conclusion:
        'Plain Node CLI (and ELECTRON_RUN_AS_NODE=1) cannot call Electron safeStorage to decrypt Electron-encrypted blobs. Cross-end credential sharing requires either explicit CLI env-var injection (e.g. DEEPSEEK_API_KEY) or a shared OS Credential Vault / DPAPI adapter; otherwise desktop and CLI store/read separately and state the boundary explicitly.'
    };

    return result;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const res = await runNodeRuntimeProbe();
  console.log(JSON.stringify(res, null, 2));
}
