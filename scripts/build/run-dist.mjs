import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureSandboxHelperBuilt } from './build-sandbox-helper.mjs';
import { checkRelease } from '../quality/release-gate.mjs';
import { assertBuiltDesktop } from '../quality/engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const args = process.argv.slice(2);
const directoryOnly = args[0] === '--dir';
const fixtureManifest = args[0] === '--update-manifest-fixture';
if (args.length > 1 || (args.length === 1 && !directoryOnly && !fixtureManifest)) {
  console.error('[dist] 仅支持无参数、单独 --dir 或单独 --update-manifest-fixture');
  process.exit(2);
}
const locked = directoryOnly ? null : checkRelease(rootDir, { digest: process.env.M90_RELEASE_REVIEW_SHA256 });
function recheck() {
  if (!locked) return;
  checkRelease(rootDir, locked);
  assertBuiltDesktop(rootDir, locked);
}

// electron-builder 收集 extraResources 前必须存在真实沙箱启动器、句柄守护程序与凭证录入窗口。
// 仅当仓库带有对应原生源码时，才动态加载并校验该原生产物（裁剪/最小测试仓没有这些源码）。
const handleGuardSource = path.join(rootDir, 'resources', 'handle-guard', 'handle-guard.cs');
const handleGuardBuilder = path.join(__dirname, 'build-handle-guard.mjs');
let handleGuardRequired = false;
const vaultPromptSource = path.join(rootDir, 'resources', 'vault-prompt', 'vault-prompt.cs');
const vaultPromptBuilder = path.join(__dirname, 'build-vault-prompt.mjs');
let vaultPromptRequired = false;
ensureSandboxHelperBuilt();
if (fs.existsSync(handleGuardSource)) {
  if (!fs.existsSync(handleGuardBuilder)) {
    console.error(`[dist] Missing handle guard builder: ${handleGuardBuilder}`);
    process.exit(1);
  }
  const { ensureHandleGuardBuilt } = await import(pathToFileURL(handleGuardBuilder).href);
  ensureHandleGuardBuilt();
  handleGuardRequired = true;
}
if (fs.existsSync(vaultPromptSource)) {
  if (!fs.existsSync(vaultPromptBuilder)) {
    console.error(`[dist] Missing vault prompt builder: ${vaultPromptBuilder}`);
    process.exit(1);
  }
  const { ensureVaultPromptBuilt } = await import(pathToFileURL(vaultPromptBuilder).href);
  ensureVaultPromptBuilt();
  vaultPromptRequired = true;
}

const buildRes = spawnSync(
  process.execPath,
  [path.join(rootDir, 'scripts', 'build', 'run-electron-vite.mjs'), 'build'],
  { cwd: rootDir, stdio: 'inherit' }
);
if (buildRes.status !== 0) {
  process.exit(buildRes.status ?? 1);
}

// build 已生成 CLI，收集前仍须独立核对原生启动器。
const requiredDistArtifacts = [path.join(rootDir, 'out', 'cli', 'bin.js')];
if (process.platform === 'win32') {
  requiredDistArtifacts.push(
    path.join(rootDir, 'build', 'cli', 'm90.exe'),
    path.join(rootDir, 'build', 'cli', 'mile90.exe'),
  );
  if (handleGuardRequired) {
    requiredDistArtifacts.push(path.join(rootDir, 'build', 'handle-guard', 'jsll-handle-guard.exe'));
  }
  if (vaultPromptRequired) {
    requiredDistArtifacts.push(path.join(rootDir, 'build', 'vault-prompt', 'jsll-vault-prompt.exe'));
  }
}
for (const artifact of requiredDistArtifacts) {
  if (!fs.existsSync(artifact) || fs.statSync(artifact).size === 0) {
    console.error(`[dist] Required artifact missing or empty: ${artifact}`);
    process.exit(1);
  }
}

const builderBin = path.join(rootDir, 'node_modules', 'electron-builder', 'cli.js');
if (!fs.existsSync(builderBin)) {
  console.error(`[dist] Missing electron-builder CLI at ${builderBin}`);
  process.exit(1);
}

const builderArgs = directoryOnly ? ['--dir'] : [];
const pkg = locked ? JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) : null;
const setupPath = pkg && path.join(rootDir, 'release', `Jiushililu-Setup-${pkg.version}-x64.exe`);
const portablePath = pkg && path.join(rootDir, 'release', `Jiushililu-Portable-${pkg.version}-x64.exe`);
const artifacts = setupPath ? [
  setupPath,
  setupPath + '.blockmap',
  portablePath,
] : [];
const stat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const previous = artifacts.map(stat);
recheck();
const distRes = spawnSync(
  process.execPath,
  [builderBin, '--win', '--config', 'electron-builder.yml', '--publish', 'never', ...builderArgs],
  { cwd: rootDir, stdio: 'inherit' }
);
if (distRes.status !== 0) {
  process.exit(distRes.status ?? 1);
}

recheck();
const hashes = {};
if (setupPath) {
  for (const [index, file] of artifacts.entries()) {
    const before = previous[index];
    const after = stat(file);
    const unchanged = before && after && before.ino === after.ino && before.size === after.size &&
      before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
    if (!after?.isFile() || after.size === 0n || unchanged) {
      console.error('[dist] Expected an artifact from this build: ' + file);
      process.exit(1);
    }
    hashes[path.basename(file)] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
}

// Stage 2 制品发布门禁在确认本轮新鲜产物后对 --dir 解包与完整双包装构建均强制执行；
// 模块惰性加载以保持纯 Stage 1 校验与参数/新鲜度拒绝互不耦合。
const {
  buildArtifactLicenseReceipt,
  verifyPortableAgainstUnpacked,
  verifySetupAgainstUnpacked,
  verifyUnpackedArtifact,
  writeArtifactLicenseReceipt,
} = await import('./verify-release-artifact.mjs');
const { DEFAULT_RUNTIME_POLICY_PATH } = await import('./audit-artifact-licenses.mjs');
const unpackedDir = path.join(rootDir, 'release', 'win-unpacked');

let unpackedAuditResult;
try {
  unpackedAuditResult = verifyUnpackedArtifact({
    rootDir,
    unpackedDir,
    policyPath: DEFAULT_RUNTIME_POLICY_PATH,
  });
  console.log('DIST_UNPACKED_AUDIT_OK=true');
  console.log('DIST_APP_ASAR_SHA256=' + unpackedAuditResult.appAsarSha256);
  console.log('DIST_FFMPEG_SHA256=' + unpackedAuditResult.ffmpegDllSha256);
  if (unpackedAuditResult.fileCount !== undefined) {
    console.log('DIST_FILE_COUNT=' + unpackedAuditResult.fileCount);
    console.log('DIST_FILE_MANIFEST_SHA256=' + unpackedAuditResult.fileManifestSha256);
  }
} catch (error) {
  console.error('[dist] 桌面制品许可完整性核验失败：' + (error instanceof Error ? error.message : String(error)));
  process.exit(1);
}

let primaryReceiptPath = null;
if (setupPath) {
  let setupAuditResult;
  let portableAuditResult;
  try {
    setupAuditResult = verifySetupAgainstUnpacked({
      rootDir,
      unpackedDir,
      setupPath,
      policyPath: DEFAULT_RUNTIME_POLICY_PATH,
      unpackedResult: unpackedAuditResult,
    });
    portableAuditResult = verifyPortableAgainstUnpacked({
      rootDir,
      unpackedDir,
      portablePath,
      policyPath: DEFAULT_RUNTIME_POLICY_PATH,
      unpackedResult: unpackedAuditResult,
    });
    const receipt = buildArtifactLicenseReceipt({
      head: locked.head,
      tree: locked.tree,
      reviewSha256: locked.digest,
      unpackedResult: unpackedAuditResult,
      setupResult: setupAuditResult,
      portableResult: portableAuditResult,
      expectedDesktopHashes: locked.desktop,
    });
    primaryReceiptPath = path.join(rootDir, 'evidence', 'quality', locked.head, 'artifact-license.json');
    const written = writeArtifactLicenseReceipt(primaryReceiptPath, receipt);
    writeArtifactLicenseReceipt(path.join(rootDir, 'release', 'artifact-license.receipt.json'), receipt);
    console.log('DIST_ARTIFACT_RECEIPT_SHA256=' + written.sha256);
  } catch (error) {
    console.error('[dist] Setup/Portable 双包装载荷许可完整性核验失败：' + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }

  console.log('DIST_ARTIFACTS=' + JSON.stringify(hashes));
  console.log('DIST_SETUP_SHA256=' + hashes[path.basename(setupPath)]);
  console.log('DIST_PORTABLE_SHA256=' + hashes[path.basename(portablePath)]);
}
if (fixtureManifest) {
  const manifestRes = spawnSync(
    process.execPath,
    [
      path.join(rootDir, 'scripts', 'build', 'gen-update-manifest.mjs'),
      '--fixture',
      '--artifact', setupPath,
      '--verify-receipt', primaryReceiptPath,
      '--version', pkg.version,
      '--platform', 'win32',
      '--arch', 'x64',
      '--artifact-kind', 'setup',
      '--output', path.join(rootDir, 'release', 'update-manifest.fixture.json'),
      '--public-key-out', path.join(rootDir, 'release', 'update-manifest.fixture.pub.pem'),
    ],
    { cwd: rootDir, stdio: 'inherit' }
  );
  if (manifestRes.status !== 0) {
    process.exit(manifestRes.status ?? 1);
  }
}

process.exit(0);
