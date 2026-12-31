import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { validatePluginManifest } from '../../src/shared/plugin.js';
import hardwareManifest from '../../plugins/hardware-diagnostics/manifest.json' with { type: 'json' };
import voiceManifest from '../../plugins/voice-input/manifest.json' with { type: 'json' };
import stickerManifest from '../../plugins/sticker-pack/manifest.json' with { type: 'json' };

interface DiskModule {
  activate(context: Record<string, unknown>): void;
  deactivate(): void;
  normalizeTargetDir(raw: unknown): string;
  scanDirectory(args: Record<string, unknown>, context?: Record<string, unknown>): Promise<{
    ok: boolean;
    planId: string;
    items: Array<Record<string, unknown> & { id: string; path: string; tier: string }>;
    cancelled?: boolean;
    message?: string;
  }>;
  executeCleanup(args: Record<string, unknown>, context?: Record<string, unknown>): Promise<Record<string, unknown>>;
  cancelScan(): { cancelled: boolean };
  scanStatus(): { active: boolean; cancelled: boolean; checked: number };
  listDrives(): Promise<{ ok: boolean; drives: Array<Record<string, unknown>> }>;
}

interface StickerModule {
  activate(context: Record<string, unknown>): void;
  deactivate(): void;
  listStickers(args?: Record<string, unknown>): {
    configured: boolean;
    items: Array<Record<string, unknown> & { id: string; previewDataUrl?: string; thumbnailDataUrl?: string }>;
    packFilter?: string | null;
    truncationHint?: string | null;
    emptyHint?: string;
  };
  listIndexedStickers(args?: Record<string, unknown>): {
    configured: boolean;
    entries: Array<Record<string, unknown> & { id: string; aiTags?: string[]; thumbnailDataUrl?: string }>;
    directoryKey?: string;
  };
  setAiTags(args: Record<string, unknown>): { updatedCount?: number; staleCount?: number };
  resolveStickerFile(args: Record<string, unknown>): { filePath?: string; contentSha256?: string } | null;
}

interface InstallerModule {
  VoiceInstaller: new (options: Record<string, unknown>) => {
    start(options?: Record<string, unknown>): { started: boolean };
    cancel(): { cancelled: boolean };
    getStatus(): Record<string, unknown>;
    inspectAsset(asset: Record<string, unknown>): {
      installed: boolean;
      exists: boolean;
      reason: string;
    };
    assetStatuses(): Array<{ id: string; installed: boolean; needsRepair: boolean; reason: string }>;
    isInstalled(asset: Record<string, unknown>, targetPath: string): boolean;
    running: Promise<void> | null;
  };
}

const roots: string[] = [];

async function makeRoot(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

describe('P1-D hardware-diagnostics 升级', () => {
  it('工作台只注册一个硬件仪表盘，设置页复用同一面板', () => {
    const verdict = validatePluginManifest(hardwareManifest);
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    const slots = verdict.manifest.uiSlots ?? [];
    expect(slots.find((slot) => slot.id === 'hardware-overview')).toMatchObject({
      slot: 'workbench.tab',
      uiKind: 'action-checklist-panel',
    });
    expect(slots.find((slot) => slot.id === 'hardware-dashboard')).toMatchObject({
      slot: 'settings.page',
      uiKind: 'action-checklist-panel',
      invokeMethod: 'inspect',
    });
    expect(slots.filter((slot) => slot.slot === 'workbench.tab').map((slot) => slot.id)).toEqual(['hardware-overview']);
    expect(verdict.manifest.configSchema?.[0]?.key).toBe('crystalDiskInfoDir');
  });

  it('收集器按类隔离超时、提供单类回退并输出 CDI 安装线索', async () => {
    const source = await fs.readFile(
      path.join(process.cwd(), 'plugins', 'hardware-diagnostics', 'index.mjs'),
      'utf8',
    );
    expect(source).toContain('Start-Job');
    expect(source).toContain('Wait-Job');
    expect(source).toContain('readInventoryFallback');
    expect(source).toContain('Promise.allSettled');
    expect(source).toContain('cdiInstalls');
    expect(source).toContain('detectCrystalDiskInfo');
    expect(source).toContain('smart-guidance');
    expect(source).toContain('storage: storageMeta(inventory), cdi: cdiMeta(snapshots)');
  });
});

describe('P1-D disk-cleanup 升级', () => {
  it('盘符简写归一化与去开发者腔错误', async () => {
    const cleanup = await import(new URL('../../plugins/disk-cleanup/index.mjs', import.meta.url).href) as DiskModule;
    expect(cleanup.normalizeTargetDir('D')).toBe('D:\\');
    expect(cleanup.normalizeTargetDir('d:')).toBe('D:\\');
    expect(cleanup.normalizeTargetDir('D:work')).toBe('D:\\work');
    expect(cleanup.normalizeTargetDir('"D:"')).toBe('D:\\');
    await expect(cleanup.scanDirectory({ targetDir: 'relative-folder' })).rejects.toThrow('请选择完整的本地目录路径');
    const missing = await cleanup.scanDirectory({ targetDir: 'Z:\\definitely-missing-dir' }).catch((err) => err);
    expect(String(missing instanceof Error ? missing.message : missing)).not.toContain('scanDirectory');
    expect(String(missing instanceof Error ? missing.message : missing)).not.toContain('targetDir');
  });

  it('扫描可取消并保留已发现结果，进度查询返回非阻塞状态', async () => {
    const cleanup = await import(new URL('../../plugins/disk-cleanup/index.mjs', import.meta.url).href) as DiskModule;
    const root = await makeRoot('jsll-p1d-disk-cancel-');
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(path.join(workspace, '.cache'), { recursive: true });
    expect((await cleanup.listDrives()).ok).toBe(true);
    cleanup.activate({ pluginId: 'disk-cleanup', dataDir: path.join(root, 'plugin-data') });
    const pending = cleanup.scanDirectory({ targetDir: workspace });
    expect(cleanup.cancelScan().cancelled).toBe(true);
    const plan = await pending;
    expect(plan.ok).toBe(true);
    expect(plan.cancelled).toBe(true);
    expect(plan.message).toContain('保留');
    expect(cleanup.scanStatus().active).toBe(false);
    cleanup.deactivate();
  });

  it('拒绝并发清理，并返回首次清理前后的磁盘可用空间对照', async () => {
    const cleanup = await import(new URL('../../plugins/disk-cleanup/index.mjs', import.meta.url).href) as DiskModule;
    const root = await makeRoot('jsll-p1d-disk-free-');
    const workspace = path.join(root, 'workspace');
    const cache = path.join(workspace, '.cache');
    const trash = path.join(root, 'trash');
    await fs.mkdir(cache, { recursive: true });
    await fs.writeFile(path.join(cache, 'payload.bin'), Buffer.alloc(4096, 7));
    cleanup.activate({
      pluginId: 'disk-cleanup',
      dataDir: path.join(root, 'plugin-data'),
      trashPath: async (target: string) => {
        await fs.mkdir(trash, { recursive: true });
        await fs.rename(target, path.join(trash, path.basename(target)));
      },
    });
    const plan = await cleanup.scanDirectory({ targetDir: workspace });
    const item = plan.items.find((entry) => entry.name === '.cache');
    expect(item).toBeDefined();
    const request = { planId: plan.planId, itemIds: [item!.id] };
    const [report, concurrent] = await Promise.all([
      cleanup.executeCleanup(request),
      cleanup.executeCleanup(request),
    ]);
    expect(concurrent).toMatchObject({ ok: false, status: 'rejected', reason: 'cleanup-in-progress' });
    expect(report.ok).toBe(true);
    expect(Array.isArray(report.driveSpace)).toBe(true);
    const [space] = report.driveSpace as Array<Record<string, unknown>>;
    expect(typeof space.root).toBe('string');
    expect(space.beforeBytes === null || typeof space.beforeBytes === 'number').toBe(true);
    expect(space.afterBytes === null || typeof space.afterBytes === 'number').toBe(true);
    cleanup.deactivate();
  });

  it('统计候选期间停止扫描，已核对的缓存仍出现在结果里', async () => {
    const cleanup = await import(new URL('../../plugins/disk-cleanup/index.mjs', import.meta.url).href) as DiskModule;
    const root = await makeRoot('jsll-p1d-disk-partial-');
    const workspace = path.join(root, 'workspace');
    const names = ['.cache', '.next', '.turbo', '.vite', 'build', 'coverage', 'dist', 'out'];
    for (const name of names) {
      const cache = path.join(workspace, name);
      await fs.mkdir(cache, { recursive: true });
      await Promise.all(Array.from({ length: 24 }, (_, i) => fs.writeFile(path.join(cache, `payload-${i}.bin`), 'cache')));
    }
    cleanup.activate({ pluginId: 'disk-cleanup', dataDir: path.join(root, 'plugin-data') });
    try {
      const pending = cleanup.scanDirectory({ targetDir: workspace });
      await expect.poll(() => {
        const status = cleanup.scanStatus();
        return status.checked > 0 || !status.active;
      }, { interval: 1, timeout: 15_000 }).toBe(true);
      const { cancelled } = cleanup.cancelScan();
      const plan = await pending;
      expect(cancelled).toBe(true);
      expect(plan).toMatchObject({ ok: true, cancelled: true });
      expect(plan.items.length).toBeGreaterThan(0);
      expect(plan.items.length).toBeLessThan(names.length);
      expect(plan.items.every((item) => item.tier === 'safe-cache' && item.selectable === true)).toBe(true);
    } finally {
      cleanup.deactivate();
    }
  });
});

describe('P1-D voice-input 升级', () => {
  it('清单补齐设置页与语言配置', () => {
    const verdict = validatePluginManifest(voiceManifest);
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.manifest.uiSlots?.find((slot) => slot.id === 'voice-model')).toMatchObject({
      slot: 'settings.page',
      uiKind: 'action-checklist-panel',
      invokeMethod: 'status',
      executeMethod: 'install',
    });
    expect(verdict.manifest.configSchema?.[0]).toMatchObject({
      key: 'language',
      type: 'select',
      defaultValue: 'auto',
    });
  });

  it('同字节但校验不符的文件被标记为需修复，真实 SHA-256 才判定已安装', async () => {
    const { VoiceInstaller } = await import(new URL('../../plugins/voice-input/installer.mjs', import.meta.url).href) as InstallerModule;
    const voiceDir = await makeRoot('jsll-p1d-voice-install-');
    const payload = Buffer.from('verified-voice-model-payload');
    const crypto = await import('node:crypto');
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const asset = {
      id: 'fixture-model',
      label: '示例模型',
      target: 'models/fixture.bin',
      sizeBytes: payload.length,
      sha256,
      url: 'https://huggingface.co/example/fixture.bin',
    };
    const targetPath = path.join(voiceDir, asset.target);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, payload);
    const installer = new VoiceInstaller({ voiceDir });
    expect(installer.inspectAsset(asset)).toMatchObject({ installed: true, reason: 'ok' });
    expect(installer.isInstalled(asset, targetPath)).toBe(true);
    // 同字节数、内容损坏：不得被当成已安装
    const corrupted = Buffer.from(payload);
    corrupted[0] ^= 0xff;
    await fs.writeFile(targetPath, corrupted);
    expect(installer.inspectAsset(asset)).toMatchObject({ installed: false, exists: true, reason: 'hash-mismatch' });
    expect(installer.isInstalled(asset, targetPath)).toBe(false);
  });

  it('下载失败会回退镜像并重试，损坏内容不会落地', async () => {
    const { VoiceInstaller } = await import(new URL('../../plugins/voice-input/installer.mjs', import.meta.url).href) as InstallerModule;
    const voiceDir = await makeRoot('jsll-p1d-voice-download-');
    const payload = Buffer.from('mirror-payload');
    const crypto = await import('node:crypto');
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const asset = {
      id: 'mirror-model',
      label: '镜像模型',
      target: 'models/mirror.bin',
      sizeBytes: payload.length,
      sha256,
      url: 'https://huggingface.co/example/mirror.bin',
    };
    const urls: string[] = [];
    let oversizedStreamCancelled = false;
    let readerReleasedBeforeRetry = false;
    const oversized = new ReadableStream({
      start(controller) { controller.enqueue(Buffer.alloc(asset.sizeBytes + 1)); },
      cancel() { oversizedStreamCancelled = true; },
    });
    const fetchImpl = async (url: string) => {
      urls.push(url);
      if (urls.length === 1) return new Response(oversized, { status: 200 });
      if (urls.length === 2) readerReleasedBeforeRetry = !oversized.locked && oversizedStreamCancelled;
      if (url.includes('huggingface.co')) return new Response('blocked', { status: 503 });
      return new Response(payload, { status: 200 });
    };
    const installer = new VoiceInstaller({ voiceDir, fetch: fetchImpl });
    installer.start({ assets: [asset] });
    await installer.running;
    expect(readerReleasedBeforeRetry).toBe(true);
    expect(urls.some((url) => url.includes('hf-mirror.com'))).toBe(true);
    expect(installer.inspectAsset(asset).installed).toBe(true);
    expect((await fs.readFile(path.join(voiceDir, asset.target))).equals(payload)).toBe(true);

    // 内容损坏：下载器必须删除 .part 并保持目标缺失
    const badDir = await makeRoot('jsll-p1d-voice-bad-');
    const tampered = Buffer.from(payload);
    tampered[0] ^= 0xff;
    const badInstaller = new VoiceInstaller({
      voiceDir: badDir,
      fetch: async () => new Response(tampered, { status: 200 }),
    });
    badInstaller.start({ assets: [asset] });
    await badInstaller.running;
    expect(badInstaller.getStatus().error).toContain('SHA-256');
    await expect(fs.lstat(path.join(badDir, asset.target))).rejects.toThrow();
    await expect(fs.lstat(`${path.join(badDir, asset.target)}.part`)).rejects.toThrow();
  });

  it('推理已移出主进程并默认自动检测语言', async () => {
    const indexSource = await fs.readFile(path.join(process.cwd(), 'plugins', 'voice-input', 'index.mjs'), 'utf8');
    const transcriber = await fs.readFile(path.join(process.cwd(), 'plugins', 'voice-input', 'transcriber.mjs'), 'utf8');
    expect(indexSource).toContain('fork(');
    expect(indexSource).toContain('WORKER_FLAG');
    expect(indexSource).toContain('resolveLanguage');
    expect(transcriber).toContain("options.language ?? 'auto'");
    expect(transcriber).toContain('result?.lang');
    expect(transcriber).toContain('下载语音模型');
    expect(transcriber).not.toContain('点击「安装」');
  });
});

describe('P1-D sticker-pack 升级', () => {
  async function activateStickerRoot(): Promise<{ module: StickerModule; root: string }> {
    const { root, module } = await setupStickerRoot();
    return { module, root };
  }

  async function setupStickerRoot(): Promise<{ root: string; module: StickerModule }> {
    const root = await makeRoot('jsll-p1d-sticker-');
    const dataDir = path.join(root, 'data');
    const stickerDir = path.join(root, 'stickers');
    await fs.mkdir(path.join(stickerDir, 'pack-one'), { recursive: true });
    await fs.writeFile(path.join(stickerDir, 'a%20b.png'), PNG_BYTES);
    await fs.writeFile(path.join(stickerDir, 'space name.png'), PNG_BYTES);
    await fs.writeFile(path.join(stickerDir, 'pack-one', 'smile.png'), PNG_BYTES);
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ values: { stickerDir, insertMode: 'attach' } }));
    const module = await import(new URL('../../plugins/sticker-pack/index.mjs', import.meta.url).href) as StickerModule;
    module.activate({ dataDir });
    return { root, module };
  }

  it('字面 %20 文件名不再被误解码，编码后的空格名仍可解析', async () => {
    const { module } = await activateStickerRoot();
    const listing = module.listStickers({});
    expect(listing.items.some((item) => item.id === 'a%20b.png')).toBe(true);
    expect(module.resolveStickerFile({ id: 'a%20b.png' })?.filePath).toContain('a%20b.png');
    expect(module.resolveStickerFile({ id: 'a%2520b.png' })?.filePath).toContain('a%20b.png');
    expect(module.resolveStickerFile({ id: 'space%20name.png' })?.filePath).toContain('space name.png');
    module.deactivate();
  });

  it('列表返回缩略图数据，索引可按需附带预览并支持重新打标', async () => {
    const { module } = await activateStickerRoot();
    const listing = module.listStickers({ pageSize: 48 });
    const literal = listing.items.find((item) => item.id === 'a%20b.png');
    expect(literal?.previewDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(listing.packFilter).toBeNull();

    const indexed = module.listIndexedStickers({ includePreview: true });
    const key = indexed.directoryKey;
    expect(key).toBeTruthy();
    const entry = indexed.entries.find((item) => item.id === 'a%20b.png');
    expect(entry?.thumbnailDataUrl).toMatch(/^data:image\/png;base64,/);
    const first = module.setAiTags({
      items: [{ id: 'a%20b.png', aiTags: ['开心'] }],
      expectedDirectoryKey: key,
    });
    expect(first.updatedCount).toBe(1);
    const second = module.setAiTags({
      items: [{ id: 'a%20b.png', aiTags: ['比心'] }],
      expectedDirectoryKey: key,
      merge: true,
    });
    expect(second.updatedCount).toBe(1);
    const after = module.listIndexedStickers({}).entries.find((item) => item.id === 'a%20b.png');
    expect(after?.aiTags).toEqual(['开心', '比心']);
    module.deactivate();
  });

  it('分组过滤与扫描截断提示直达界面', async () => {
    const { module } = await activateStickerRoot();
    const filtered = module.listStickers({ pack: 'not-exists' });
    expect(filtered.packFilter).toBe('not-exists');
    expect(filtered.emptyHint).toContain('not-exists');
    const normal = module.listStickers({});
    expect(normal.truncationHint).toBeNull();
    module.deactivate();
  });
});

describe('P1-D 清单校验', () => {
  it('表情包清单保持可解析', () => {
    expect(validatePluginManifest(stickerManifest).ok).toBe(true);
  });
});
