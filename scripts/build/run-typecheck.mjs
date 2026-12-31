import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

function walkFiles(dir, exts, result = []) {
  if (!fs.existsSync(dir)) return result;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'out', 'dist', 'release', 'evidence', '_scratch', '.git'].includes(entry.name)) {
        continue;
      }
      walkFiles(full, exts, result);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      result.push(full);
    }
  }
  return result;
}

function runTsc(tsconfigName) {
  const tscBin = path.join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!fs.existsSync(tscBin)) {
    console.error(`[typecheck] Missing TypeScript compiler at ${tscBin}`);
    process.exit(1);
  }
  const res = spawnSync(process.execPath, [tscBin, '--noEmit', '-p', tsconfigName], {
    cwd: rootDir,
    stdio: 'inherit'
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

const nodeInputs = [
  ...walkFiles(path.join(rootDir, 'scripts'), ['.ts', '.mts']),
  ...walkFiles(path.join(rootDir, 'src', 'shared'), ['.ts']),
  ...walkFiles(path.join(rootDir, 'src', 'core'), ['.ts']),
  ...walkFiles(path.join(rootDir, 'src', 'host'), ['.ts']),
  ...walkFiles(path.join(rootDir, 'src', 'cli'), ['.ts']),
  ...walkFiles(path.join(rootDir, 'src', 'main'), ['.ts']),
  ...walkFiles(path.join(rootDir, 'src', 'preload'), ['.ts']),
  ...walkFiles(path.join(rootDir, 'tests'), ['.ts'])
];

if (nodeInputs.length === 0) {
  console.error('[typecheck] No TypeScript input files found for tsconfig.node.json; refusing empty pass.');
  process.exit(1);
}

console.log(`[typecheck] Checking tsconfig.node.json (${nodeInputs.length} source files + config files)...`);
runTsc('tsconfig.node.json');

const rendererInputs = walkFiles(path.join(rootDir, 'src', 'renderer'), ['.ts', '.tsx']);
if (rendererInputs.length > 0) {
  console.log(`[typecheck] Checking tsconfig.web.json (${rendererInputs.length} renderer files)...`);
  runTsc('tsconfig.web.json');
} else {
  console.log('[typecheck] Note: src/renderer has no .ts/.tsx source files yet; skipping tsconfig.web.json until UI source is delivered.');
}

console.log('[typecheck] Passed.');
