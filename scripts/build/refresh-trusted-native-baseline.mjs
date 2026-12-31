#!/usr/bin/env node
/**
 * 受审查的第三方原生二进制可信来源基线生成器与对账器（R4-P1-01）。
 *
 * 严格区分“可信基线更新”与“普通制品审计”：
 * - 普通构建与制品审计（audit-artifact-licenses.mjs / verify-release-artifact.mjs / run-dist.mjs）
 *   只做只读比对，绝不调用本脚本，也绝不读取待审目录（release/win-unpacked）写入基线；
 * - 本脚本仅从经独立校验的上游来源采集哈希：
 *   1) Electron 官方发行归档（electron-v<ver>-<platform>-<arch>.zip），先与 node_modules/electron/checksums.json
 *      核对整包 SHA-256，再直接从归档提取 DLL 计算 SHA-256；
 *   2) package-lock.json 锁定 SRI 完整性的 npm 原生包（@vscode/ripgrep-win32-x64、node-pty）；
 *   3) plugins/voice-input/native-deps-manifest.json（已与 plugins/voice-input/package-lock.json 绑定）；
 *   4) electron-builder NSIS 工具集（nsis-3.0.4.1.7z，对照 app-builder-lib 固定 SHA-256 或已核验缓存校验）。
 *
 * 用法：
 *   node scripts/build/refresh-trusted-native-baseline.mjs --check [--electron-zip <zip>] [--nsis-archive <nsis-3.0.4.1.7z>]
 *   node scripts/build/refresh-trusted-native-baseline.mjs --write --electron-zip <zip> [--nsis-archive <nsis-3.0.4.1.7z>]
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..', '..');
export const DEFAULT_TRUSTED_BINARIES_PATH = path.join(SCRIPT_DIR, 'trusted-native-binaries.json');

const ELECTRON_RUNTIME_DLLS = [
  { rel: 'ffmpeg.dll', component: 'Chromium FFmpeg (dynamically linked)', license: 'LGPL-2.1-or-later', runtimeLgpl: true },
  { rel: 'd3dcompiler_47.dll', component: 'Chromium / ANGLE Direct3D Shader Compiler', license: 'BSD-3-Clause / Microsoft Redistributable', runtimeLgpl: false },
  { rel: 'dxcompiler.dll', component: 'Chromium / DirectX Shader Compiler (DXC)', license: 'Apache-2.0 WITH LLVM-exception / NCSA', runtimeLgpl: false },
  { rel: 'dxil.dll', component: 'Chromium / DirectX Intermediate Language Validator', license: 'Apache-2.0 WITH LLVM-exception / NCSA', runtimeLgpl: false },
  { rel: 'vk_swiftshader.dll', component: 'Chromium / SwiftShader Vulkan Software Renderer', license: 'Apache-2.0', runtimeLgpl: false },
  { rel: 'vulkan-1.dll', component: 'Chromium / Khronos Vulkan Loader', license: 'Apache-2.0', runtimeLgpl: false },
];

const NSIS_ARCHIVE_PIN = {
  version: 'nsis-3.0.4.1',
  archiveFile: 'nsis-3.0.4.1.7z',
  archiveSha256: '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa',
  sourceUrl: 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z',
  elevateSize: 107520,
  elevateSha256: '9b1fbf0c11c520ae714af8aa9af12cfd48503eedecd7398d8992ee94d1b4dc37',
};

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function resolveSevenZip(rootDir) {
  const candidates = [
    path.join(rootDir, 'node_modules', 'electron-winstaller', 'vendor', '7z-x64.exe'),
    path.join(rootDir, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  throw new Error(`未找到 7z 工具（已检查：${candidates.join(', ')}）`);
}

function walkBinaryFiles(dir, prefix = '', out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue;
    const full = path.join(dir, ent.name);
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) walkBinaryFiles(full, rel, out);
    else if (/\.(?:exe|dll|node|wasm)$/i.test(ent.name)) {
      const buf = fs.readFileSync(full);
      out.push({
        rel,
        size: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
      });
    }
  }
  return out;
}

function resolveTarBinary() {
  if (process.platform === 'win32') {
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(sysTar)) return sysTar;
  }
  return 'tar';
}

function resolveNpmCacheDirs() {
  const dirs = [];
  if (process.env.npm_config_cache) dirs.push(process.env.npm_config_cache);
  if (process.env.NPM_CONFIG_CACHE) dirs.push(process.env.NPM_CONFIG_CACHE);
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'npm-cache'));
  dirs.push(path.join(os.homedir(), 'AppData', 'Local', 'npm-cache'));
  dirs.push(path.join(os.homedir(), '.npm'));
  return [...new Set(dirs.map((d) => path.resolve(d)))];
}

/**
 * 只从 npm 内容寻址缓存中按 package-lock.json 的 SRI integrity 定位 tarball，
 * 先对整包字节做 SRI 校验，再解压到独立临时目录返回解包路径（绝不读取 node_modules 工作目录充当上游真源）。
 */
export function extractVerifiedNpmTarball({ pkgName, version, integrity, tarballPath = null, workRoot }) {
  const m = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/=]+)$/.exec(String(integrity || ''));
  if (!m) throw new Error(`${pkgName} 的 lockfile integrity 非合法 SRI：${String(integrity)}`);
  const [, alg, b64] = m;
  const hex = Buffer.from(b64, 'base64').toString('hex');
  let resolvedTarball = tarballPath ? path.resolve(tarballPath) : null;
  if (!resolvedTarball) {
    const suffix = path.join(alg, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
    const candidates = resolveNpmCacheDirs().map((c) => path.join(c, '_cacache', 'content-v2', suffix));
    resolvedTarball = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
  }
  if (!resolvedTarball || !fs.existsSync(resolvedTarball) || !fs.statSync(resolvedTarball).isFile()) {
    throw new Error(
      `npm 缓存中未找到 ${pkgName}@${version} 的 SRI 对应 tarball（拒绝回退读取 node_modules 目录自证）。请先执行 npm cache add ${pkgName}@${version} 后重试。`,
    );
  }
  const tarballFilePath = resolvedTarball;
  const tarballBuf = fs.readFileSync(tarballFilePath);
  const actualIntegrity = `${alg}-${createHash(alg).update(tarballBuf).digest('base64')}`;
  if (actualIntegrity !== integrity) {
    throw new Error(`${pkgName} tarball SRI 校验失败：期望 ${integrity}，实际 ${actualIntegrity}`);
  }
  const destDir = path.join(workRoot, `npm-${pkgName.replace(/[^A-Za-z0-9_.-]/g, '_')}`);
  fs.mkdirSync(destDir, { recursive: true });
  const res = spawnSync(resolveTarBinary(), ['-xzf', tarballFilePath, '-C', destDir], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
  if (res.error || res.status !== 0) {
    throw new Error(`解包 ${pkgName} 官方 tarball 失败（tar 退出码 ${res.status}）：${res.error?.message || res.stderr}`);
  }
  const pkgDir = path.join(destDir, 'package');
  if (!fs.existsSync(pkgDir)) {
    throw new Error(`${pkgName} tarball 内缺少标准 package/ 目录`);
  }
  return { pkgDir, tarballPath: tarballFilePath, integrity: actualIntegrity };
}

function findCachedNsisArchive() {
  const cacheBase = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'electron-builder', 'Cache')
    : null;
  if (!cacheBase || !fs.existsSync(cacheBase)) return null;
  const direct = path.join(cacheBase, NSIS_ARCHIVE_PIN.version, NSIS_ARCHIVE_PIN.archiveFile);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  const downloadsDir = path.join(cacheBase, 'downloads');
  if (fs.existsSync(downloadsDir)) {
    for (const ent of fs.readdirSync(downloadsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const candidate = path.join(downloadsDir, ent.name, NSIS_ARCHIVE_PIN.archiveFile);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return null;
}

function findCachedElectronZip(archiveFile) {
  const cacheRoot = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'electron', 'Cache');
  if (!fs.existsSync(cacheRoot)) return null;
  for (const ent of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const candidate = path.join(cacheRoot, ent.name, archiveFile);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

export function buildBaseline({
  rootDir = ROOT_DIR,
  platform = 'win32',
  arch = 'x64',
  electronZipPath = null,
  nsisArchivePath = null,
  npmTarballsDir = null,
}) {
  const lockPath = path.join(rootDir, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const electronPkg = lock.packages?.['node_modules/electron'];
  const rgPkg = lock.packages?.[`node_modules/@vscode/ripgrep-${platform}-${arch}`];
  const ptyPkg = lock.packages?.['node_modules/node-pty'];
  if (!electronPkg?.version || !electronPkg?.integrity) {
    throw new Error('package-lock.json 缺少 node_modules/electron 版本或 SRI integrity');
  }
  if (!rgPkg?.version || !rgPkg?.integrity) {
    throw new Error(`package-lock.json 缺少 @vscode/ripgrep-${platform}-${arch} 版本或 SRI integrity`);
  }
  if (!ptyPkg?.version || !ptyPkg?.integrity) {
    throw new Error('package-lock.json 缺少 node-pty 版本或 SRI integrity');
  }

  const checksumsPath = path.join(rootDir, 'node_modules', 'electron', 'checksums.json');
  if (!fs.existsSync(checksumsPath)) {
    throw new Error(`缺少 ${checksumsPath}，无法核验 Electron 官方发行归档 SHA-256`);
  }
  const checksums = JSON.parse(fs.readFileSync(checksumsPath, 'utf8'));
  const archiveFile = `electron-v${electronPkg.version}-${platform}-${arch}.zip`;
  const expectedArchiveSha256 = checksums[archiveFile];
  if (typeof expectedArchiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedArchiveSha256)) {
    throw new Error(`checksums.json 未包含 ${archiveFile} 的合法 SHA-256`);
  }

  const resolvedZip = electronZipPath ? path.resolve(electronZipPath) : findCachedElectronZip(archiveFile);
  if (!resolvedZip || !fs.existsSync(resolvedZip)) {
    throw new Error(`缺少官方 Electron 发行归档 ${archiveFile}（请通过 --electron-zip 指定经官方渠道下载的归档）`);
  }
  const actualArchiveSha256 = sha256File(resolvedZip);
  if (actualArchiveSha256 !== expectedArchiveSha256) {
    throw new Error(
      `Electron 官方发行归档校验失败：${resolvedZip} 实际 SHA-256=${actualArchiveSha256}，checksums.json 期望=${expectedArchiveSha256}`,
    );
  }

  const sevenZip = resolveSevenZip(rootDir);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-r4-electron-zip-'));
  const binaries = {};
  let chromiumVersion = '152.0.7977.167';
  const policyPath = path.join(rootDir, 'scripts', 'build', 'runtime-license-policy.json');
  if (fs.existsSync(policyPath)) {
    const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
    if (typeof policy?.runtime?.chromiumVersion === 'string') {
      chromiumVersion = policy.runtime.chromiumVersion;
    }
  }

  try {
    const extractTargets = ELECTRON_RUNTIME_DLLS.map((d) => d.rel);
    const res = spawnSync(
      sevenZip,
      ['e', '-y', `-o${tmpDir}`, resolvedZip, ...extractTargets],
      { encoding: 'utf8', windowsHide: true, timeout: 120_000 },
    );
    if (res.error || res.status !== 0) {
      throw new Error(`从官方 Electron 归档提取 DLL 失败：${res.error?.message || res.stderr || res.stdout}`);
    }
    for (const item of ELECTRON_RUNTIME_DLLS) {
      const extracted = path.join(tmpDir, item.rel);
      if (!fs.existsSync(extracted)) {
        throw new Error(`官方 Electron 归档 ${archiveFile} 缺少预期文件：${item.rel}`);
      }
      const buf = fs.readFileSync(extracted);
      binaries[item.rel] = {
        size: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
        sourceKind: 'electron-official-release-zip',
        sourceArchive: archiveFile,
        sourceArchiveSha256: expectedArchiveSha256,
        packageName: 'electron',
        packageVersion: electronPkg.version,
        component: item.component,
        license: item.license,
        runtimeLgpl: item.runtimeLgpl,
        requiredInUnpacked: true,
      };
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  // 2. Lockfile-verified @vscode/ripgrep-win32-x64 & node-pty（仅从经 SRI 校验的 npm tarball 提取，绝不读 node_modules）
  const npmWorkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-r4-npm-sri-'));
  try {
    const rgName = `@vscode/ripgrep-${platform}-${arch}`;
    const rgTarball = npmTarballsDir ? path.join(npmTarballsDir, `${rgName.split('/')[1]}.tgz`) : null;
    const rgExtracted = extractVerifiedNpmTarball({
      pkgName: rgName,
      version: rgPkg.version,
      integrity: rgPkg.integrity,
      tarballPath: rgTarball,
      workRoot: npmWorkRoot,
    });
    const rgBins = walkBinaryFiles(rgExtracted.pkgDir);
    if (rgBins.length === 0) throw new Error(`${rgName} 官方 tarball 内未找到二进制文件`);
    for (const bin of rgBins) {
      const artifactRel = `resources/app.asar.unpacked/node_modules/${rgName}/${bin.rel}`;
      binaries[artifactRel] = {
        size: bin.size,
        sha256: bin.sha256,
        sourceKind: 'npm-lockfile-sri',
        packageName: rgName,
        packageVersion: rgPkg.version,
        packageIntegrity: rgPkg.integrity,
        component: '@vscode/ripgrep (BurntSushi/ripgrep)',
        license: 'MIT / Unlicense',
        runtimeLgpl: false,
        requiredInUnpacked: false,
      };
    }

    const ptyTarball = npmTarballsDir ? path.join(npmTarballsDir, 'node-pty.tgz') : null;
    const ptyExtracted = extractVerifiedNpmTarball({
      pkgName: 'node-pty',
      version: ptyPkg.version,
      integrity: ptyPkg.integrity,
      tarballPath: ptyTarball,
      workRoot: npmWorkRoot,
    });
    const ptyBins = walkBinaryFiles(ptyExtracted.pkgDir);
    if (ptyBins.length === 0) throw new Error('node-pty 官方 tarball 内未找到原生二进制');
    for (const bin of ptyBins) {
      const artifactRel = `resources/app.asar.unpacked/node_modules/node-pty/${bin.rel}`;
      binaries[artifactRel] = {
        size: bin.size,
        sha256: bin.sha256,
        sourceKind: 'npm-lockfile-sri',
        packageName: 'node-pty',
        packageVersion: ptyPkg.version,
        packageIntegrity: ptyPkg.integrity,
        component: bin.rel.includes('conpty')
          ? 'Microsoft Terminal ConPTY (bundled in node-pty)'
          : bin.rel.includes('winpty')
            ? 'winpty (bundled in node-pty)'
            : 'node-pty native addon',
        license: 'MIT',
        runtimeLgpl: false,
        requiredInUnpacked: false,
      };
    }
    // node-pty 官方 scripts/post-install.js 在 win32 安装时会把 third_party/conpty/<ver>/win10-<arch>/{conpty.dll,OpenConsole.exe}
    // 确定性复制到 build/Release/conpty/；此处同样从已 SRI 校验的 tarball 内容派生该路径，绝不读取本机 node_modules。
    if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
      const conptyRoot = path.join(ptyExtracted.pkgDir, 'third_party', 'conpty');
      const conptyVersions = fs.existsSync(conptyRoot)
        ? fs.readdirSync(conptyRoot).filter((n) => fs.statSync(path.join(conptyRoot, n)).isDirectory())
        : [];
      if (conptyVersions.length !== 1) {
        throw new Error(`node-pty tarball 内 third_party/conpty 版本目录数量异常：${conptyVersions.length}`);
      }
      for (const fname of ['conpty.dll', 'OpenConsole.exe']) {
        const srcFile = path.join(conptyRoot, conptyVersions[0], `win10-${arch}`, fname);
        if (!fs.existsSync(srcFile)) throw new Error(`node-pty tarball 缺少 post-install 源文件：${fname}`);
        const buf = fs.readFileSync(srcFile);
        const artifactRel = `resources/app.asar.unpacked/node_modules/node-pty/build/Release/conpty/${fname}`;
        binaries[artifactRel] = {
          size: buf.length,
          sha256: createHash('sha256').update(buf).digest('hex'),
          sourceKind: 'npm-lockfile-sri',
          packageName: 'node-pty',
          packageVersion: ptyPkg.version,
          packageIntegrity: ptyPkg.integrity,
          component: 'Microsoft Terminal ConPTY (bundled in node-pty)',
          license: 'MIT',
          runtimeLgpl: false,
          requiredInUnpacked: false,
        };
      }
    }
  } finally {
    fs.rmSync(npmWorkRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  // 3. plugins/voice-input/native-deps-manifest.json（独立审核过的语音插件原生依赖清单）
  const voiceManifestPath = path.join(rootDir, 'plugins', 'voice-input', 'native-deps-manifest.json');
  const voiceLockPath = path.join(rootDir, 'plugins', 'voice-input', 'package-lock.json');
  const voiceManifest = JSON.parse(fs.readFileSync(voiceManifestPath, 'utf8'));
  const voiceLock = JSON.parse(fs.readFileSync(voiceLockPath, 'utf8'));
  const sherpaPlatform = platform === 'win32' ? 'win' : platform;
  const sherpaPkgName = `sherpa-onnx-${sherpaPlatform}-${arch}`;
  const sherpaEntry = voiceManifest.packages?.[sherpaPkgName];
  const sherpaLockEntry = voiceLock.packages?.[`node_modules/${sherpaPkgName}`];
  if (!sherpaEntry || !sherpaLockEntry) {
    throw new Error(`语音插件清单或锁文件缺少 ${sherpaPkgName}`);
  }
  if (sherpaEntry.version !== sherpaLockEntry.version || sherpaEntry.integrity !== sherpaLockEntry.integrity) {
    throw new Error(`语音插件 ${sherpaPkgName} 清单与锁文件版本/SRI 不一致`);
  }
  for (const [relFile, meta] of Object.entries(sherpaEntry.files ?? {})) {
    if (!/\.(?:exe|dll|node|wasm)$/i.test(relFile)) continue;
    const artifactRel = `resources/official-plugins/voice-input/node_modules/${sherpaPkgName}/${relFile}`;
    const isOrt = relFile.startsWith('onnxruntime');
    binaries[artifactRel] = {
      size: meta.size,
      sha256: meta.sha256,
      sourceKind: 'plugin-native-deps-manifest',
      manifestPath: 'plugins/voice-input/native-deps-manifest.json',
      packageName: sherpaPkgName,
      packageVersion: sherpaEntry.version,
      packageIntegrity: sherpaEntry.integrity,
      component: isOrt ? 'Microsoft ONNX Runtime (bundled in sherpa-onnx)' : 'sherpa-onnx',
      license: isOrt ? 'MIT' : 'Apache-2.0',
      runtimeLgpl: false,
      requiredInUnpacked: false,
    };
  }

  // 4. electron-builder NSIS elevate.exe（对照 app-builder-lib 固定 nsis-3.0.4.1.7z 哈希）
  const appBuilderWinJs = path.join(rootDir, 'node_modules', 'app-builder-lib', 'out', 'toolsets', 'windows.js');
  if (fs.existsSync(appBuilderWinJs)) {
    const winJsText = fs.readFileSync(appBuilderWinJs, 'utf8');
    if (!winJsText.includes(NSIS_ARCHIVE_PIN.archiveSha256)) {
      throw new Error(`app-builder-lib 中 nsis-3.0.4.1.7z 固定哈希已变化，需人工重新核验 elevate.exe`);
    }
  }
  const resolvedNsisArchive = nsisArchivePath ? path.resolve(nsisArchivePath) : findCachedNsisArchive();
  if (!resolvedNsisArchive || !fs.existsSync(resolvedNsisArchive)) {
    throw new Error(`未找到 ${NSIS_ARCHIVE_PIN.archiveFile}（请通过 --nsis-archive 指定官方归档，拒绝接受任意本地 elevate.exe）`);
  }
  const actualNsisSha = sha256File(resolvedNsisArchive);
  if (actualNsisSha !== NSIS_ARCHIVE_PIN.archiveSha256) {
    throw new Error(
      `NSIS 工具集归档 SHA-256 不匹配：${resolvedNsisArchive} 实际=${actualNsisSha}，固定期望=${NSIS_ARCHIVE_PIN.archiveSha256}`,
    );
  }
  const { elevateSize, elevateSha } = (() => {
    const nsisTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-r4-nsis-extract-'));
    try {
      const exNsis = spawnSync(
        sevenZip,
        ['e', '-y', `-o${nsisTmpDir}`, resolvedNsisArchive, 'elevate.exe'],
        { encoding: 'utf8', windowsHide: true, timeout: 120_000 },
      );
      const extractedElevate = path.join(nsisTmpDir, 'elevate.exe');
      if (exNsis.error || exNsis.status !== 0 || !fs.existsSync(extractedElevate)) {
        throw new Error(`从 NSIS 官方归档提取 elevate.exe 失败：${exNsis.error?.message || exNsis.stderr || exNsis.stdout}`);
      }
      const buf = fs.readFileSync(extractedElevate);
      return { elevateSize: buf.length, elevateSha: createHash('sha256').update(buf).digest('hex') };
    } finally {
      fs.rmSync(nsisTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  })();
  if (elevateSize !== NSIS_ARCHIVE_PIN.elevateSize || elevateSha !== NSIS_ARCHIVE_PIN.elevateSha256) {
    throw new Error(
      `NSIS 归档内 elevate.exe 与受审固定指纹不符（size=${elevateSize}, sha256=${elevateSha}）`,
    );
  }
  binaries['resources/elevate.exe'] = {
    size: elevateSize,
    sha256: elevateSha,
    sourceKind: 'electron-builder-nsis-toolset',
    sourceArchive: NSIS_ARCHIVE_PIN.archiveFile,
    sourceArchiveSha256: NSIS_ARCHIVE_PIN.archiveSha256,
    sourceUrl: NSIS_ARCHIVE_PIN.sourceUrl,
    component: 'jpassing/elevate (electron-builder NSIS)',
    license: 'MIT',
    runtimeLgpl: false,
    requiredInUnpacked: false,
  };

  // 按 POSIX 路径字典序稳定排序
  const sortedBinaries = Object.fromEntries(
    Object.keys(binaries)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((k) => [k, binaries[k]]),
  );

  return {
    version: 1,
    description:
      'Reviewed trusted native binary baseline extracted from independent checksum-verified upstream distributions (Electron official zip, npm lockfile SRI packages, voice-input native-deps-manifest, electron-builder pinned NSIS toolset). Read-only during builds and audits; update only via scripts/build/refresh-trusted-native-baseline.mjs.',
    platform,
    arch,
    electron: {
      version: electronPkg.version,
      chromiumVersion,
      npmPackageIntegrity: electronPkg.integrity,
      archiveFile,
      archiveSha256: expectedArchiveSha256,
      officialReleaseUrl: `https://github.com/electron/electron/releases/tag/v${electronPkg.version}`,
      checksumAnchor: 'node_modules/electron/checksums.json',
    },
    npmLockfilePackages: {
      [`@vscode/ripgrep-${platform}-${arch}`]: {
        version: rgPkg.version,
        integrity: rgPkg.integrity,
      },
      'node-pty': {
        version: ptyPkg.version,
        integrity: ptyPkg.integrity,
      },
    },
    pluginNativeManifestPackages: {
      [sherpaPkgName]: {
        manifestPath: 'plugins/voice-input/native-deps-manifest.json',
        version: sherpaEntry.version,
        integrity: sherpaEntry.integrity,
      },
    },
    firstPartyOrBuildDerived: [
      {
        path: '九十里路.exe',
        provenance: 'Derived from official Electron electron.exe patched with Mile90 icon and version metadata by electron-builder during build; verified per build via full fileManifest in artifact-license.json.',
      },
      {
        path: 'm90.exe',
        provenance: 'First-party C# CLI launcher compiled from resources/cli/ during build; verified per build via full fileManifest.',
      },
      {
        path: 'mile90.exe',
        provenance: 'First-party C# CLI launcher compiled from resources/cli/ during build; verified per build via full fileManifest.',
      },
      {
        path: 'resources/sandbox/jsll-sandbox-exec.exe',
        provenance: 'First-party C# sandbox launcher compiled from resources/sandbox/ during build; verified per build via full fileManifest.',
      },
      {
        path: 'resources/handle-guard/jsll-handle-guard.exe',
        provenance: 'First-party C# Win32 file-handle guard worker compiled from resources/handle-guard/ during build; verified per build via full fileManifest.',
      },
      {
        path: 'resources/vault-prompt/jsll-vault-prompt.exe',
        provenance: 'First-party C# credential prompt compiled from resources/vault-prompt/ during build; verified per build via full fileManifest.',
      },
      {
        path: 'Uninstall 九十里路.exe',
        provenance: 'NSIS uninstaller stub generated at package/install time by electron-builder.',
      },
    ],
    binaries: sortedBinaries,
  };
}

export function parseCli(argv) {
  const args = argv.slice(2);
  let mode = null;
  let electronZip = null;
  let nsisArchive = null;
  let output = DEFAULT_TRUSTED_BINARIES_PATH;
  let platform = 'win32';
  let arch = 'x64';
  const seen = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (seen.has(a)) throw new Error(`参数重复：${a}`);
    seen.add(a);
    if (a === '--check' || a === '--write') {
      if (mode) throw new Error('参数冲突：--check 与 --write 不能同时指定');
      mode = a.slice(2);
    } else if (a === '--electron-zip') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('--electron-zip 缺少值');
      electronZip = args[++i];
    } else if (a === '--nsis-archive') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('--nsis-archive 缺少值');
      nsisArchive = args[++i];
    } else if (a === '--output') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('--output 缺少值');
      output = path.resolve(args[++i]);
    } else if (a === '--platform') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('--platform 缺少值');
      platform = args[++i];
    } else if (a === '--arch') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('--arch 缺少值');
      arch = args[++i];
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  if (!mode) throw new Error('请显式指定 --check 或 --write');
  return { mode, electronZip, nsisArchive, output, platform, arch };
}

function main() {
  let opts;
  try {
    opts = parseCli(process.argv);
  } catch (err) {
    console.error(`[refresh-trusted-native-baseline] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  try {
    const generated = buildBaseline({
      rootDir: ROOT_DIR,
      platform: opts.platform,
      arch: opts.arch,
      electronZipPath: opts.electronZip,
      nsisArchivePath: opts.nsisArchive,
    });
    const serialized = JSON.stringify(generated, null, 2) + '\n';
    if (opts.mode === 'write') {
      const tmp = `${opts.output}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, serialized, { encoding: 'utf8', flag: 'wx' });
      fs.renameSync(tmp, opts.output);
      console.log(
        `[refresh-trusted-native-baseline] 已更新 ${opts.output}（${Object.keys(generated.binaries).length} 个第三方原生二进制，Electron ${generated.electron.version} ${generated.platform}-${generated.arch}）`,
      );
      return;
    }
    if (!fs.existsSync(opts.output)) {
      console.error(`[refresh-trusted-native-baseline] 基线文件不存在：${opts.output}`);
      process.exit(1);
    }
    const existing = fs.readFileSync(opts.output, 'utf8').replace(/\r\n/g, '\n');
    if (existing !== serialized) {
      console.error(`[refresh-trusted-native-baseline] 基线内容漂移：${opts.output} 与独立上游来源不一致`);
      process.exit(1);
    }
    console.log(
      `[refresh-trusted-native-baseline] PASS（${Object.keys(generated.binaries).length} 个第三方原生二进制与独立上游来源完全一致）`,
    );
  } catch (err) {
    console.error(`[refresh-trusted-native-baseline] 失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invoked === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
