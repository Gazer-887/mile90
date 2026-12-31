// 编译 Windows 原生文件句柄守护程序 resources/handle-guard/handle-guard.cs -> build/handle-guard/jsll-handle-guard.exe。
//
// 约定（与 jsll-sandbox-exec.exe / jsll-vault-prompt.exe 同口径）：
// - 使用系统自带 .NET Framework 4.0 csc.exe（C# 5）与 System.Web.Extensions.dll，不引入额外工具链；
// - 产物落在 gitignored 的 build/handle-guard/，绝不进 resources/ 或 out/；
// - 通过 meta.json 记录源码与可执行文件的 SHA-256，内容一致且为合法 x64 PE 时直接复用；
// - 多个测试 worker 首次并发触发编译时，写唯一临时文件再原子改名，落败方在确认已有新鲜产物后安全复用。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const sourcePath = path.join(rootDir, 'resources', 'handle-guard', 'handle-guard.cs');
const defaultOutputDir = path.join(rootDir, 'build', 'handle-guard');

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function readPeMachineIsAmd64(exePath) {
  const buf = fs.readFileSync(exePath);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return false;
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 6 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) return false;
  return buf.readUInt16LE(peOffset + 4) === 0x8664;
}

function isFresh(outputPath, metaPath, expectedSourceSha) {
  try {
    const outputStat = fs.statSync(outputPath);
    if (!outputStat.isFile() || outputStat.size <= 0) return false;
    if (!readPeMachineIsAmd64(outputPath)) return false;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (meta?.sourceSha256 !== expectedSourceSha) return false;
    return sha256File(outputPath) === meta?.exeSha256;
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  const shared = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(shared), 0, 0, ms);
}

function writeMetaAtomic(tempMetaPath, metaPath, sourceSha256, exeSha256) {
  fs.writeFileSync(
    tempMetaPath,
    `${JSON.stringify({ sourceSha256, exeSha256 }, null, 2)}\n`,
    'utf8',
  );
  fs.renameSync(tempMetaPath, metaPath);
}

// 多进程并发发布同一 outputPath 时，exe 改名与 meta 替换可能交错（A 的 exe 后盖了 B 的 exe 等）；
// 这里用双读哈希确认当前盘上 exe 未在写入途中被替换，再原子落 meta，并在有限轮次内收敛到一致状态。
function publishMetaConverged(outputPath, metaPath, tempMetaPath, sourceSha256, exeSha256) {
  let candidateSha = exeSha256;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      writeMetaAtomic(tempMetaPath, metaPath, sourceSha256, candidateSha);
    } catch {
      try {
        fs.rmSync(tempMetaPath, { force: true });
      } catch {
        // 忽略临时文件清理抖动
      }
    }
    if (isFresh(outputPath, metaPath, sourceSha256)) return;
    sleepSync(50);
    try {
      candidateSha = sha256File(outputPath);
    } catch {
      break;
    }
  }
  try {
    fs.rmSync(tempMetaPath, { force: true });
  } catch {
    // 忽略临时文件清理抖动
  }
  if (!isFresh(outputPath, metaPath, sourceSha256)) {
    throw new Error('[handle-guard] Failed to converge meta.json with published executable.');
  }
}

/**
 * 确保原生文件句柄守护程序已就绪。
 * @param {{ force?: boolean, quiet?: boolean, outputDir?: string }} [options]
 * @returns {string | null} 产物绝对路径；非 Windows 平台返回 null。
 */
export function ensureHandleGuardBuilt(options = {}) {
  const { force = false, quiet = false, outputDir: customOutputDir } = options;
  const outputDir = customOutputDir ? path.resolve(customOutputDir) : defaultOutputDir;
  const outputPath = path.join(outputDir, 'jsll-handle-guard.exe');
  const metaPath = path.join(outputDir, 'jsll-handle-guard.meta.json');
  if (process.platform !== 'win32') {
    if (!quiet) console.log('[handle-guard] Skipped (non-Windows host).');
    return null;
  }
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`[handle-guard] Missing source: ${path.relative(rootDir, sourcePath)}`);
  }
  const sourceSha256 = sha256File(sourcePath);
  if (!force && isFresh(outputPath, metaPath, sourceSha256)) return outputPath;

  const cscPath = path.join(
    process.env.WINDIR || 'C:\\Windows',
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  if (!fs.existsSync(cscPath)) {
    throw new Error(`[handle-guard] Missing .NET Framework 4.0 C# compiler: ${cscPath}`);
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const uniq = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}`;
  const tempExePath = path.join(outputDir, `jsll-handle-guard.${uniq}.tmp.exe`);
  const tempMetaPath = path.join(outputDir, `jsll-handle-guard.${uniq}.meta.tmp`);
  const compileRes = spawnSync(
    cscPath,
    [
      '/nologo',
      '/target:exe',
      '/platform:x64',
      '/codepage:65001',
      '/optimize+',
      '/r:System.Web.Extensions.dll',
      `/out:${tempExePath}`,
      sourcePath,
    ],
    { cwd: rootDir, stdio: quiet ? 'ignore' : 'inherit' },
  );
  if (compileRes.error) {
    fs.rmSync(tempExePath, { force: true });
    throw compileRes.error;
  }
  if (compileRes.status !== 0) {
    fs.rmSync(tempExePath, { force: true });
    throw new Error(`[handle-guard] Compilation failed with exit code ${compileRes.status ?? 'unknown'}.`);
  }
  if (!fs.existsSync(tempExePath) || fs.statSync(tempExePath).size === 0) {
    fs.rmSync(tempExePath, { force: true });
    throw new Error('[handle-guard] Compiler reported success but produced no executable.');
  }
  if (!readPeMachineIsAmd64(tempExePath)) {
    fs.rmSync(tempExePath, { force: true });
    throw new Error('[handle-guard] Compiled artifact is not an x64 PE executable.');
  }

  const exeSha256 = sha256File(tempExePath);
  let published = false;
  try {
    fs.renameSync(tempExePath, outputPath);
    published = true;
  } catch {
    fs.rmSync(tempExePath, { force: true });
    // 另一并发 worker 可能刚改名完 exe、尚未写完 meta.json：在有限窗口内等待其收敛后再复用。
    for (let wait = 0; wait < 30 && !isFresh(outputPath, metaPath, sourceSha256); wait += 1) {
      sleepSync(100);
    }
    if (!isFresh(outputPath, metaPath, sourceSha256)) {
      throw new Error('[handle-guard] Failed to publish compiled executable and no fresh artifact is available.');
    }
  }

  if (published) {
    publishMetaConverged(outputPath, metaPath, tempMetaPath, sourceSha256, exeSha256);
  }

  if (!quiet) console.log(`[handle-guard] Compiled ${path.relative(rootDir, outputPath)}.`);
  return outputPath;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    const outDirIdx = process.argv.indexOf('--output-dir');
    const outputDir = outDirIdx >= 0 ? process.argv[outDirIdx + 1] : undefined;
    if (outDirIdx >= 0 && (!outputDir || outputDir.startsWith('--'))) {
      throw new Error('[handle-guard] --output-dir requires a directory path.');
    }
    const result = ensureHandleGuardBuilt({
      force: process.argv.includes('--force'),
      quiet: process.argv.includes('--quiet'),
      outputDir,
    });
    if (result === null) console.log('[handle-guard] Nothing to do on this platform.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
