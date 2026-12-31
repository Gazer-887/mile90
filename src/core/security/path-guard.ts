import { t } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CoreError, validationError } from '../errors.js';
import {
  win32LockedCreateNewFile,
  win32LockedReadFile,
  win32LockedWriteExistingFile,
} from './win32-handle-guard.js';

export interface PathPolicyConfig {
  storageDir?: string;
  dbPath?: string;
  logsDir?: string;
  configPath?: string;
  credentialsDir?: string;
  vaultPaths?: readonly string[];
  extraProtectedPaths?: readonly string[];
  /** 安装目录及应用数据根：按 L1 审批，只允许逐次放行。 */
  appProtectedRoots?: readonly string[];
  /**
   * 额外可访问根目录（M4 设置页「可访问目录范围」，复核 #127）。
   *
   * 语义是**会话级放行**，不是全局开关：调用方按当前会话把用户选定的目录传进来，
   * 命中任一根即可访问；但**不改变风险级别**——`isCrossWorkspace` 仍为 true，
   * 即这些目录里的写/删仍要过跨工作区审批，不是「进了白名单就免审」。
   *
   * 优先级：**受保护路径永远先拒**（vault/storageDir/凭证/`.git`/`.env*` 等）。
   * `extraRoots` 只扩展「可以碰的范围」，不能用来解锁受保护内容——
   * 否则用户随手加一个包含 vault 的父目录，就把整道闸绕开了。
   */
  extraRoots?: readonly string[];
  /**
   * 永久放行目录（权限体系 V2，`#87` 节点 2）。语义与 `extraRoots` 不同：
   * `extraRoots` 是历史「可读范围」，本批起**自动按 `'ro'` 归并**进这里（绝不静默升 `'rw'`）。
   * 命中 `'ro'` 只放行读/搜索；写/删仍弹四钮审批卡（不再有 `extra_root_readonly` 死墙）。
   */
  permanentExternalRoots?: readonly PermanentExternalRoot[];
  /** 用户自定义高敏路径：命中即 `L1`（全 4 档必弹窗、永不进永久白名单）。 */
  sensitivePaths?: readonly string[];
  /** 用户自定义禁止访问路径：命中即 `L0`（硬拒绝、不弹窗）。 */
  deniedPaths?: readonly string[];
  /** 严格外部读取审批：开启后 `L2` 读取不再直通，回到四钮审批卡。 */
  strictExternalReadApproval?: boolean;
  /**
   * storageDir 下允许作为**只读附件**读取的子目录（应用自己生成的多媒体）。
   * 例：`browser/captures`（浏览器截图）、`pasted-images`（粘贴图片）。
   * 只放行这两个用途；db / logs / credentials / vault 仍全拒。
   */
  attachmentRoots?: readonly string[];
  protectUserSsh?: boolean;
  protectUserCredentialDirs?: boolean;
  blockVaultPaths?: boolean;
}

export interface AncestorInodeRecord {
  path: string;
  dev: bigint;
  ino: bigint;
}

export interface TargetStatRecord {
  dev: bigint;
  ino: bigint;
  size: bigint;
  nlink: bigint;
  isFile: boolean;
  isDirectory: boolean;
}

export interface PathEvaluation {
  ok: boolean;
  reason: string | null;
  rawInput: string;
  normalizedPath: string | null;
  canonicalRealPath: string | null;
  workspaceRootReal: string | null;
  exists: boolean;
  isCrossWorkspace: boolean;
  isProtectedPath: boolean;
  isVaultPath: boolean;
  pathTier?: PathTier;
  /** 是否命中宿主机硬边界或应用自身数据目录（vault / OS 凭证目录 / storageDir / dbPath / logsDir / credentialsDir / configPath）。 */
  isHardHostBoundary: boolean;
  protectedReason: string | null;
  ancestors: AncestorInodeRecord[];
  targetStat: TargetStatRecord | null;
}

export const WINDOWS_FS_SECURITY_LIMITATIONS = {
  platform: process.platform,
  supportsONoFollow: typeof fs.constants.O_NOFOLLOW === 'number',
  supportsWin32AncestorLockAndFinalPath: process.platform === 'win32',
  guarantees: [
    '拒绝空字节、首尾空白、UNC、\\\\?\\ 与 \\\\.\\ 设备命名空间、盘符相对路径、NTFS ADS 冒号、尾部点/空格、保留设备名及 8.3 短名别名漂移',
    'Windows 读写路径通过 Win32 CreateFileW (FILE_FLAG_OPEN_REPARSE_POINT) 逐级持有从 root 到父目录的目录句柄（不共享 FILE_SHARE_DELETE），在内核级锁定祖先目录防止并发重命名/替换为 Junction',
    '逐个句柄调用 GetFileInformationByHandle 校验非 FILE_ATTRIBUTE_REPARSE_POINT 且 NumberOfLinks === 1（拒绝 symlink/junction/hardlink），并调用 GetFinalPathNameByHandleW 核实句柄真实最终路径与预期完全一致',
    '已存在文件写入使用 dwShareMode = 0 排他句柄打开，校验 GetFinalPathNameByHandleW 与同句柄读取校验 beforeContentHash 一致后，通过同一排他句柄写入并 FlushFileBuffers',
    '新建文件在已锁定父目录句柄下以 CREATE_NEW + dwShareMode = 0 + FILE_FLAG_OPEN_REPARSE_POINT 创建并校验 GetFinalPathNameByHandleW 后写入并 FlushFileBuffers',
  ],
  limitations: [
    '已存在文件写入采用同句柄排他写（非 temp+MoveFileExW），断电或进程强杀时若写半途失败会保留截断/部分写入状态（代码显式记录 partialWrite 失败，不伪称断电原子替换）',
    '锁定祖先目录期间若外部进程已持有某祖先目录句柄（含特定共享冲突），CreateFileW 将按 fail-closed 原则直接报错拒绝而非放行',
  ],
} as const;

const RESERVED_DEVICE_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'CONIN$',
  'CONOUT$',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

const SENSITIVE_FILENAMES = new Set([
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'authorized_keys',
  'known_hosts',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'api_database.env',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.crt',
  '.cer',
  '.der',
  '.csr',
  '.kdbx',
  '.db',
  '.sqlite',
  '.sqlite3',
  '.db-wal',
  '.db-shm',
  '.db-journal',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite3-wal',
  '.sqlite3-shm',
]);

const USER_CREDENTIAL_DIR_RULES: readonly { readonly rel: string; readonly label: string }[] = [
  { rel: '.aws', label: '~/.aws' },
  { rel: '.kube', label: '~/.kube' },
  { rel: '.docker', label: '~/.docker' },
  { rel: '.gnupg', label: '~/.gnupg' },
  { rel: '.azure', label: '~/.azure' },
  { rel: '.config/gh', label: '~/.config/gh' },
  { rel: '.config/gcloud', label: '~/.config/gcloud' },
  { rel: '.config/containers', label: '~/.config/containers' },
];

/** 文件名/扩展名命中已知凭证或数据库形态：智能审批据此保持人工确认。 */
export function isSensitiveTargetPath(canonicalPath: string): boolean {
  const base = path.basename(canonicalPath).toLowerCase();
  if (SENSITIVE_FILENAMES.has(base) || base.startsWith('.env')) return true;
  return SENSITIVE_EXTENSIONS.has(path.extname(base));
}

let cachedCredentialDirRules: readonly { canonical: string; label: string }[] | null = null;
let cachedCredentialDirRulesHome: string | null = null;

function getUserCredentialDirRules(): readonly { canonical: string; label: string }[] {
  const home = os.homedir();
  if (!home) {
    return [];
  }
  if (cachedCredentialDirRules !== null && cachedCredentialDirRulesHome === home) {
    return cachedCredentialDirRules;
  }
  const rules: { canonical: string; label: string }[] = [];
  for (const rule of USER_CREDENTIAL_DIR_RULES) {
    const dirPath = path.join(home, rule.rel);
    let canonical: string;
    try {
      canonical = resolveCanonicalAllowingMissingLeaf(dirPath);
    } catch {
      canonical = path.resolve(dirPath);
    }
    rules.push({ canonical, label: rule.label });
  }
  cachedCredentialDirRules = rules;
  cachedCredentialDirRulesHome = home;
  return rules;
}

export function computeContentSha256(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function detectDangerousPathSyntax(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    return 'empty_or_null_byte';
  }

  if (rawPath.trim() !== rawPath) {
    return 'leading_or_trailing_whitespace';
  }

  if (
    rawPath.startsWith('\\\\?\\') ||
    rawPath.startsWith('\\\\.\\') ||
    rawPath.startsWith('//?/') ||
    rawPath.startsWith('//./') ||
    rawPath.startsWith('\\??\\')
  ) {
    return 'windows_device_or_extended_namespace';
  }

  if (rawPath.startsWith('\\\\') || rawPath.startsWith('//')) {
    return 'unc_network_path';
  }

  if (/^[a-zA-Z]:(?![\\/])/.test(rawPath)) {
    return 'windows_drive_relative_path';
  }

  const afterDrive = /^[a-zA-Z]:[\\/]/.test(rawPath) ? rawPath.slice(2) : rawPath;
  if (afterDrive.includes(':')) {
    return 'ntfs_alternate_data_stream_or_colon';
  }

  const segments = afterDrive.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      continue;
    }
    if (/^\.{3,}$/.test(seg)) {
      return 'invalid_multi_dot_segment';
    }
    if (seg.endsWith('.')) {
      return 'trailing_dot_segment';
    }
    if (seg.endsWith(' ')) {
      return 'trailing_space_segment';
    }
    const baseName = seg.split('.')[0]?.toUpperCase() ?? '';
    if (RESERVED_DEVICE_NAMES.has(baseName)) {
      return 'windows_reserved_device_name';
    }
  }

  return null;
}

function normalizeCompareCase(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isSameOrSubPathCanonical(candidatePath: string, rootPath: string): boolean {
  const normCandidate = normalizeCompareCase(candidatePath);
  const normRoot = normalizeCompareCase(rootPath);
  const rel = path.relative(normRoot, normCandidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveCanonicalAllowingMissingLeaf(targetAbs: string): string {
  let cursor = path.resolve(targetAbs);
  const missing: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cursor), ...missing);
    } catch (error) {
      const parent = path.dirname(cursor);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === cursor) throw error;
      if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw error;
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function toTargetStatRecord(st: fs.BigIntStats): TargetStatRecord {
  return {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    nlink: st.nlink,
    isFile: st.isFile(),
    isDirectory: st.isDirectory(),
  };
}

export function classifyProtectedPath(
  canonicalTargetPath: string,
  policy?: PathPolicyConfig,
): { isProtected: boolean; isVault: boolean; isHardHostBoundary: boolean; reason: string | null } {
  const normalizedTarget = normalizeCompareCase(canonicalTargetPath);

  if (policy?.vaultPaths) {
    for (const vault of policy.vaultPaths) {
      if (!vault || !vault.trim()) {
        continue;
      }
      const canonicalVault = resolveCanonicalAllowingMissingLeaf(vault);
      if (isSameOrSubPathCanonical(normalizedTarget, canonicalVault)) {
        return {
          isProtected: true,
          isVault: true,
          isHardHostBoundary: true,
          reason: '命中受保护 Vault 路径',
        };
      }
    }
  }

  if (policy?.storageDir) {
    const canonicalStorage = resolveCanonicalAllowingMissingLeaf(policy.storageDir);
    if (isSameOrSubPathCanonical(normalizedTarget, canonicalStorage)) {
      return {
        isProtected: true,
        isVault: false,
        isHardHostBoundary: true,
        reason: '命中应用私有存储目录（storageDir）',
      };
    }
  }

  if (policy?.dbPath) {
    const dbVariants = [
      policy.dbPath,
      `${policy.dbPath}-wal`,
      `${policy.dbPath}-shm`,
      `${policy.dbPath}-journal`,
    ];
    for (const variant of dbVariants) {
      const canonicalDb = resolveCanonicalAllowingMissingLeaf(variant);
      if (normalizedTarget === normalizeCompareCase(canonicalDb)) {
        return {
          isProtected: true,
          isVault: false,
          isHardHostBoundary: true,
          reason: '命中应用数据库或 WAL/SHM 文件',
        };
      }
    }
  }

  if (policy?.logsDir) {
    const canonicalLogs = resolveCanonicalAllowingMissingLeaf(policy.logsDir);
    if (isSameOrSubPathCanonical(normalizedTarget, canonicalLogs)) {
      return {
        isProtected: true,
        isVault: false,
        isHardHostBoundary: true,
        reason: '命中应用审计与运行日志目录（logsDir）',
      };
    }
  }

  if (policy?.credentialsDir) {
    const canonicalCreds = resolveCanonicalAllowingMissingLeaf(policy.credentialsDir);
    if (isSameOrSubPathCanonical(normalizedTarget, canonicalCreds)) {
      return {
        isProtected: true,
        isVault: false,
        isHardHostBoundary: true,
        reason: '命中应用凭证目录（credentialsDir）',
      };
    }
  }

  if (policy?.configPath) {
    const canonicalCfg = resolveCanonicalAllowingMissingLeaf(policy.configPath);
    if (isSameOrSubPathCanonical(normalizedTarget, canonicalCfg)) {
      return {
        isProtected: true,
        isVault: false,
        isHardHostBoundary: true,
        reason: '命中应用配置文件（configPath）',
      };
    }
  }

  const appProtection = matchAppProtectedRoot(normalizedTarget, policy);
  if (appProtection) {
    return { isProtected: true, isVault: false, isHardHostBoundary: true, reason: appProtection };
  }

  if (policy?.extraProtectedPaths) {
    for (const extra of policy.extraProtectedPaths) {
      if (!extra || !extra.trim()) {
        continue;
      }
      const canonicalExtra = resolveCanonicalAllowingMissingLeaf(extra);
      if (isSameOrSubPathCanonical(normalizedTarget, canonicalExtra)) {
        return {
          isProtected: true,
          isVault: false,
          isHardHostBoundary: true,
          reason: '命中自定义受保护路径',
        };
      }
    }
  }

  const protectSsh = policy?.protectUserSsh ?? true;
  if (protectSsh) {
    const sshDir = resolveCanonicalAllowingMissingLeaf(path.join(os.homedir(), '.ssh'));
    if (isSameOrSubPathCanonical(normalizedTarget, sshDir)) {
      return {
        isProtected: true,
        isVault: false,
        isHardHostBoundary: true,
        reason: '命中用户 SSH 密钥目录（~/.ssh）',
      };
    }
  }

  const protectCredentialDirs = policy?.protectUserCredentialDirs ?? true;
  if (protectCredentialDirs) {
    for (const rule of getUserCredentialDirRules()) {
      if (isSameOrSubPathCanonical(normalizedTarget, rule.canonical)) {
        return {
          isProtected: true,
          isVault: false,
          isHardHostBoundary: true,
          reason: `命中用户凭证目录（${rule.label}）`,
        };
      }
    }
  }

  const segments = normalizedTarget.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '.git') {
      return {
        isProtected: true,
        isVault: false,
        isHardHostBoundary: false,
        reason: '命中 .git 内部受保护目录或文件',
      };
    }
    if (protectSsh && lower === '.ssh') {
      return {
        isProtected: true,
        isVault: false,
        isHardHostBoundary: true,
        reason: '命中 .ssh 受保护目录',
      };
    }
  }

  const baseName = path.basename(normalizedTarget).toLowerCase();
  if (/^\.env($|\.)/.test(baseName)) {
    return {
      isProtected: true,
      isVault: false,
      isHardHostBoundary: false,
      reason: '命中 .env* 环境变量文件',
    };
  }
  if (SENSITIVE_FILENAMES.has(baseName)) {
    return {
      isProtected: true,
      isVault: false,
      isHardHostBoundary: false,
      reason: `命中敏感凭证文件名（${baseName}）`,
    };
  }

  const ext = path.extname(baseName);
  if (
    SENSITIVE_EXTENSIONS.has(ext) ||
    baseName.endsWith('.db-wal') ||
    baseName.endsWith('.db-shm') ||
    baseName.endsWith('.sqlite-wal') ||
    baseName.endsWith('.sqlite-shm') ||
    baseName.endsWith('.sqlite3-wal') ||
    baseName.endsWith('.sqlite3-shm')
  ) {
    return {
      isProtected: true,
      isVault: false,
      isHardHostBoundary: false,
      reason: `命中密钥/证书/数据库受保护后缀（${ext || baseName}）`,
    };
  }

  return { isProtected: false, isVault: false, isHardHostBoundary: false, reason: null };
}

const WORKSPACE_SQLITE_PREVIEW_EXTS = new Set(['.db', '.sqlite', '.sqlite3']);

/**
 * 仅用于用户界面（资源管理器树与只读脱敏 SQLite 预览通道）的分级放行判定：
 * - 不改变 Agent 工具（search_code/read_file/write_file）对 SENSITIVE_EXTENSIONS 的拦截；
 * - 严格放行工作区/可读目录内单纯的 `.db`/`.sqlite`/`.sqlite3`（排除 `-wal/-shm/-journal`、`.env*`、`.git`、`.ssh`）；
 * - 绝对拒绝应用自身数据库、storageDir、Vault、凭证目录与硬件边界路径。
 */
export function isWorkspaceSqlitePreviewAllowed(
  canonicalTargetPath: string,
  policy?: PathPolicyConfig,
): boolean {
  if (!canonicalTargetPath || !canonicalTargetPath.trim()) {
    return false;
  }
  const normalizedTarget = normalizeCompareCase(canonicalTargetPath);
  const baseName = path.basename(normalizedTarget);
  const ext = path.extname(baseName);
  if (!WORKSPACE_SQLITE_PREVIEW_EXTS.has(ext)) {
    return false;
  }
  if (/^\.env($|\.)/.test(baseName) || SENSITIVE_FILENAMES.has(baseName)) {
    return false;
  }
  const segments = normalizedTarget.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '.git' || lower === '.ssh') {
      return false;
    }
  }
  if (policy?.storageDir) {
    const canonicalStorage = resolveCanonicalAllowingMissingLeaf(policy.storageDir);
    if (isSameOrSubPathCanonical(normalizedTarget, canonicalStorage)) {
      return false;
    }
  }
  const cls = classifyProtectedPath(canonicalTargetPath, policy);
  return !cls.isVault && !cls.isHardHostBoundary;
}

function segmentsMatch(expected: string, actual: string): boolean {
  if (process.platform === 'win32') {
    return expected.toLowerCase() === actual.toLowerCase();
  }
  return expected === actual;
}

function walkSubpathValidatingNoLinks(
  baseReal: string,
  relSegments: readonly string[],
): {
  ok: boolean;
  reason: string | null;
  canonicalRealPath: string | null;
  exists: boolean;
  ancestors: AncestorInodeRecord[];
  targetStat: TargetStatRecord | null;
} {
  let rootLstat: fs.BigIntStats;
  try {
    rootLstat = fs.lstatSync(baseReal, { bigint: true });
  } catch {
    return {
      ok: false,
      reason: 'base_root_missing',
      canonicalRealPath: null,
      exists: false,
      ancestors: [],
      targetStat: null,
    };
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    return {
      ok: false,
      reason: 'base_root_is_link_or_not_directory',
      canonicalRealPath: null,
      exists: false,
      ancestors: [],
      targetStat: null,
    };
  }

  const ancestors: AncestorInodeRecord[] = [
    { path: baseReal, dev: rootLstat.dev, ino: rootLstat.ino },
  ];

  if (relSegments.length === 0) {
    return {
      ok: true,
      reason: null,
      canonicalRealPath: baseReal,
      exists: true,
      ancestors,
      targetStat: toTargetStatRecord(rootLstat),
    };
  }

  let cursor = baseReal;
  let targetStat: TargetStatRecord | null = null;

  for (let i = 0; i < relSegments.length; i += 1) {
    const seg = relSegments[i]!;
    const candidateNext = path.join(cursor, seg);
    const isLast = i === relSegments.length - 1;

    let st: fs.BigIntStats;
    try {
      st = fs.lstatSync(candidateNext, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        const remaining = relSegments.slice(i);
        const fullMissingPath = path.join(cursor, ...remaining);
        return {
          ok: true,
          reason: null,
          canonicalRealPath: fullMissingPath,
          exists: false,
          ancestors,
          targetStat: null,
        };
      }
      return {
        ok: false,
        reason: `lstat_failed:${code ?? 'unknown'}`,
        canonicalRealPath: null,
        exists: false,
        ancestors,
        targetStat: null,
      };
    }

    if (st.isSymbolicLink()) {
      return {
        ok: false,
        reason: 'symlink_or_junction_detected',
        canonicalRealPath: null,
        exists: true,
        ancestors,
        targetStat: null,
      };
    }

    const realNext = fs.realpathSync.native(candidateNext);
    const realBaseName = path.basename(realNext);
    if (!segmentsMatch(seg, realBaseName)) {
      return {
        ok: false,
        reason: 'short_name_or_reparse_alias_mismatch',
        canonicalRealPath: realNext,
        exists: true,
        ancestors,
        targetStat: null,
      };
    }

    if (!isSameOrSubPathCanonical(realNext, baseReal)) {
      return {
        ok: false,
        reason: 'outside_root_after_realpath',
        canonicalRealPath: realNext,
        exists: true,
        ancestors,
        targetStat: null,
      };
    }

    if (!isLast) {
      if (!st.isDirectory()) {
        return {
          ok: false,
          reason: 'non_directory_ancestor',
          canonicalRealPath: realNext,
          exists: true,
          ancestors,
          targetStat: null,
        };
      }
      ancestors.push({ path: realNext, dev: st.dev, ino: st.ino });
    } else {
      if (st.isFile() && st.nlink > 1n) {
        return {
          ok: false,
          reason: 'hardlink_not_allowed',
          canonicalRealPath: realNext,
          exists: true,
          ancestors,
          targetStat: toTargetStatRecord(st),
        };
      }
      targetStat = toTargetStatRecord(st);
    }

    cursor = realNext;
  }

  return {
    ok: true,
    reason: null,
    canonicalRealPath: cursor,
    exists: true,
    ancestors,
    targetStat,
  };
}

/**
 * Windows 下把 Git Bash / POSIX 风格的单盘符绝对路径归一化为盘符路径。
 *
 * 背景（D5）：模型常把 `pwd` 的 POSIX 输出（`/f/Jiushililu-Test`）原样当 cwd 传回；
 * 若直接交给 `path.resolve`，Windows 会把它当成「当前盘根下的 f 目录」，
 * 得到 `F:\f\Jiushililu-Test` —— 执行目录漂移，还会误判成跨工作区。
 *
 * 规则（刻意收窄）：只认首段为单个字母的 `/x`、`/x/...`（`/f/foo` → `F:\foo`、`/f` → `F:\`）。
 * - `/usr/bin` 这类首段非单字母的保持原样（Windows 上无意义，交给既有语法闸处理）；
 * - `//server/...`（UNC）保持原样，仍由 `detectDangerousPathSyntax` 拒绝；
 * - 非 win32 平台原样返回，不改变 POSIX 语义。
 */
export function normalizeWindowsPosixDrivePath(input: string): string {
  if (process.platform !== 'win32') {
    return input;
  }
  if (!input.startsWith('/') || input.startsWith('//')) {
    return input;
  }
  const match = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(input);
  if (!match) {
    return input;
  }
  const drive = match[1]!.toUpperCase();
  const rest = match[2];
  if (rest === undefined || rest === '') {
    return `${drive}:\\`;
  }
  // 剩余段统一成反斜杠：审批与执行看到的是一条标准 Windows 路径。
  return `${drive}:\\${rest.split('/').join('\\')}`;
}

export function evaluatePath(
  rawInput: string,
  workspaceRoot: string,
  policy?: PathPolicyConfig,
): PathEvaluation {
  // D5：先归一化 POSIX 风格盘符路径，再走后续所有解析；
  // 归一化后的值同时进入返回对象，审批与执行看到的是真实目标目录。
  rawInput = normalizeWindowsPosixDrivePath(rawInput);
  const inputSyntax = detectDangerousPathSyntax(rawInput);
  if (inputSyntax) {
    return {
      ok: false,
      reason: inputSyntax,
      rawInput,
      normalizedPath: null,
      canonicalRealPath: null,
      workspaceRootReal: null,
      exists: false,
      isCrossWorkspace: false,
      isProtectedPath: false,
      isVaultPath: false,
      isHardHostBoundary: false,
      protectedReason: null,
      ancestors: [],
      targetStat: null,
    };
  }

  const rootSyntax = detectDangerousPathSyntax(workspaceRoot);
  if (rootSyntax) {
    return {
      ok: false,
      reason: `invalid_workspace_root:${rootSyntax}`,
      rawInput,
      normalizedPath: null,
      canonicalRealPath: null,
      workspaceRootReal: null,
      exists: false,
      isCrossWorkspace: false,
      isProtectedPath: false,
      isVaultPath: false,
      isHardHostBoundary: false,
      protectedReason: null,
      ancestors: [],
      targetStat: null,
    };
  }

  let workspaceRootReal: string;
  try {
    const absRoot = path.resolve(workspaceRoot);
    workspaceRootReal = fs.realpathSync.native(absRoot);
    const rootStat = fs.lstatSync(workspaceRootReal, { bigint: true });
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return {
        ok: false,
        reason: 'workspace_root_not_real_directory',
        rawInput,
        normalizedPath: null,
        canonicalRealPath: null,
        workspaceRootReal: null,
        exists: false,
        isCrossWorkspace: false,
        isProtectedPath: false,
        isVaultPath: false,
        isHardHostBoundary: false,
        protectedReason: null,
        ancestors: [],
        targetStat: null,
      };
    }
  } catch {
    return {
      ok: false,
      reason: 'workspace_root_unreachable',
      rawInput,
      normalizedPath: null,
      canonicalRealPath: null,
      workspaceRootReal: null,
      exists: false,
      isCrossWorkspace: false,
      isProtectedPath: false,
      isVaultPath: false,
      isHardHostBoundary: false,
      protectedReason: null,
      ancestors: [],
      targetStat: null,
    };
  }

  const resolvedAbs = path.isAbsolute(rawInput)
    ? path.resolve(rawInput)
    : path.resolve(workspaceRootReal, rawInput);

  const resolvedSyntax = detectDangerousPathSyntax(resolvedAbs);
  if (resolvedSyntax) {
    return {
      ok: false,
      reason: resolvedSyntax,
      rawInput,
      normalizedPath: resolvedAbs,
      canonicalRealPath: null,
      workspaceRootReal,
      exists: false,
      isCrossWorkspace: false,
      isProtectedPath: false,
      isVaultPath: false,
      isHardHostBoundary: false,
      protectedReason: null,
      ancestors: [],
      targetStat: null,
    };
  }

  const insideRootLexical = isSameOrSubPathCanonical(resolvedAbs, workspaceRootReal);
  if (insideRootLexical) {
    const rel = path.relative(workspaceRootReal, resolvedAbs);
    const relSegments = rel === '' ? [] : rel.split(/[\\/]+/).filter(Boolean);
    const walk = walkSubpathValidatingNoLinks(workspaceRootReal, relSegments);

    if (!walk.ok || !walk.canonicalRealPath) {
      const bestEffortReal = walk.canonicalRealPath ?? resolvedAbs;
      const cls = classifyProtectedPath(bestEffortReal, policy);
      return {
        ok: false,
        reason: walk.reason ?? 'path_walk_failed',
        rawInput,
        normalizedPath: resolvedAbs,
        canonicalRealPath: walk.canonicalRealPath,
        workspaceRootReal,
        exists: walk.exists,
        isCrossWorkspace: !isSameOrSubPathCanonical(bestEffortReal, workspaceRootReal),
        isProtectedPath: cls.isProtected,
        isVaultPath: cls.isVault,
        isHardHostBoundary: cls.isHardHostBoundary,
        protectedReason: cls.reason,
        ancestors: walk.ancestors,
        targetStat: walk.targetStat,
      };
    }

    const cls = evaluateProtection(walk.canonicalRealPath, workspaceRootReal, policy);
    return {
      ok: true,
      reason: null,
      rawInput,
      normalizedPath: walk.canonicalRealPath,
      canonicalRealPath: walk.canonicalRealPath,
      workspaceRootReal,
      exists: walk.exists,
      isCrossWorkspace: false,
      isProtectedPath: cls.isProtected,
      isVaultPath: cls.isVault,
      pathTier: cls.tier,
      isHardHostBoundary: cls.isHardHostBoundary,
      protectedReason: cls.reason,
      ancestors: walk.ancestors,
      targetStat: walk.targetStat,
    };
  }

  const parsed = path.parse(resolvedAbs);
  const driveRoot = parsed.root;
  const relFromDrive = resolvedAbs.slice(driveRoot.length);
  const segs = relFromDrive.split(/[\\/]+/).filter(Boolean);
  const walkCross = walkSubpathValidatingNoLinks(driveRoot, segs);
  const bestReal = walkCross.canonicalRealPath ?? resolvedAbs;
  const cls = evaluateProtection(bestReal, workspaceRootReal, policy);

  /**
   * 额外可访问根（M4 设置页「可访问目录范围」，复核 #127 → #135 产品口径修订）。
   *
   * 产品意图：用户在设置页显式放行的额外目录可直接读取或按规则访问，
   * 否则那个控件就是假生效。所以命中后 `isCrossWorkspace = false`——
   * 读写不再按跨工作区升级审批。但两件事**绝不退让**：
   *
   * 1. **受保护判定绝对优先**：`classifyProtectedPath` 的结果原样带出去。
   *    gate 层的 vault 专属拒绝（「已按安全策略全量阻断读取」）必须先于此生效，
   *    所以这里**不改 `ok`**（我第一版改成 `ok:false / protected_path`，立刻打红两条既有用例）。
   *    白名单目录里嵌套的 vault / `.env` 因此仍然全拒——「放行一个目录」不等于
   *    「放行它里面的一切」。
   * 2. **会话权限档本身的审批照走**：`ask` 档写入仍然要问。
   *    `isCrossWorkspace=false` 只免除「跨区升级」那一层，不免除会话权限档——
   *    白名单是「允许碰」，不是「免审批」。
   */
  if (!walkCross.ok || !walkCross.canonicalRealPath) {
    return {
      ok: false,
      reason: walkCross.reason ?? 'cross_workspace_path_walk_failed',
      rawInput,
      normalizedPath: resolvedAbs,
      canonicalRealPath: walkCross.canonicalRealPath,
      workspaceRootReal,
      exists: walkCross.exists,
      // 走查失败时不给白名单兜底：连真实路径都确认不了，不该按「用户允许」放行。
      isCrossWorkspace: true,
      isProtectedPath: cls.isProtected,
      isVaultPath: cls.isVault,
      pathTier: cls.tier,
      isHardHostBoundary: cls.isHardHostBoundary,
      protectedReason: cls.reason,
      ancestors: walkCross.ancestors,
      targetStat: walkCross.targetStat,
    };
  }

  return {
    ok: true,
    reason: null,
    rawInput,
    normalizedPath: walkCross.canonicalRealPath,
    canonicalRealPath: walkCross.canonicalRealPath,
    workspaceRootReal,
    exists: walkCross.exists,
    /**
     * `isCrossWorkspace` **只如实回答「是否越出会话工作区」这个事实**，不被白名单改写（复核 #186/#190）。
     *
     * 我先前把它改成 `!extraRootHit` 是错的：那等于让白名单去篡改一个**事实字段**。
     * 后果不是「更宽松」，而是**判据消失**——调用方再也无法区分「本来就在工作区里」与
     * 「越界了但用户放行了」，两者都被报成 false。审核摘要、审计记录、界面提示全部失真，
     * 也无法再写出「反证白名单不改变 isCrossWorkspace」这种断言。
     *
     * 免跨区升级的正确位置在**闸层**（`ExecutionGate` 的审批档位判定）：
     * 那里才是「要不要升级审批」的决策点，可以同时问 `isCrossWorkspace` 与 `isExtraRootAllowlisted`
     * 两个正交事实。存储层只报事实，策略层做取舍——这条分界不能倒过来。
     */
    isCrossWorkspace: true,
    isProtectedPath: cls.isProtected,
    isVaultPath: cls.isVault,
    pathTier: cls.tier,
    isHardHostBoundary: cls.isHardHostBoundary,
    // 受保护理由只来自受保护判定，不掺白名单标记（否则「为什么被拒」会被白名单污染）。
    protectedReason: cls.reason,
    ancestors: walkCross.ancestors,
    targetStat: walkCross.targetStat,
  };
}

/**
 * 该路径是否命中「额外可访问根」白名单（M4 设置页「可访问目录范围」）。
 *
 * 用途：给调用方一个**可读判据**区分「用户允许的目录」与「完全越界」，
 * 用于审批摘要（`extra_root` vs `cross_workspace`）与界面提示，不改变安全判定本身。
 * 命中**不等于放行**：受保护路径仍先拒，跨工作区仍要审批。
 */
export function isExtraRootAllowlisted(
  canonicalPath: string,
  policy?: PathPolicyConfig,
): boolean {
  const roots = policy?.extraRoots ?? [];
  for (const root of roots) {
    if (!root || !root.trim()) continue;
    let canonicalRoot: string;
    try {
      canonicalRoot = resolveCanonicalAllowingMissingLeaf(root);
    } catch {
      continue;
    }
    if (isSameOrSubPathCanonical(canonicalPath, canonicalRoot)) return true;
  }
  return false;
}

// ───────────────────────── 权限体系 V2 · 四级确定性路径分层 ─────────────────────────
//
// 判定优先级严格 `L0 > L1 > L3 > L2`（不变量 2）：父目录获批**永不**隐式解锁其子目录内的
// L0/L1 目标——因为分层是对**目标本身**求值，父授权只影响「L2 是否已被放行」这一层。
//
// 与 `classifyProtectedPath` 的关系：那是 V1 的「受保护」事实判定，**原样保留**（既有闸层
// 分支与 2,121 条基线用例依赖它的口径）。本分层是 V2 新增的**策略**判定，两者正交：
// 闸层先看分层决定「问不问 / 能不能永久」，再用 V1 事实字段决定「受保护文案与脱敏」。

/** 路径分层：`L0` 物理死区 / `L1` 高敏 / `L2` 工作区外普通 / `L3` 当前工作区。 */
export type PathTier = 'L0' | 'L1' | 'L2' | 'L3';

/** 授权范围：只读 / 读写。 */
export type GrantAccess = 'ro' | 'rw';

/** 永久放行目录条目（`settings.json` 的 `permanentExternalRoots`）。 */
export interface PermanentExternalRoot {
  path: string;
  access: GrantAccess;
}

export interface PathTierClassification {
  tier: PathTier;
  /** 目标真实路径（已过 `realpath`，防 NTFS Junction / Symlink 逃逸）。 */
  canonicalPath: string;
  workspaceRootReal: string | null;
  /** 目标是否落在当前工作区内（纯事实，不被任何白名单改写）。 */
  insideWorkspace: boolean;
  reason: string | null;
  /** 该目标是否允许进永久白名单：L0/L1 与工作区内一律 false。 */
  allowPermanentGrant: boolean;
}

/** Windows 物理死区：系统目录，全档硬拒绝、不弹窗。 */
const L0_WINDOWS_SYSTEM_DIRS = [
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
] as const;

/** 位于当前工作区**之外**时才算高敏的用户个人文件夹。 */
const L1_PERSONAL_DIR_NAMES = [
  'Desktop',
  'Documents',
  'Downloads',
  'Pictures',
  'Videos',
  'OneDrive',
] as const;

/** 浏览器与 IM 配置目录名（无论落在哪都算高敏）。 */
const L1_APP_CONFIG_DIR_NAMES = [
  'User Data',
  'WeChat Files',
  'Tencent Files',
  'Telegram',
  'Discord',
] as const;

/** 全局硬密钥后缀：位置无关，命中即 L1（工作区内也一样）。 */
const L1_HARD_KEY_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
]);

const DEVELOPMENT_FILE = /^\.env|\.db(?:-(?:wal|shm|journal))?$|\.sqlite[^.]*$/;

/** 项目根标记：`anchorGrantRoot` 向上锚定的停止条件。 */
const PROJECT_ROOT_MARKERS = [
  '.git',
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
] as const;

function canonicalizeForTier(target: string): string {
  const normalized = normalizeWindowsPosixDrivePath(target);
  if (detectDangerousPathSyntax(normalized) || !path.isAbsolute(normalized)) {
    throw new CoreError('VALIDATION_ERROR', '授权路径必须是有效的绝对路径', {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.grantAbsolutePathRequired'),
    });
  }
  return resolveCanonicalAllowingMissingLeaf(normalized);
}

function policyRootsToCanonical(roots: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const root of roots ?? []) {
    if (typeof root !== 'string' || !root.trim()) continue;
    out.push(canonicalizeForTier(root));
  }
  return out;
}

/** L0 目录判定：应用自护目录、系统目录与用户 `deniedPaths`。 */
function matchL0Root(canonical: string, policy?: PathPolicyConfig): string | null {
  if (policy?.storageDir && isSameOrSubPathCanonical(canonical, canonicalizeForTier(policy.storageDir))) {
    return '命中应用私有存储目录（storageDir）';
  }
  if (policy?.dbPath) {
    for (const variant of [
      policy.dbPath,
      `${policy.dbPath}-wal`,
      `${policy.dbPath}-shm`,
      `${policy.dbPath}-journal`,
    ]) {
      if (normalizeCompareCase(canonical) === normalizeCompareCase(canonicalizeForTier(variant))) {
        return '命中应用数据库或 WAL/SHM 文件';
      }
    }
  }
  for (const [value, label] of [
    [policy?.credentialsDir, '命中应用凭证目录（credentialsDir）'],
    [policy?.logsDir, '命中应用审计与运行日志目录（logsDir）'],
    [policy?.configPath, '命中应用配置文件（configPath）'],
  ] as const) {
    if (value && isSameOrSubPathCanonical(canonical, canonicalizeForTier(value))) return label;
  }
  for (const denied of policyRootsToCanonical(policy?.deniedPaths)) {
    if (isSameOrSubPathCanonical(canonical, denied)) return '命中用户禁止访问路径（deniedPaths）';
  }
  if (process.platform === 'win32') {
    for (const sysDir of L0_WINDOWS_SYSTEM_DIRS) {
      if (isSameOrSubPathCanonical(canonical, canonicalizeForTier(sysDir))) {
        return `命中系统目录（${sysDir}）`;
      }
    }
  }
  return null;
}

/**
 * L1 目录判定（不含文件名规则）：凭证库、用户凭证目录、浏览器/IM 配置、
 * 工作区外的个人文件夹与用户 `sensitivePaths`。
 */
function matchL1Root(
  canonical: string,
  insideWorkspace: boolean,
  policy?: PathPolicyConfig,
  attachmentStorageRoot?: string,
): string | null {
  for (const vault of policyRootsToCanonical(policy?.vaultPaths)) {
    if (isSameOrSubPathCanonical(canonical, vault)) return '命中受保护 Vault 路径';
  }
  const appRoot = matchAppProtectedRoot(canonical, policy);
  if (appRoot) return appRoot;
  for (const extra of policyRootsToCanonical(policy?.extraProtectedPaths)) {
    if (isSameOrSubPathCanonical(canonical, extra)) return '命中自定义受保护路径';
  }
  for (const sensitive of policyRootsToCanonical(policy?.sensitivePaths)) {
    if (isSameOrSubPathCanonical(canonical, sensitive)) return '命中用户高敏路径（sensitivePaths）';
  }

  const home = os.homedir();
  if (home) {
    const credentialRules = policy?.protectUserCredentialDirs === false ? [] : USER_CREDENTIAL_DIR_RULES;
    const sshRules = policy?.protectUserSsh === false ? [] : [{ rel: '.ssh', label: '~/.ssh' }];
    for (const rule of [...sshRules, ...credentialRules]) {
      const dir = canonicalizeForTier(path.join(home, rule.rel));
      if (isSameOrSubPathCanonical(canonical, dir)) return `命中用户凭证目录（${rule.label}）`;
    }
    if (!insideWorkspace) {
      for (const name of L1_PERSONAL_DIR_NAMES) {
        const dir = canonicalizeForTier(path.join(home, name));
        if (isSameOrSubPathCanonical(canonical, dir)) return `命中工作区外用户个人文件夹（${name}）`;
      }
    }
  }
  for (const key of ['APPDATA', 'LOCALAPPDATA'] as const) {
    const root = process.env[key];
    if (!root) continue;
    const canonicalRoot = canonicalizeForTier(root);
    if (isSameOrSubPathCanonical(canonical, canonicalRoot) &&
        (!attachmentStorageRoot || !isSameOrSubPathCanonical(attachmentStorageRoot, canonicalRoot))) {
      return `命中应用配置目录（${key}）`;
    }
  }

  const segments = canonical.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (L1_APP_CONFIG_DIR_NAMES.some((name) => name.toLowerCase() === seg.toLowerCase())) {
      return `命中浏览器/IM 配置目录（${seg}）`;
    }
  }
  return null;
}

/** L1 文件名规则：全局硬密钥（位置无关）+ 仅工作区外生效的 `.env*`/`*.db`/`*.sqlite*`。 */
function matchL1FileName(canonical: string, insideWorkspace: boolean): string | null {
  const baseName = path.basename(canonical).toLowerCase();
  if (SENSITIVE_FILENAMES.has(baseName)) return `命中全局硬密钥文件名（${baseName}）`;
  const ext = path.extname(baseName);
  if (L1_HARD_KEY_EXTENSIONS.has(ext)) return `命中全局硬密钥后缀（${ext}）`;
  if (!insideWorkspace && DEVELOPMENT_FILE.test(baseName)) return '命中工作区外环境变量或数据库文件';
  return null;
}

/**
 * 确定性四级路径分层（先 `realpath`，防 NTFS Junction / Symlink 逃逸）。
 *
 * 优先级 `L0 > L1 > L3 > L2`：高敏判定永远先于「在工作区内/外」这个位置事实，
 * 所以工作区里的 `id_rsa` 仍是 L1（不因「在我的项目里」而降级）。
 */
export function classifyPathTier(
  targetPath: string,
  workspaceRoot: string,
  policy?: PathPolicyConfig,
): PathTierClassification {
  const workspaceRootReal = workspaceRoot ? canonicalizeForTier(workspaceRoot) : null;
  const normalized = normalizeWindowsPosixDrivePath(targetPath);
  if (detectDangerousPathSyntax(normalized)) throw new CoreError('VALIDATION_ERROR', '路径格式无效', {
    recoverable: true,
    displayMessage: () => t('errors.coreTools.invalidPathFormat'),
  });
  const canonicalPath = canonicalizeForTier(path.resolve(workspaceRootReal ?? '.', normalized));
  return classifyCanonicalPathTier(canonicalPath, workspaceRootReal, policy);
}

function classifyCanonicalPathTier(
  canonicalPath: string,
  workspaceRootReal: string | null,
  policy?: PathPolicyConfig,
  attachmentStorageRoot?: string,
): PathTierClassification {
  const insideWorkspace =
    workspaceRootReal !== null && isSameOrSubPathCanonical(canonicalPath, workspaceRootReal);

  const l0 = matchL0Root(canonicalPath, policy);
  if (l0) {
    return {
      tier: 'L0',
      canonicalPath,
      workspaceRootReal,
      insideWorkspace,
      reason: l0,
      allowPermanentGrant: false,
    };
  }

  const l1 =
    matchL1Root(canonicalPath, insideWorkspace, policy, attachmentStorageRoot) ??
    matchL1FileName(canonicalPath, insideWorkspace);
  if (l1) {
    return {
      tier: 'L1',
      canonicalPath,
      workspaceRootReal,
      insideWorkspace,
      reason: l1,
      allowPermanentGrant: false,
    };
  }

  return {
    tier: insideWorkspace ? 'L3' : 'L2',
    canonicalPath,
    workspaceRootReal,
    insideWorkspace,
    reason: null,
    allowPermanentGrant: !insideWorkspace,
  };
}

function evaluateProtection(
  canonical: string,
  workspace: string,
  policy?: PathPolicyConfig,
  attachmentStorageRoot?: string,
) {
  const tier = classifyCanonicalPathTier(canonical, workspace, policy, attachmentStorageRoot);
  const legacy = classifyProtectedPath(canonical, policy);
  const development = tier.insideWorkspace && DEVELOPMENT_FILE.test(path.basename(canonical).toLowerCase());
  return {
    tier: tier.tier,
    isProtected: tier.tier === 'L0' || tier.tier === 'L1' || legacy.isProtected || development,
    isVault: legacy.isVault,
    isHardHostBoundary: tier.tier === 'L0' || legacy.isHardHostBoundary,
    reason: legacy.reason ?? tier.reason ?? (development ? '命中工作区内环境变量或数据库文件' : null),
  };
}

export function evaluateAttachmentPath(
  rawPath: string,
  workspaceRoot: string,
  policy?: PathPolicyConfig,
): PathEvaluation & { requiresImage?: true } {
  const evaluation = evaluatePath(rawPath, workspaceRoot, policy);
  const { canonicalRealPath, workspaceRootReal } = evaluation;
  if (!evaluation.ok || !evaluation.exists || !canonicalRealPath || !workspaceRootReal ||
      !evaluation.targetStat?.isFile || !policy?.storageDir || !policy.attachmentRoots?.length) {
    return evaluation;
  }

  const storageRoot = canonicalizeForTier(policy.storageDir);
  const isAllowedAttachmentRoot = policy.attachmentRoots.some((entry) => {
    const registered = path.resolve(storageRoot, entry);
    const root = canonicalizeForTier(registered);
    return isSameOrSubPathCanonical(root, storageRoot) &&
      normalizeCompareCase(root) !== normalizeCompareCase(storageRoot) &&
      normalizeCompareCase(root) === normalizeCompareCase(registered) &&
      normalizeCompareCase(canonicalRealPath) !== normalizeCompareCase(root) &&
      isSameOrSubPathCanonical(canonicalRealPath, root);
  });
  if (!isAllowedAttachmentRoot) return evaluation;

  // 只排除涵盖整个 storageDir 的应用保护根。其余保护规则仍参与判定。
  const protection = evaluateProtection(canonicalRealPath, workspaceRootReal, {
    ...policy,
    storageDir: undefined,
    appProtectedRoots: policyRootsToCanonical(policy.appProtectedRoots)
      .filter((root) => !isSameOrSubPathCanonical(storageRoot, root)),
  }, storageRoot);
  return {
    ...evaluation,
    requiresImage: true,
    pathTier: protection.tier,
    isProtectedPath: protection.isProtected,
    isVaultPath: protection.isVault,
    isHardHostBoundary: protection.isHardHostBoundary,
    protectedReason: protection.reason,
  };
}

/** 内容检索启动前排除可定位的保护树，逐项复核仍使用同一分层。 */
export function restrictedSearchRoots(workspace: string, policy?: PathPolicyConfig): string[] {
  const home = os.homedir();
  const roots = [
    policy?.storageDir, policy?.dbPath, policy?.credentialsDir, policy?.logsDir, policy?.configPath,
    ...policy?.deniedPaths ?? [], ...policy?.sensitivePaths ?? [],
    ...policy?.vaultPaths ?? [], ...policy?.extraProtectedPaths ?? [], ...policy?.appProtectedRoots ?? [],
    ...process.platform === 'win32' ? L0_WINDOWS_SYSTEM_DIRS : [],
    process.env.APPDATA, process.env.LOCALAPPDATA,
    ...home ? ['.ssh', ...USER_CREDENTIAL_DIR_RULES.map((rule) => rule.rel)].map((rel) => path.join(home, rel)) : [],
    ...home ? L1_PERSONAL_DIR_NAMES.map((name) => path.join(home, name))
      .filter((root) => !isSameOrSubPathCanonical(root, workspace) && !isSameOrSubPathCanonical(workspace, root)) : [],
  ];
  return [...new Set(roots.flatMap((root) => root?.trim() ? [path.resolve(root), canonicalizeForTier(root)] : []))];
}

export function isProtectedSearchEntry(canonical: string, workspace: string | null, policy?: PathPolicyConfig): boolean {
  return evaluateProtection(canonical, workspace ?? '', policy).isProtected;
}

export interface ProhibitedGrantRootVerdict {
  prohibited: boolean;
  reason: string | null;
}

function matchAppProtectedRoot(canonical: string, policy?: PathPolicyConfig): string | null {
  return policyRootsToCanonical(policy?.appProtectedRoots)
    .some((root) => isSameOrSubPathCanonical(canonical, root))
    ? '命中应用安装或数据目录' : null;
}

/**
 * 禁止批量/永久授权的根校验（不变量 3）：盘符根、用户主目录根、系统目录与任意 L0/L1 目录。
 *
 * 只看**目录形态**的高敏判定（不套文件名规则）：授权根是一个目录，套 `.env`/`*.pem`
 * 这类文件名规则会把「根目录叫 `keys`」误判成高敏。
 */
export function isProhibitedGrantRoot(
  canonicalDir: string,
  policy?: PathPolicyConfig,
  singleTarget = false,
): ProhibitedGrantRootVerdict {
  const abs = canonicalizeForTier(canonicalDir);
  if (abs === path.parse(abs).root) {
    return { prohibited: true, reason: '盘符根目录不允许授权' };
  }
  const home = os.homedir();
  if (home && normalizeCompareCase(abs) === normalizeCompareCase(canonicalizeForTier(home))) {
    return { prohibited: true, reason: '用户主目录根不允许授权' };
  }
  const l0 = matchL0Root(abs, policy) ?? matchAppProtectedRoot(abs, policy);
  if (l0) return { prohibited: true, reason: l0 };
  const l1 = singleTarget ? null : matchL1Root(abs, false, policy) ?? matchL1FileName(abs, false);
  if (l1) return { prohibited: true, reason: l1 };
  return { prohibited: false, reason: null };
}

export interface GrantRootAnchor {
  root: string;
  tier: PathTier;
  allowPermanentGrant: boolean;
}

function hasProjectMarker(dir: string): boolean {
  return PROJECT_ROOT_MARKERS.some((marker) => fs.existsSync(path.join(dir, marker)));
}

/**
 * 授权根锚定：`L2` 向上找最近项目根（无标记取父目录），`L1`/`L0` 永不向上锚定。
 *
 * 绝不落到盘符根 / 用户主目录根 / 工作区根：候选根被禁授时**降级为单目标**，
 * 而不是「退一步给个更大的根」——那正是要堵的过宽授权。
 */
export function anchorGrantRoot(
  targetCanonical: string,
  workspaceRoot: string,
  policy?: PathPolicyConfig,
): GrantRootAnchor {
  const cls = classifyPathTier(targetCanonical, workspaceRoot, policy);
  if (cls.tier === 'L0' || cls.tier === 'L1') {
    return { root: cls.canonicalPath, tier: cls.tier, allowPermanentGrant: false };
  }
  if (cls.tier === 'L3') {
    return {
      root: cls.workspaceRootReal ?? cls.canonicalPath,
      tier: 'L3',
      allowPermanentGrant: false,
    };
  }

  const target = cls.canonicalPath;
  const directory = fs.statSync(target, { throwIfNoEntry: false })?.isDirectory();
  const fallback = directory ? target : path.dirname(target);
  const permitted = (root: string) =>
    (!cls.workspaceRootReal || normalizeCompareCase(root) !== normalizeCompareCase(cls.workspaceRootReal)) &&
    !isProhibitedGrantRoot(root, policy).prohibited;
  if (!permitted(fallback)) return { root: target, tier: 'L2', allowPermanentGrant: false };
  for (let cursor = fallback; permitted(cursor); cursor = path.dirname(cursor)) {
    if (hasProjectMarker(cursor)) return { root: cursor, tier: 'L2', allowPermanentGrant: true };
  }
  return { root: fallback, tier: 'L2', allowPermanentGrant: true };
}

/**
 * 命中永久放行目录时返回该条目（最长根优先）；`extraRoots` 按 `'ro'` 参与归并。
 * 返回 null 表示没有任何永久放行覆盖该路径。
 */
export function findPermanentExternalRoot(
  canonicalPath: string,
  policy?: PathPolicyConfig,
): PermanentExternalRoot | null {
  let best: PermanentExternalRoot | null = null;
  const consider = (root: string, access: GrantAccess): void => {
    if (!root?.trim()) return;
    try {
      const canonicalRoot = canonicalizeForTier(root);
      if (!isSameOrSubPathCanonical(canonicalPath, canonicalRoot) || isProhibitedGrantRoot(canonicalRoot, policy).prohibited) return;
      if (!best || canonicalRoot.length > best.path.length) best = { path: canonicalRoot, access };
    } catch {
      // 历史配置中的失效路径不参与授权。
    }
  };
  for (const entry of policy?.permanentExternalRoots ?? []) {
    if (!entry || typeof entry.path !== 'string' || !entry.path.trim()) continue;
    consider(entry.path, entry.access === 'rw' ? 'rw' : 'ro');
  }
  // `extraRoots` 是历史「可读范围」，本批起自动按 'ro' 归并（绝不静默升 'rw'）。
  for (const root of policy?.extraRoots ?? []) consider(root, 'ro');
  return best;
}

export function revalidateAncestors(ancestors: readonly AncestorInodeRecord[]): void {
  for (const anc of ancestors) {
    let st: fs.BigIntStats;
    try {
      st = fs.lstatSync(anc.path, { bigint: true });
    } catch {
      throw new CoreError('APPROVAL_MISMATCH', `路径祖先状态在执行前发生变更或消失：${anc.path}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.ancestorMissing', { path: anc.path }),
      });
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new CoreError('APPROVAL_MISMATCH', `检测到祖先目录被替换为符号链接或非目录（疑似 TOCTOU）：${anc.path}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.ancestorSubstituted', { path: anc.path }),
      });
    }
    if (st.dev !== anc.dev || st.ino !== anc.ino) {
      throw new CoreError('APPROVAL_MISMATCH', `路径祖先 inode 在验证后发生变更（疑似 TOCTOU 替换）：${anc.path}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.ancestorIdentityChanged', { path: anc.path }),
      });
    }
  }
}

export interface SafeReadResult {
  canonicalRealPath: string;
  buffer: Buffer;
  sizeBytes: number;
  sha256: string;
  truncated: boolean;
}

export async function safeReadFileWithHandle(
  evaluation: PathEvaluation,
  maxBytes = 2 * 1024 * 1024,
): Promise<SafeReadResult> {
  if (!evaluation.ok || !evaluation.canonicalRealPath || !evaluation.workspaceRootReal) {
    throw new CoreError('VALIDATION_ERROR', `路径安全校验失败：${evaluation.reason ?? 'unknown'}`, {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.pathSafetyCheckFailed', { reason: evaluation.reason ?? 'unknown' }),
    });
  }
  const targetPath = evaluation.canonicalRealPath;
  if (!evaluation.exists || !evaluation.targetStat) {
    throw new CoreError('VALIDATION_ERROR', `目标文件不存在：${evaluation.canonicalRealPath}`, {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.fileMissing', { path: targetPath }),
    });
  }
  if (!evaluation.targetStat.isFile) {
    throw new CoreError('VALIDATION_ERROR', `目标路径不是普通文件：${evaluation.canonicalRealPath}`, {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.notRegularFile', { path: targetPath }),
    });
  }
  if (evaluation.targetStat.nlink > 1n) {
    const links = evaluation.targetStat.nlink.toString();
    throw new CoreError('VALIDATION_ERROR', `拒绝读取存在多硬链接的文件（nlink=${evaluation.targetStat.nlink}）：${evaluation.canonicalRealPath}`, {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.readMultipleHardLinks', { links: links, path: targetPath }),
    });
  }

  if (process.platform === 'win32') {
    const winRes = await win32LockedReadFile({
      targetCanonical: evaluation.canonicalRealPath,
      workspaceRootReal: evaluation.workspaceRootReal,
      isCrossWorkspace: evaluation.isCrossWorkspace,
      maxBytes,
    });
    return {
      canonicalRealPath: winRes.finalPath,
      buffer: winRes.buffer,
      sizeBytes: winRes.sizeBytes,
      sha256: winRes.sha256,
      truncated: winRes.truncated,
    };
  }

  revalidateAncestors(evaluation.ancestors);
  const expectedDev = evaluation.targetStat.dev;
  const expectedIno = evaluation.targetStat.ino;

  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const fh = await fs.promises.open(targetPath, fs.constants.O_RDONLY | noFollowFlag);
  try {
    const fhStat = await fh.stat({ bigint: true });
    if (!fhStat.isFile()) {
      throw new CoreError('APPROVAL_MISMATCH', `打开的句柄不是普通文件：${targetPath}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.readHandleNotRegularFile', { path: targetPath }),
      });
    }
    if (fhStat.nlink > 1n) {
      throw new CoreError('APPROVAL_MISMATCH', `句柄检测到硬链接（nlink=${fhStat.nlink}），拒绝读取：${targetPath}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.readHandleHardLinks', { links: fhStat.nlink.toString(), path: targetPath }),
      });
    }
    if (fhStat.dev !== expectedDev || fhStat.ino !== expectedIno) {
      throw new CoreError('APPROVAL_MISMATCH', `目标文件 dev/ino 在打开瞬间发生变更（疑似 TOCTOU）：${targetPath}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.readFileIdentityChanged', { path: targetPath }),
      });
    }

    revalidateAncestors(evaluation.ancestors);
    const recheckedReal = fs.realpathSync.native(targetPath);
    if (normalizeCompareCase(recheckedReal) !== normalizeCompareCase(targetPath)) {
      throw new CoreError('APPROVAL_MISMATCH', `打开后真实路径发生漂移（疑似 TOCTOU）：${targetPath}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.readRealPathChanged', { path: targetPath }),
      });
    }

    const totalSize = Number(fhStat.size);
    const toRead = Math.min(totalSize, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    const slice = offset === buf.length ? buf : buf.subarray(0, offset);
    return {
      canonicalRealPath: targetPath,
      buffer: slice,
      sizeBytes: totalSize,
      sha256: computeContentSha256(slice),
      truncated: totalSize > maxBytes,
    };
  } finally {
    await fh.close();
  }
}

export interface SafeWriteResult {
  canonicalRealPath: string;
  operation: 'create' | 'modify';
  beforeHash: string | null;
  afterHash: string;
  bytesWritten: number;
  limitations: readonly string[];
}

function ensureSafeDirectoryChain(
  workspaceRootReal: string,
  targetDirReal: string,
): AncestorInodeRecord[] {
  if (!isSameOrSubPathCanonical(targetDirReal, workspaceRootReal)) {
    throw new CoreError('APPROVAL_DENIED', `拒绝在工作区外隐式创建目录：${targetDirReal}`, {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.createDirectoryOutsideWorkspace', { path: targetDirReal }),
    });
  }
  const rel = path.relative(workspaceRootReal, targetDirReal);
  const segs = rel === '' ? [] : rel.split(/[\\/]+/).filter(Boolean);

  const rootStat = fs.lstatSync(workspaceRootReal, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new CoreError('APPROVAL_MISMATCH', `工作区根目录状态异常：${workspaceRootReal}`, {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.workspaceRootChanged', { path: workspaceRootReal }),
    });
  }
  const chain: AncestorInodeRecord[] = [
    { path: workspaceRootReal, dev: rootStat.dev, ino: rootStat.ino },
  ];

  let cursor = workspaceRootReal;
  for (const seg of segs) {
    const next = path.join(cursor, seg);
    let st: fs.BigIntStats;
    try {
      st = fs.lstatSync(next, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
      revalidateAncestors(chain);
      fs.mkdirSync(next);
      st = fs.lstatSync(next, { bigint: true });
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new CoreError('APPROVAL_MISMATCH', `目录链中包含符号链接或非目录节点：${next}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.invalidDirectoryChain', { path: next }),
      });
    }
    const realNext = fs.realpathSync.native(next);
    if (!segmentsMatch(seg, path.basename(realNext))) {
      throw new CoreError('APPROVAL_MISMATCH', `目录名称发生重解析漂移：${next}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.directoryRealPathChanged', { path: next }),
      });
    }
    chain.push({ path: realNext, dev: st.dev, ino: st.ino });
    cursor = realNext;
  }
  return chain;
}

export async function safeWriteFileWithHandle(
  evaluation: PathEvaluation,
  newContent: Buffer,
  options: {
    expectedBeforeHash: string | null;
    allowCreateDirsInsideWorkspace?: boolean;
    holdLockMs?: number;
  },
): Promise<SafeWriteResult> {
  if (!evaluation.ok || !evaluation.canonicalRealPath || !evaluation.workspaceRootReal) {
    throw new CoreError('VALIDATION_ERROR', `路径安全校验失败：${evaluation.reason ?? 'unknown'}`, {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.pathSafetyCheckFailed', { reason: evaluation.reason ?? 'unknown' }),
    });
  }

  const targetPath = evaluation.canonicalRealPath;
  const afterHash = computeContentSha256(newContent);

  if (process.platform === 'win32') {
    if (evaluation.exists) {
      if (!evaluation.targetStat || !evaluation.targetStat.isFile) {
        throw new CoreError('VALIDATION_ERROR', `目标存在但不是普通文件，拒绝写入：${targetPath}`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.writeNotRegularFile', { path: targetPath }),
        });
      }
      if (evaluation.targetStat.nlink > 1n) {
        const links = evaluation.targetStat.nlink.toString();
        throw new CoreError('APPROVAL_MISMATCH', `目标存在多硬链接（nlink=${evaluation.targetStat.nlink}），拒绝写入：${targetPath}`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.writeMultipleHardLinks', { links: links, path: targetPath }),
        });
      }
      if (options.expectedBeforeHash === null) {
        throw new CoreError('APPROVAL_MISMATCH', `目标已存在，但审批期望为新建文件，审批作废：${targetPath}`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.writeTargetExists', { path: targetPath }),
        });
      }
      const winWrite = await win32LockedWriteExistingFile({
        targetCanonical: targetPath,
        workspaceRootReal: evaluation.workspaceRootReal,
        isCrossWorkspace: evaluation.isCrossWorkspace,
        expectedBeforeHash: options.expectedBeforeHash,
        content: newContent,
        holdLockMs: options.holdLockMs,
      });
      return {
        canonicalRealPath: winWrite.finalPath,
        operation: 'modify',
        beforeHash: winWrite.beforeHash,
        afterHash: winWrite.afterHash,
        bytesWritten: winWrite.bytesWritten,
        limitations: WINDOWS_FS_SECURITY_LIMITATIONS.limitations,
      };
    }

    if (options.expectedBeforeHash !== null) {
      throw new CoreError('APPROVAL_MISMATCH', `目标文件在审批后已消失，审批作废：${targetPath}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.writeTargetMissing', { path: targetPath }),
      });
    }
    const parentDir = path.dirname(targetPath);
    const allowCreateDirs = Boolean(
      options.allowCreateDirsInsideWorkspace && !evaluation.isCrossWorkspace,
    );
    if (!fs.existsSync(parentDir) && !allowCreateDirs) {
      throw new CoreError('VALIDATION_ERROR', `父目录不存在：${parentDir}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.parentDirectoryMissing', { path: parentDir }),
      });
    }
    const winCreate = await win32LockedCreateNewFile({
      targetCanonical: targetPath,
      workspaceRootReal: evaluation.workspaceRootReal,
      isCrossWorkspace: evaluation.isCrossWorkspace,
      allowCreateDirs,
      content: newContent,
    });
    return {
      canonicalRealPath: winCreate.finalPath,
      operation: 'create',
      beforeHash: null,
      afterHash: winCreate.afterHash,
      bytesWritten: winCreate.bytesWritten,
      limitations: WINDOWS_FS_SECURITY_LIMITATIONS.limitations,
    };
  }

  if (evaluation.exists) {
    if (!evaluation.targetStat || !evaluation.targetStat.isFile) {
      throw new CoreError('VALIDATION_ERROR', `目标存在但不是普通文件，拒绝写入：${targetPath}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.writeNotRegularFile', { path: targetPath }),
      });
    }
    if (evaluation.targetStat.nlink > 1n) {
      const links = evaluation.targetStat.nlink.toString();
      throw new CoreError('APPROVAL_MISMATCH', `目标存在多硬链接（nlink=${evaluation.targetStat.nlink}），拒绝写入：${targetPath}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.writeMultipleHardLinks', { links: links, path: targetPath }),
      });
    }

    revalidateAncestors(evaluation.ancestors);
    const expectedDev = evaluation.targetStat.dev;
    const expectedIno = evaluation.targetStat.ino;

    const fh = await fs.promises.open(targetPath, fs.constants.O_RDWR);
    try {
      const fhStat = await fh.stat({ bigint: true });
      if (!fhStat.isFile()) {
        throw new CoreError('APPROVAL_MISMATCH', `打开的写句柄不是普通文件：${targetPath}`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.writeHandleNotRegularFile', { path: targetPath }),
        });
      }
      if (fhStat.nlink > 1n) {
        throw new CoreError('APPROVAL_MISMATCH', `写句柄检测到硬链接（nlink=${fhStat.nlink}），拒绝写入：${targetPath}`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.writeHandleHasHardLinks', { links: fhStat.nlink.toString(), path: targetPath }),
        });
      }
      if (fhStat.dev !== expectedDev || fhStat.ino !== expectedIno) {
        throw new CoreError('APPROVAL_MISMATCH', `目标文件 dev/ino 在打开写句柄瞬间变化（疑似 TOCTOU）：${targetPath}`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.writeFileIdentityChanged', { path: targetPath }),
        });
      }

      revalidateAncestors(evaluation.ancestors);
      const recheckedReal = fs.realpathSync.native(targetPath);
      if (normalizeCompareCase(recheckedReal) !== normalizeCompareCase(targetPath)) {
        throw new CoreError('APPROVAL_MISMATCH', `写句柄目标真实路径发生漂移：${targetPath}`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.writeRealPathChanged', { path: targetPath }),
        });
      }

      const existingSize = Number(fhStat.size);
      const existingBuf = Buffer.allocUnsafe(existingSize);
      let readOffset = 0;
      while (readOffset < existingSize) {
        const { bytesRead } = await fh.read(
          existingBuf,
          readOffset,
          existingSize - readOffset,
          readOffset,
        );
        if (bytesRead === 0) {
          break;
        }
        readOffset += bytesRead;
      }
      const actualBeforeBuf =
        readOffset === existingBuf.length ? existingBuf : existingBuf.subarray(0, readOffset);
      const actualBeforeHash = computeContentSha256(actualBeforeBuf);

      if (
        options.expectedBeforeHash === null ||
        actualBeforeHash !== options.expectedBeforeHash
      ) {
        throw new CoreError('APPROVAL_MISMATCH', `文件在审批后或执行前已被修改（beforeHash 不匹配），已终止写入且未改动磁盘：${targetPath}`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.writeHashMismatch', { path: targetPath }),
        });
      }

      await fh.truncate(0);
      let writeOffset = 0;
      while (writeOffset < newContent.length) {
        const { bytesWritten } = await fh.write(
          newContent,
          writeOffset,
          newContent.length - writeOffset,
          writeOffset,
        );
        if (bytesWritten === 0) {
          throw new Error(`写入字节数为 0：${targetPath}`);
        }
        writeOffset += bytesWritten;
      }
      await fh.sync();

      return {
        canonicalRealPath: targetPath,
        operation: 'modify',
        beforeHash: actualBeforeHash,
        afterHash,
        bytesWritten: writeOffset,
        limitations: WINDOWS_FS_SECURITY_LIMITATIONS.limitations,
      };
    } finally {
      await fh.close();
    }
  }

  if (options.expectedBeforeHash !== null) {
    throw new CoreError('APPROVAL_MISMATCH', `目标文件在审批后已消失，审批作废：${targetPath}`, {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.writeTargetMissing', { path: targetPath }),
    });
  }

  const parentDir = path.dirname(targetPath);
  let ancestorChain = evaluation.ancestors;
  if (!fs.existsSync(parentDir)) {
    if (!options.allowCreateDirsInsideWorkspace || evaluation.isCrossWorkspace) {
      throw new CoreError('VALIDATION_ERROR', `父目录不存在：${parentDir}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.parentDirectoryMissing', { path: parentDir }),
      });
    }
    ancestorChain = ensureSafeDirectoryChain(evaluation.workspaceRootReal, parentDir);
  } else {
    revalidateAncestors(ancestorChain);
  }

  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const fh = await fs.promises.open(targetPath, flags, 0o644);
  try {
    const fhStat = await fh.stat({ bigint: true });
    if (!fhStat.isFile() || fhStat.nlink > 1n) {
      throw new CoreError('APPROVAL_MISMATCH', `新建文件句柄状态异常（非普通文件或硬链接）：${targetPath}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.createFileHandleChanged', { path: targetPath }),
      });
    }
    revalidateAncestors(ancestorChain);
    const recheckedReal = fs.realpathSync.native(targetPath);
    if (normalizeCompareCase(recheckedReal) !== normalizeCompareCase(targetPath)) {
      throw new CoreError('APPROVAL_MISMATCH', `新建文件真实路径发生漂移（疑似 TOCTOU）：${targetPath}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.createFileRealPathChanged', { path: targetPath }),
      });
    }

    let writeOffset = 0;
    while (writeOffset < newContent.length) {
      const { bytesWritten } = await fh.write(
        newContent,
        writeOffset,
        newContent.length - writeOffset,
        writeOffset,
      );
      if (bytesWritten === 0) {
        throw new Error(`写入字节数为 0：${targetPath}`);
      }
      writeOffset += bytesWritten;
    }
    await fh.sync();

    return {
      canonicalRealPath: targetPath,
      operation: 'create',
      beforeHash: null,
      afterHash,
      bytesWritten: writeOffset,
      limitations: WINDOWS_FS_SECURITY_LIMITATIONS.limitations,
    };
  } catch (err) {
    try {
      await fh.close();
    } catch {
      // ignore close error
    }
    try {
      const lst = fs.lstatSync(targetPath);
      if (lst.isFile() && lst.size === 0) {
        fs.unlinkSync(targetPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  } finally {
    try {
      await fh.close();
    } catch {
      // already closed in catch
    }
  }
}

/** 活跃队友工作区索引项（用于 `[peer:<memberName>]/...` 展示与回读解析）。 */
export interface PeerWorkspaceEntry {
  memberName: string;
  workspacePath: string;
}

const PEER_DISPLAY_PREFIX_RE = /^\[peer:/i;
const PEER_DISPLAY_PATH_RE = /^\[peer:([^\s@#\]/\\]+)\](?:[\\/](.*))?$/;

/**
 * 解析 `[peer:<memberName>]/<relPath>` 为活跃队友工作区内的绝对路径。
 *
 * 非 `[peer:` 前缀的普通路径原样返回（零开销、不改变既有行为）。
 * 安全防线：
 * - 不存在的成员或已终止（killed）成员不在 `peerWorkspaces` 中，立即拒绝解析；
 * - 拒绝绝对子路径、危险路径语法及 `..` 越界逃逸出该队友工作区根；
 * - 返回后的路径仍须经过 `evaluatePath` / `ExecutionGate` 的符号链接与受保护路径检查。
 */
export function resolvePeerInputPath(
  rawPath: string,
  peerWorkspaces?: readonly PeerWorkspaceEntry[] | null,
): string {
  if (!PEER_DISPLAY_PREFIX_RE.test(rawPath)) {
    return rawPath;
  }
  const match = PEER_DISPLAY_PATH_RE.exec(rawPath);
  if (!match) {
    throw validationError(`非法队友路径格式：${rawPath}`, 'invalid_peer_path');
  }
  const memberName = match[1]!;
  const subPath = match[2] ?? '';

  const peer = peerWorkspaces?.find(
    (item) => item.memberName === memberName && item.workspacePath.trim().length > 0,
  );
  if (!peer) {
    throw validationError(
      `无法访问队友路径：团队中不存在活跃成员「${memberName}」（可能未入队或已终止）`,
      'peer_member_unavailable',
    );
  }

  let peerRootReal: string;
  try {
    peerRootReal = resolveCanonicalAllowingMissingLeaf(path.resolve(peer.workspacePath));
  } catch {
    peerRootReal = path.resolve(peer.workspacePath);
  }

  if (subPath.length === 0) {
    return peerRootReal;
  }
  if (
    subPath.startsWith('/') ||
    subPath.startsWith('\\') ||
    /^[a-zA-Z]:/.test(subPath) ||
    path.isAbsolute(subPath)
  ) {
    throw validationError(`非法队友子路径（不允许绝对路径）：${rawPath}`, 'invalid_peer_subpath');
  }
  const subSyntax = detectDangerousPathSyntax(subPath);
  if (subSyntax) {
    throw validationError(
      `拒绝不安全队友路径（${subSyntax}）：${rawPath}`,
      'invalid_peer_subpath',
    );
  }

  const targetAbs = path.resolve(peerRootReal, subPath);
  if (!isSameOrSubPathCanonical(targetAbs, peerRootReal)) {
    throw validationError(
      `队友路径越界：不能跳出成员「${memberName}」的工作区范围`,
      'peer_path_traversal',
    );
  }
  return targetAbs;
}

/**
 * 将磁盘规范路径转换为模型可见展示路径：
 * 1. 落在当前工作区内 → 工作区相对路径（根目录为 `.`）；
 * 2. 落在活跃队友工作区内 → `[peer:<memberName>]/<relPath>`（根目录为 `[peer:<memberName>]`）；
 * 3. 其余队外路径 → `[external]/<basename>`。
 */
export function formatModelDisplayPath(
  targetPath: string,
  workspaceRootReal: string | null,
  peerWorkspaces?: readonly PeerWorkspaceEntry[] | null,
): string {
  if (workspaceRootReal && isSameOrSubPathCanonical(targetPath, workspaceRootReal)) {
    const rel = path.relative(workspaceRootReal, targetPath).replace(/\\/g, '/');
    return rel.length > 0 ? rel : '.';
  }
  if (peerWorkspaces && peerWorkspaces.length > 0) {
    let best: { memberName: string; rootReal: string } | null = null;
    for (const peer of peerWorkspaces) {
      const rawRoot = peer.workspacePath.trim();
      if (!rawRoot) continue;
      let rootReal: string;
      try {
        rootReal = resolveCanonicalAllowingMissingLeaf(path.resolve(rawRoot));
      } catch {
        rootReal = path.resolve(rawRoot);
      }
      if (!isSameOrSubPathCanonical(targetPath, rootReal)) continue;
      if (!best || rootReal.length > best.rootReal.length) {
        best = { memberName: peer.memberName, rootReal };
      }
    }
    if (best) {
      const rel = path.relative(best.rootReal, targetPath).replace(/\\/g, '/');
      return rel.length > 0
        ? `[peer:${best.memberName}]/${rel}`
        : `[peer:${best.memberName}]`;
    }
  }
  return `[external]/${path.basename(targetPath)}`;
}
