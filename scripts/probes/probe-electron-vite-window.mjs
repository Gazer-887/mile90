import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

export async function runElectronViteWindowProbe() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-ev-win-probe-'));
  const userDataDir = path.join(tmpDir, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src', 'main'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src', 'preload'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src', 'renderer', 'src'), { recursive: true });

  // Link node_modules via Windows junction (no admin needed)
  fs.symlinkSync(path.join(rootDir, 'node_modules'), path.join(tmpDir, 'node_modules'), 'junction');

  fs.writeFileSync(
    path.join(tmpDir, 'package.json'),
    JSON.stringify({ name: 'jsll-ev-probe', private: true, type: 'module', main: 'out/main/index.js' }, null, 2),
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpDir, 'electron.vite.config.ts'),
    `import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  main: {
    build: {
      externalizeDeps: true,
      outDir: 'out/main',
      rollupOptions: { input: { index: resolve('src/main/index.ts') } }
    }
  },
  preload: {
    build: {
      externalizeDeps: true,
      outDir: 'out/preload',
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts') },
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  },
  renderer: {
    root: resolve('src/renderer'),
    build: {
      outDir: 'out/renderer',
      rollupOptions: { input: { index: resolve('src/renderer/index.html') } }
    },
    plugins: [react(), tailwindcss()]
  }
});
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpDir, 'src', 'main', 'index.ts'),
    `import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

const mainDir = import.meta.dirname;
const userDataArg = process.argv.find((a) => a.startsWith('--user-data='))?.slice('--user-data='.length);
const outFileArg = process.argv.find((a) => a.startsWith('--out-file='))?.slice('--out-file='.length);
if (userDataArg) app.setPath('userData', userDataArg);

const consoleErrors: string[] = [];
const pageErrors: string[] = [];

process.on('uncaughtException', (err) => {
  if (outFileArg) {
    fs.writeFileSync(outFileArg, JSON.stringify({ ok: false, fatalError: err.stack || err.message }), 'utf8');
  }
  app.exit(1);
});

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 520,
    height: 360,
    show: true,
    title: '九十里路 Slice 0 冷启动探针',
    webPreferences: {
      preload: path.join(mainDir, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  win.webContents.on('console-message', (event) => {
    if (event.level >= 3) consoleErrors.push(event.message);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    pageErrors.push('render-process-gone:' + details.reason);
  });

  await win.loadFile(path.join(mainDir, '../renderer/index.html'));
  await new Promise((r) => setTimeout(r, 300));

  const domReport = await win.webContents.executeJavaScript(\`(() => {
    const badge = document.querySelector('[data-probe-badge]');
    const style = badge ? getComputedStyle(badge) : null;
    const rootText = document.getElementById('root')?.textContent || '';
    return {
      hasRootText: rootText.includes('SLICE0_WINDOW_OK'),
      hasBridge: typeof window.probeBridge?.ping === 'function' && window.probeBridge.ping() === 'pong',
      tailwindBg: style ? style.backgroundColor : null,
      tailwindPaddingLeft: style ? style.paddingLeft : null,
      xtermReady: document.querySelector('[data-xterm-ready]')?.getAttribute('data-xterm-ready') === 'true',
      svgCount: document.querySelectorAll('svg').length
    };
  })()\`);

  const hasTailwindBg =
    typeof domReport.tailwindBg === 'string' &&
    domReport.tailwindBg !== 'rgba(0, 0, 0, 0)' &&
    domReport.tailwindBg !== 'transparent' &&
    (domReport.tailwindBg.includes('oklch(') || domReport.tailwindBg.includes('rgb('));

  const payload = {
    ok: domReport.hasRootText && domReport.hasBridge && hasTailwindBg && domReport.tailwindPaddingLeft === '16px' && domReport.xtermReady && domReport.svgCount > 0 && consoleErrors.length === 0 && pageErrors.length === 0,
    domReport,
    consoleErrors,
    pageErrors
  };

  if (outFileArg) {
    fs.writeFileSync(outFileArg, JSON.stringify(payload), 'utf8');
  }
  console.log('__WINDOW_PROBE_JSON__:' + JSON.stringify(payload));

  win.close();
  app.quit();
  setTimeout(() => app.exit(0), 300);
});
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpDir, 'src', 'preload', 'index.ts'),
    `import { contextBridge } from 'electron';

contextBridge.exposeInMainWorld('probeBridge', {
  ping: () => 'pong'
});
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpDir, 'src', 'renderer', 'index.html'),
    `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Slice 0 Probe</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpDir, 'src', 'renderer', 'src', 'index.css'),
    `@import "tailwindcss";\n`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpDir, 'src', 'renderer', 'src', 'main.tsx'),
    `import React from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal as TerminalIcon } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { Terminal } from '@xterm/xterm';
import './index.css';

function App() {
  const [xtermReady, setXtermReady] = React.useState(false);
  const hostRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!hostRef.current) return;
    const term = new Terminal({ cols: 40, rows: 6 });
    term.open(hostRef.current);
    setXtermReady(true);
    return () => term.dispose();
  }, []);

  return (
    <div data-probe-badge className="bg-zinc-950 text-zinc-100 p-4 rounded-xl">
      <div className="flex items-center gap-2">
        <TerminalIcon size={16} />
        <span>SLICE0_WINDOW_OK</span>
      </div>
      <Dialog.Root>
        <Dialog.Trigger asChild>
          <button type="button">Trigger</button>
        </Dialog.Trigger>
      </Dialog.Root>
      <div ref={hostRef} data-xterm-ready={xtermReady ? 'true' : 'false'} />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
`,
    'utf8'
  );

  try {
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    delete cleanEnv.ELECTRON_PATH;

    const electronViteBin = path.join(rootDir, 'node_modules', 'electron-vite', 'dist', 'cli.js');
    const buildStart = Date.now();
    const buildRes = spawnSync(
      process.execPath,
      [electronViteBin, 'build', '--config', path.join(tmpDir, 'electron.vite.config.ts')],
      { cwd: tmpDir, env: cleanEnv, encoding: 'utf8', timeout: 60000 }
    );
    const buildMs = Date.now() - buildStart;

    if (buildRes.status !== 0) {
      return {
        ok: false,
        stage: 'electron-vite-build',
        exitCode: buildRes.status,
        buildMs,
        stdout: buildRes.stdout,
        stderr: buildRes.stderr
      };
    }

    const electronExe = path.join(rootDir, 'node_modules', 'electron', 'dist', 'electron.exe');
    const outFile = path.join(tmpDir, 'window-probe-result.json');
    const launchStart = Date.now();
    const runRes = spawnSync(
      electronExe,
      [path.join(tmpDir, 'out', 'main', 'index.js'), `--user-data=${userDataDir}`, `--out-file=${outFile}`],
      { cwd: tmpDir, env: cleanEnv, encoding: 'utf8', timeout: 30000 }
    );
    const launchMs = Date.now() - launchStart;

    let parsed = null;
    if (fs.existsSync(outFile)) {
      parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    } else {
      const line = (runRes.stdout || '')
        .split(/\r?\n/)
        .find((l) => l.startsWith('__WINDOW_PROBE_JSON__:'));
      parsed = line ? JSON.parse(line.slice('__WINDOW_PROBE_JSON__:'.length)) : null;
    }

    return {
      ok: runRes.status === 0 && Boolean(parsed?.ok),
      buildMs,
      launchMs,
      electronExitCode: runRes.status,
      parsed,
      stderr: runRes.stderr?.trim() || null
    };
  } finally {
    // Remove junction first before recursive delete so we never traverse rootDir/node_modules
    const nmLink = path.join(tmpDir, 'node_modules');
    if (fs.existsSync(nmLink)) {
      fs.unlinkSync(nmLink);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const result = await runElectronViteWindowProbe();
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}
