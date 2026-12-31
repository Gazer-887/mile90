import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const sourcePath = path.join(rootDir, 'resources', 'vault-prompt', 'vault-prompt.cs');
const outputDir = path.join(rootDir, 'build', 'vault-prompt');
const outputPath = path.join(outputDir, 'jsll-vault-prompt.exe');

function readPeMachineIsAmd64(exePath) {
  const buf = fs.readFileSync(exePath);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return false;
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 6 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) return false;
  return buf.readUInt16LE(peOffset + 4) === 0x8664;
}

/** 读取 PE 可选头的 Subsystem；GUI 子系统（2）不会创建控制台窗口。 */
function readPeSubsystem(exePath) {
  const buf = fs.readFileSync(exePath);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return 0;
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 24 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) return 0;
  const subsystemOffset = peOffset + 24 + 68;
  if (subsystemOffset + 2 > buf.length) return 0;
  return buf.readUInt16LE(subsystemOffset);
}

function isFresh() {
  try {
    const source = fs.statSync(sourcePath);
    const output = fs.statSync(outputPath);
    return output.isFile() && output.size > 0 && output.mtimeMs >= source.mtimeMs &&
      readPeMachineIsAmd64(outputPath) && readPeSubsystem(outputPath) === 2;
  } catch {
    return false;
  }
}

/**
 * 确保凭证录入窗口可用。
 * @param {{ force?: boolean, quiet?: boolean }} [options]
 * @returns {string | null} 产物绝对路径；非 Windows 平台返回 null。
 */
export function ensureVaultPromptBuilt(options = {}) {
  const { force = false, quiet = false } = options;
  if (process.platform !== 'win32') {
    if (!quiet) console.log('[vault-prompt] Skipped (non-Windows host).');
    return null;
  }
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`[vault-prompt] Missing source: ${path.relative(rootDir, sourcePath)}`);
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
    throw new Error(`[vault-prompt] Missing .NET Framework 4.0 C# compiler: ${cscPath}`);
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const tempPath = path.join(outputDir, `jsll-vault-prompt.${process.pid}.${Date.now()}.tmp.exe`);
  const compileRes = spawnSync(
    cscPath,
    ['/nologo', '/target:winexe', '/platform:x64', '/codepage:65001', '/optimize+', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll', `/out:${tempPath}`, sourcePath],
    { cwd: rootDir, stdio: quiet ? 'ignore' : 'inherit' },
  );
  if (compileRes.error) throw compileRes.error;
  if (compileRes.status !== 0) {
    fs.rmSync(tempPath, { force: true });
    throw new Error(`[vault-prompt] Compilation failed with exit code ${compileRes.status ?? 'unknown'}.`);
  }
  if (!fs.existsSync(tempPath) || fs.statSync(tempPath).size === 0) {
    fs.rmSync(tempPath, { force: true });
    throw new Error('[vault-prompt] Compiler reported success but produced no executable.');
  }
  if (!readPeMachineIsAmd64(tempPath)) {
    fs.rmSync(tempPath, { force: true });
    throw new Error('[vault-prompt] Compiled artifact is not an x64 PE executable.');
  }
  if (readPeSubsystem(tempPath) !== 2) {
    fs.rmSync(tempPath, { force: true });
    throw new Error('[vault-prompt] Compiled artifact is not a Windows GUI subsystem executable.');
  }

  try {
    fs.renameSync(tempPath, outputPath);
  } catch {
    // 另一 worker 已经产出可用 exe（正在运行的 exe 可能被系统占用无法改名）时复用它。
    if (force || !isFresh()) {
      fs.rmSync(tempPath, { force: true });
      throw new Error('[vault-prompt] Failed to publish compiled helper and no fresh artifact is available.');
    }
    fs.rmSync(tempPath, { force: true });
  }
  if (!quiet) console.log(`[vault-prompt] Compiled ${path.relative(rootDir, outputPath)}.`);
  return outputPath;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    const result = ensureVaultPromptBuilt({ force: process.argv.includes('--force'), quiet: process.argv.includes('--quiet') });
    if (result === null) console.log('[vault-prompt] Nothing to do on this platform.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
