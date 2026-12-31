import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginManager } from '../../src/core/plugins/plugin-manager.js';
import { validatePluginManifest } from '../../src/shared/plugin.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const BUILTIN_PLUGINS_DIR = path.join(REPO_ROOT, 'plugins');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('sticker-pack builtin plugin (M6-6C)', () => {
  it('manifest.json passes validatePluginManifest with zero bundled copyright images', () => {
    const manifestPath = path.join(BUILTIN_PLUGINS_DIR, 'sticker-pack', 'manifest.json');
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const res = validatePluginManifest(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.manifest.id).toBe('sticker-pack');
    expect(res.manifest.kind).toBe('capability');
    expect(res.manifest.slots).toEqual(['composer.toolbar', 'settings.page']);
    expect(res.manifest.uiSlots?.map((s) => s.id)).toEqual(['sticker-picker', 'sticker-config']);

    const files = fs.readdirSync(path.join(BUILTIN_PLUGINS_DIR, 'sticker-pack'));
    expect(files.sort()).toEqual(['index.mjs', 'manifest.json']);
  });

  it('loads via PluginManager, handles unconfigured state, scans images, supports markdown mode and query', async () => {
    const dataRoot = makeTempDir('jsll-sticker-data-');
    const emptyGlobalPlugins = makeTempDir('jsll-sticker-global-');
    const enabledMap = new Map<string, boolean>();

    const manager = new PluginManager({
      pluginsDirs: [emptyGlobalPlugins],
      builtinPluginsDir: BUILTIN_PLUGINS_DIR,
      pluginDataRoot: dataRoot,
      appVersion: '0.1.0-test',
      readEnabled: (id) => enabledMap.get(id),
      writeEnabled: (id, v) => {
        enabledMap.set(id, v);
      },
    });

    try {
      manager.scanAndLoadSync();
      const summary = await manager.setEnabled('sticker-pack', true);
      expect(summary.enabled).toBe(true);
      expect(summary.loadError).toBeNull();

      // 1. 未配置 stickerDir
      const unconfigured = (await manager.invoke('sticker-pack', 'listStickers')) as {
        configured: boolean;
        items: unknown[];
        skippedCount: number;
        emptyHint?: string;
      };
      expect(unconfigured.configured).toBe(false);
      expect(unconfigured.items).toEqual([]);
      expect(unconfigured.skippedCount).toBe(0);
      expect(unconfigured.emptyHint).toContain('设置');

      // 2. 配置临时图片目录，覆盖深层检索、超深目录、大小限制和目录联接。
      const stickerDir = makeTempDir('jsll-sticker-assets-');
      const outsideDir = makeTempDir('jsll-sticker-outside-');
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const webpBytes = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1');

      fs.writeFileSync(path.join(stickerDir, 'happy.png'), pngBytes);
      fs.mkdirSync(path.join(stickerDir, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(stickerDir, 'sub', 'cat.webp'), webpBytes);
      const emotionDir = path.join(stickerDir, 'sub', 'memes', '开心');
      const overDepth = path.join(emotionDir, 'level4', 'level5');
      fs.mkdirSync(overDepth, { recursive: true });
      fs.writeFileSync(path.join(emotionDir, '表情.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      fs.writeFileSync(path.join(overDepth, 'ignored.png'), pngBytes);
      fs.writeFileSync(path.join(stickerDir, 'notes.txt'), '说明');
      fs.symlinkSync(stickerDir, path.join(emotionDir, 'cycle'), process.platform === 'win32' ? 'junction' : 'dir');
      // 超大文件 (> 2 MiB) 与空文件应跳过并计入 skippedCount
      fs.writeFileSync(path.join(stickerDir, 'too-big.png'), Buffer.alloc(2 * 1024 * 1024 + 1, 1));
      fs.writeFileSync(path.join(stickerDir, 'empty.gif'), Buffer.alloc(0));
      // 越界文件（通过 junction 指向外部目录）
      fs.writeFileSync(path.join(outsideDir, 'secret.png'), pngBytes);
      let junctionCreated = false;
      try {
        fs.symlinkSync(
          outsideDir,
          path.join(stickerDir, 'escape-link'),
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        junctionCreated = true;
      } catch {
        // 个别受限环境若禁止创建链接则跳过此断言分支
      }

      manager.savePluginConfig('sticker-pack', {
        stickerDir,
        insertMode: 'attach',
      });

      const attachRes = (await manager.invoke('sticker-pack', 'listStickers')) as {
        configured: boolean;
        items: Array<{
          id: string;
          label: string;
          previewDataUrl: string;
          fileName: string;
          mimeType: string;
          insertText?: string;
          filePath: string;
        }>;
        skippedCount: number;
        diagnostics: { matched: number; skippedDepth: number; skippedSize: number; skippedFormat: number; skippedVisited: number };
      };

      expect(attachRes.configured).toBe(true);
      expect(attachRes.items.map((i) => i.fileName)).toEqual(['happy.png', 'cat.webp', '表情.jpg']);
      expect(attachRes.items[0].previewDataUrl).toBe(
        `data:image/png;base64,${pngBytes.toString('base64')}`,
      );
      expect(attachRes.items[0].mimeType).toBe('image/png');
      expect(attachRes.items[0].insertText).toBeUndefined();
      expect(attachRes.items[1].previewDataUrl).toBe(
        `data:image/webp;base64,${webpBytes.toString('base64')}`,
      );
      expect(attachRes.diagnostics).toMatchObject({
        matched: 3, skippedDepth: 1, skippedSize: 2, skippedFormat: 1, skippedVisited: 1,
      });
      expect(attachRes.skippedCount).toBe(junctionCreated ? 6 : 5);

      const emotionMatches = await manager.invoke('sticker-pack', 'listIndexedStickers', { query: '开心', pack: 'sub' });
      expect(emotionMatches).toMatchObject({ entries: [{ relPath: 'sub/memes/开心/表情.jpg', pack: 'sub' }] });

      // 3. query 搜索筛选
      const queryRes = (await manager.invoke('sticker-pack', 'listStickers', {
        query: 'cat',
      })) as typeof attachRes;
      expect(queryRes.items.map((i) => i.label)).toEqual(['cat']);

      // 4. insertMode === 'markdown' 立即生效（无需重启插件）
      manager.savePluginConfig('sticker-pack', {
        stickerDir,
        insertMode: 'markdown',
      });
      const mdRes = (await manager.invoke('sticker-pack', 'listStickers')) as typeof attachRes;
      expect(mdRes.items[0].insertText).toBe('[表情:happy]');
      expect(mdRes.items[1].insertText).toBe('[表情:cat]');

      const { directoryKey } = emotionMatches as { directoryKey: string };
      expect(directoryKey).toMatch(/^[a-f0-9]{64}$/);
      await expect(
        manager.invoke('sticker-pack', 'updateStickerTags', { id: 'happy.png', tags: ['无令牌'] }),
      ).rejects.toThrow(/缺少表情目录校验令牌/);
      await expect(
        manager.invoke('sticker-pack', 'updateStickerTags', {
          id: 'happy.png',
          tags: ['空令牌'],
          expectedDirectoryKey: '   ',
        }),
      ).rejects.toThrow(/缺少表情目录校验令牌/);
      await manager.invoke('sticker-pack', 'updateStickerTags', {
        id: 'happy.png',
        tags: ['旧目录'],
        expectedDirectoryKey: directoryKey,
      });
      fs.writeFileSync(path.join(outsideDir, 'happy.png'), pngBytes);
      manager.savePluginConfig('sticker-pack', { stickerDir: outsideDir });
      const fresh = await manager.invoke('sticker-pack', 'listIndexedStickers', {});
      expect(fresh).toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ id: 'happy.png', tags: [] })]),
      });
      const guard = { expectedDirectoryKey: directoryKey };
      expect(await manager.invoke('sticker-pack', 'resolveStickerFile', { ...guard, id: 'happy.png' })).toBeNull();
      expect(await manager.invoke('sticker-pack', 'setAiTags', {
        ...guard, items: [{ id: 'happy.png', aiTags: ['旧结果'] }],
      })).toEqual({ updatedCount: 0, directoryChanged: true });
      await expect(manager.invoke('sticker-pack', 'updateStickerTags', {
        ...guard, id: 'happy.png', tags: ['旧目录误写'],
      })).rejects.toThrow(/表情目录已变更/);
      const freshAfterRejectedTag = await manager.invoke('sticker-pack', 'listIndexedStickers', {});
      expect(freshAfterRejectedTag).toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ id: 'happy.png', tags: [] })]),
      });
    } finally {
      await manager.disposeAll();
    }
  });

  it('根目录读取失败不清空已有标签索引，且目录边界按真实文件身份校验而非 Windows 大小写假设', async () => {
    const pluginDataRoot = makeTempDir('jsll-sticker-guard-data-');
    const baseDir = makeTempDir('jsll-sticker-case-base-');
    const stickerDir = path.join(baseDir, 'PackOne');
    fs.mkdirSync(stickerDir, { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(path.join(stickerDir, 'happy.png'), pngBytes);

    const emptyGlobalPlugins = makeTempDir('jsll-sticker-guard-global-');
    const enabledMap = new Map<string, boolean>();
    const manager = new PluginManager({
      pluginsDirs: [emptyGlobalPlugins],
      builtinPluginsDir: BUILTIN_PLUGINS_DIR,
      pluginDataRoot,
      appVersion: '0.1.0-test',
      readEnabled: (id) => enabledMap.get(id),
      writeEnabled: (id, v) => {
        enabledMap.set(id, v);
      },
    });

    try {
      manager.scanAndLoadSync();
      await manager.setEnabled('sticker-pack', true);
      manager.savePluginConfig('sticker-pack', { stickerDir, insertMode: 'attach' });

      const initial = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
        entries: Array<{ id: string; tags: string[] }>;
      };
      expect(initial.entries.map((e) => e.id)).toEqual(['happy.png']);
      await manager.invoke('sticker-pack', 'updateStickerTags', {
        id: 'happy.png',
        tags: ['保留标签'],
        expectedDirectoryKey: initial.directoryKey,
      });

      const rootReal = fs.realpathSync.native(stickerDir);
      const origReaddir = fs.readdirSync.bind(fs);
      const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, opts?: unknown) => {
        if (String(target) === rootReal) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return origReaddir(target, opts as never);
      }) as typeof fs.readdirSync);

      await expect(manager.invoke('sticker-pack', 'listIndexedStickers', {})).rejects.toThrow(/无法读取表情包根目录/);
      await expect(manager.invoke('sticker-pack', 'listStickers', {})).rejects.toThrow(/无法读取表情包根目录/);
      readdirSpy.mockRestore();

      const recovered = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        entries: Array<{ id: string; tags: string[] }>;
      };
      expect(recovered.entries).toEqual([
        expect.objectContaining({ id: 'happy.png', tags: ['保留标签'] }),
      ]);

      // 模拟大小写敏感 NTFS 同名异目录（PackOne vs packone）：若仅靠 .toLowerCase() 会误判在根目录内
      const siblingLowerDir = path.join(path.dirname(rootReal), 'packone');
      const siblingEvilFile = path.join(siblingLowerDir, 'evil.png');
      const fakeDirent = {
        name: 'evil-case-link',
        isDirectory: () => false,
        isFile: () => false,
        isSymbolicLink: () => true,
      };
      const origRealpath = fs.realpathSync.native.bind(fs);
      const origLstat = fs.lstatSync.bind(fs);
      const origStat = fs.statSync.bind(fs);
      vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, opts?: unknown) => {
        const list = origReaddir(target, opts as never) as unknown[];
        if (String(target) === rootReal) return [...list, fakeDirent];
        return list;
      }) as typeof fs.readdirSync);
      vi.spyOn(fs.realpathSync, 'native').mockImplementation(((target: fs.PathLike) => {
        if (String(target) === path.join(rootReal, 'evil-case-link')) return siblingEvilFile;
        return origRealpath(target);
      }) as typeof fs.realpathSync.native);
      const makeStatStub = (ino: bigint, isDir: boolean): fs.BigIntStats => ({
        dev: 999n,
        ino,
        isDirectory: () => isDir,
        isFile: () => !isDir,
        isSymbolicLink: () => false,
        size: BigInt(pngBytes.length),
      }) as unknown as fs.BigIntStats;
      vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, opts?: unknown) => {
        if (String(target) === rootReal) return makeStatStub(1001n, true);
        if (String(target) === siblingEvilFile) return makeStatStub(2002n, false);
        return origStat(target, opts as never);
      }) as typeof fs.statSync);
      vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, opts?: unknown) => {
        if (String(target) === rootReal) return makeStatStub(1001n, true);
        if (String(target) === siblingLowerDir) return makeStatStub(2001n, true);
        if (String(target) === siblingEvilFile) return makeStatStub(2002n, false);
        return origLstat(target, opts as never);
      }) as typeof fs.lstatSync);

      const caseBoundaryRes = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        entries: Array<{ id: string }>;
        diagnostics: { matched: number; skippedUnavailable: number };
      };
      expect(caseBoundaryRes.entries.map((e) => e.id)).toEqual(['happy.png']);
      expect(caseBoundaryRes.diagnostics.skippedUnavailable).toBe(1);
    } finally {
      await manager.disposeAll();
    }
  });

  it('子目录与单张图片临时不可读、..开头合法目录及同路径换物理目录场景均可正确保签与隔离令牌', async () => {
    const pluginDataRoot = makeTempDir('jsll-sticker-subdir-data-');
    const emptyGlobalPlugins = makeTempDir('jsll-sticker-subdir-global-');
    const assetBase = makeTempDir('jsll-sticker-subdir-assets-');
    const stickerDir = path.join(assetBase, 'active');
    const subDir = path.join(stickerDir, 'cats');
    const dotDotDir = path.join(stickerDir, '..memes');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(dotDotDir, { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const rootImgPath = path.join(stickerDir, 'root.png');
    fs.writeFileSync(rootImgPath, pngBytes);
    fs.writeFileSync(path.join(subDir, 'meow.png'), pngBytes);
    fs.writeFileSync(path.join(dotDotDir, 'pic.png'), pngBytes);

    const enabledMap = new Map<string, boolean>();
    const manager = new PluginManager({
      pluginsDirs: [emptyGlobalPlugins],
      builtinPluginsDir: BUILTIN_PLUGINS_DIR,
      pluginDataRoot,
      appVersion: '0.1.0-test',
      readEnabled: (id) => enabledMap.get(id),
      writeEnabled: (id, v) => {
        enabledMap.set(id, v);
      },
    });

    try {
      manager.scanAndLoadSync();
      await manager.setEnabled('sticker-pack', true);
      manager.savePluginConfig('sticker-pack', { stickerDir, insertMode: 'attach' });

      const initial = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
        entries: Array<{ id: string }>;
      };
      expect(initial.entries.map((e) => e.id).sort()).toEqual(['..memes/pic.png', 'cats/meow.png', 'root.png']);
      await manager.invoke('sticker-pack', 'updateStickerTags', {
        id: 'cats/meow.png',
        tags: ['猫猫'],
        expectedDirectoryKey: initial.directoryKey,
      });
      await manager.invoke('sticker-pack', 'updateStickerTags', {
        id: '..memes/pic.png',
        tags: ['点目录'],
        expectedDirectoryKey: initial.directoryKey,
      });
      await manager.invoke('sticker-pack', 'updateStickerTags', {
        id: 'root.png',
        tags: ['主图'],
        expectedDirectoryKey: initial.directoryKey,
      });
      await manager.invoke('sticker-pack', 'setAiTags', {
        expectedDirectoryKey: initial.directoryKey,
        items: [
          { id: 'cats/meow.png', aiTags: ['萌宠'] },
          { id: 'root.png', aiTags: ['表情'] },
        ],
      });

      const subDirReal = fs.realpathSync.native(subDir);
      const dotDotDirReal = fs.realpathSync.native(dotDotDir);
      const rootImgReal = fs.realpathSync.native(rootImgPath);
      const origReaddir = fs.readdirSync.bind(fs);
      const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, opts?: unknown) => {
        if (String(target) === subDirReal || String(target) === dotDotDirReal) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return origReaddir(target, opts as never);
      }) as typeof fs.readdirSync);
      const origOpen = fs.openSync.bind(fs);
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(target) === rootImgReal) {
          throw Object.assign(new Error('EACCES: file locked'), { code: 'EACCES' });
        }
        return origOpen(target, flags, mode);
      }) as typeof fs.openSync);

      const partialRes = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        entries: Array<{ id: string; tags: string[]; aiTags: string[] }>;
        diagnostics: { matched: number; skippedUnavailable: number; skippedFormat: number };
      };
      expect(partialRes.diagnostics.matched).toBe(0);
      expect(partialRes.diagnostics.skippedFormat).toBe(0);
      expect(partialRes.diagnostics.skippedUnavailable).toBe(3);
      expect(partialRes.entries.find((e) => e.id === 'cats/meow.png')).toMatchObject({
        tags: ['猫猫'],
        aiTags: ['萌宠'],
      });
      expect(partialRes.entries.find((e) => e.id === '..memes/pic.png')).toMatchObject({
        tags: ['点目录'],
      });
      expect(partialRes.entries.find((e) => e.id === 'root.png')).toMatchObject({
        tags: ['主图'],
        aiTags: ['表情'],
      });
      openSpy.mockRestore();
      readdirSpy.mockRestore();

      fs.rmSync(path.join(subDir, 'meow.png'));
      const afterDeleteRes = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        entries: Array<{ id: string }>;
      };
      expect(afterDeleteRes.entries.map((e) => e.id).sort()).toEqual(['..memes/pic.png', 'root.png']);

      // 同路径更换物理目录身份后（真实目录 dev/ino 变化），旧 directoryKey 必须失效且绝不继承旧标签
      const otherDir = path.join(assetBase, 'replacement');
      const archivedDir = path.join(assetBase, 'archived');
      fs.mkdirSync(otherDir, { recursive: true });
      fs.writeFileSync(path.join(otherDir, 'root.png'), pngBytes);
      fs.renameSync(stickerDir, archivedDir);
      fs.renameSync(otherDir, stickerDir);

      await expect(
        manager.invoke('sticker-pack', 'updateStickerTags', {
          id: 'root.png',
          tags: ['误写新盘'],
          expectedDirectoryKey: initial.directoryKey,
        }),
      ).rejects.toThrow(/表情目录已变更/);
      expect(
        await manager.invoke('sticker-pack', 'setAiTags', {
          expectedDirectoryKey: initial.directoryKey,
          items: [{ id: 'root.png', aiTags: ['旧识别'] }],
        }),
      ).toEqual({ updatedCount: 0, directoryChanged: true });
      expect(
        await manager.invoke('sticker-pack', 'resolveStickerFile', {
          expectedDirectoryKey: initial.directoryKey,
          id: 'root.png',
        }),
      ).toBeNull();

      const replacedRes = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
        entries: Array<{ id: string; tags: string[]; aiTags: string[] }>;
      };
      expect(replacedRes.directoryKey).not.toBe(initial.directoryKey);
      expect(replacedRes.entries.find((e) => e.id === 'root.png')).toMatchObject({
        tags: [],
        aiTags: [],
      });

      // setAiTags 缺省或非法 expectedDirectoryKey 必须拒写，不得绕过目录校验
      const idxPath = path.join(pluginDataRoot, 'sticker-pack', 'index.json');
      const rawBeforeBadAi = fs.readFileSync(idxPath, 'utf8');
      expect(
        await manager.invoke('sticker-pack', 'setAiTags', {
          items: [{ id: 'root.png', aiTags: ['无令牌注入'] }],
        }),
      ).toEqual({ updatedCount: 0, directoryChanged: true });
      expect(
        await manager.invoke('sticker-pack', 'setAiTags', {
          expectedDirectoryKey: '',
          items: [{ id: 'root.png', aiTags: ['空令牌注入'] }],
        }),
      ).toEqual({ updatedCount: 0, directoryChanged: true });
      expect(
        await manager.invoke('sticker-pack', 'setAiTags', {
          expectedDirectoryKey: 123,
          items: [{ id: 'root.png', aiTags: ['非字符串注入'] }],
        }),
      ).toEqual({ updatedCount: 0, directoryChanged: true });
      expect(fs.readFileSync(idxPath, 'utf8')).toBe(rawBeforeBadAi);

      // resolveStickerFile 带 includeDataBase64 返回魔数校验后的字节；若持久化 index.json 指向陈旧物理目录同样拒返 null
      const resolvedWithBytes = (await manager.invoke('sticker-pack', 'resolveStickerFile', {
        expectedDirectoryKey: replacedRes.directoryKey,
        id: 'root.png',
        includeDataBase64: true,
      })) as { dataBase64?: string; mimeType?: string } | null;
      expect(resolvedWithBytes?.mimeType).toBe('image/png');
      expect(resolvedWithBytes?.dataBase64).toBe(pngBytes.toString('base64'));

      const parsedIdx = JSON.parse(fs.readFileSync(idxPath, 'utf8')) as { stickerDirIdentity?: string };
      parsedIdx.stickerDirIdentity = '999:999';
      fs.writeFileSync(idxPath, JSON.stringify(parsedIdx, null, 2), 'utf8');
      expect(
        await manager.invoke('sticker-pack', 'resolveStickerFile', {
          expectedDirectoryKey: replacedRes.directoryKey,
          id: 'root.png',
        }),
      ).toBeNull();
    } finally {
      await manager.disposeAll();
    }
  });

  it('旧版无 stickerDirIdentity 索引升级重扫保留原标签，且扫描中 ENOENT 不误计入 skippedUnavailable', async () => {
    const pluginDataRoot = makeTempDir('jsll-sticker-legacy-data-');
    const emptyGlobalPlugins = makeTempDir('jsll-sticker-legacy-global-');
    const stickerDir = makeTempDir('jsll-sticker-legacy-assets-');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const keepPath = path.join(stickerDir, 'keep.png');
    const vanishedPath = path.join(stickerDir, 'vanished.png');
    fs.writeFileSync(keepPath, pngBytes);
    fs.writeFileSync(vanishedPath, pngBytes);

    const enabledMap = new Map<string, boolean>();
    const manager = new PluginManager({
      pluginsDirs: [emptyGlobalPlugins],
      builtinPluginsDir: BUILTIN_PLUGINS_DIR,
      pluginDataRoot,
      appVersion: '0.1.0-test',
      readEnabled: (id) => enabledMap.get(id),
      writeEnabled: (id, v) => {
        enabledMap.set(id, v);
      },
    });

    try {
      manager.scanAndLoadSync();
      await manager.setEnabled('sticker-pack', true);
      manager.savePluginConfig('sticker-pack', { stickerDir, insertMode: 'attach' });

      const rootReal = fs.realpathSync.native(stickerDir);
      const dataDir = path.join(pluginDataRoot, 'sticker-pack');
      fs.mkdirSync(dataDir, { recursive: true });
      const idxPath = path.join(dataDir, 'index.json');
      // 模拟升级自 HEAD 的旧版 index.json：无 stickerDirIdentity 字段
      fs.writeFileSync(
        idxPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            stickerDir: rootReal,
            updatedAt: '2026-11-20T00:00:00.000Z',
            entries: {
              'keep.png': {
                id: 'keep.png',
                pack: 'default',
                label: 'keep',
                fileName: 'keep.png',
                relPath: 'keep.png',
                mimeType: 'image/png',
                tags: ['旧手工标签'],
                aiTags: ['旧视觉标签'],
              },
            },
          },
          null,
          2,
        ),
        'utf8',
      );

      const vanishedStatPath = path.join(stickerDir, 'vanished-stat.png');
      fs.writeFileSync(vanishedStatPath, pngBytes);
      const vanishedStatReal = fs.realpathSync.native(vanishedStatPath);

      // 魔数读取与 statSync 遇到 ENOENT（扫描瞬间文件被删）均应静默跳过，不计入 skippedUnavailable
      const vanishedReal = fs.realpathSync.native(vanishedPath);
      const origOpen = fs.openSync.bind(fs);
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(target) === vanishedReal) {
          throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
        }
        return origOpen(target, flags, mode);
      }) as typeof fs.openSync);
      const origStat = fs.statSync.bind(fs);
      const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (String(target) === vanishedStatReal) {
          throw Object.assign(new Error('ENOENT: stat vanished'), { code: 'ENOENT' });
        }
        return origStat(target, options as never);
      }) as typeof fs.statSync);

      let upgraded: {
        directoryKey: string;
        entries: Array<{ id: string; tags: string[]; aiTags: string[] }>;
        diagnostics: { matched: number; skippedUnavailable: number };
      };
      try {
        upgraded = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
          directoryKey: string;
          entries: Array<{ id: string; tags: string[]; aiTags: string[] }>;
          diagnostics: { matched: number; skippedUnavailable: number };
        };
      } finally {
        statSpy.mockRestore();
        openSpy.mockRestore();
      }

      expect(upgraded.diagnostics.matched).toBe(1);
      expect(upgraded.diagnostics.skippedUnavailable).toBe(0);
      expect(upgraded.entries).toEqual([
        expect.objectContaining({
          id: 'keep.png',
          tags: ['旧手工标签'],
          aiTags: [],
        }),
      ]);
      const savedIdx = JSON.parse(fs.readFileSync(idxPath, 'utf8')) as {
        stickerDirIdentity?: string;
        hasIdentityField?: unknown;
      };
      expect(typeof savedIdx.stickerDirIdentity).toBe('string');
      expect(savedIdx.stickerDirIdentity!.length).toBeGreaterThan(0);
      expect('hasIdentityField' in savedIdx).toBe(false);

      // 升级前缺少 stickerDirIdentity 的旧版 index.json：严格写/解析入口均应拒绝（不得在重扫前跳过物理目录校验）
      const legacyOnlyDoc = {
        schemaVersion: 1,
        stickerDir: rootReal,
        updatedAt: '2026-11-20T00:00:00.000Z',
        entries: {
          'keep.png': {
            id: 'keep.png',
            pack: 'default',
            label: 'keep',
            fileName: 'keep.png',
            relPath: 'keep.png',
            mimeType: 'image/png',
            tags: ['旧手工标签'],
            aiTags: [],
          },
        },
      };
      fs.writeFileSync(idxPath, JSON.stringify(legacyOnlyDoc, null, 2), 'utf8');
      expect(
        await manager.invoke('sticker-pack', 'setAiTags', {
          expectedDirectoryKey: upgraded.directoryKey,
          items: [{ id: 'keep.png', aiTags: ['未升级写入'] }],
        }),
      ).toEqual({ updatedCount: 0, directoryChanged: true });
      await expect(
        manager.invoke('sticker-pack', 'updateStickerTags', {
          expectedDirectoryKey: upgraded.directoryKey,
          id: 'keep.png',
          tags: ['未升级手工标签'],
        }),
      ).rejects.toThrow(/目录已变更/);
      expect(
        await manager.invoke('sticker-pack', 'resolveStickerFile', {
          expectedDirectoryKey: upgraded.directoryKey,
          id: 'keep.png',
        }),
      ).toBeNull();

      // 恢复已升级索引后，若读取阶段 fstatSync inode 与路径 lstat 不一致，resolveStickerFile 应拒返 null
      await manager.invoke('sticker-pack', 'listIndexedStickers', {});
      const origFstat = fs.fstatSync.bind(fs);
      const fstatSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: fs.StatSyncOptions) => {
        const realSt = origFstat(fd, options as never);
        if (options && 'bigint' in options && options.bigint && typeof realSt.ino === 'bigint') {
          Object.defineProperty(realSt, 'ino', {
            value: realSt.ino + 1n,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        return realSt;
      }) as typeof fs.fstatSync);
      try {
        expect(
          await manager.invoke('sticker-pack', 'resolveStickerFile', {
            expectedDirectoryKey: upgraded.directoryKey,
            id: 'keep.png',
            includeDataBase64: true,
          }),
        ).toBeNull();
      } finally {
        fstatSpy.mockRestore();
      }

      // 根目录内合法 PNG 若为多硬链接 (nlink !== 1)，扫描索引阶段应计入 skippedHardlink 而非 skippedUnavailable
      const hlTarget = path.join(stickerDir, 'keep.png');
      const hlPath = path.join(stickerDir, 'keep-hardlink.png');
      let hardlinkReady = false;
      try {
        fs.linkSync(hlTarget, hlPath);
        hardlinkReady = true;
      } catch {
        // 受限环境跳过硬链接用例
      }
      if (hardlinkReady) {
        const hlIndexed = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
          entries: Array<{ id: string }>;
          diagnostics: { matched: number; skippedUnavailable: number; skippedHardlink?: number };
        };
        expect(hlIndexed.entries.some((e) => e.id === 'keep-hardlink.png')).toBe(false);
        expect(hlIndexed.entries.some((e) => e.id === 'keep.png')).toBe(false);
        expect(hlIndexed.diagnostics.matched).toBe(2);
        expect(hlIndexed.diagnostics.skippedHardlink).toBeGreaterThanOrEqual(2);
        expect(hlIndexed.diagnostics.skippedUnavailable).toBe(0);
        fs.unlinkSync(hlPath);
      }

      // P2-4：setAiTags 在 requireContentHash=true 时校验内容 SHA-256，文件内容已被替换则拒写旧结果
      const refreshed = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
      };
      const resolvedBefore = (await manager.invoke('sticker-pack', 'resolveStickerFile', {
        expectedDirectoryKey: refreshed.directoryKey,
        id: 'keep.png',
      })) as { contentSha256?: string } | null;
      expect(typeof resolvedBefore?.contentSha256).toBe('string');
      expect(resolvedBefore?.contentSha256).toMatch(/^[a-f0-9]{64}$/);
      const baselineSave = (await manager.invoke('sticker-pack', 'setAiTags', {
        expectedDirectoryKey: refreshed.directoryKey,
        requireContentHash: true,
        items: [
          {
            id: 'keep.png',
            aiTags: ['旧图基线标签'],
            expectedSha256: resolvedBefore!.contentSha256!,
          },
        ],
      })) as { updatedCount: number };
      expect(baselineSave.updatedCount).toBe(1);

      const swappedPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
        'base64',
      );
      fs.writeFileSync(path.join(stickerDir, 'keep.png'), swappedPng);
      const staleSaveRes = (await manager.invoke('sticker-pack', 'setAiTags', {
        expectedDirectoryKey: refreshed.directoryKey,
        requireContentHash: true,
        items: [
          {
            id: 'keep.png',
            aiTags: ['替换前过期标签'],
            expectedSha256: resolvedBefore!.contentSha256!,
          },
        ],
      })) as { updatedCount: number; staleCount?: number };
      expect(staleSaveRes.updatedCount).toBe(0);
      expect(staleSaveRes.staleCount).toBe(1);
      const beforeRescanStored = JSON.parse(fs.readFileSync(idxPath, 'utf8')) as {
        entries: Record<string, { aiTags?: string[] }>;
      };
      expect(beforeRescanStored.entries['keep.png']?.aiTags).toEqual(['旧图基线标签']);

      const afterStaleList = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        entries: Array<{ id: string; aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      expect(afterStaleList.entries.find((e) => e.id === 'keep.png')?.aiTags).toEqual([]);
      expect(afterStaleList.entries.find((e) => e.id === 'keep.png')?.aiTagContentSha256).toBeUndefined();

      const resolvedAfter = (await manager.invoke('sticker-pack', 'resolveStickerFile', {
        expectedDirectoryKey: refreshed.directoryKey,
        id: 'keep.png',
      })) as { contentSha256: string };
      expect(resolvedAfter.contentSha256).not.toBe(resolvedBefore!.contentSha256);
      const freshSaveRes = (await manager.invoke('sticker-pack', 'setAiTags', {
        expectedDirectoryKey: refreshed.directoryKey,
        requireContentHash: true,
        items: [
          {
            id: 'keep.png',
            aiTags: ['新图新鲜标签'],
            expectedSha256: resolvedAfter.contentSha256,
          },
        ],
      })) as { updatedCount: number; staleCount?: number };
      expect(freshSaveRes.updatedCount).toBe(1);
      expect(freshSaveRes.staleCount).toBeUndefined();

      // P2-2（Round 9）：已带 aiTagContentSha256 落盘后若图片内容被就地替换，下次重扫必须作废旧 AI 标签而不是沿用
      const verifiedTagged = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        entries: Array<{ id: string; aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      const keepTagged = verifiedTagged.entries.find((e) => e.id === 'keep.png');
      expect(keepTagged?.aiTags).toEqual(['新图新鲜标签']);
      expect(keepTagged?.aiTagContentSha256).toBe(resolvedAfter.contentSha256);

      const thirdPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      fs.writeFileSync(path.join(stickerDir, 'keep.png'), thirdPng);
      const afterSwapRescan = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        entries: Array<{ id: string; aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      const keepAfterSwap = afterSwapRescan.entries.find((e) => e.id === 'keep.png');
      expect(keepAfterSwap?.aiTags).toEqual([]);
      expect(keepAfterSwap?.aiTagContentSha256).toBeUndefined();
    } finally {
      await manager.disposeAll();
    }
  });

  it('R9-P2-3 & R9-P2-4：临时读取失败保留缓存 aiTags；预览读取与批量写盘前内容变更不返回错配标签', async () => {
    const pluginDataRoot = makeTempDir('jsll-sticker-r10-data-');
    const emptyGlobalPlugins = makeTempDir('jsll-sticker-r10-global-');
    const stickerDir = makeTempDir('jsll-sticker-r10-assets-');
    const pngA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01]);
    const pngB = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
      'base64',
    );
    const img1Path = path.join(stickerDir, 'item1.png');
    const img2Path = path.join(stickerDir, 'item2.png');
    fs.writeFileSync(img1Path, pngA);
    fs.writeFileSync(img2Path, pngA);

    const enabledMap = new Map<string, boolean>();
    const manager = new PluginManager({
      pluginsDirs: [emptyGlobalPlugins],
      builtinPluginsDir: BUILTIN_PLUGINS_DIR,
      pluginDataRoot,
      appVersion: '0.2.0-test',
      readEnabled: (id) => enabledMap.get(id),
      writeEnabled: (id, v) => {
        enabledMap.set(id, v);
      },
    });

    try {
      manager.scanAndLoadSync();
      await manager.setEnabled('sticker-pack', true);
      manager.savePluginConfig('sticker-pack', { stickerDir, insertMode: 'attach' });

      const initIndexed = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
      };
      const r1 = (await manager.invoke('sticker-pack', 'resolveStickerFile', {
        id: 'item1.png',
        expectedDirectoryKey: initIndexed.directoryKey,
      })) as { contentSha256: string };
      const r2 = (await manager.invoke('sticker-pack', 'resolveStickerFile', {
        id: 'item2.png',
        expectedDirectoryKey: initIndexed.directoryKey,
      })) as { contentSha256: string };

      const saveRes = (await manager.invoke('sticker-pack', 'setAiTags', {
        expectedDirectoryKey: initIndexed.directoryKey,
        requireContentHash: true,
        items: [
          { id: 'item1.png', aiTags: ['旧图一号标签'], expectedSha256: r1.contentSha256 },
          { id: 'item2.png', aiTags: ['二号固定标签'], expectedSha256: r2.contentSha256 },
        ],
      })) as { updatedCount: number; staleCount?: number };
      expect(saveRes).toEqual({ updatedCount: 2 });

      // R9-P2-4：魔数读取通过后，若校验哈希的整图 openSync 遇到 EBUSY 临时失败，不得永久销毁已缓存 aiTags
      const img1Real = fs.realpathSync.native(img1Path);
      const origOpenSync = fs.openSync.bind(fs);
      let img1OpenCount = 0;
      const busySpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(target).toLowerCase() === img1Real.toLowerCase()) {
          img1OpenCount += 1;
          if (img1OpenCount === 2) {
            throw Object.assign(new Error('EBUSY: temporary lock during hash check'), { code: 'EBUSY' });
          }
        }
        return origOpenSync(target, flags, mode);
      }) as typeof fs.openSync);
      let afterBusy: {
        entries: Array<{ id: string; aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      try {
        afterBusy = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
          entries: Array<{ id: string; aiTags?: string[]; aiTagContentSha256?: string }>;
        };
      } finally {
        busySpy.mockRestore();
      }
      const busyItem1 = afterBusy.entries.find((e) => e.id === 'item1.png');
      expect(busyItem1?.aiTags).toEqual(['旧图一号标签']);
      expect(busyItem1?.aiTagContentSha256).toBe(r1.contentSha256);

      // R9-P2-3(a)：listStickers 预览读取前图片刚被掉包 -> 既不能带出旧 aiTags 配合新预览字节，也不能凭旧 aiTags 命中 query
      let previewOpenCount = 0;
      const origOpenForPreview = fs.openSync.bind(fs);
      const previewSwapSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(target).toLowerCase() === img1Real.toLowerCase()) {
          previewOpenCount += 1;
          if (previewOpenCount === 3) {
            fs.writeFileSync(img1Real, pngB);
          }
        }
        return origOpenForPreview(target, flags, mode);
      }) as typeof fs.openSync);
      let queryStaleRes: {
        items: Array<{ id: string; previewDataUrl: string; aiTags?: string[] }>;
      };
      try {
        queryStaleRes = (await manager.invoke('sticker-pack', 'listStickers', {
          query: '旧图一号标签',
        })) as {
          items: Array<{ id: string; previewDataUrl: string; aiTags?: string[] }>;
        };
      } finally {
        previewSwapSpy.mockRestore();
      }
      expect(queryStaleRes.items).toEqual([]);

      // 直接读取未过滤列表时，item1 已被刷新且绝不附带旧标签
      const afterPurgeList = (await manager.invoke('sticker-pack', 'listStickers', {})) as {
        items: Array<{
          id: string;
          previewDataUrl: string;
          aiTags?: string[];
          insertPayload?: { aiTags?: string[] };
        }>;
      };
      const listed1 = afterPurgeList.items.find((x) => x.id === 'item1.png');
      expect(listed1?.previewDataUrl).toBe(`data:image/png;base64,${pngB.toString('base64')}`);
      expect(listed1?.aiTags).toEqual([]);
      expect(listed1?.insertPayload?.aiTags).toEqual([]);

      // R9-P2-3(b)：setAiTags 批量提交第一轮通过后、第二轮落盘复核前发生替换 -> 该项被拒且同批另一未变项正常落盘
      const idx2 = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
      };
      const r1New = (await manager.invoke('sticker-pack', 'resolveStickerFile', {
        id: 'item1.png',
        expectedDirectoryKey: idx2.directoryKey,
      })) as { contentSha256: string };
      const r2Cur = (await manager.invoke('sticker-pack', 'resolveStickerFile', {
        id: 'item2.png',
        expectedDirectoryKey: idx2.directoryKey,
      })) as { contentSha256: string };

      let commitOpenCount = 0;
      const origOpenCommit = fs.openSync.bind(fs);
      const commitSwapSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(target).toLowerCase() === img1Real.toLowerCase()) {
          commitOpenCount += 1;
          if (commitOpenCount === 2) {
            fs.writeFileSync(img1Real, pngA);
          }
        }
        return origOpenCommit(target, flags, mode);
      }) as typeof fs.openSync);
      let batchSwapRes: { updatedCount: number; staleCount?: number };
      try {
        batchSwapRes = (await manager.invoke('sticker-pack', 'setAiTags', {
          expectedDirectoryKey: idx2.directoryKey,
          requireContentHash: true,
          items: [
            { id: 'item1.png', aiTags: ['不应写入的旧图标签'], expectedSha256: r1New.contentSha256 },
            { id: 'item2.png', aiTags: ['第二批合法标签'], expectedSha256: r2Cur.contentSha256 },
          ],
        })) as { updatedCount: number; staleCount?: number };
      } finally {
        commitSwapSpy.mockRestore();
      }
      expect(batchSwapRes).toEqual({ updatedCount: 1, staleCount: 1 });
      const idxPath = path.join(pluginDataRoot, 'sticker-pack', 'index.json');
      const storedAfterBatch = JSON.parse(fs.readFileSync(idxPath, 'utf8')) as {
        entries: Record<string, { aiTags?: string[] }>;
      };
      expect(storedAfterBatch.entries['item1.png']?.aiTags).toEqual([]);
      expect(storedAfterBatch.entries['item2.png']?.aiTags).toEqual(['第二批合法标签']);
    } finally {
      await manager.disposeAll();
    }
  });

  it('R10-P2-1 & R10-P2-2 & R10-P2-3：祖先目录临时不可读保留缓存、无摘要旧 aiTags 绝不放行、淘汰过期项后数字游标不漏后续有效图片', async () => {
    const pluginDataRoot = makeTempDir('jsll-sticker-r11-data-');
    const emptyGlobalPlugins = makeTempDir('jsll-sticker-r11-global-');
    const stickerDir = makeTempDir('jsll-sticker-r11-assets-');
    const pngA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01]);
    const pngB = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
      'base64',
    );
    const subDir = path.join(stickerDir, 'subpack');
    fs.mkdirSync(subDir, { recursive: true });
    const aStalePath = path.join(stickerDir, 'a_stale.png');
    const bValidPath = path.join(stickerDir, 'b_valid.png');
    const cValidPath = path.join(stickerDir, 'c_valid.png');
    const subItemPath = path.join(subDir, 'd_sub.png');
    fs.writeFileSync(aStalePath, pngA);
    fs.writeFileSync(bValidPath, pngA);
    fs.writeFileSync(cValidPath, pngA);
    fs.writeFileSync(subItemPath, pngA);

    const enabledMap = new Map<string, boolean>();
    const manager = new PluginManager({
      pluginsDirs: [emptyGlobalPlugins],
      builtinPluginsDir: BUILTIN_PLUGINS_DIR,
      pluginDataRoot,
      appVersion: '0.2.0-test',
      readEnabled: (id) => enabledMap.get(id),
      writeEnabled: (id, v) => {
        enabledMap.set(id, v);
      },
    });

    try {
      manager.scanAndLoadSync();
      await manager.setEnabled('sticker-pack', true);
      manager.savePluginConfig('sticker-pack', { stickerDir, insertMode: 'attach' });

      const initIdx = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
      };

      // R10-P2-2(a)：旧调用方即使未传 expectedSha256，setAiTags 仍必须写入 aiTagContentSha256 绑定
      const noShaCall = (await manager.invoke('sticker-pack', 'setAiTags', {
        expectedDirectoryKey: initIdx.directoryKey,
        items: [
          { id: 'a_stale.png', aiTags: ['猫'] },
          { id: 'b_valid.png', aiTags: ['猫'] },
          { id: 'c_valid.png', aiTags: ['猫'] },
          { id: 'subpack/d_sub.png', aiTags: ['祖先保留标签'] },
        ],
      })) as { updatedCount: number };
      expect(noShaCall.updatedCount).toBe(4);
      const idxPath = path.join(pluginDataRoot, 'sticker-pack', 'index.json');
      const storedAfterSet = JSON.parse(fs.readFileSync(idxPath, 'utf8')) as {
        entries: Record<string, { aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      expect(storedAfterSet.entries['subpack/d_sub.png']?.aiTagContentSha256).toMatch(/^[a-f0-9]{64}$/);
      const subOrigSha = storedAfterSet.entries['subpack/d_sub.png']!.aiTagContentSha256!;

      // R10-P2-1：魔数扫描结束后，校验哈希时若祖先目录 subDir 在 lstatSync 遇到 EACCES，不得永久删掉已有 aiTags
      const subDirReal = fs.realpathSync.native(subDir);
      const subItemReal = fs.realpathSync.native(subItemPath);
      const origOpen = fs.openSync.bind(fs);
      const origLstat = fs.lstatSync.bind(fs);
      let sawSubMagicOpen = false;
      let injectedAncestorEacces = false;
      const openTrackSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(target).toLowerCase() === subItemReal.toLowerCase()) {
          sawSubMagicOpen = true;
        }
        return origOpen(target, flags, mode);
      }) as typeof fs.openSync);
      const lstatEaccesSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
        if (
          sawSubMagicOpen &&
          !injectedAncestorEacces &&
          String(target).toLowerCase() === subDirReal.toLowerCase()
        ) {
          injectedAncestorEacces = true;
          throw Object.assign(new Error('EACCES: ancestor dir temporarily unreadable'), { code: 'EACCES' });
        }
        return origLstat(target, options as never);
      }) as typeof fs.lstatSync);
      let afterAncestorEacces: {
        entries: Array<{ id: string; aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      try {
        afterAncestorEacces = (await manager.invoke('sticker-pack', 'listIndexedStickers', {})) as {
          entries: Array<{ id: string; aiTags?: string[]; aiTagContentSha256?: string }>;
        };
      } finally {
        lstatEaccesSpy.mockRestore();
        openTrackSpy.mockRestore();
      }
      expect(injectedAncestorEacces).toBe(true);
      const preservedSub = afterAncestorEacces.entries.find((e) => e.id === 'subpack/d_sub.png');
      expect(preservedSub?.aiTags).toEqual(['祖先保留标签']);
      expect(preservedSub?.aiTagContentSha256).toBe(subOrigSha);

      // R10-P2-3：pageSize=1 检索 '猫'，第 1 页预览读图前 a_stale.png 被改包并因失效淘汰后，第 2 页绝不能跳过 c_valid.png
      const aStaleReal = fs.realpathSync.native(aStalePath);
      let aOpenCount = 0;
      const origOpenPage = fs.openSync.bind(fs);
      const pageSwapSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(target).toLowerCase() === aStaleReal.toLowerCase()) {
          aOpenCount += 1;
          if (aOpenCount === 3) {
            fs.writeFileSync(aStaleReal, pngB);
          }
        }
        return origOpenPage(target, flags, mode);
      }) as typeof fs.openSync);
      let page1: {
        items: Array<{ id: string }>;
        nextCursor: number | null;
        hasMore: boolean;
        totalCount: number;
      };
      try {
        page1 = (await manager.invoke('sticker-pack', 'listStickers', {
          query: '猫',
          cursor: 0,
          pageSize: 1,
        })) as typeof page1;
      } finally {
        pageSwapSpy.mockRestore();
      }
      expect(page1.items.map((x) => x.id)).toEqual(['b_valid.png']);
      expect(page1.totalCount).toBe(2);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBe(1);

      const page2 = (await manager.invoke('sticker-pack', 'listStickers', {
        query: '猫',
        cursor: page1.nextCursor,
        pageSize: 1,
      })) as {
        items: Array<{ id: string }>;
        nextCursor: number | null;
        hasMore: boolean;
        totalCount: number;
      };
      expect(page2.items.map((x) => x.id)).toEqual(['c_valid.png']);
      expect(page2.totalCount).toBe(2);
      expect(page2.hasMore).toBe(false);
      expect(page2.nextCursor).toBeNull();

      // R10-P2-2(b)：人工向 index.json 注入无摘要旧版 aiTags 后，listStickers 绝不能放行并会清除该无摘要视觉标签
      const docForUnhashed = JSON.parse(fs.readFileSync(idxPath, 'utf8')) as {
        entries: Record<string, Record<string, unknown>>;
      };
      docForUnhashed.entries['a_stale.png'] = {
        ...docForUnhashed.entries['a_stale.png'],
        aiTags: ['无摘要偷渡标签'],
      };
      delete docForUnhashed.entries['a_stale.png']!.aiTagContentSha256;
      fs.writeFileSync(idxPath, JSON.stringify(docForUnhashed, null, 2), 'utf8');
      const unhashedCheck = (await manager.invoke('sticker-pack', 'listStickers', {})) as {
        items: Array<{ id: string; aiTags?: string[] }>;
      };
      expect(unhashedCheck.items.find((x) => x.id === 'a_stale.png')?.aiTags).toEqual([]);
    } finally {
      await manager.disposeAll();
    }
  });

  it('R12：初始扫描祖先 lstat EACCES 保留缓存、部分扫描清零无摘要 aiTags、预览消失/坏魔数校正游标', async () => {
    const pngA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01]);
    const makeManager = (pluginDataRoot: string, emptyGlobalPlugins: string) => {
      const enabledMap = new Map<string, boolean>();
      return new PluginManager({
        pluginsDirs: [emptyGlobalPlugins],
        builtinPluginsDir: BUILTIN_PLUGINS_DIR,
        pluginDataRoot,
        appVersion: '0.2.0-test',
        readEnabled: (id) => enabledMap.get(id),
        writeEnabled: (id, v) => {
          enabledMap.set(id, v);
        },
      });
    };

    // 1. R10-P2-1：初始 scanCandidates 祖先目录 lstatSync EACCES（早于魔数读取）不销毁既有手工标签与带摘要 aiTags
    const dataRoot1 = makeTempDir('jsll-sticker-r12-p1-data-');
    const global1 = makeTempDir('jsll-sticker-r12-p1-global-');
    const dir1 = makeTempDir('jsll-sticker-r12-p1-assets-');
    const sub1 = path.join(dir1, 'subpack');
    fs.mkdirSync(sub1, { recursive: true });
    const subItem1 = path.join(sub1, 'd_sub.png');
    fs.writeFileSync(subItem1, pngA);
    const mgr1 = makeManager(dataRoot1, global1);
    try {
      mgr1.scanAndLoadSync();
      await mgr1.setEnabled('sticker-pack', true);
      mgr1.savePluginConfig('sticker-pack', { stickerDir: dir1, insertMode: 'attach' });
      const init1 = (await mgr1.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
      };
      await mgr1.invoke('sticker-pack', 'updateStickerTags', {
        expectedDirectoryKey: init1.directoryKey,
        id: 'subpack/d_sub.png',
        tags: ['手工保留'],
      });
      await mgr1.invoke('sticker-pack', 'setAiTags', {
        expectedDirectoryKey: init1.directoryKey,
        items: [{ id: 'subpack/d_sub.png', aiTags: ['扫描期祖先保护'] }],
      });

      const sub1Real = fs.realpathSync.native(sub1);
      const subItem1Real = fs.realpathSync.native(subItem1);
      const origStat1 = fs.statSync.bind(fs);
      const origLstat1 = fs.lstatSync.bind(fs);
      const origOpen1 = fs.openSync.bind(fs);
      let sawSubItemStat = false;
      let sawMagicOpenBeforeInject = false;
      let injectedScanEacces = false;
      const openSpy1 = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (!injectedScanEacces && String(target).toLowerCase() === subItem1Real.toLowerCase()) {
          sawMagicOpenBeforeInject = true;
        }
        return origOpen1(target, flags, mode);
      }) as typeof fs.openSync);
      const statSpy1 = vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (String(target).toLowerCase() === subItem1Real.toLowerCase()) {
          sawSubItemStat = true;
        }
        return origStat1(target, options as never);
      }) as typeof fs.statSync);
      const lstatSpy1 = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
        if (
          sawSubItemStat &&
          !injectedScanEacces &&
          String(target).toLowerCase() === sub1Real.toLowerCase()
        ) {
          injectedScanEacces = true;
          throw Object.assign(new Error('EACCES: scan ancestor check blocked'), { code: 'EACCES' });
        }
        return origLstat1(target, options as never);
      }) as typeof fs.lstatSync);
      let scanErrRes: {
        entries: Array<{ id: string; tags?: string[]; aiTags?: string[]; aiTagContentSha256?: string }>;
        diagnostics: { skippedUnavailable: number };
      };
      try {
        scanErrRes = (await mgr1.invoke('sticker-pack', 'listIndexedStickers', {})) as typeof scanErrRes;
      } finally {
        lstatSpy1.mockRestore();
        statSpy1.mockRestore();
        openSpy1.mockRestore();
      }
      expect(injectedScanEacces).toBe(true);
      expect(sawMagicOpenBeforeInject).toBe(false);
      expect(scanErrRes.diagnostics.skippedUnavailable).toBeGreaterThanOrEqual(1);
      const preserved = scanErrRes.entries.find((e) => e.id === 'subpack/d_sub.png');
      expect(preserved?.tags).toEqual(['手工保留']);
      expect(preserved?.aiTags).toEqual(['扫描期祖先保护']);
      expect(preserved?.aiTagContentSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await mgr1.disposeAll();
    }

    // 2. R10-P2-2：部分扫描保留旧记录时，必须剥离无 aiTagContentSha256 的旧 aiTags，同时保留手工标签与有摘要 aiTags
    const dataRoot2 = makeTempDir('jsll-sticker-r12-p2-data-');
    const global2 = makeTempDir('jsll-sticker-r12-p2-global-');
    const dir2 = makeTempDir('jsll-sticker-r12-p2-assets-');
    const sub2 = path.join(dir2, 'subpack');
    fs.mkdirSync(sub2, { recursive: true });
    const rootKeep = path.join(dir2, 'root.png');
    const unhashedPath = path.join(sub2, 'unhashed.png');
    const hashedPath = path.join(sub2, 'hashed.png');
    fs.writeFileSync(rootKeep, pngA);
    fs.writeFileSync(unhashedPath, pngA);
    fs.writeFileSync(hashedPath, pngA);
    const mgr2 = makeManager(dataRoot2, global2);
    try {
      mgr2.scanAndLoadSync();
      await mgr2.setEnabled('sticker-pack', true);
      mgr2.savePluginConfig('sticker-pack', { stickerDir: dir2, insertMode: 'attach' });
      const init2 = (await mgr2.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
      };
      await mgr2.invoke('sticker-pack', 'updateStickerTags', {
        expectedDirectoryKey: init2.directoryKey,
        id: 'subpack/unhashed.png',
        tags: ['保留手工'],
      });
      await mgr2.invoke('sticker-pack', 'updateStickerTags', {
        expectedDirectoryKey: init2.directoryKey,
        id: 'subpack/hashed.png',
        tags: ['保留手工2'],
      });
      await mgr2.invoke('sticker-pack', 'setAiTags', {
        expectedDirectoryKey: init2.directoryKey,
        items: [{ id: 'subpack/hashed.png', aiTags: ['有效摘要标签'] }],
      });

      const idx2Path = path.join(dataRoot2, 'sticker-pack', 'index.json');
      const seededDoc = JSON.parse(fs.readFileSync(idx2Path, 'utf8')) as {
        entries: Record<string, Record<string, unknown>>;
      };
      seededDoc.entries['subpack/unhashed.png'] = {
        ...seededDoc.entries['subpack/unhashed.png'],
        aiTags: ['未摘要偷渡标签'],
      };
      delete seededDoc.entries['subpack/unhashed.png']!.aiTagContentSha256;
      fs.writeFileSync(idx2Path, JSON.stringify(seededDoc, null, 2), 'utf8');

      const sub2Real = fs.realpathSync.native(sub2);
      const origReaddir2 = fs.readdirSync.bind(fs);
      const readdirSpy2 = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
        if (String(target).toLowerCase() === sub2Real.toLowerCase()) {
          throw Object.assign(new Error('EACCES: subpack unreadable during partial scan'), { code: 'EACCES' });
        }
        return origReaddir2(target, options as never);
      }) as typeof fs.readdirSync);
      let queriedStale: { entries: Array<{ id: string }> };
      let partialAll: {
        entries: Array<{ id: string; tags?: string[]; aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      try {
        queriedStale = (await mgr2.invoke('sticker-pack', 'listIndexedStickers', {
          query: '未摘要偷渡标签',
        })) as typeof queriedStale;
        partialAll = (await mgr2.invoke('sticker-pack', 'listIndexedStickers', {})) as typeof partialAll;
      } finally {
        readdirSpy2.mockRestore();
      }
      expect(queriedStale.entries).toEqual([]);
      const preservedUnhashed = partialAll.entries.find((e) => e.id === 'subpack/unhashed.png');
      expect(preservedUnhashed?.tags).toEqual(['保留手工']);
      expect(preservedUnhashed?.aiTags).toEqual([]);
      expect('aiTagContentSha256' in (preservedUnhashed ?? {})).toBe(false);
      const diskAfterPartial = JSON.parse(fs.readFileSync(idx2Path, 'utf8')) as {
        entries: Record<string, { tags?: string[]; aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      expect(diskAfterPartial.entries['subpack/unhashed.png']?.tags).toEqual(['保留手工']);
      expect(diskAfterPartial.entries['subpack/unhashed.png']?.aiTags).toEqual([]);
      expect('aiTagContentSha256' in (diskAfterPartial.entries['subpack/unhashed.png'] ?? {})).toBe(false);
      const preservedHashed = partialAll.entries.find((e) => e.id === 'subpack/hashed.png');
      expect(preservedHashed?.tags).toEqual(['保留手工2']);
      expect(preservedHashed?.aiTags).toEqual(['有效摘要标签']);
      expect(preservedHashed?.aiTagContentSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await mgr2.disposeAll();
    }

    // 3. R10-P2-3：预览读取期间文件消失（ENOENT）或魔数损坏时，必须计入 evictedMatchCount 避免下页跳过后续项
    const dataRoot3 = makeTempDir('jsll-sticker-r12-p3-data-');
    const global3 = makeTempDir('jsll-sticker-r12-p3-global-');
    const dir3 = makeTempDir('jsll-sticker-r12-p3-assets-');
    const aVanish = path.join(dir3, 'a_vanish.png');
    const bValid3 = path.join(dir3, 'b_valid.png');
    const cValid3 = path.join(dir3, 'c_valid.png');
    fs.writeFileSync(aVanish, pngA);
    fs.writeFileSync(bValid3, pngA);
    fs.writeFileSync(cValid3, pngA);
    const mgr3 = makeManager(dataRoot3, global3);
    try {
      mgr3.scanAndLoadSync();
      await mgr3.setEnabled('sticker-pack', true);
      mgr3.savePluginConfig('sticker-pack', { stickerDir: dir3, insertMode: 'attach' });

      const aVanishReal = fs.realpathSync.native(aVanish);
      const origOpen3 = fs.openSync.bind(fs);
      let aVanishOpenCount = 0;
      let injectedVanish = false;
      const vanishSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(target).toLowerCase() === aVanishReal.toLowerCase()) {
          aVanishOpenCount += 1;
          if (aVanishOpenCount === 2) {
            injectedVanish = true;
            fs.unlinkSync(aVanishReal);
            throw Object.assign(new Error('ENOENT: vanished right before preview read'), { code: 'ENOENT' });
          }
        }
        return origOpen3(target, flags, mode);
      }) as typeof fs.openSync);
      let vanishPage1: {
        items: Array<{ id: string }>;
        totalCount: number;
        hasMore: boolean;
        nextCursor: number | null;
      };
      try {
        vanishPage1 = (await mgr3.invoke('sticker-pack', 'listStickers', {
          cursor: 0,
          pageSize: 1,
        })) as typeof vanishPage1;
      } finally {
        vanishSpy.mockRestore();
      }
      expect(injectedVanish).toBe(true);
      expect(vanishPage1.items.map((x) => x.id)).toEqual(['b_valid.png']);
      expect(vanishPage1.totalCount).toBe(2);
      expect(vanishPage1.hasMore).toBe(true);
      expect(vanishPage1.nextCursor).toBe(1);

      const vanishPage2 = (await mgr3.invoke('sticker-pack', 'listStickers', {
        cursor: vanishPage1.nextCursor,
        pageSize: 1,
      })) as typeof vanishPage1;
      expect(vanishPage2.items.map((x) => x.id)).toEqual(['c_valid.png']);
      expect(vanishPage2.totalCount).toBe(2);
      expect(vanishPage2.hasMore).toBe(false);
      expect(vanishPage2.nextCursor).toBeNull();
    } finally {
      await mgr3.disposeAll();
    }

    const dataRoot4 = makeTempDir('jsll-sticker-r12-p4-data-');
    const global4 = makeTempDir('jsll-sticker-r12-p4-global-');
    const dir4 = makeTempDir('jsll-sticker-r12-p4-assets-');
    const aCorrupt = path.join(dir4, 'a_corrupt.png');
    const bValid4 = path.join(dir4, 'b_valid.png');
    const cValid4 = path.join(dir4, 'c_valid.png');
    fs.writeFileSync(aCorrupt, pngA);
    fs.writeFileSync(bValid4, pngA);
    fs.writeFileSync(cValid4, pngA);
    const mgr4 = makeManager(dataRoot4, global4);
    try {
      mgr4.scanAndLoadSync();
      await mgr4.setEnabled('sticker-pack', true);
      mgr4.savePluginConfig('sticker-pack', { stickerDir: dir4, insertMode: 'attach' });

      const aCorruptReal = fs.realpathSync.native(aCorrupt);
      const origOpen4 = fs.openSync.bind(fs);
      let aCorruptOpenCount = 0;
      let injectedCorrupt = false;
      const corruptSpy = vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(target).toLowerCase() === aCorruptReal.toLowerCase()) {
          aCorruptOpenCount += 1;
          if (aCorruptOpenCount === 2) {
            injectedCorrupt = true;
            fs.writeFileSync(aCorruptReal, Buffer.from('NOT_A_PNG_123456'));
          }
        }
        return origOpen4(target, flags, mode);
      }) as typeof fs.openSync);
      let corruptPage1: {
        items: Array<{ id: string }>;
        totalCount: number;
        hasMore: boolean;
        nextCursor: number | null;
      };
      try {
        corruptPage1 = (await mgr4.invoke('sticker-pack', 'listStickers', {
          cursor: 0,
          pageSize: 1,
        })) as typeof corruptPage1;
      } finally {
        corruptSpy.mockRestore();
      }
      expect(injectedCorrupt).toBe(true);
      expect(corruptPage1.items.map((x) => x.id)).toEqual(['b_valid.png']);
      expect(corruptPage1.totalCount).toBe(2);
      expect(corruptPage1.hasMore).toBe(true);
      expect(corruptPage1.nextCursor).toBe(1);

      const corruptPage2 = (await mgr4.invoke('sticker-pack', 'listStickers', {
        cursor: corruptPage1.nextCursor,
        pageSize: 1,
      })) as typeof corruptPage1;
      expect(corruptPage2.items.map((x) => x.id)).toEqual(['c_valid.png']);
      expect(corruptPage2.totalCount).toBe(2);
      expect(corruptPage2.hasMore).toBe(false);
      expect(corruptPage2.nextCursor).toBeNull();
    } finally {
      await mgr4.disposeAll();
    }

    // 4. R13 Spec P2：通过浅层目录联接指向深层(>MAX_SCAN_DEPTH)真实子目录，若真实路径祖先在 scanCandidates 遇 lstatSync EACCES，仍必须按规范 realPath 保留缓存标签
    const dataRoot5 = makeTempDir('jsll-sticker-r13-junc-data-');
    const global5 = makeTempDir('jsll-sticker-r13-junc-global-');
    const dir5 = makeTempDir('jsll-sticker-r13-junc-assets-');
    const d5Ancestor = path.join(dir5, 'd1', 'd2', 'd3', 'd4', 'd5');
    const deepPackDir = path.join(d5Ancestor, 'deep_pack');
    fs.mkdirSync(deepPackDir, { recursive: true });
    const deepImg = path.join(deepPackDir, 'deep.png');
    fs.writeFileSync(deepImg, pngA);
    const juncAlias = path.join(dir5, 'junc_pack');
    fs.symlinkSync(deepPackDir, juncAlias, process.platform === 'win32' ? 'junction' : 'dir');
    const mgr5 = makeManager(dataRoot5, global5);
    try {
      mgr5.scanAndLoadSync();
      await mgr5.setEnabled('sticker-pack', true);
      mgr5.savePluginConfig('sticker-pack', { stickerDir: dir5, insertMode: 'attach' });
      const init5 = (await mgr5.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
        entries: Array<{ id: string }>;
      };
      const canonicalDeepId = 'd1/d2/d3/d4/d5/deep_pack/deep.png';
      expect(init5.entries.map((e) => e.id)).toContain(canonicalDeepId);

      await mgr5.invoke('sticker-pack', 'updateStickerTags', {
        expectedDirectoryKey: init5.directoryKey,
        id: canonicalDeepId,
        tags: ['深层联接手工标签'],
      });
      await mgr5.invoke('sticker-pack', 'setAiTags', {
        expectedDirectoryKey: init5.directoryKey,
        items: [{ id: canonicalDeepId, aiTags: ['深层联接AI标签'] }],
      });

      const deepPackReal = fs.realpathSync.native(deepPackDir);
      const d5AncestorReal = fs.realpathSync.native(d5Ancestor);
      const origStat5 = fs.statSync.bind(fs);
      const origLstat5 = fs.lstatSync.bind(fs);
      let sawDeepPackStat = false;
      let injectedJuncEacces = false;
      const statSpy5 = vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (String(target).toLowerCase() === deepPackReal.toLowerCase()) {
          sawDeepPackStat = true;
        }
        return origStat5(target, options as never);
      }) as typeof fs.statSync);
      const lstatSpy5 = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
        if (
          sawDeepPackStat &&
          !injectedJuncEacces &&
          String(target).toLowerCase() === d5AncestorReal.toLowerCase()
        ) {
          injectedJuncEacces = true;
          throw Object.assign(new Error('EACCES: deep canonical ancestor unreadable via junction scan'), {
            code: 'EACCES',
          });
        }
        return origLstat5(target, options as never);
      }) as typeof fs.lstatSync);
      let afterJuncEacces: {
        entries: Array<{ id: string; tags?: string[]; aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      try {
        afterJuncEacces = (await mgr5.invoke('sticker-pack', 'listIndexedStickers', {})) as typeof afterJuncEacces;
      } finally {
        lstatSpy5.mockRestore();
        statSpy5.mockRestore();
      }
      expect(injectedJuncEacces).toBe(true);
      const preservedDeep = afterJuncEacces.entries.find((e) => e.id === canonicalDeepId);
      expect(preservedDeep?.tags).toEqual(['深层联接手工标签']);
      expect(preservedDeep?.aiTags).toEqual(['深层联接AI标签']);
      expect(preservedDeep?.aiTagContentSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await mgr5.disposeAll();
    }

    // 5. R15 Spec P2：多级目录联接（大小写不同目标 junc_a -> 深层 JUNC_B -> 深层(>MAX_SCAN_DEPTH) DEEP_PACK），持续多跳 EACCES 下仍保住两类标签
    const dataRoot6 = makeTempDir('jsll-sticker-r14-2hop-data-');
    const global6 = makeTempDir('jsll-sticker-r14-2hop-global-');
    const dir6 = makeTempDir('jsll-sticker-r14-2hop-assets-');
    const d4Ancestor6 = path.join(dir6, 'd1', 'd2', 'd3', 'd4');
    const deepPack6 = path.join(d4Ancestor6, 'd5', 'deep_pack');
    fs.mkdirSync(deepPack6, { recursive: true });
    fs.writeFileSync(path.join(deepPack6, 'deep.png'), pngA);
    const dir6Real = fs.realpathSync.native(dir6);
    const juncB6 = path.join(dir6Real, 'd1', 'd2', 'd3', 'd4', 'junc_b');
    const juncA6 = path.join(dir6Real, 'junc_a');
    const juncBTarget6 =
      process.platform === 'win32'
        ? path.join(dir6Real, 'D1', 'D2', 'D3', 'D4', 'D5', 'DEEP_PACK')
        : deepPack6;
    const juncATarget6 =
      process.platform === 'win32'
        ? path.join(dir6Real, 'D1', 'D2', 'D3', 'D4', 'JUNC_B')
        : juncB6;
    fs.symlinkSync(juncBTarget6, juncB6, process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(juncATarget6, juncA6, process.platform === 'win32' ? 'junction' : 'dir');
    const mgr6 = makeManager(dataRoot6, global6);
    try {
      mgr6.scanAndLoadSync();
      await mgr6.setEnabled('sticker-pack', true);
      mgr6.savePluginConfig('sticker-pack', { stickerDir: dir6, insertMode: 'attach' });
      const init6 = (await mgr6.invoke('sticker-pack', 'listIndexedStickers', {})) as {
        directoryKey: string;
        entries: Array<{ id: string }>;
      };
      const canonicalTwoHopId = 'd1/d2/d3/d4/d5/deep_pack/deep.png';
      expect(init6.entries.map((e) => e.id)).toContain(canonicalTwoHopId);

      await mgr6.invoke('sticker-pack', 'updateStickerTags', {
        expectedDirectoryKey: init6.directoryKey,
        id: canonicalTwoHopId,
        tags: ['两级联接手工标签'],
      });
      await mgr6.invoke('sticker-pack', 'setAiTags', {
        expectedDirectoryKey: init6.directoryKey,
        items: [{ id: canonicalTwoHopId, aiTags: ['两级联接AI标签'] }],
      });

      const juncAPath = path.join(dir6Real, 'junc_a');
      const juncBPath = path.join(dir6Real, 'd1', 'd2', 'd3', 'd4', 'junc_b');
      const deepPackPath = path.join(dir6Real, 'd1', 'd2', 'd3', 'd4', 'd5', 'deep_pack');
      const origRealpath6 = fs.realpathSync.native.bind(fs.realpathSync);

      // Pass 1：对 junc_a 与 junc_b 持续注入 realpathSync EACCES，但 DEEP_PACK 自身可解析为小写规范路径
      let persistentTwoHopHits = 0;
      const realpathSpyPass1 = vi
        .spyOn(fs.realpathSync, 'native')
        .mockImplementation(((target: fs.PathLike, options?: unknown) => {
          const norm = String(target).toLowerCase();
          if (norm === juncAPath.toLowerCase() || norm === juncBPath.toLowerCase()) {
            persistentTwoHopHits += 1;
            throw Object.assign(new Error('EACCES: persistent realpath blocked on multi-hop junction'), {
              code: 'EACCES',
            });
          }
          return origRealpath6(target, options as never);
        }) as typeof fs.realpathSync.native);
      let afterTwoHopPass1: {
        entries: Array<{ id: string; tags?: string[]; aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      try {
        afterTwoHopPass1 = (await mgr6.invoke('sticker-pack', 'listIndexedStickers', {})) as typeof afterTwoHopPass1;
      } finally {
        realpathSpyPass1.mockRestore();
      }
      expect(persistentTwoHopHits).toBeGreaterThanOrEqual(3);
      const preservedTwoHop1 = afterTwoHopPass1.entries.find((e) => e.id === canonicalTwoHopId);
      expect(preservedTwoHop1?.tags).toEqual(['两级联接手工标签']);
      expect(preservedTwoHop1?.aiTags).toEqual(['两级联接AI标签']);
      expect(preservedTwoHop1?.aiTagContentSha256).toMatch(/^[a-f0-9]{64}$/);

      // Pass 2：对全部联接跳及规范目标（junc_a / junc_b / deep_pack）持续注入 realpathSync EACCES，仅剩 readlinkSync 的大写目标拼写
      let allHopEaccesHits = 0;
      const realpathSpyPass2 = vi
        .spyOn(fs.realpathSync, 'native')
        .mockImplementation(((target: fs.PathLike, options?: unknown) => {
          const norm = String(target).toLowerCase();
          if (
            norm === juncAPath.toLowerCase() ||
            norm === juncBPath.toLowerCase() ||
            norm === deepPackPath.toLowerCase()
          ) {
            allHopEaccesHits += 1;
            throw Object.assign(new Error('EACCES: persistent realpath blocked on all hops'), {
              code: 'EACCES',
            });
          }
          return origRealpath6(target, options as never);
        }) as typeof fs.realpathSync.native);
      let afterTwoHopPass2: {
        entries: Array<{ id: string; tags?: string[]; aiTags?: string[]; aiTagContentSha256?: string }>;
      };
      try {
        afterTwoHopPass2 = (await mgr6.invoke('sticker-pack', 'listIndexedStickers', {})) as typeof afterTwoHopPass2;
      } finally {
        realpathSpyPass2.mockRestore();
      }
      expect(allHopEaccesHits).toBeGreaterThanOrEqual(4);
      const preservedTwoHop2 = afterTwoHopPass2.entries.find((e) => e.id === canonicalTwoHopId);
      expect(preservedTwoHop2?.tags).toEqual(['两级联接手工标签']);
      expect(preservedTwoHop2?.aiTags).toEqual(['两级联接AI标签']);
      expect(preservedTwoHop2?.aiTagContentSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await mgr6.disposeAll();
    }
  });

  it('electron-builder.yml includes both plugins/voice-input and plugins/sticker-pack in official-plugins', () => {
    const builderPath = path.join(REPO_ROOT, 'electron-builder.yml');
    const content = fs.readFileSync(builderPath, 'utf8');
    expect(content).toContain('from: plugins/voice-input');
    expect(content).toContain('to: official-plugins/voice-input');
    expect(content).toContain('from: plugins/sticker-pack');
    expect(content).toContain('to: official-plugins/sticker-pack');
  });
});
