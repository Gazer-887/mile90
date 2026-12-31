// 正式数据目录零触碰核验：只读，递归流式计算数据目录下全量普通文件（含存储库、备份、插件、钩子、语音模型与宿主状态）的 SHA-256。
// 用法：
//   node scripts/verify-formal-data.mjs [--label <标签>] [--baseline <输出快照.json>]
//   node scripts/verify-formal-data.mjs --compare <基线快照.json>
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_DATA_DIR =
  process.env.M90_DATA_DIR ?? path.join(os.homedir(), 'AppData', 'Roaming', 'jiushililu');
const STREAM_CHUNK_BYTES = 1024 * 1024;

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return null;
}

function sha256FileStreaming(filePath) {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const fd = fs.openSync(filePath, 'r');
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, STREAM_CHUNK_BYTES, null)) > 0) {
      hash.update(bytesRead === STREAM_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function normalizeComparablePath(dirPath) {
  const resolved = path.resolve(dirPath).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function snapshotFormalData(dataDir) {
  const resolvedDir = path.resolve(dataDir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new Error(`Formal data directory does not exist or is not a directory: ${resolvedDir}`);
  }
  const rows = [];

  const walk = (dir, relParts) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      // 只沿真实目录/普通文件向下扫描，不跟随符号链接避免跨目录或死循环
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, [...relParts, entry.name]);
      } else if (entry.isFile()) {
        const stat = fs.statSync(fullPath);
        rows.push({
          name: [...relParts, entry.name].join('/'),
          size: stat.size,
          sha256: sha256FileStreaming(fullPath),
        });
      }
    }
  };

  walk(resolvedDir, []);
  if (rows.length === 0) {
    throw new Error(`Formal data directory contains 0 regular files: ${resolvedDir}`);
  }
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return rows;
}

function parseAndValidateBaseline(compareFile, currentDataDir) {
  const baseline = JSON.parse(fs.readFileSync(compareFile, 'utf8'));
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    throw new Error(`Invalid baseline JSON structure: ${compareFile}`);
  }
  if (typeof baseline.dataDir !== 'string' || baseline.dataDir.trim().length === 0) {
    throw new Error(`Baseline missing dataDir: ${compareFile}`);
  }
  if (normalizeComparablePath(baseline.dataDir) !== normalizeComparablePath(currentDataDir)) {
    throw new Error(
      `Baseline dataDir mismatch: baseline=${baseline.dataDir} current=${path.resolve(currentDataDir)}`,
    );
  }
  if (!Array.isArray(baseline.rows) || baseline.rows.length === 0) {
    throw new Error(`Baseline contains no file rows: ${compareFile}`);
  }
  if (
    typeof baseline.count !== 'number' ||
    !Number.isInteger(baseline.count) ||
    baseline.count !== baseline.rows.length
  ) {
    throw new Error(
      `Baseline count mismatch: count=${baseline.count} rows=${baseline.rows.length}`,
    );
  }
  const seenNames = new Set();
  for (const row of baseline.rows) {
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      typeof row.name !== 'string' ||
      row.name.trim().length === 0 ||
      typeof row.size !== 'number' ||
      !Number.isFinite(row.size) ||
      row.size < 0 ||
      typeof row.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(row.sha256)
    ) {
      throw new Error(`Baseline contains malformed row entry in ${compareFile}`);
    }
    if (seenNames.has(row.name)) {
      throw new Error(`Baseline contains duplicate file entry: ${row.name}`);
    }
    seenNames.add(row.name);
  }
  return baseline.rows;
}

const dataDir = getArgValue('--data-dir') ?? DEFAULT_DATA_DIR;
const label = getArgValue('--label') ?? 'snapshot';
const baselineOut = getArgValue('--baseline');
const compareFile = getArgValue('--compare');

try {
  const resolvedDataDir = path.resolve(dataDir);
  const rows = snapshotFormalData(resolvedDataDir);
  const snapshot = {
    label,
    dataDir: resolvedDataDir,
    at: new Date().toISOString(),
    count: rows.length,
    rows,
  };

  if (baselineOut) {
    fs.mkdirSync(path.dirname(path.resolve(baselineOut)), { recursive: true });
    fs.writeFileSync(baselineOut, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    console.log(`BASELINE_SAVED file=${baselineOut} count=${rows.length}`);
  } else if (compareFile) {
    const beforeRows = parseAndValidateBaseline(compareFile, resolvedDataDir);
    const diffs = [];
    const afterMap = new Map(rows.map((r) => [r.name, r]));
    const beforeSet = new Set();
    for (const b of beforeRows) {
      beforeSet.add(b.name);
      const match = afterMap.get(b.name);
      if (!match) diffs.push(`missing:${b.name}`);
      else if (match.size !== b.size || match.sha256 !== b.sha256) diffs.push(`changed:${b.name}`);
    }
    for (const r of rows) {
      if (!beforeSet.has(r.name)) diffs.push(`added:${r.name}`);
    }
    console.log(
      JSON.stringify({ ok: diffs.length === 0, beforeCount: beforeRows.length, afterCount: rows.length, diffs }),
    );
    process.exitCode = diffs.length === 0 ? 0 : 1;
  } else {
    console.log(JSON.stringify(snapshot));
  }
} catch (err) {
  console.error(
    JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
  );
  process.exitCode = 1;
}
