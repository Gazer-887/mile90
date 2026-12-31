import fs from 'node:fs';
import path from 'node:path';

export const WALLPAPER_VIDEO_MAX_BYTES = 150 * 1024 * 1024;
const TOKEN_RE = /^[a-f0-9]{32}$/;

export type WallpaperVideoValidationResult =
  | { ok: true; size: number }
  | { ok: false; reason: 'too_large' | 'unreadable' };

export function validateWallpaperVideoFile(filePath: string): WallpaperVideoValidationResult {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { ok: false, reason: 'unreadable' };
    if (stat.size > WALLPAPER_VIDEO_MAX_BYTES) return { ok: false, reason: 'too_large' };
    return { ok: true, size: stat.size };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

export function saveWallpaperVideoMapAtomic(mapPath: string, entries: ReadonlyMap<string, string>): void {
  fs.mkdirSync(path.dirname(mapPath), { recursive: true });
  const tmpPath = `${mapPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(entries)), 'utf8');
    fs.renameSync(tmpPath, mapPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

export function loadWallpaperVideoMap(mapPath: string, target: Map<string, string>): number {
  target.clear();
  let restored = 0;
  try {
    const persisted = JSON.parse(fs.readFileSync(mapPath, 'utf8')) as unknown;
    if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) return 0;
    for (const [token, value] of Object.entries(persisted as Record<string, unknown>)) {
      if (!TOKEN_RE.test(token) || typeof value !== 'string') continue;
      if (validateWallpaperVideoFile(value).ok) {
        target.set(token, value);
        restored += 1;
      }
    }
  } catch {
    return 0;
  }
  return restored;
}
