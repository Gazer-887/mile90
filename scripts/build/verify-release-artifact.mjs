#!/usr/bin/env node
/**
 * 第二阶段（桌面二进制制品）全量完整性、可信来源与双包装发布绑定校验器（R3-P1-04 / R4-P1-01 / R4-P1-02 / R4-P2-02）。
 *
 * 与第一阶段源码准入（scripts/quality/release-gate.mjs checkRelease）保持清晰两阶段分层：
 * - 第一阶段（npm run check:release）不依赖尚未构建的桌面制品，无构建前循环依赖；
 * - 第二阶段正式验证（npm run check:release:artifact / verifyArtifactLicenseReceipt）必须自行调用
 *   第一阶段 checkRelease() 获取并核验当前提交的真实主回审摘要（外部 --review-sha256 仅作为额外锁定条件），
 *   严禁绕过或删空 reviewSha256；
 * - 诊断模式（--diagnose）与正式放行模式（--verify / --audit）严格分离，诊断输出标明
 *   officialReleaseEligible: false，绝不可作为正式制品准入回执；
 * - 核验范围覆盖：
 *   1) 受审查的第三方原生二进制可信来源基线（scripts/build/trusted-native-binaries.json）+
 *      Electron checksums.json + package-lock.json + 路线 A 政策双向绑定；
 *   2) 完整分发文件清单（规范化 POSIX 相对路径、字节长度与原始 SHA-256，动态文件数不硬编码，拒绝符号链接/硬链接/大小写碰撞）；
 *   3) Setup 与 Portable 双包装真实内部载荷（$PLUGINSDIR/app-64.7z）逐文件比对与目标类型校验。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditArtifactDirectory,
  computeAsarDesktopHashes,
  computeFileSha256,
  computeLfSha256,
  DEFAULT_RUNTIME_POLICY_PATH,
  DEFAULT_TRUSTED_BINARIES_PATH,
  DEFAULT_UPSTREAM_MANIFEST_PATH,
  loadAndValidateRuntimePolicy,
  loadAndValidateTrustedNativeBinaries,
} from './audit-artifact-licenses.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DEFAULT = path.resolve(path.dirname(SCRIPT_PATH), '..', '..');
const SHA256_RE = /^[a-f0-9]{64}$/;
const OID_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const VALID_PACKAGE_TARGETS = new Set(['setup', 'portable']);

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

function assertOk(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function assertRegularFile(filePath, label) {
  const abs = path.resolve(filePath);
  const info = fs.lstatSync(abs, { throwIfNoEntry: false });
  assertOk(
    Boolean(info?.isFile()) && !info.isSymbolicLink() && info.size > 0 && fs.realpathSync(abs) === abs,
    `${label} 缺失、为空或为符号链接/重定向：${abs}`,
  );
  return abs;
}

function defaultVerifyStage1(rootDir, locked = {}) {
  const requireStage1 = createRequire(import.meta.url);
  const { checkRelease } = requireStage1('../quality/release-gate.mjs');
  return checkRelease(rootDir, locked);
}

function readGitInfo(rootDir) {
  assertOk(
    !process.env.GIT_DIR &&
      !process.env.GIT_WORK_TREE &&
      !process.env.GIT_INDEX_FILE &&
      !process.env.GIT_OBJECT_DIRECTORY &&
      !process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
    'Git 环境变量被重定向（禁止 GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE / 对象目录覆盖）',
  );
  const runGit = (args) =>
    execFileSync('git', ['--no-replace-objects', ...args], {
      cwd: rootDir,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
  const topLevel = runGit(['rev-parse', '--show-toplevel']);
  assertOk(
    topLevel && fs.realpathSync(topLevel) === fs.realpathSync(path.resolve(rootDir)),
    'Git 工作树根目录与待核验 rootDir 不一致（疑似目录重定向）',
  );
  const out = runGit(['rev-parse', 'HEAD', 'HEAD^{tree}']).split(/\r?\n/);
  assertOk(out.length === 2 && OID_RE.test(out[0]) && OID_RE.test(out[1]), '无法读取有效 Git HEAD / Tree');
  return { head: out[0], tree: out[1] };
}

function readRepoNativeLockMetadata(rootDir, platform, arch) {
  const lockPath = path.join(rootDir, 'package-lock.json');
  assertOk(fs.existsSync(lockPath), `缺少 package-lock.json：${lockPath}`);
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const electronPkg = lock.packages?.['node_modules/electron'];
  assertOk(
    typeof electronPkg?.version === 'string' && electronPkg.version.length > 0,
    'package-lock.json 未锁定 node_modules/electron 版本',
  );
  const rgKey = `node_modules/@vscode/ripgrep-${platform}-${arch}`;
  const rgPkg = lock.packages?.[rgKey] ?? null;
  const ptyPkg = lock.packages?.['node_modules/node-pty'] ?? null;

  const checksumsPath = path.join(rootDir, 'node_modules', 'electron', 'checksums.json');
  assertOk(fs.existsSync(checksumsPath), `缺少 Electron 官方校验清单：${checksumsPath}`);
  const checksums = JSON.parse(fs.readFileSync(checksumsPath, 'utf8'));
  const archiveFile = `electron-v${electronPkg.version}-${platform}-${arch}.zip`;
  const archiveSha256 = checksums[archiveFile];
  assertOk(
    typeof archiveSha256 === 'string' && SHA256_RE.test(archiveSha256),
    `node_modules/electron/checksums.json 缺少 ${archiveFile} 的合法 SHA-256`,
  );

  return {
    electronVersion: electronPkg.version,
    electronIntegrity: electronPkg.integrity ?? null,
    archiveFile,
    archiveSha256,
    rgVersion: rgPkg?.version ?? null,
    rgIntegrity: rgPkg?.integrity ?? null,
    ptyVersion: ptyPkg?.version ?? null,
    ptyIntegrity: ptyPkg?.integrity ?? null,
  };
}

function assertSafeRelativeManifestPath(relPosix) {
  assertOk(
    typeof relPosix === 'string' &&
      relPosix.length > 0 &&
      !relPosix.includes('\\') &&
      !relPosix.includes('\0') &&
      !relPosix.startsWith('/') &&
      !relPosix.endsWith('/'),
    `非法分发文件路径：${String(relPosix)}`,
  );
  for (let i = 0; i < relPosix.length; i += 1) {
    const code = relPosix.charCodeAt(i);
    assertOk(code > 0x1f && code !== 0x7f, `分发文件路径含控制字符：${relPosix}`);
  }
  const segs = relPosix.split('/');
  for (const seg of segs) {
    assertOk(seg.length > 0 && seg !== '.' && seg !== '..', `分发文件路径含非法片段：${relPosix}`);
  }
}

/**
 * 收集目标目录的完整分发文件清单（规范化 POSIX 相对路径、原始字节长度、原始字节 SHA-256）。
 * 拒绝任何符号链接、联接点、硬链接（nlink !== 1）、非普通文件、路径逃逸及大小写路径冲突。
 */
export function collectDirectoryFileManifest(dirPath) {
  const absDir = path.resolve(dirPath);
  const rootStat = fs.lstatSync(absDir, { throwIfNoEntry: false });
  assertOk(
    Boolean(rootStat?.isDirectory()) && !rootStat.isSymbolicLink(),
    `分发制品目录缺失或为符号链接：${absDir}`,
  );
  const canonicalRoot = fs.realpathSync(absDir);
  const files = [];
  const seenLower = new Map();

  function walk(currentDir, prefix) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const ent of entries) {
      const fullPath = path.join(currentDir, ent.name);
      const relPosix = prefix ? `${prefix}/${ent.name}` : ent.name;
      assertSafeRelativeManifestPath(relPosix);

      const lowerKey = relPosix.toLowerCase();
      assertOk(
        !seenLower.has(lowerKey),
        `发现大小写路径冲突：${seenLower.get(lowerKey)} 与 ${relPosix}`,
      );
      seenLower.set(lowerKey, relPosix);

      const st = fs.lstatSync(fullPath, { bigint: true });
      assertOk(!ent.isSymbolicLink() && !st.isSymbolicLink(), `制品目录禁止包含符号链接或联接点：${relPosix}`);
      const real = fs.realpathSync(fullPath);
      const expectedReal = path.join(canonicalRoot, ...relPosix.split('/'));
      assertOk(
        real.toLowerCase() === expectedReal.toLowerCase(),
        `制品条目真实路径逃逸预期目录：${relPosix} -> ${real}`,
      );

      if (st.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (st.isFile()) {
        assertOk(st.nlink === 1n, `制品目录禁止包含硬链接文件（nlink=${st.nlink}）：${relPosix}`);
        const buf = fs.readFileSync(fullPath);
        assertOk(BigInt(buf.length) === st.size, `读取制品文件期间长度发生变化：${relPosix}`);
        files.push({
          path: relPosix,
          size: buf.length,
          sha256: createHash('sha256').update(buf).digest('hex'),
        });
      } else {
        throw new Error(`制品目录包含非普通文件或目录条目：${relPosix}`);
      }
    }
  }

  walk(canonicalRoot, '');
  assertOk(files.length > 0, `分发制品目录文件清单为空：${absDir}`);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const fileManifestSha256 = createHash('sha256').update(JSON.stringify(files), 'utf8').digest('hex');
  return {
    files,
    fileCount: files.length,
    fileManifestSha256,
  };
}

/** 逐项核对两份完整分发文件清单，明确识别增、删、改名、大小变化与逐字节 SHA-256 变化。 */
export function compareFileManifests(expectedFiles, actualFiles, label = 'artifact') {
  assertOk(Array.isArray(expectedFiles) && expectedFiles.length > 0, `${label} 期望文件清单缺失或为空`);
  assertOk(Array.isArray(actualFiles) && actualFiles.length > 0, `${label} 实际文件清单缺失或为空`);

  const expectedMap = new Map();
  const expectedLower = new Set();
  for (const item of expectedFiles) {
    assertOk(
      item &&
        typeof item.path === 'string' &&
        Number.isSafeInteger(item.size) &&
        item.size >= 0 &&
        SHA256_RE.test(String(item.sha256 ?? '')),
      `${label} 期望文件清单条目格式无效：${JSON.stringify(item)}`,
    );
    assertSafeRelativeManifestPath(item.path);
    const low = item.path.toLowerCase();
    assertOk(!expectedLower.has(low), `${label} 期望文件清单含重复或大小写冲突路径：${item.path}`);
    expectedLower.add(low);
    expectedMap.set(item.path, item);
  }

  const actualMap = new Map();
  const actualLower = new Set();
  for (const item of actualFiles) {
    assertOk(
      item &&
        typeof item.path === 'string' &&
        Number.isSafeInteger(item.size) &&
        item.size >= 0 &&
        SHA256_RE.test(String(item.sha256 ?? '')),
      `${label} 实际文件清单条目格式无效：${JSON.stringify(item)}`,
    );
    assertSafeRelativeManifestPath(item.path);
    const low = item.path.toLowerCase();
    assertOk(!actualLower.has(low), `${label} 实际文件清单含重复或大小写冲突路径：${item.path}`);
    actualLower.add(low);
    actualMap.set(item.path, item);
  }

  const missing = [];
  const added = [];
  const changed = [];
  for (const [relPath, exp] of expectedMap) {
    const act = actualMap.get(relPath);
    if (!act) {
      missing.push(relPath);
    } else if (act.size !== exp.size || act.sha256 !== exp.sha256) {
      changed.push(`${relPath}(exp=${exp.sha256.slice(0, 12)}/${exp.size}B,act=${act.sha256.slice(0, 12)}/${act.size}B)`);
    }
  }
  for (const relPath of actualMap.keys()) {
    if (!expectedMap.has(relPath)) {
      added.push(relPath);
    }
  }

  if (missing.length > 0 || added.length > 0 || changed.length > 0) {
    const parts = [];
    if (changed.length > 0) parts.push(`内容变更(${changed.length}): ${changed.slice(0, 8).join(', ')}`);
    if (missing.length > 0) parts.push(`缺失(${missing.length}): ${missing.slice(0, 8).join(', ')}`);
    if (added.length > 0) parts.push(`新增(${added.length}): ${added.slice(0, 8).join(', ')}`);
    throw new Error(`${label} 全制品文件清单比对失败：${parts.join('；')}`);
  }
  return { ok: true, matchedCount: expectedMap.size };
}

export function resolveSevenZipBinary(cwd) {
  const candidates = [
    path.join(cwd, 'node_modules', 'electron-winstaller', 'vendor', '7z-x64.exe'),
    path.join(cwd, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(`未找到 7z 解包工具（已检查 ${candidates.join(', ')}），无法核验安装包内部载荷`);
}

/** 校验 NSIS 包装归档内部布局并区分 setup 安装器与 portable 便携包，防止目标类型混用。 */
export function inspectNsisArchiveLayout(archivePath, cwd) {
  const sevenZip = resolveSevenZipBinary(cwd);
  const absArchive = assertRegularFile(archivePath, 'NSIS 包装制品');
  const res = spawnSync(sevenZip, ['l', '-slt', absArchive], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) {
    throw new Error(
      `读取 NSIS 包装目录结构失败（exit=${res.status ?? 'null'}）：${res.error?.message || res.stderr || res.stdout}`,
    );
  }
  const paths = [];
  for (const line of String(res.stdout || '').split(/\r?\n/)) {
    const m = /^Path\s*=\s*(.+)$/.exec(line.trim());
    if (m) paths.push(m[1].replace(/\\/g, '/'));
  }
  // 第一条 Path 是归档自身路径
  const entries = paths.slice(1);
  const hasApp64 = entries.some((p) => /(?:^|\/)\$PLUGINSDIR\/app-64\.7z$/i.test(p));
  const hasUninstaller = entries.some((p) => /(?:^|\/)Uninstall [^/]+\.exe$/i.test(p));
  const hasUacPlugin = entries.some((p) => /(?:^|\/)\$PLUGINSDIR\/UAC\.dll$/i.test(p));
  assertOk(hasApp64, `NSIS 包装制品缺少 $PLUGINSDIR/app-64.7z 载荷：${absArchive}`);
  const detectedKind = hasUninstaller || hasUacPlugin ? 'setup' : 'portable';
  return { entries, hasApp64, hasUninstaller, hasUacPlugin, detectedKind };
}

/**
 * 从 NSIS Setup.exe 或 Portable.exe 提取并完整解包内嵌的 $PLUGINSDIR/app-64.7z 载荷，
 * 同时校验归档结构与 targetKind（setup / portable）一致。
 * 调用方必须在 finally 中调用返回的 cleanup()。
 */
export function extractNsisAppPayload({ archivePath, targetKind = 'setup', cwd }) {
  assertOk(VALID_PACKAGE_TARGETS.has(targetKind), `非法包装目标类型：${String(targetKind)}`);
  const sevenZip = resolveSevenZipBinary(cwd);
  const absArchive = assertRegularFile(archivePath, `${targetKind} 包装制品`);
  const layout = inspectNsisArchiveLayout(absArchive, cwd);
  assertOk(
    layout.detectedKind === targetKind,
    `包装目标类型不匹配：期望 ${targetKind}，但 ${path.basename(absArchive)} 实际为 ${layout.detectedKind} 结构`,
  );

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `jsll-r4-${targetKind}-payload-`));
  const cleanup = () => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore temp cleanup failure on Windows
    }
  };
  try {
    const outer = spawnSync(
      sevenZip,
      ['e', '-y', `-o${tempDir}`, absArchive, '$PLUGINSDIR/app-64.7z'],
      { encoding: 'utf8', windowsHide: true, timeout: 120_000 },
    );
    const app64Path = path.join(tempDir, 'app-64.7z');
    if (outer.error || outer.status !== 0 || !fs.existsSync(app64Path)) {
      throw new Error(
        `从 ${targetKind} 制品提取 $PLUGINSDIR/app-64.7z 失败（exit=${outer.status ?? 'null'}）：${outer.error?.message || outer.stderr || outer.stdout}`,
      );
    }
    const app64Sha256 = computeFileSha256(app64Path);
    const unpackedDir = path.join(tempDir, 'unpacked');
    fs.mkdirSync(unpackedDir, { recursive: true });
    const inner = spawnSync(
      sevenZip,
      ['x', '-y', `-o${unpackedDir}`, app64Path],
      { encoding: 'utf8', windowsHide: true, timeout: 180_000 },
    );
    if (inner.error || inner.status !== 0 || !fs.existsSync(path.join(unpackedDir, 'resources', 'app.asar'))) {
      throw new Error(
        `解包 ${targetKind} 的 app-64.7z 载荷失败（exit=${inner.status ?? 'null'}）：${inner.error?.message || inner.stderr || inner.stdout}`,
      );
    }
    return { targetKind, tempDir, unpackedDir, app64Sha256, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** 兼容入口：提取 NSIS Setup.exe 内部完整 app-64.7z 载荷。 */
export function extractSetupFullPayload({ setupPath, cwd }) {
  return extractNsisAppPayload({ archivePath: setupPath, targetKind: 'setup', cwd });
}

/**
 * 校验单个解包制品目录（release/win-unpacked 或从 Setup/Portable 提取出的载荷目录）的
 * 可信原生二进制来源、许可完整性、政策范围与完整文件清单。
 */
export function verifyUnpackedArtifact({
  rootDir = ROOT_DEFAULT,
  unpackedDir,
  policyPath = DEFAULT_RUNTIME_POLICY_PATH,
  manifestPath = DEFAULT_UPSTREAM_MANIFEST_PATH,
  trustedBinariesPath = DEFAULT_TRUSTED_BINARIES_PATH,
  expectedPlatform = 'win32',
  expectedArch = 'x64',
  allowRuntimeLgpl = false,
}) {
  assertOk(
    !(allowRuntimeLgpl && !policyPath),
    '禁止仅设置 --allow-runtime-lgpl 而无有效运行时许可政策文件（--policy）',
  );
  assertOk(Boolean(policyPath), '正式桌面制品核验必须显式绑定经核验的运行时许可政策文件（--policy）');

  const policyLoaded = loadAndValidateRuntimePolicy(policyPath);
  const trustedBinariesLoaded = loadAndValidateTrustedNativeBinaries(trustedBinariesPath);
  const pRt = policyLoaded.policy.runtime;
  const bEl = trustedBinariesLoaded.baseline.electron;

  assertOk(
    pRt.platform === expectedPlatform && pRt.arch === expectedArch,
    `运行时许可政策平台/架构（${pRt.platform}-${pRt.arch}）与目标（${expectedPlatform}-${expectedArch}）不一致`,
  );
  assertOk(
    trustedBinariesLoaded.baseline.platform === expectedPlatform &&
      trustedBinariesLoaded.baseline.arch === expectedArch,
    `可信原生二进制基线平台/架构（${trustedBinariesLoaded.baseline.platform}-${trustedBinariesLoaded.baseline.arch}）与目标（${expectedPlatform}-${expectedArch}）不一致`,
  );

  const lockMeta = readRepoNativeLockMetadata(rootDir, expectedPlatform, expectedArch);
  assertOk(
    pRt.electronVersion === lockMeta.electronVersion,
    `运行时许可政策 Electron 版本（${pRt.electronVersion}）与锁文件版本（${lockMeta.electronVersion}）不一致`,
  );
  assertOk(
    bEl.version === lockMeta.electronVersion,
    `可信原生二进制基线 Electron 版本（${bEl.version}）与锁文件版本（${lockMeta.electronVersion}）不一致`,
  );
  assertOk(
    pRt.electronArchiveFile === lockMeta.archiveFile && pRt.electronArchiveSha256 === lockMeta.archiveSha256,
    `运行时许可政策 Electron 归档锚点（${pRt.electronArchiveFile}/${pRt.electronArchiveSha256}）与 node_modules/electron/checksums.json（${lockMeta.archiveFile}/${lockMeta.archiveSha256}）不一致`,
  );
  assertOk(
    bEl.archiveFile === lockMeta.archiveFile && bEl.archiveSha256 === lockMeta.archiveSha256,
    `可信原生二进制基线 Electron 归档锚点（${bEl.archiveFile}/${bEl.archiveSha256}）与 node_modules/electron/checksums.json（${lockMeta.archiveFile}/${lockMeta.archiveSha256}）不一致`,
  );
  const npmPinned = trustedBinariesLoaded.baseline.npmLockfilePackages ?? {};
  const rgKey = `@vscode/ripgrep-${expectedPlatform}-${expectedArch}`;
  assertOk(
    Boolean(npmPinned[rgKey]) && Boolean(lockMeta.rgVersion) && Boolean(lockMeta.rgIntegrity) &&
      npmPinned[rgKey].version === lockMeta.rgVersion &&
      npmPinned[rgKey].integrity === lockMeta.rgIntegrity,
    `可信原生二进制基线中 ${rgKey} 缺失或与 package-lock.json 版本/SRI 不一致`,
  );
  assertOk(
    Boolean(npmPinned['node-pty']) && Boolean(lockMeta.ptyVersion) && Boolean(lockMeta.ptyIntegrity) &&
      npmPinned['node-pty'].version === lockMeta.ptyVersion &&
      npmPinned['node-pty'].integrity === lockMeta.ptyIntegrity,
    '可信原生二进制基线中 node-pty 缺失或与 package-lock.json 版本/SRI 不一致',
  );
  const voiceManifestPath = path.join(rootDir, 'plugins', 'voice-input', 'native-deps-manifest.json');
  assertOk(fs.existsSync(voiceManifestPath), `缺少语音插件原生依赖清单：${voiceManifestPath}`);
  if (fs.existsSync(voiceManifestPath)) {
    const voiceManifest = JSON.parse(fs.readFileSync(voiceManifestPath, 'utf8'));
    const sherpaPlatform = expectedPlatform === 'win32' ? 'win' : expectedPlatform;
    const sherpaPkg = `sherpa-onnx-${sherpaPlatform}-${expectedArch}`;
    const pinnedPlugin = trustedBinariesLoaded.baseline.pluginNativeManifestPackages?.[sherpaPkg];
    const voicePkg = voiceManifest.packages?.[sherpaPkg];
    assertOk(
      Boolean(pinnedPlugin) && Boolean(voicePkg) &&
        pinnedPlugin.version === voicePkg.version &&
        pinnedPlugin.integrity === voicePkg.integrity,
      `可信原生二进制基线中 ${sherpaPkg} 版本/SRI 与插件清单不一致或缺失`,
    );
    const sherpaFiles = voicePkg?.files ?? {};
    for (const [relFile, meta] of Object.entries(sherpaFiles)) {
      if (!/\.(?:exe|dll|node|wasm)$/i.test(relFile)) continue;
      const key = `resources/official-plugins/voice-input/node_modules/${sherpaPkg}/${relFile}`;
      const tEntry = trustedBinariesLoaded.baseline.binaries[key];
      assertOk(
        Boolean(tEntry) && tEntry.size === meta.size && tEntry.sha256 === meta.sha256,
        `可信原生二进制基线中 ${key} 与 plugins/voice-input/native-deps-manifest.json 不一致`,
      );
    }
  }

  const audit = auditArtifactDirectory(unpackedDir, {
    policyPath: policyLoaded.path,
    manifestPath,
    trustedBinariesPath: trustedBinariesLoaded.path,
    expectedPlatform,
    expectedArch,
    requireAllElectronDlls: true,
  });
  if (!audit.ok || audit.exitCode !== 0 || audit.failures.length > 0 || audit.policyConflicts.length > 0) {
    const reasons = [...audit.failures, ...audit.policyConflicts].join('；');
    throw new Error(`制品许可与可信来源审计未通过（exit=${audit.exitCode}）：${reasons || 'unknown'}`);
  }

  // 核对制品根 THIRD_PARTY_NOTICES.txt 与仓库当前真源完全一致（防旧制品复用过期声明）
  const repoNoticesPath = path.join(rootDir, 'THIRD_PARTY_NOTICES.txt');
  assertRegularFile(repoNoticesPath, '仓库 THIRD_PARTY_NOTICES.txt');
  const repoNoticesSha = computeLfSha256(fs.readFileSync(repoNoticesPath, 'utf8'));
  assertOk(
    audit.licenseFileHashes['THIRD_PARTY_NOTICES.txt'] === repoNoticesSha,
    `制品 THIRD_PARTY_NOTICES.txt（${audit.licenseFileHashes['THIRD_PARTY_NOTICES.txt']}）与当前仓库真源（${repoNoticesSha}）不一致`,
  );

  const absUnpacked = path.resolve(unpackedDir);
  const appAsarPath = assertRegularFile(path.join(absUnpacked, 'resources', 'app.asar'), '制品 resources/app.asar');
  const ffmpegPath = assertRegularFile(path.join(absUnpacked, 'ffmpeg.dll'), '制品 ffmpeg.dll');
  const mainExePath = assertRegularFile(path.join(absUnpacked, '九十里路.exe'), '制品主程序 九十里路.exe');
  const manifest = collectDirectoryFileManifest(absUnpacked);
  const desktopHashes = computeAsarDesktopHashes(absUnpacked);

  return {
    unpackedDir: absUnpacked,
    platform: expectedPlatform,
    arch: expectedArch,
    desktopHashes,
    audit,
    policyLoaded,
    trustedBinariesLoaded,
    electronVersion: lockMeta.electronVersion,
    chromiumVersion: pRt.chromiumVersion ?? null,
    electronArchiveFile: lockMeta.archiveFile,
    electronArchiveSha256: lockMeta.archiveSha256,
    appAsarSha256: computeFileSha256(appAsarPath),
    ffmpegDllSha256: computeFileSha256(ffmpegPath),
    mainExeSha256: computeFileSha256(mainExePath),
    licenseFileHashes: audit.licenseFileHashes,
    fileManifest: manifest.files,
    fileCount: manifest.fileCount,
    fileManifestSha256: manifest.fileManifestSha256,
  };
}

/**
 * 通用双包装载荷校验：提取 Setup.exe 或 Portable.exe 内部 app-64.7z 完整应用目录，
 * 执行同等制品许可/可信来源审计，并逐文件比对全部分发文件清单与 win-unpacked 100% 一致。
 */
export function verifyPackageAgainstUnpacked({
  rootDir = ROOT_DEFAULT,
  unpackedDir,
  packagePath,
  targetKind = 'setup',
  policyPath = DEFAULT_RUNTIME_POLICY_PATH,
  manifestPath = DEFAULT_UPSTREAM_MANIFEST_PATH,
  trustedBinariesPath = DEFAULT_TRUSTED_BINARIES_PATH,
  expectedPlatform = 'win32',
  expectedArch = 'x64',
  unpackedResult = null,
  extractPayloadFn = extractNsisAppPayload,
}) {
  assertOk(VALID_PACKAGE_TARGETS.has(targetKind), `非法包装目标类型：${String(targetKind)}`);
  const label = targetKind === 'setup' ? 'Setup 安装包' : 'Portable 便携包';
  const absPackage = assertRegularFile(packagePath, label);
  const sizeBefore = fs.statSync(absPackage).size;
  const shaBefore = computeFileSha256(absPackage);
  const baseResult =
    unpackedResult ??
    verifyUnpackedArtifact({
      rootDir,
      unpackedDir,
      policyPath,
      manifestPath,
      trustedBinariesPath,
      expectedPlatform,
      expectedArch,
    });

  const extracted = extractPayloadFn({
    archivePath: absPackage,
    setupPath: absPackage,
    portablePath: absPackage,
    targetKind,
    cwd: rootDir,
  });
  try {
    if (extracted.targetKind !== undefined) {
      assertOk(
        extracted.targetKind === targetKind,
        `${label} 解包目标类型不匹配（期望=${targetKind}，实际=${String(extracted.targetKind)}）`,
      );
    }
    const sizeAfter = fs.statSync(absPackage).size;
    const shaAfter = computeFileSha256(absPackage);
    assertOk(
      shaAfter === shaBefore && sizeAfter === sizeBefore,
      `${label} 在载荷解包核验期间发生变化（哈希前后不一致）`,
    );
    const payloadResult = verifyUnpackedArtifact({
      rootDir,
      unpackedDir: extracted.unpackedDir,
      policyPath,
      manifestPath,
      trustedBinariesPath,
      expectedPlatform,
      expectedArch,
    });

    compareFileManifests(baseResult.fileManifest, payloadResult.fileManifest, `${label} 内部载荷`);
    assertOk(
      payloadResult.fileManifestSha256 === baseResult.fileManifestSha256 &&
        payloadResult.fileCount === baseResult.fileCount,
      `${label} 内部载荷文件清单摘要与解包目录不一致`,
    );

    const baseOut = {
      targetKind,
      packagePath: absPackage,
      packageFile: path.basename(absPackage),
      packageSize: sizeAfter,
      packageSha256: shaAfter,
      app64Sha256: extracted.app64Sha256,
      fileCount: payloadResult.fileCount,
      fileManifestSha256: payloadResult.fileManifestSha256,
      payloadResult,
    };
    if (targetKind === 'setup') {
      return {
        ...baseOut,
        setupPath: absPackage,
        setupFile: path.basename(absPackage),
        setupSize: sizeAfter,
        setupSha256: shaAfter,
      };
    }
    return {
      ...baseOut,
      portablePath: absPackage,
      portableFile: path.basename(absPackage),
      portableSize: sizeAfter,
      portableSha256: shaAfter,
    };
  } finally {
    extracted.cleanup();
  }
}

export function verifySetupAgainstUnpacked({
  rootDir = ROOT_DEFAULT,
  unpackedDir,
  setupPath,
  policyPath = DEFAULT_RUNTIME_POLICY_PATH,
  manifestPath = DEFAULT_UPSTREAM_MANIFEST_PATH,
  trustedBinariesPath = DEFAULT_TRUSTED_BINARIES_PATH,
  expectedPlatform = 'win32',
  expectedArch = 'x64',
  unpackedResult = null,
  extractPayloadFn = extractNsisAppPayload,
}) {
  return verifyPackageAgainstUnpacked({
    rootDir,
    unpackedDir,
    packagePath: setupPath,
    targetKind: 'setup',
    policyPath,
    manifestPath,
    trustedBinariesPath,
    expectedPlatform,
    expectedArch,
    unpackedResult,
    extractPayloadFn,
  });
}

export function verifyPortableAgainstUnpacked({
  rootDir = ROOT_DEFAULT,
  unpackedDir,
  portablePath,
  policyPath = DEFAULT_RUNTIME_POLICY_PATH,
  manifestPath = DEFAULT_UPSTREAM_MANIFEST_PATH,
  trustedBinariesPath = DEFAULT_TRUSTED_BINARIES_PATH,
  expectedPlatform = 'win32',
  expectedArch = 'x64',
  unpackedResult = null,
  extractPayloadFn = extractNsisAppPayload,
}) {
  return verifyPackageAgainstUnpacked({
    rootDir,
    unpackedDir,
    packagePath: portablePath,
    targetKind: 'portable',
    policyPath,
    manifestPath,
    trustedBinariesPath,
    expectedPlatform,
    expectedArch,
    unpackedResult,
    extractPayloadFn,
  });
}

export function assertDesktopHashesMatch(actual, expected, label) {
  assertOk(
    expected &&
      typeof expected === 'object' &&
      SHA256_RE.test(String(expected.main ?? '')) &&
      SHA256_RE.test(String(expected.preload ?? '')) &&
      SHA256_RE.test(String(expected.renderer ?? '')),
    `${label} 缺少合法的 Stage 1 桌面构建哈希（engine.desktop）`,
  );
  assertOk(
    actual &&
      actual.main === expected.main &&
      actual.preload === expected.preload &&
      actual.renderer === expected.renderer,
    `${label} app.asar 内桌面代码（out/main、out/preload、out/renderer）与 Stage 1 已审工程/实机验收的构建产物不一致（实际=${JSON.stringify(actual)}，期望=${JSON.stringify(expected)}）`,
  );
}

export function buildArtifactLicenseReceipt({
  head,
  tree,
  reviewSha256,
  unpackedResult,
  setupResult = null,
  portableResult = null,
  expectedDesktopHashes,
}) {
  assertOk(OID_RE.test(head) && OID_RE.test(tree), '回执缺少合法 Git HEAD / Tree');
  assertOk(
    typeof reviewSha256 === 'string' && SHA256_RE.test(reviewSha256),
    '正式制品回执必须绑定有效的 64 位小写主回审摘要 reviewSha256',
  );
  assertDesktopHashesMatch(unpackedResult.desktopHashes, expectedDesktopHashes, '正式回执签发');
  if (setupResult) {
    assertOk(setupResult.targetKind === 'setup', 'setupResult 目标类型必须为 setup');
  }
  if (portableResult) {
    assertOk(portableResult.targetKind === 'portable', 'portableResult 目标类型必须为 portable');
  }
  const setupFile = setupResult?.setupFile ?? setupResult?.packageFile ?? null;
  const setupSha256 = setupResult?.setupSha256 ?? setupResult?.packageSha256 ?? null;
  const setupSize = setupResult?.setupSize ?? setupResult?.packageSize ?? null;
  const portableFile = portableResult?.portableFile ?? portableResult?.packageFile ?? null;
  const portableSha256 = portableResult?.portableSha256 ?? portableResult?.packageSha256 ?? null;
  const portableSize = portableResult?.portableSize ?? portableResult?.packageSize ?? null;

  return {
    version: 1,
    stage: 'desktop-binary-artifact',
    officialReleaseEligible: true,
    head,
    tree,
    reviewSha256,
    passed: true,
    partial: false,
    platform: unpackedResult.platform,
    arch: unpackedResult.arch,
    policyId: unpackedResult.policyLoaded.policy.policyId,
    policySha256: unpackedResult.policyLoaded.sha256,
    trustedBinariesSha256: unpackedResult.trustedBinariesLoaded.sha256,
    electronVersion: unpackedResult.electronVersion,
    chromiumVersion: unpackedResult.chromiumVersion,
    electronArchiveFile: unpackedResult.electronArchiveFile,
    electronArchiveSha256: unpackedResult.electronArchiveSha256,
    appAsarSha256: unpackedResult.appAsarSha256,
    desktopHashes: unpackedResult.desktopHashes,
    ffmpegDllSha256: unpackedResult.ffmpegDllSha256,
    mainExeSha256: unpackedResult.mainExeSha256,
    fileCount: unpackedResult.fileCount,
    fileManifestSha256: unpackedResult.fileManifestSha256,
    fileManifest: unpackedResult.fileManifest,
    buildTargets: {
      unpacked: {
        targetKind: 'unpacked',
        platform: unpackedResult.platform,
        arch: unpackedResult.arch,
        fileCount: unpackedResult.fileCount,
        fileManifestSha256: unpackedResult.fileManifestSha256,
      },
      setup: setupResult
        ? {
            targetKind: 'setup',
            file: setupFile,
            size: setupSize,
            sha256: setupSha256,
            app64Sha256: setupResult.app64Sha256,
            fileCount: setupResult.fileCount ?? unpackedResult.fileCount,
            fileManifestSha256: setupResult.fileManifestSha256 ?? unpackedResult.fileManifestSha256,
          }
        : null,
      portable: portableResult
        ? {
            targetKind: 'portable',
            file: portableFile,
            size: portableSize,
            sha256: portableSha256,
            app64Sha256: portableResult.app64Sha256,
            fileCount: portableResult.fileCount ?? unpackedResult.fileCount,
            fileManifestSha256: portableResult.fileManifestSha256 ?? unpackedResult.fileManifestSha256,
          }
        : null,
    },
    setupFile,
    setupSha256,
    app64Sha256: setupResult?.app64Sha256 ?? null,
    portableFile,
    portableSha256,
    portableApp64Sha256: portableResult?.app64Sha256 ?? null,
    licenseFileHashes: unpackedResult.licenseFileHashes,
    counts: unpackedResult.audit.counts,
    chromiumLgplCategoryCounts: unpackedResult.audit.chromiumLgplSummary?.categoryCounts ?? {},
    publicBinaryDistributionPrerequisites:
      unpackedResult.audit.publicBinaryDistributionPrerequisites ?? [],
    verifiedAt: new Date().toISOString(),
  };
}

export function writeArtifactLicenseReceipt(targetPath, receipt) {
  assertOk(
    receipt?.stage === 'desktop-binary-artifact' && receipt?.officialReleaseEligible === true,
    '禁止将诊断结果或非正式对象写入 artifact-license.json 回执',
  );
  const abs = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const data = JSON.stringify(receipt, null, 2) + '\n';
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(tmp, abs);
  const sha256 = createHash('sha256').update(data, 'utf8').digest('hex');
  return { path: abs, sha256 };
}

/**
 * 诊断模式（与正式放行严格分离）：
 * 只读核查指定目录及可选包装载荷的许可与可信来源状态，不校验 Stage 1 主回审、不签发正式回执，
 * 明确标记 officialReleaseEligible: false，无法被任何正式发布/覆装门禁接受。
 */
export function diagnoseArtifactDirectory({
  rootDir = ROOT_DEFAULT,
  unpackedDir,
  setupPath = null,
  portablePath = null,
  policyPath = DEFAULT_RUNTIME_POLICY_PATH,
  manifestPath = DEFAULT_UPSTREAM_MANIFEST_PATH,
  trustedBinariesPath = DEFAULT_TRUSTED_BINARIES_PATH,
  expectedPlatform = 'win32',
  expectedArch = 'x64',
  extractPayloadFn = extractNsisAppPayload,
}) {
  const unpackedResult = verifyUnpackedArtifact({
    rootDir,
    unpackedDir,
    policyPath,
    manifestPath,
    trustedBinariesPath,
    expectedPlatform,
    expectedArch,
  });
  const setupResult = setupPath
    ? verifySetupAgainstUnpacked({
        rootDir,
        unpackedDir,
        setupPath,
        policyPath,
        manifestPath,
        trustedBinariesPath,
        expectedPlatform,
        expectedArch,
        unpackedResult,
        extractPayloadFn,
      })
    : null;
  const portableResult = portablePath
    ? verifyPortableAgainstUnpacked({
        rootDir,
        unpackedDir,
        portablePath,
        policyPath,
        manifestPath,
        trustedBinariesPath,
        expectedPlatform,
        expectedArch,
        unpackedResult,
        extractPayloadFn,
      })
    : null;
  return {
    mode: 'diagnostic',
    stage: 'diagnostic-only',
    officialReleaseEligible: false,
    passed: false,
    diagnosticOk: true,
    platform: unpackedResult.platform,
    arch: unpackedResult.arch,
    policyId: unpackedResult.policyLoaded.policy.policyId,
    fileCount: unpackedResult.fileCount,
    fileManifestSha256: unpackedResult.fileManifestSha256,
    appAsarSha256: unpackedResult.appAsarSha256,
    ffmpegDllSha256: unpackedResult.ffmpegDllSha256,
    setupChecked: Boolean(setupResult),
    portableChecked: Boolean(portableResult),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * 正式第二阶段强绑定核验（禁止信任静态回执，禁止绕过主回审）：
 * 1. 自动调用 Stage 1 checkRelease() 独立获取并核验当前提交的真实主回审（外部 locked.digest 仅作额外锁定）；
 * 2. 实时重算解包目录完整文件清单、第三方可信基线与许可完整性并逐文件比对；
 * 3. 对 Setup / Portable 双包装载荷执行逐文件提取比对与目标类型校验。
 */
export function verifyArtifactLicenseReceipt({
  rootDir = ROOT_DEFAULT,
  receiptPath,
  locked = {},
  unpackedDir = path.join(rootDir, 'release', 'win-unpacked'),
  setupPath = null,
  portablePath = null,
  policyPath = DEFAULT_RUNTIME_POLICY_PATH,
  manifestPath = DEFAULT_UPSTREAM_MANIFEST_PATH,
  trustedBinariesPath = DEFAULT_TRUSTED_BINARIES_PATH,
  expectedPlatform = 'win32',
  expectedArch = 'x64',
  allowRuntimeLgpl = false,
  requireSetup = true,
  requirePortable = true,
  allowUnpackedOnly = false,
  autoVerifyRecordedPackages = true,
  extractPayloadFn = extractNsisAppPayload,
  verifyStage1Fn = defaultVerifyStage1,
}) {
  assertOk(
    !(allowRuntimeLgpl && !policyPath),
    '禁止仅设置 --allow-runtime-lgpl 而无有效政策文件放行制品',
  );
  if (locked.digest !== undefined && locked.digest !== null) {
    assertOk(SHA256_RE.test(String(locked.digest)), '外部传入的 --review-sha256 格式无效');
  }

  // 强制自行核验当前提交的真实第一阶段主回审（绝不依赖外部参数才检 reviewSha256）
  const stage1 = verifyStage1Fn(rootDir, {
    ...(locked.head !== undefined ? { head: locked.head } : {}),
    ...(locked.tree !== undefined ? { tree: locked.tree } : {}),
    ...(locked.digest !== undefined && locked.digest !== null ? { digest: locked.digest } : {}),
  });
  assertOk(
    stage1 && OID_RE.test(String(stage1.head ?? '')) && OID_RE.test(String(stage1.tree ?? '')) && SHA256_RE.test(String(stage1.digest ?? '')),
    '第一阶段主回审结果无效或缺少合法 review.json 摘要',
  );
  assertOk(
    stage1.desktop &&
      SHA256_RE.test(String(stage1.desktop.main ?? '')) &&
      SHA256_RE.test(String(stage1.desktop.preload ?? '')) &&
      SHA256_RE.test(String(stage1.desktop.renderer ?? '')),
    '第一阶段主回审结果缺少合法的 desktop 桌面构建哈希（engine.desktop）',
  );

  const currentGit = readGitInfo(rootDir);
  assertOk(
    stage1.head === currentGit.head && stage1.tree === currentGit.tree,
    `第一阶段主回审与当前 Git 提交不一致（stage1=${stage1.head}/${stage1.tree}，git=${currentGit.head}/${currentGit.tree}）`,
  );

  const effectiveReceiptPath =
    receiptPath ?? path.join(rootDir, 'evidence', 'quality', stage1.head, 'artifact-license.json');
  const absReceipt = assertRegularFile(effectiveReceiptPath, '制品许可回执 artifact-license.json');
  const raw = fs.readFileSync(absReceipt, 'utf8');
  let receipt;
  try {
    receipt = JSON.parse(raw);
  } catch (error) {
    throw new Error(`制品许可回执 JSON 损坏：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }

  assertOk(
    receipt?.version === 1 &&
      receipt.stage === 'desktop-binary-artifact' &&
      receipt.officialReleaseEligible === true &&
      receipt.mode !== 'diagnostic' &&
      receipt.passed === true &&
      receipt.partial === false &&
      !receipt.error,
    '制品许可回执版本、阶段、正式资格或通过标记无效（拒绝伪造、诊断输出或部分通过回执）',
  );

  assertOk(
    receipt.head === stage1.head && receipt.tree === stage1.tree,
    `制品许可回执绑定提交过期或不一致（回执=${receipt.head}/${receipt.tree}，当前=${stage1.head}/${stage1.tree}）`,
  );
  assertOk(
    typeof receipt.reviewSha256 === 'string' && SHA256_RE.test(receipt.reviewSha256),
    '制品许可回执缺少必需的主回审摘要 reviewSha256',
  );
  assertOk(
    receipt.reviewSha256 === stage1.digest,
    `制品许可回执未绑定本轮真实主回审（回执=${receipt.reviewSha256}，主回审=${stage1.digest}）`,
  );

  // 实时核验解包目录、可信来源基线与政策文件（绝不轻信已落盘回执）
  const liveUnpacked = verifyUnpackedArtifact({
    rootDir,
    unpackedDir,
    policyPath,
    manifestPath,
    trustedBinariesPath,
    expectedPlatform,
    expectedArch,
  });

  assertOk(
    receipt.platform === liveUnpacked.platform && receipt.arch === liveUnpacked.arch,
    `制品许可回执平台/架构（${String(receipt.platform)}-${String(receipt.arch)}）与当前目标（${liveUnpacked.platform}-${liveUnpacked.arch}）不一致`,
  );
  assertOk(
    receipt.policyId === liveUnpacked.policyLoaded.policy.policyId &&
      receipt.policySha256 === liveUnpacked.policyLoaded.sha256,
    '制品许可回执与当前运行时许可政策文件不一致',
  );
  assertOk(
    receipt.trustedBinariesSha256 === liveUnpacked.trustedBinariesLoaded.sha256,
    '制品许可回执与当前第三方原生二进制可信来源基线不一致',
  );
  assertOk(
    receipt.electronVersion === liveUnpacked.electronVersion &&
      receipt.electronArchiveFile === liveUnpacked.electronArchiveFile &&
      receipt.electronArchiveSha256 === liveUnpacked.electronArchiveSha256,
    `制品许可回执 Electron 版本或官方归档锚点（${String(receipt.electronVersion)}）与当前环境（${liveUnpacked.electronVersion}）不一致`,
  );
  assertOk(
    receipt.appAsarSha256 === liveUnpacked.appAsarSha256,
    `实时解包产物 app.asar 已变化（回执=${receipt.appAsarSha256}，磁盘=${liveUnpacked.appAsarSha256}），拒绝使用旧审计结果`,
  );
  assertDesktopHashesMatch(liveUnpacked.desktopHashes, stage1.desktop, '实时制品与 Stage 1 主回审');
  assertDesktopHashesMatch(receipt.desktopHashes, stage1.desktop, '制品许可回执与 Stage 1 主回审');
  assertOk(
    receipt.ffmpegDllSha256 === liveUnpacked.ffmpegDllSha256,
    `实时解包产物 ffmpeg.dll 已变化（回执=${receipt.ffmpegDllSha256}，磁盘=${liveUnpacked.ffmpegDllSha256}）`,
  );
  assertOk(
    receipt.mainExeSha256 === liveUnpacked.mainExeSha256,
    `实时解包产物主程序已变化（回执=${receipt.mainExeSha256}，磁盘=${liveUnpacked.mainExeSha256}）`,
  );

  // 完整分发文件清单逐文件核验（捕获 dxil.dll、资源、字体、插件等任一文件的增删改名或单字节变动）
  assertOk(
    Array.isArray(receipt.fileManifest) && receipt.fileManifest.length > 0 &&
      Number.isSafeInteger(receipt.fileCount) && receipt.fileCount === receipt.fileManifest.length &&
      SHA256_RE.test(String(receipt.fileManifestSha256 ?? '')),
    '制品许可回执缺少完整的分发文件清单（fileManifest / fileManifestSha256）',
  );
  const recomputedReceiptManifestSha = createHash('sha256')
    .update(JSON.stringify(receipt.fileManifest), 'utf8')
    .digest('hex');
  assertOk(
    recomputedReceiptManifestSha === receipt.fileManifestSha256,
    '制品许可回执内 fileManifest 与 fileManifestSha256 自检不一致（疑似篡改）',
  );
  compareFileManifests(receipt.fileManifest, liveUnpacked.fileManifest, 'win-unpacked 实时制品');
  assertOk(
    receipt.fileManifestSha256 === liveUnpacked.fileManifestSha256 &&
      receipt.fileCount === liveUnpacked.fileCount,
    `实时解包产物完整文件清单摘要已变化（回执=${receipt.fileManifestSha256}/${receipt.fileCount}，磁盘=${liveUnpacked.fileManifestSha256}/${liveUnpacked.fileCount}）`,
  );

  const unpackedTarget = receipt.buildTargets?.unpacked;
  assertOk(
    unpackedTarget?.targetKind === 'unpacked' &&
      unpackedTarget.platform === liveUnpacked.platform &&
      unpackedTarget.arch === liveUnpacked.arch &&
      unpackedTarget.fileCount === liveUnpacked.fileCount &&
      unpackedTarget.fileManifestSha256 === liveUnpacked.fileManifestSha256,
    '制品许可回执 buildTargets.unpacked 目标元数据缺失或不一致',
  );

  const receiptLicenses = receipt.licenseFileHashes ?? {};
  const liveLicenseKeys = Object.keys(liveUnpacked.licenseFileHashes).sort();
  assertOk(
    JSON.stringify(Object.keys(receiptLicenses).sort()) === JSON.stringify(liveLicenseKeys),
    '制品许可回执记录的许可文件集合与实时产物不一致',
  );
  for (const key of liveLicenseKeys) {
    assertOk(
      receiptLicenses[key] === liveUnpacked.licenseFileHashes[key],
      `审后许可文件被替换或漂移：${key}（回执=${receiptLicenses[key]}，磁盘=${liveUnpacked.licenseFileHashes[key]}）`,
    );
  }

  const releaseParentDir = path.dirname(path.resolve(unpackedDir));

  const mustRequireSetup = allowUnpackedOnly ? Boolean(requireSetup) : true;
  const mustRequirePortable = allowUnpackedOnly ? Boolean(requirePortable) : true;

  const verifySingleTarget = (targetKind, explicitPath, required) => {
    const targetRec = receipt.buildTargets?.[targetKind] ?? null;
    const autoCheck = autoVerifyRecordedPackages && !allowUnpackedOnly && Boolean(targetRec);
    const shouldVerify = Boolean(explicitPath) || required || autoCheck;
    if (!shouldVerify) return null;

    const label = targetKind === 'setup' ? 'Setup 安装包' : 'Portable 便携包';
    assertOk(
      Boolean(targetRec),
      `制品许可回执缺少 ${label} 记录（buildTargets.${targetKind}）`,
    );
    assertOk(
      targetRec &&
        typeof targetRec.file === 'string' &&
        targetRec.file.length > 0 &&
        targetRec.file === path.basename(targetRec.file) &&
        !targetRec.file.includes('/') &&
        !targetRec.file.includes('\\') &&
        path.resolve(releaseParentDir, targetRec.file).startsWith(releaseParentDir + path.sep),
      `${label} 回执记录的文件名缺失或存在目录逃逸：${String(targetRec?.file)}`,
    );
    assertOk(
      targetRec &&
        targetRec.targetKind === targetKind &&
        Number.isSafeInteger(targetRec.size) &&
        targetRec.size > 0 &&
        SHA256_RE.test(String(targetRec.sha256 ?? '')) &&
        SHA256_RE.test(String(targetRec.app64Sha256 ?? '')) &&
        targetRec.fileManifestSha256 === receipt.fileManifestSha256 &&
        targetRec.fileCount === receipt.fileCount,
      `制品许可回执缺少合法的 ${label}（buildTargets.${targetKind}）目标记录或目标类型错误`,
    );
    const resolvedPath = explicitPath ?? path.join(releaseParentDir, targetRec.file);
    assertOk(Boolean(resolvedPath), `要求校验 ${label} 但未提供路径`);
    const livePkg = verifyPackageAgainstUnpacked({
      rootDir,
      unpackedDir,
      packagePath: resolvedPath,
      targetKind,
      policyPath,
      manifestPath,
      trustedBinariesPath,
      expectedPlatform,
      expectedArch,
      unpackedResult: liveUnpacked,
      extractPayloadFn,
    });
    assertOk(
      livePkg.packageSha256 === targetRec.sha256 && livePkg.packageSize === targetRec.size,
      `${label}在审计后被替换或修改（回执=${targetRec.sha256}/${targetRec.size}B，磁盘=${livePkg.packageSha256}/${livePkg.packageSize}B）`,
    );
    assertOk(
      livePkg.app64Sha256 === targetRec.app64Sha256,
      `${label} 内嵌 app-64.7z 哈希与回执不一致（回执=${targetRec.app64Sha256}，磁盘=${livePkg.app64Sha256}）`,
    );
    if (targetKind === 'setup') {
      assertOk(
        receipt.setupSha256 === targetRec.sha256 && receipt.app64Sha256 === targetRec.app64Sha256,
        '回执顶层 setupSha256/app64Sha256 与 buildTargets.setup 不一致',
      );
    } else {
      assertOk(
        receipt.portableSha256 === targetRec.sha256 && receipt.portableApp64Sha256 === targetRec.app64Sha256,
        '回执顶层 portableSha256/portableApp64Sha256 与 buildTargets.portable 不一致',
      );
    }
    return livePkg;
  };

  const liveSetup = verifySingleTarget('setup', setupPath, mustRequireSetup);
  const livePortable = verifySingleTarget('portable', portablePath, mustRequirePortable);

  return {
    ok: true,
    stage1,
    receipt,
    receiptSha256: createHash('sha256').update(raw, 'utf8').digest('hex'),
    liveUnpacked,
    liveSetup,
    livePortable,
  };
}

export function parseCliArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    mode: null,
    dir: path.join(ROOT_DEFAULT, 'release', 'win-unpacked'),
    setup: null,
    portable: null,
    receipt: null,
    writeReceipt: null,
    policy: DEFAULT_RUNTIME_POLICY_PATH,
    manifest: DEFAULT_UPSTREAM_MANIFEST_PATH,
    trustedBinaries: DEFAULT_TRUSTED_BINARIES_PATH,
    platform: 'win32',
    arch: 'x64',
    reviewSha256: null,
    requireSetup: false,
    requirePortable: false,
    unpackedOnly: false,
    allowRuntimeLgpl: false,
    json: false,
  };
  const seen = new Set();
  const readVal = (flag, idx) => {
    const next = args[idx + 1];
    if (!next || next.startsWith('--')) {
      throw new CliUsageError(`参数 ${flag} 缺少值`);
    }
    return next;
  };
  const setMode = (nextMode) => {
    if (opts.mode && opts.mode !== nextMode) {
      throw new CliUsageError(`参数冲突：--${opts.mode} 与 --${nextMode} 不能同时指定`);
    }
    opts.mode = nextMode;
  };

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (seen.has(a)) {
      throw new CliUsageError(`参数重复：${a}`);
    }
    seen.add(a);
    if (a === '--verify') setMode('verify');
    else if (a === '--audit') setMode('audit');
    else if (a === '--diagnose') setMode('diagnose');
    else if (a === '--dir') {
      opts.dir = path.resolve(readVal(a, i));
      i += 1;
    } else if (a === '--setup') {
      opts.setup = path.resolve(readVal(a, i));
      i += 1;
    } else if (a === '--portable') {
      opts.portable = path.resolve(readVal(a, i));
      i += 1;
    } else if (a === '--receipt') {
      opts.receipt = path.resolve(readVal(a, i));
      i += 1;
    } else if (a === '--write-receipt') {
      setMode('audit');
      opts.writeReceipt = path.resolve(readVal(a, i));
      i += 1;
    } else if (a === '--policy') {
      opts.policy = path.resolve(readVal(a, i));
      i += 1;
    } else if (a === '--no-policy') {
      opts.policy = null;
    } else if (a === '--manifest') {
      opts.manifest = path.resolve(readVal(a, i));
      i += 1;
    } else if (a === '--trusted-binaries') {
      opts.trustedBinaries = path.resolve(readVal(a, i));
      i += 1;
    } else if (a === '--platform') {
      opts.platform = readVal(a, i);
      i += 1;
    } else if (a === '--arch') {
      opts.arch = readVal(a, i);
      i += 1;
    } else if (a === '--review-sha256') {
      const val = readVal(a, i);
      if (!SHA256_RE.test(val)) {
        throw new CliUsageError(`--review-sha256 必须为 64 位小写十六进制摘要：${val}`);
      }
      opts.reviewSha256 = val;
      i += 1;
    } else if (a === '--require-setup') {
      opts.requireSetup = true;
    } else if (a === '--require-portable') {
      opts.requirePortable = true;
    } else if (a === '--unpacked-only') {
      opts.unpackedOnly = true;
    } else if (a === '--allow-runtime-lgpl') {
      opts.allowRuntimeLgpl = true;
    } else if (a === '--json') {
      opts.json = true;
    } else {
      throw new CliUsageError(`未知参数：${a}`);
    }
  }

  opts.mode = opts.mode ?? 'verify';

  if (opts.mode === 'diagnose') {
    if (
      opts.receipt ||
      opts.writeReceipt ||
      opts.reviewSha256 ||
      opts.requireSetup ||
      opts.requirePortable ||
      opts.unpackedOnly
    ) {
      throw new CliUsageError(
        '参数冲突：--diagnose 仅用于只读诊断，不能与 --receipt / --write-receipt / --review-sha256 / --require-setup / --require-portable / --unpacked-only 混用',
      );
    }
  }
  if (opts.unpackedOnly && (opts.requireSetup || opts.requirePortable || opts.setup || opts.portable)) {
    throw new CliUsageError('参数冲突：--unpacked-only 不能与 --setup / --portable / --require-setup / --require-portable 同时指定');
  }
  if (opts.mode === 'audit' && opts.receipt) {
    throw new CliUsageError('参数冲突：--audit 不能与 --receipt 同时指定（请使用 --write-receipt）');
  }
  if (opts.mode === 'verify' && opts.writeReceipt) {
    throw new CliUsageError('参数冲突：--verify 不能与 --write-receipt 同时指定');
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv);
  } catch (error) {
    console.error(`[verify-release-artifact] 参数错误：${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }

  try {
    if (opts.mode === 'diagnose') {
      const report = diagnoseArtifactDirectory({
        rootDir: ROOT_DEFAULT,
        unpackedDir: opts.dir,
        setupPath: opts.setup,
        portablePath: opts.portable,
        policyPath: opts.policy,
        manifestPath: opts.manifest,
        trustedBinariesPath: opts.trustedBinaries,
        expectedPlatform: opts.platform,
        expectedArch: opts.arch,
      });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `[verify-release-artifact] DIAGNOSE_ONLY (officialReleaseEligible=false) files=${report.fileCount} manifest=${report.fileManifestSha256.slice(0, 12)} setup=${report.setupChecked} portable=${report.portableChecked}`,
        );
      }
      return;
    }

    if (opts.mode === 'audit') {
      const stage1 = defaultVerifyStage1(ROOT_DEFAULT, {
        ...(opts.reviewSha256 ? { digest: opts.reviewSha256 } : {}),
      });
      const unpackedResult = verifyUnpackedArtifact({
        rootDir: ROOT_DEFAULT,
        unpackedDir: opts.dir,
        policyPath: opts.policy,
        manifestPath: opts.manifest,
        trustedBinariesPath: opts.trustedBinaries,
        expectedPlatform: opts.platform,
        expectedArch: opts.arch,
        allowRuntimeLgpl: opts.allowRuntimeLgpl,
      });
      const setupResult = opts.setup
        ? verifySetupAgainstUnpacked({
            rootDir: ROOT_DEFAULT,
            unpackedDir: opts.dir,
            setupPath: opts.setup,
            policyPath: opts.policy,
            manifestPath: opts.manifest,
            trustedBinariesPath: opts.trustedBinaries,
            expectedPlatform: opts.platform,
            expectedArch: opts.arch,
            unpackedResult,
          })
        : null;
      const portableResult = opts.portable
        ? verifyPortableAgainstUnpacked({
            rootDir: ROOT_DEFAULT,
            unpackedDir: opts.dir,
            portablePath: opts.portable,
            policyPath: opts.policy,
            manifestPath: opts.manifest,
            trustedBinariesPath: opts.trustedBinaries,
            expectedPlatform: opts.platform,
            expectedArch: opts.arch,
            unpackedResult,
          })
        : null;
      const receipt = buildArtifactLicenseReceipt({
        head: stage1.head,
        tree: stage1.tree,
        reviewSha256: stage1.digest,
        unpackedResult,
        setupResult,
        portableResult,
        expectedDesktopHashes: stage1.desktop,
      });
      let written = null;
      if (opts.writeReceipt) {
        written = writeArtifactLicenseReceipt(opts.writeReceipt, receipt);
      }
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, receipt, written }, null, 2));
      } else {
        console.log(
          `[verify-release-artifact] PASS head=${receipt.head} files=${receipt.fileCount} manifest=${receipt.fileManifestSha256.slice(0, 12)} setup=${receipt.setupSha256 ? receipt.setupSha256.slice(0, 12) : 'none'} portable=${receipt.portableSha256 ? receipt.portableSha256.slice(0, 12) : 'none'} policy=${receipt.policyId}`,
        );
        if (written) console.log(`[verify-release-artifact] receipt=${written.path} sha256=${written.sha256}`);
      }
      return;
    }

    // 正式验证模式（npm run check:release:artifact）：自动验证 Stage 1 主回审 + win-unpacked + 双包装（除非显式 --unpacked-only）
    const verified = verifyArtifactLicenseReceipt({
      rootDir: ROOT_DEFAULT,
      receiptPath: opts.receipt,
      locked: { ...(opts.reviewSha256 ? { digest: opts.reviewSha256 } : {}) },
      unpackedDir: opts.dir,
      setupPath: opts.setup,
      portablePath: opts.portable,
      policyPath: opts.policy,
      manifestPath: opts.manifest,
      trustedBinariesPath: opts.trustedBinaries,
      expectedPlatform: opts.platform,
      expectedArch: opts.arch,
      allowRuntimeLgpl: opts.allowRuntimeLgpl,
      requireSetup: opts.unpackedOnly ? false : (opts.requireSetup || !opts.portable),
      requirePortable: opts.unpackedOnly ? false : (opts.requirePortable || !opts.setup),
      allowUnpackedOnly: opts.unpackedOnly,
      autoVerifyRecordedPackages: !opts.unpackedOnly,
    });
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, receiptSha256: verified.receiptSha256, receipt: verified.receipt }, null, 2));
    } else {
      console.log(
        `[verify-release-artifact] PASS Stage-2 制品与主回审强绑定核验通过 head=${verified.receipt.head} files=${verified.receipt.fileCount} manifest=${verified.receipt.fileManifestSha256.slice(0, 12)} setup=${verified.liveSetup ? verified.liveSetup.packageSha256.slice(0, 12) : 'skipped'} portable=${verified.livePortable ? verified.livePortable.packageSha256.slice(0, 12) : 'skipped'} review=${verified.stage1.digest.slice(0, 12)} receiptSha256=${verified.receiptSha256.slice(0, 12)}`,
      );
    }
  } catch (error) {
    console.error(`[verify-release-artifact] 拒绝放行：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invoked === path.resolve(SCRIPT_PATH)) {
  main();
}
