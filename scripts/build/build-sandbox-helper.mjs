// 编译 Windows 原生沙箱启动器 resources/sandbox/sandbox-exec.cs -> build/sandbox/jsll-sandbox-exec.exe。
//
// 约定（与 m90 原生启动器同口径）：
// - 用系统自带 .NET Framework 4.0 csc.exe（C# 5），不引入额外工具链；
// - 产物落在 gitignored 的 build/sandbox/，绝不进 resources/ 或 out/（避免膨胀安装包 / 脏树检查）；
// - 源文件未变且产物非空时直接复用；编译失败先删临时产物，绝不留下过期 exe 冒充本次成功；
// - 多个测试 worker 可能同时首次触发编译：写唯一临时文件再原子改名，落败方复用已生成产物。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const sourcePath = path.join(rootDir, 'resources', 'sandbox', 'sandbox-exec.cs');
const outputDir = path.join(rootDir, 'build', 'sandbox');
const outputPath = path.join(outputDir, 'jsll-sandbox-exec.exe');

function readPeMachineIsAmd64(exePath) {
  const buf = fs.readFileSync(exePath);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return false;
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 6 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) return false;
  return buf.readUInt16LE(peOffset + 4) === 0x8664;
}

function isFresh() {
  try {
    const source = fs.statSync(sourcePath);
    const output = fs.statSync(outputPath);
    return output.isFile() && output.size > 0 && output.mtimeMs >= source.mtimeMs;
  } catch {
    return false;
  }
}

/**
 * 确保沙箱启动器可用。
 * @param {{ force?: boolean, quiet?: boolean }} [options]
 * @returns {string | null} 产物绝对路径；非 Windows 平台返回 null。
 */
export function ensureSandboxHelperBuilt(options = {}) {
  const { force = false, quiet = false } = options;
  if (process.platform !== 'win32') {
    if (!quiet) console.log('[sandbox-helper] Skipped (non-Windows host).');
    return null;
  }
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`[sandbox-helper] Missing source: ${path.relative(rootDir, sourcePath)}`);
  }
  if (!force && isFresh()) return outputPath;

  const cscPath = path.join(
    process.env.WINDIR || 'C:\\Windows',
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  if (!fs.existsSync(cscPath)) {
    throw new Error(`[sandbox-helper] Missing .NET Framework 4.0 C# compiler: ${cscPath}`);
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const tempPath = path.join(outputDir, `jsll-sandbox-exec.${process.pid}.${Date.now()}.tmp.exe`);
  const compileRes = spawnSync(
    cscPath,
    ['/nologo', '/target:exe', '/platform:x64', '/codepage:65001', '/optimize+', `/out:${tempPath}`, sourcePath],
    { cwd: rootDir, stdio: quiet ? 'ignore' : 'inherit' },
  );
  if (compileRes.error) throw compileRes.error;
  if (compileRes.status !== 0) {
    fs.rmSync(tempPath, { force: true });
    throw new Error(`[sandbox-helper] Compilation failed with exit code ${compileRes.status ?? 'unknown'}.`);
  }
  if (!fs.existsSync(tempPath) || fs.statSync(tempPath).size === 0) {
    fs.rmSync(tempPath, { force: true });
    throw new Error('[sandbox-helper] Compiler reported success but produced no executable.');
  }
  if (!readPeMachineIsAmd64(tempPath)) {
    fs.rmSync(tempPath, { force: true });
    throw new Error('[sandbox-helper] Compiled artifact is not an x64 PE executable.');
  }

  try {
    fs.renameSync(tempPath, outputPath);
  } catch {
    // 另一 worker 已经产出可用 exe（正在运行的 exe 可能被系统占用无法改名）时复用它。
    if (!isFresh()) {
      fs.rmSync(tempPath, { force: true });
      throw new Error('[sandbox-helper] Failed to publish compiled helper and no fresh artifact is available.');
    }
    fs.rmSync(tempPath, { force: true });
  }
  if (!quiet) console.log(`[sandbox-helper] Compiled ${path.relative(rootDir, outputPath)}.`);
  return outputPath;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    const result = ensureSandboxHelperBuilt({ force: process.argv.includes('--force'), quiet: process.argv.includes('--quiet') });
    if (result === null) console.log('[sandbox-helper] Nothing to do on this platform.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}