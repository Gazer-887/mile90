import fs from 'node:fs';
import path from 'node:path';

export interface PathCheckResult {
  ok: boolean;
  reason?: string;
  normalizedInput: string;
  realPath?: string;
}

const RESERVED_DEVICE_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
]);

export function detectDangerousWindowsPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) {
    return 'empty_or_null_byte';
  }

  const trimmed = rawPath.trim();
  if (trimmed !== rawPath) {
    return 'leading_or_trailing_whitespace';
  }

  if (trimmed.startsWith('\\\\?\\') || trimmed.startsWith('\\\\.\\')) {
    return 'windows_device_or_extended_namespace';
  }

  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return 'unc_network_path';
  }

  // Strip drive prefix (e.g. C:) before checking for colons (NTFS ADS)
  const afterDrive = /^[a-zA-Z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (afterDrive.includes(':')) {
    return 'ntfs_alternate_data_stream_or_colon';
  }

  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg.endsWith('.') && seg !== '.' && seg !== '..') {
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

export function isSameOrSubPathWindows(targetRealPath: string, rootRealPath: string): boolean {
  const normTarget = path.win32.resolve(targetRealPath).toLowerCase();
  const normRoot = path.win32.resolve(rootRealPath).toLowerCase();
  if (normTarget === normRoot) return true;
  const rootWithSep = normRoot.endsWith('\\') ? normRoot : `${normRoot}\\`;
  return normTarget.startsWith(rootWithSep);
}

function resolveRealPathAllowingMissingLeaf(targetAbs: string): string {
  if (fs.existsSync(targetAbs)) {
    return fs.realpathSync.native(targetAbs);
  }
  const missingParts: string[] = [];
  let current = targetAbs;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`Cannot resolve existing ancestor for ${targetAbs}`);
    }
    missingParts.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.realpathSync.native(current);
  return path.join(realBase, ...missingParts);
}

export function verifyPathInsideRoot(candidatePath: string, rootDir: string): PathCheckResult {
  const danger = detectDangerousWindowsPath(candidatePath);
  if (danger) {
    return { ok: false, reason: danger, normalizedInput: candidatePath };
  }

  const realRoot = fs.realpathSync.native(path.resolve(rootDir));
  const resolvedCandidate = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(realRoot, candidatePath);

  const dangerResolved = detectDangerousWindowsPath(resolvedCandidate);
  if (dangerResolved) {
    return { ok: false, reason: dangerResolved, normalizedInput: resolvedCandidate };
  }

  const realCandidate = resolveRealPathAllowingMissingLeaf(resolvedCandidate);
  if (!isSameOrSubPathWindows(realCandidate, realRoot)) {
    return {
      ok: false,
      reason: 'outside_root_after_realpath',
      normalizedInput: resolvedCandidate,
      realPath: realCandidate
    };
  }

  return {
    ok: true,
    normalizedInput: resolvedCandidate,
    realPath: realCandidate
  };
}
