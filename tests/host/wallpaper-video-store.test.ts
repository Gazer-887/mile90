import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WALLPAPER_VIDEO_MAX_BYTES,
  loadWallpaperVideoMap,
  saveWallpaperVideoMapAtomic,
  validateWallpaperVideoFile,
} from '../../src/main/wallpaper-video-store.js';

const tempRoots: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-wallpaper-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('wallpaper-video-store', () => {
  it('拒绝超过 150 MiB 或不可读取的视频文件，允许 150 MiB 以内的文件', () => {
    const dir = makeTempDir();
    const okFile = path.join(dir, 'ok.mp4');
    fs.writeFileSync(okFile, Buffer.from('mp4-header'));
    expect(validateWallpaperVideoFile(okFile)).toEqual({ ok: true, size: 10 });

    const exactLimit = path.join(dir, 'exact.mp4');
    fs.writeFileSync(exactLimit, Buffer.alloc(0));
    fs.truncateSync(exactLimit, WALLPAPER_VIDEO_MAX_BYTES);
    expect(validateWallpaperVideoFile(exactLimit)).toEqual({
      ok: true,
      size: WALLPAPER_VIDEO_MAX_BYTES,
    });

    const tooLarge = path.join(dir, 'huge.mp4');
    fs.writeFileSync(tooLarge, Buffer.alloc(0));
    fs.truncateSync(tooLarge, WALLPAPER_VIDEO_MAX_BYTES + 1);
    expect(validateWallpaperVideoFile(tooLarge)).toEqual({
      ok: false,
      reason: 'too_large',
    });

    expect(validateWallpaperVideoFile(path.join(dir, 'missing.mp4'))).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(validateWallpaperVideoFile(dir)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('原子持久化并在重启恢复时过滤失效、非法或超限令牌，支持清空保存', () => {
    const dir = makeTempDir();
    const mapPath = path.join(dir, 'nested', 'wallpaper-video-map.json');
    const validFile = path.join(dir, 'loop.webm');
    const staleFile = path.join(dir, 'stale.mp4');
    const grownFile = path.join(dir, 'grown.mp4');
    fs.writeFileSync(validFile, 'webm');
    fs.writeFileSync(staleFile, 'gone-later');
    fs.writeFileSync(grownFile, 'small');

    const validToken = 'a'.repeat(32);
    const staleToken = 'b'.repeat(32);
    const grownToken = 'c'.repeat(32);
    const initial = new Map<string, string>([
      [validToken, validFile],
      [staleToken, staleFile],
      [grownToken, grownFile],
    ]);
    saveWallpaperVideoMapAtomic(mapPath, initial);
    expect(fs.existsSync(mapPath)).toBe(true);
    expect(fs.readdirSync(path.dirname(mapPath)).filter((f) => f.includes('.tmp.'))).toEqual([]);

    fs.rmSync(staleFile, { force: true });
    fs.truncateSync(grownFile, WALLPAPER_VIDEO_MAX_BYTES + 1);

    const restored = new Map<string, string>();
    const count = loadWallpaperVideoMap(mapPath, restored);
    expect(count).toBe(1);
    expect([...restored.entries()]).toEqual([[validToken, validFile]]);

    restored.clear();
    saveWallpaperVideoMapAtomic(mapPath, restored);
    const afterClear = new Map<string, string>([[validToken, validFile]]);
    expect(loadWallpaperVideoMap(mapPath, afterClear)).toBe(0);
    expect(afterClear.size).toBe(0);
  });
});
