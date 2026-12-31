import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  DISK_CLEANUP_PLUGIN_ID,
  DISK_CLEANUP_SLOT_ID,
  validatePluginManifest,
} from '../../src/shared/plugin.js';
import manifest from '../../plugins/disk-cleanup/manifest.json' with { type: 'json' };

interface ScanItem {
  id: string;
  path: string;
  name: string;
  tier: string;
  reason: string | null;
  eligible: boolean;
  selectable: boolean;
  logicalBytes: number;
  reclaimableBytes: number;
  externalLinkBytes: number;
  fileCount: number;
  uniqueFiles: number;
  skippedReparsePoints: number;
  identity: {
    volumeSerial: number;
    fileIndexHigh: number;
    fileIndexLow: number;
  } | null;
}

interface ScanPlan {
  ok: boolean;
  planId: string;
  mode: string;
  items: ScanItem[];
  skippedReparsePoints: number;
}

interface ExecutionResult {
  id: string;
  path: string | null;
  status: string;
  reason: string | null;
  itemBytes?: number;
  quotaBytes?: number;
  bytesFreed?: number;
  deletedFiles?: number;
  deletedDirs?: number;
}

interface ExecutionReport {
  ok: boolean;
  status: string;
  planId: string;
  reason?: string;
  results: ExecutionResult[];
  totals: {
    requested: number;
    deleted: number;
    trashed: number;
    rejected: number;
    requiresDirectConfirm: number;
    bytesFreed: number;
    bytesTrashed: number;
  };
}

interface CleanupModule {
  activate(context: Record<string, unknown>): void;
  deactivate(): void;
  scanDirectory(args: Record<string, unknown>, context?: Record<string, unknown>): Promise<ScanPlan>;
  executeCleanup(args: Record<string, unknown>, context?: Record<string, unknown>): Promise<ExecutionReport>;
}

interface OpsModule {
  isProtectedPath(targetPath: string, options?: Record<string, unknown>): { protected: boolean; reason: string | null };
}

let cleanup: CleanupModule;
let ops: OpsModule;
const roots: string[] = [];

beforeAll(async () => {
  cleanup = await import(new URL('../../plugins/disk-cleanup/index.mjs', import.meta.url).href) as CleanupModule;
  ops = await import(new URL('../../plugins/disk-cleanup/win32-disk-ops.mjs', import.meta.url).href) as OpsModule;
});

afterEach(() => {
  cleanup.deactivate();
});

afterAll(async () => {
  for (const root of roots) {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function makeRoot(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

function activateFor(root: string): {
  baseDataDir: string;
  storageDir: string;
  trashDir: string;
  trashCalls: string[];
} {
  const baseDataDir = path.join(root, 'app-data');
  const storageDir = path.join(root, 'storage-root');
  const trashDir = path.join(root, 'trash');
  const trashCalls: string[] = [];
  cleanup.activate({
    pluginId: 'disk-cleanup',
    dataDir: path.join(root, 'plugin-data'),
    appVersion: '1.0.0',
    baseDataDir,
    storageDir,
    protectedRoots: [baseDataDir, storageDir],
    trashPath: async (target: string) => {
      trashCalls.push(target);
      await fs.mkdir(trashDir, { recursive: true });
      await fs.rename(target, path.join(trashDir, `${Date.now()}-${path.basename(target)}`));
    },
  });
  return { baseDataDir, storageDir, trashDir, trashCalls };
}

describe('disk-cleanup DC-2 真实 NTFS 语义', () => {
  it('清单通过宿主校验：hard-drive 图标、action-checklist-panel 与两项 Agent 工具', () => {
    const verdict = validatePluginManifest(manifest);
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.manifest).toMatchObject({
      id: DISK_CLEANUP_PLUGIN_ID,
      name: '透明磁盘体检与清理',
      version: '1.0.0',
      kind: 'capability',
      entry: 'index.mjs',
      icon: 'hard-drive',
      capabilities: ['agent:tools', 'ui:slot'],
    });
    expect(verdict.manifest.uiSlots?.[0]).toMatchObject({
      id: DISK_CLEANUP_SLOT_ID,
      slot: 'workbench.tab',
      uiKind: 'action-checklist-panel',
      invokeMethod: 'scanDisk',
      executeMethod: 'executeCleanup',
      deepScanMethod: 'scanDirectory',
    });
    expect(verdict.manifest.agentTools?.map((tool) => ({
      name: tool.name,
      readOnly: tool.readOnly,
      requireExplicitApproval: tool.requireExplicitApproval,
      timeoutMs: tool.timeoutMs,
    }))).toEqual([
      { name: 'scan_disk', readOnly: true, requireExplicitApproval: undefined, timeoutMs: 45_000 },
      { name: 'clean_disk_plan', readOnly: false, requireExplicitApproval: true, timeoutMs: 60_000 },
    ]);
  });

  it.skipIf(process.platform !== 'win32')(
    '扫描跳过真实 Junction，含联接的目录不能整棵移入回收站',
    async () => {
      const root = await makeRoot('jsll-dc2-junction-');
      const workspace = path.join(root, 'workspace');
      const tmpDir = path.join(workspace, 'tmp');
      const external = path.join(root, 'external');
      await fs.mkdir(tmpDir, { recursive: true });
      await fs.mkdir(external, { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'inside.bin'), Buffer.alloc(1024, 1));
      await fs.writeFile(path.join(external, 'sentinel.txt'), 'external-sentinel');
      await fs.symlink(external, path.join(tmpDir, 'link'), 'junction');

      const ctx = activateFor(root);
      const plan = await cleanup.scanDirectory({ targetDir: workspace });
      const item = plan.items.find((candidate) => candidate.name === 'tmp');
      expect(item).toBeDefined();
      expect(item!.selectable).toBe(false);
      expect(item!.skippedReparsePoints).toBeGreaterThanOrEqual(1);
      expect(plan.skippedReparsePoints).toBeGreaterThanOrEqual(1);
      // 外部 sentinel 与链接元数据不计入内部文件字节。
      expect(item!.logicalBytes).toBe(1024);
      expect(item!.reclaimableBytes).toBe(0);

      const report = await cleanup.executeCleanup({ planId: plan.planId, itemIds: [item!.id] });
      expect(report.results[0]?.status).toBe('rejected');
      expect(ctx.trashCalls).toHaveLength(0);
      expect(await exists(path.join(tmpDir, 'link'))).toBe(true);
      expect(await fs.readFile(path.join(external, 'sentinel.txt'), 'utf8')).toBe('external-sentinel');
    },
  );

  it('嵌在缓存目录内的宿主保护根不可选，执行层同样拒绝', async () => {
    const root = await makeRoot('jsll-dc2-nested-protected-');
    const cache = path.join(root, '.vite');
    const protectedRoot = path.join(cache, 'protected-data');
    await fs.mkdir(protectedRoot, { recursive: true });
    const sentinel = path.join(protectedRoot, 'sentinel.txt');
    await fs.writeFile(sentinel, 'keep');
    const { trashCalls } = activateFor(root);
    const options = { protectedRoots: [protectedRoot] };
    const plan = await cleanup.scanDirectory({ targetDir: root }, options);
    const item = plan.items.find((candidate) => candidate.name === '.vite');
    expect(item).toMatchObject({ tier: 'protected', eligible: false, selectable: false });
    const report = await cleanup.executeCleanup({ planId: plan.planId, itemIds: [item!.id] });
    expect(report.results[0]).toMatchObject({ status: 'rejected', reason: 'protected' });
    expect(trashCalls).toHaveLength(0);
    expect(await fs.readFile(sentinel, 'utf8')).toBe('keep');
  });

  it('扫描后新增内容使旧计划失效，成功的对照操作确实调用回收站', async () => {
    const root = await makeRoot('jsll-dc2-stale-tree-');
    const cache = path.join(root, '.vite');
    await fs.mkdir(cache);
    await fs.writeFile(path.join(cache, 'cache.bin'), 'cache');
    const { trashCalls } = activateFor(root);
    const plan = await cleanup.scanDirectory({ targetDir: root });
    const item = plan.items.find((candidate) => candidate.name === '.vite');
    expect(item).toMatchObject({ eligible: true, selectable: true });
    const sentinel = path.join(cache, 'new.bin');
    await fs.writeFile(sentinel, 'new content');
    const report = await cleanup.executeCleanup({ planId: plan.planId, itemIds: [item!.id] });
    expect(report.results[0]).toMatchObject({ status: 'rejected', reason: 'item-changed' });
    expect(trashCalls).toHaveLength(0);
    expect(await fs.readFile(sentinel, 'utf8')).toBe('new content');
    const fresh = await cleanup.scanDirectory({ targetDir: root });
    const current = fresh.items.find((candidate) => candidate.name === '.vite');
    const done = await cleanup.executeCleanup({ planId: fresh.planId, itemIds: [current!.id] });
    expect(done.results[0]).toMatchObject({ status: 'trashed' });
    expect(trashCalls).toEqual([cache]);
    expect(await exists(cache)).toBe(false);
  });

  it.skipIf(process.platform !== 'win32')('原生扫描与清理均跳过标记为 UNPINNED 的文件', async () => {
    const root = await makeRoot('jsll-dc2-cloud-');
    const cache = path.join(root, '.vite');
    const cloud = path.join(cache, 'unpinned.bin');
    await fs.mkdir(cache);
    await fs.writeFile(cloud, 'keep');
    execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'attrib.exe'), ['+U', cloud]);
    const { trashCalls } = activateFor(root);
    const plan = await cleanup.scanDirectory({ targetDir: root });
    const item = plan.items.find((candidate) => candidate.name === '.vite');
    expect(item).toMatchObject({ tier: 'protected', selectable: false, skippedReparsePoints: 1 });
    const report = await cleanup.executeCleanup({ planId: plan.planId, itemIds: [item!.id] });
    expect(report.results[0]).toMatchObject({ status: 'rejected', reason: 'protected' });
    expect(trashCalls).toHaveLength(0);
    expect(await fs.readFile(cloud, 'utf8')).toBe('keep');
  });

  it('真实硬链接：logicalBytes 按出现次数累计，reclaimableBytes 去重且排除外部链接', async () => {
    const root = await makeRoot('jsll-dc2-hardlink-');
    const workspace = path.join(root, 'workspace');
    const tmpDir = path.join(workspace, 'tmp');
    const outside = path.join(root, 'outside');
    await fs.mkdir(tmpDir, { recursive: true });
    await fs.mkdir(outside, { recursive: true });

    const pairSource = path.join(tmpDir, 'pair.bin');
    await fs.writeFile(pairSource, Buffer.alloc(1024, 7));
    await fs.link(pairSource, path.join(tmpDir, 'pair-link.bin'));

    const externalSource = path.join(outside, 'outside.bin');
    await fs.writeFile(externalSource, Buffer.alloc(512, 9));
    await fs.link(externalSource, path.join(tmpDir, 'outside-link.bin'));

    activateFor(root);
    const plan = await cleanup.scanDirectory({ targetDir: workspace });
    const item = plan.items.find((candidate) => candidate.name === 'tmp');
    expect(item).toBeDefined();
    expect(item!.logicalBytes).toBe(2560);
    // 同目录两处硬链接去重为一份 1024；外部链接 512 不计入可回收。
    expect(item!.reclaimableBytes).toBe(1024);
    expect(item!.externalLinkBytes).toBe(512);
    expect(item!.uniqueFiles).toBe(2);
    expect(item!.fileCount).toBe(3);
  });

  it('保护边界：.git、.env、baseDataDir、storageDir 与 C:\\Windows 均只读或拒绝', async () => {
    const root = await makeRoot('jsll-dc2-protect-');
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(path.join(workspace, '.git', 'objects'), { recursive: true });
    await fs.writeFile(path.join(workspace, '.git', 'objects', 'keep.bin'), 'git-object');
    await fs.writeFile(path.join(workspace, '.env.local'), 'SECRET=1');
    const ctx = activateFor(root);
    await fs.mkdir(ctx.baseDataDir, { recursive: true });
    await fs.writeFile(path.join(ctx.baseDataDir, 'keep.json'), '{}');
    await fs.mkdir(ctx.storageDir, { recursive: true });
    await fs.writeFile(path.join(ctx.storageDir, 'keep.db'), 'db');

    const plan = await cleanup.scanDirectory({ targetDir: workspace });
    const gitItem = plan.items.find((candidate) => candidate.name === '.git');
    const envItem = plan.items.find((candidate) => candidate.name === '.env.local');
    expect(gitItem).toMatchObject({ tier: 'protected', reason: 'git-metadata', selectable: false, eligible: false });
    expect(envItem).toMatchObject({ tier: 'protected', reason: 'secret-file', selectable: false, eligible: false });

    const basePlan = await cleanup.scanDirectory({ targetDir: ctx.baseDataDir });
    expect(basePlan.items.length).toBeGreaterThan(0);
    expect(basePlan.items.every((candidate) => candidate.tier === 'protected' && candidate.reason === 'app-data')).toBe(true);

    const storagePlan = await cleanup.scanDirectory({ targetDir: ctx.storageDir });
    expect(storagePlan.items.length).toBeGreaterThan(0);
    expect(storagePlan.items.every((candidate) => candidate.tier === 'protected' && candidate.reason === 'storage-root')).toBe(true);

    if (process.platform === 'win32') {
      expect(ops.isProtectedPath('C:\\Windows\\System32\\kernel32.dll')).toMatchObject({
        protected: true,
        reason: 'system-root',
      });
    }

    const rejected = await cleanup.executeCleanup({ planId: plan.planId, itemIds: [gitItem!.id] });
    expect(rejected.results[0]).toMatchObject({ status: 'rejected', reason: 'protected' });
    expect(await fs.readFile(path.join(workspace, '.git', 'objects', 'keep.bin'), 'utf8')).toBe('git-object');

    const missingPlan = await cleanup.executeCleanup({ planId: 'dc-missing-plan', itemIds: ['x'] });
    expect(missingPlan).toMatchObject({ ok: false, status: 'rejected', reason: 'plan-not-found' });
  });

  it.skipIf(process.platform !== 'win32')(
    'TOCTOU：扫描后被替换为 Junction，执行前复核身份并拒绝，外部目标零触碰',
    async () => {
      const root = await makeRoot('jsll-dc2-toctou-');
      const workspace = path.join(root, 'workspace');
      const tmpDir = path.join(workspace, 'tmp');
      const external = path.join(root, 'external');
      await fs.mkdir(tmpDir, { recursive: true });
      await fs.mkdir(external, { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'original.bin'), Buffer.alloc(640, 3));
      await fs.writeFile(path.join(external, 'sentinel.txt'), 'toctou-sentinel');

      const ctx = activateFor(root);
      const plan = await cleanup.scanDirectory({ targetDir: workspace });
      const item = plan.items.find((candidate) => candidate.name === 'tmp');
      expect(item?.identity).not.toBeNull();

      // 扫描与执行之间把目录替换成指向外部的 junction。
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.symlink(external, tmpDir, 'junction');

      const report = await cleanup.executeCleanup({ planId: plan.planId, itemIds: [item!.id] });
      expect(report.results[0]?.status).toBe('rejected');
      expect(report.results[0]?.reason).toMatch(/^(reparse-point|identity-mismatch)$/);
      expect(ctx.trashCalls).toHaveLength(0);
      expect(await fs.readFile(path.join(external, 'sentinel.txt'), 'utf8')).toBe('toctou-sentinel');
    },
  );

  it('回收站配额预检：配额不足先返回 requires-direct-confirm，再以永久确认逐叶句柄删除', async () => {
    const root = await makeRoot('jsll-dc2-quota-');
    const workspace = path.join(root, 'workspace');
    const cacheDir = path.join(workspace, '.cache');
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(path.join(cacheDir, 'payload.bin'), Buffer.alloc(2048, 5));
    await fs.link(path.join(cacheDir, 'payload.bin'), path.join(cacheDir, 'payload-link.bin'));

    const ctx = activateFor(root);
    const plan = await cleanup.scanDirectory({ targetDir: workspace });
    const item = plan.items.find((candidate) => candidate.name === '.cache');
    expect(item).toMatchObject({ tier: 'safe-cache', eligible: true });
    expect(item!.reclaimableBytes).toBe(2048);
    expect(item!.logicalBytes).toBe(4096);

    const unconfirmed = await cleanup.executeCleanup(
      { planId: plan.planId, itemIds: [item!.id], permanentConfirm: true },
      { recycleQuotaBytes: 3000 },
    );
    expect(unconfirmed.results[0]).toMatchObject({ status: 'rejected', reason: 'permanent-not-requested' });
    expect(await exists(cacheDir)).toBe(true);

    const quota = await cleanup.executeCleanup(
      { planId: plan.planId, itemIds: [item!.id] },
      { recycleQuotaBytes: 3000 },
    );
    expect(quota.results[0]).toMatchObject({
      status: 'requires-direct-confirm',
      reason: 'recycle-bin-quota-exceeded',
      itemBytes: 4096,
      quotaBytes: 3000,
    });
    expect(await exists(cacheDir)).toBe(true);
    expect(ctx.trashCalls).toHaveLength(0);

    const permanent = await cleanup.executeCleanup(
      { planId: plan.planId, itemIds: [item!.id], permanentConfirm: true },
      { recycleQuotaBytes: 3000 },
    );
    expect(permanent.results[0]).toMatchObject({
      status: 'deleted',
      tier: 'safe-cache',
      bytesFreed: 2048,
      deletedFiles: 2,
      deletedDirs: 1,
    });
    expect(permanent.totals.bytesFreed).toBe(2048);
    expect(await exists(cacheDir)).toBe(false);
    expect(ctx.trashCalls).toHaveLength(0);
  });
});
