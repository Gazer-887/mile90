import type * as ReactModule from 'react';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import type { PluginUiSlotDeclaration } from '../../src/shared/plugin';
import {
  PluginActionChecklistPanel,
  formatBytes,
  parseDiskScan,
} from '../../src/renderer/src/components/plugins/PluginActionChecklistPanel';
import { ModalDialog } from '../../src/renderer/src/components/ui/Dialog';
import {
  createHookRuntime,
  setActiveHookRuntime,
} from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

interface InvokeInput {
  pluginId: string;
  method: string;
  args?: unknown;
}

type Invoke = (input: InvokeInput) => Promise<unknown>;

const slot: PluginUiSlotDeclaration = {
  id: 'disk-cleanup-panel',
  slot: 'workbench.tab',
  title: '磁盘体检与清理',
  uiKind: 'action-checklist-panel',
  icon: 'hard-drive',
  invokeMethod: 'scanDisk',
  executeMethod: 'executeCleanup',
  deepScanMethod: 'scanDirectory',
};

function safeItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'safe-1',
    path: 'C:\\Users\\ExampleUser\\AppData\\Local\\npm-cache\\_cacache',
    name: '_cacache',
    tier: 'safe-cache',
    reason: 'cache-dir',
    recoveryCommand: null,
    eligible: true,
    selectable: true,
    logicalBytes: Math.round(1.2 * GIB),
    reclaimableBytes: Math.round(1.2 * GIB),
    externalLinkBytes: 0,
    externalLinkNote: null,
    fileCount: 1200,
    lastActivityMs: Date.now() - 2 * 24 * 60 * 60 * 1000,
    protectionReason: null,
    ...overrides,
  };
}

function dormantItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'dormant-1',
    path: 'D:\\code\\old-app\\node_modules',
    name: 'node_modules',
    tier: 'dormant-dev',
    reason: 'node-modules',
    recoveryCommand: 'npm install',
    eligible: true,
    selectable: true,
    logicalBytes: 800 * MIB,
    reclaimableBytes: 500 * MIB,
    externalLinkBytes: 300 * MIB,
    externalLinkNote: '可释放字节已排除外部硬链接占用。',
    fileCount: 4200,
    lastActivityMs: Date.now() - 45 * 24 * 60 * 60 * 1000,
    protectionReason: null,
    ...overrides,
  };
}

function protectedItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'protected-1',
    path: 'C:\\mock-data\\Mile90Data\\storage',
    name: 'storage',
    tier: 'protected',
    reason: 'app-data',
    recoveryCommand: null,
    eligible: false,
    selectable: false,
    logicalBytes: 2 * GIB,
    reclaimableBytes: 0,
    externalLinkBytes: 0,
    externalLinkNote: null,
    fileCount: 900,
    lastActivityMs: null,
    protectionReason: 'app-data',
    ...overrides,
  };
}

function makeScan(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 'ok',
    planId: 'plan-1',
    createdAt: Date.now(),
    mode: 'quick',
    items: [safeItem(), dormantItem(), protectedItem()],
    totals: {
      itemCount: 3,
      eligibleCount: 2,
      logicalBytes: Math.round(1.2 * GIB) + 800 * MIB,
      reclaimableBytes: Math.round(1.2 * GIB) + 500 * MIB,
      fileCount: 6300,
    },
    skippedReparsePoints: 5,
    skippedProtected: 1,
    notes: ['快速扫描只覆盖临时目录、常见包管理器缓存与下载目录的旧安装包。'],
    ...overrides,
  };
}

function makeEmptyScan(overrides: Record<string, unknown> = {}) {
  return {
    ...makeScan(),
    planId: 'plan-2',
    items: [],
    totals: { itemCount: 0, eligibleCount: 0, logicalBytes: 0, reclaimableBytes: 0, fileCount: 0 },
    skippedReparsePoints: 0,
    skippedProtected: 0,
    notes: [],
    ...overrides,
  };
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  setActiveLocale('zh-CN');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mountPanel(invokePlugin: Invoke) {
  vi.stubGlobal('window', { jiushililu: { invokePlugin } });
  const hooks = createHookRuntime();
  cleanups.push(hooks.cleanupEffects);
  const onAskAi = vi.fn();
  function render() {
    setActiveHookRuntime(hooks.runtime);
    try {
      hooks.beginRender();
      const output = PluginActionChecklistPanel({ pluginId: 'disk-cleanup', slot, onAskAi });
      hooks.flushEffects();
      return output;
    } finally {
      setActiveHookRuntime(null);
    }
  }
  return { render, onAskAi };
}

function findAll(
  node: unknown,
  predicate: (element: ReactModule.ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactModule.ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, predicate));
  if (!React.isValidElement(node)) return [];
  const element = node as ReactModule.ReactElement<Record<string, unknown>>;
  const own = predicate(element) ? [element] : [];
  const children = (element.props as { children?: unknown }).children;
  return own.concat(children ? findAll(children, predicate) : []);
}

function nodeOf(node: unknown, testId: string) {
  return findAll(node, (element) => element.props['data-testid'] === testId)[0] ?? null;
}

function markup(node: unknown): string {
  return renderToStaticMarkup(node as ReactModule.ReactElement).replaceAll('<!-- -->', '');
}

function click(node: unknown, testId: string): void {
  const target = nodeOf(node, testId);
  if (!target) throw new Error(`没有找到「${testId}」`);
  expect(target.props.disabled).not.toBe(true);
  (target.props.onClick as (() => void) | undefined)?.();
}

function toggleCheckbox(node: unknown, itemTestId: string, checked: boolean): void {
  const input = findAll(nodeOf(node, itemTestId), (element) => element.type === 'input')[0];
  if (!input) throw new Error(`「${itemTestId}」没有复选框`);
  (input.props.onChange as (event: { target: { checked: boolean } }) => void)({
    target: { checked },
  });
}

function openDialog(node: unknown) {
  return findAll(node, (element) => element.type === ModalDialog && element.props.open === true)[0] ?? null;
}

function dialogFooterMarkup(dialog: ReactModule.ReactElement<Record<string, unknown>>): string {
  return markup(dialog.props.footer);
}

it('快速体检渲染三档风险区，受保护项只读、摘要显示可释放与跳过重解析点', async () => {
  const invokePlugin = vi.fn<Invoke>(async () => makeScan());
  const panel = mountPanel(invokePlugin);
  expect(markup(panel.render())).toContain('尚未体检');
  click(panel.render(), 'disk-cleanup-quick-scan');
  await vi.waitFor(() => {
    expect(nodeOf(panel.render(), 'disk-cleanup-summary')).not.toBeNull();
  });
  expect(invokePlugin).toHaveBeenCalledTimes(1);
  expect(invokePlugin).toHaveBeenCalledWith({ pluginId: 'disk-cleanup', method: 'scanDisk', args: { mode: 'quick' } });

  const output = panel.render();
  const safeSection = nodeOf(output, 'disk-cleanup-tier-safe-cache');
  const dormantSection = nodeOf(output, 'disk-cleanup-tier-dormant-dev');
  const protectedSection = nodeOf(output, 'disk-cleanup-tier-protected');
  expect(safeSection).not.toBeNull();
  expect(dormantSection).not.toBeNull();
  expect(protectedSection).not.toBeNull();

  expect(findAll(safeSection, (element) => element.type === 'input')).toHaveLength(1);
  expect(findAll(dormantSection, (element) => element.type === 'input')).toHaveLength(1);
  expect(findAll(protectedSection, (element) => element.type === 'input')).toHaveLength(0);

  const safeMarkup = markup(safeSection);
  expect(safeMarkup).toMatch(/font-semibold[^>]*>_cacache<\//);
  expect(safeMarkup).toContain('title="C:\\Users\\ExampleUser\\AppData\\Local\\npm-cache\\_cacache"');
  expect(safeMarkup).toContain('C:\\Users\\ExampleUser\\AppData\\Local\\npm-cache\\_cacache');
  expect(safeMarkup).toContain('可释放 1.2 GB');
  expect(safeMarkup).toContain('缓存目录');

  const dormantMarkup = markup(dormantSection);
  expect(dormantMarkup).toContain('D:\\code\\old-app\\node_modules');
  expect(dormantMarkup).toContain('可释放 500 MB');
  expect(dormantMarkup).toContain('45 天未使用');
  expect(dormantMarkup).toContain('npm install');
  expect(dormantMarkup).toContain('逻辑占用 800 MB');

  const protectedMarkup = markup(protectedSection);
  expect(protectedMarkup).toContain('C:\\mock-data\\Mile90Data\\storage');
  expect(protectedMarkup).toContain('只读保留（应用数据）');
  expect(protectedMarkup).toContain('lucide-lock');

  const summary = markup(nodeOf(output, 'disk-cleanup-summary'));
  expect(summary).toContain('实际可释放 1.7 GB');
  expect(summary).toContain('逻辑占用 2.0 GB');
  expect(summary).toContain('已跳过联接/重解析点 5');
  expect(markup(nodeOf(output, 'disk-cleanup-selected'))).toContain('已选 1 项 · 1.2 GB');

  click(output, 'disk-cleanup-ask-ai');
  expect(panel.onAskAi).toHaveBeenCalledTimes(1);
  const prompt = panel.onAskAi.mock.calls[0]?.[0] as string;
  expect(prompt).toContain('磁盘体检与清理分析请求');
  expect(prompt).toContain('plan-1');
  expect(prompt).toContain('C:\\Users\\ExampleUser\\AppData\\Local\\npm-cache\\_cacache');
  expect(prompt).toContain('D:\\code\\old-app\\node_modules');
  expect(prompt).toContain('npm install');
  expect(prompt).toContain('已勾选 1 项');

  setActiveLocale('en-US');
  const english = panel.render();
  expect(markup(nodeOf(english, 'disk-cleanup-quick-scan'))).toContain('Quick scan');
  expect(markup(nodeOf(english, 'disk-cleanup-tier-safe-cache'))).toContain('Safe to clean');
  expect(markup(nodeOf(english, 'disk-cleanup-summary'))).toContain('Reclaimable 1.7 GB');
  expect(markup(nodeOf(english, 'disk-cleanup-execute'))).toContain('Move to Recycle Bin');
});

it('勾选后经回收站确认对话框执行清理，并显示释放摘要后重新体检', async () => {
  let scanCalls = 0;
  const invokePlugin = vi.fn<Invoke>(async (input) => {
    if (input.method === 'scanDisk') {
      scanCalls += 1;
      return scanCalls === 1 ? makeScan() : makeEmptyScan();
    }
    if (input.method === 'executeCleanup') {
      return {
        ok: true,
        status: 'ok',
        planId: 'plan-1',
        results: [
          { id: 'safe-1', path: 'C:\\Users\\ExampleUser\\AppData\\Local\\npm-cache\\_cacache', status: 'trashed', itemBytes: Math.round(1.2 * GIB) },
          { id: 'dormant-1', path: 'D:\\code\\old-app\\node_modules', status: 'trashed', itemBytes: 500 * MIB },
        ],
        totals: {
          requested: 2,
          deleted: 0,
          trashed: 2,
          rejected: 0,
          requiresDirectConfirm: 0,
          bytesFreed: 0,
          bytesTrashed: Math.round(1.2 * GIB) + 500 * MIB,
        },
      };
    }
    throw new Error(`unexpected method ${input.method}`);
  });
  const panel = mountPanel(invokePlugin);
  click(panel.render(), 'disk-cleanup-quick-scan');
  await vi.waitFor(() => expect(nodeOf(panel.render(), 'disk-cleanup-summary')).not.toBeNull());

  toggleCheckbox(panel.render(), 'disk-cleanup-item-dormant-1', true);
  const selected = panel.render();
  expect(markup(nodeOf(selected, 'disk-cleanup-selected'))).toContain('已选 2 项 · 1.7 GB');
  click(selected, 'disk-cleanup-execute');

  const dialog = openDialog(panel.render());
  expect(dialog).not.toBeNull();
  expect(String(dialog!.props.description)).toContain('将把 2 项移入系统回收站，共 1.7 GB');
  const body = markup(dialog!.props.children);
  expect(body).toMatch(/font-semibold[^>]*>node_modules<\//);
  expect(body).toContain('C:\\Users\\ExampleUser\\AppData\\Local\\npm-cache\\_cacache');
  expect(body).toContain('D:\\code\\old-app\\node_modules');
  expect(body).toContain('安全可清缓存');
  expect(body).toContain('沉睡大户');
  expect(dialogFooterMarkup(dialog!)).toContain('移入回收站');

  click(dialog!.props.footer, 'disk-cleanup-confirm-trash');
  await vi.waitFor(() => {
    expect(invokePlugin).toHaveBeenCalledWith({
      pluginId: 'disk-cleanup',
      method: 'executeCleanup',
      args: { planId: 'plan-1', itemIds: ['safe-1', 'dormant-1'] },
    });
  });
  await vi.waitFor(() => {
    expect(nodeOf(panel.render(), 'disk-cleanup-result')).not.toBeNull();
  });
  expect(openDialog(panel.render())).toBeNull();
  const result = markup(nodeOf(panel.render(), 'disk-cleanup-result'));
  expect(result).toContain('已移入回收站 2 项，逻辑占用 1.7 GB');
  await vi.waitFor(() => {
    expect(scanCalls).toBe(2);
  });
  expect(invokePlugin).toHaveBeenLastCalledWith({
    pluginId: 'disk-cleanup',
    method: 'scanDisk',
    args: { mode: 'quick' },
  });
  expect(markup(panel.render())).toContain('本次体检没有发现可清理项');
});

it('回收站配额不足时二次确认，并以 permanentConfirm 重试永久删除', async () => {
  const safeLarge = safeItem({
    id: 'safe-2',
    path: 'C:\\Users\\ExampleUser\\AppData\\Local\\electron\\Cache',
    name: 'Cache',
    reason: 'electron-cache',
    logicalBytes: 5 * GIB,
    reclaimableBytes: 5 * GIB,
  });
  let scanCalls = 0;
  let executeCalls = 0;
  const invokePlugin = vi.fn<Invoke>(async (input) => {
    if (input.method === 'scanDisk') {
      scanCalls += 1;
      return scanCalls === 1
        ? makeScan({ items: [safeItem(), safeLarge, dormantItem(), protectedItem()] })
        : makeEmptyScan();
    }
    if (input.method === 'executeCleanup') {
      executeCalls += 1;
      if (executeCalls === 1) {
        return {
          ok: true,
          status: 'attention',
          planId: 'plan-1',
          results: [
            { id: 'safe-1', path: 'C:\\Users\\ExampleUser\\AppData\\Local\\npm-cache\\_cacache', status: 'trashed', itemBytes: Math.round(1.2 * GIB), quotaBytes: null },
            { id: 'safe-2', path: 'C:\\Users\\ExampleUser\\AppData\\Local\\electron\\Cache', status: 'requires-direct-confirm', reason: 'recycle-bin-quota-exceeded', itemBytes: 5 * GIB, quotaBytes: 1 * GIB },
          ],
          totals: {
            requested: 2,
            deleted: 0,
            trashed: 1,
            rejected: 0,
            requiresDirectConfirm: 1,
            bytesFreed: 0,
            bytesTrashed: Math.round(1.2 * GIB),
          },
        };
      }
      return {
        ok: true,
        status: 'ok',
        planId: 'plan-1',
        results: [
          { id: 'safe-2', path: 'C:\\Users\\ExampleUser\\AppData\\Local\\electron\\Cache', status: 'deleted', itemBytes: 5 * GIB },
        ],
        totals: {
          requested: 1,
          deleted: 1,
          trashed: 0,
          rejected: 0,
          requiresDirectConfirm: 0,
          bytesFreed: 5 * GIB,
          bytesTrashed: 0,
        },
      };
    }
    throw new Error(`unexpected method ${input.method}`);
  });
  const panel = mountPanel(invokePlugin);
  click(panel.render(), 'disk-cleanup-quick-scan');
  await vi.waitFor(() => expect(nodeOf(panel.render(), 'disk-cleanup-summary')).not.toBeNull());
  expect(markup(nodeOf(panel.render(), 'disk-cleanup-selected'))).toContain('已选 2 项 · 6.2 GB');

  click(panel.render(), 'disk-cleanup-execute');
  click(openDialog(panel.render())!.props.footer, 'disk-cleanup-confirm-trash');
  await vi.waitFor(() => {
    const dialog = openDialog(panel.render());
    expect(dialog).not.toBeNull();
    expect(String(dialog!.props.title)).toBe('超出回收站配额');
  });
  const quotaDialog = openDialog(panel.render())!;
  const description = String(quotaDialog.props.description);
  expect(description).toContain('所选安全缓存共 5.0 GB');
  expect(description).toContain('超出回收站可用配额 1.0 GB');
  expect(description).toContain('确认永久删除所选安全缓存？');
  const quotaBody = markup(quotaDialog.props.children);
  expect(quotaBody).toMatch(/font-semibold[^>]*>Cache<\//);
  expect(quotaBody).toContain('C:\\Users\\ExampleUser\\AppData\\Local\\electron\\Cache');
  expect(quotaBody).toContain('5.0 GB');

  click(quotaDialog.props.footer, 'disk-cleanup-permanent-confirm');
  await vi.waitFor(() => {
    expect(invokePlugin).toHaveBeenCalledWith({
      pluginId: 'disk-cleanup',
      method: 'executeCleanup',
      args: { planId: 'plan-1', itemIds: ['safe-2'], permanentConfirm: true },
    });
  });
  await vi.waitFor(() => {
    expect(nodeOf(panel.render(), 'disk-cleanup-result')).not.toBeNull();
  });
  const result = markup(nodeOf(panel.render(), 'disk-cleanup-result'));
  expect(result).toContain('已移入回收站 1 项，逻辑占用 1.2 GB');
  expect(result).toContain('已永久删除 1 项，释放 5.0 GB');
  expect(openDialog(panel.render())).toBeNull();
  await vi.waitFor(() => expect(scanCalls).toBe(2));
});

it('深度扫描缺少目标目录时就地提示，填写后按 deepScanMethod 调用并复用摘要', async () => {
  const invokePlugin = vi.fn<Invoke>(async () => makeEmptyScan({ mode: 'deep' }));
  const panel = mountPanel(invokePlugin);
  click(panel.render(), 'disk-cleanup-deep-scan');
  const alert = findAll(panel.render(), (element) => element.props.role === 'alert')[0];
  expect(alert).not.toBeNull();
  expect(markup(alert)).toContain('深度扫描需要填写目标目录。');
  expect(invokePlugin).not.toHaveBeenCalled();

  const input = nodeOf(panel.render(), 'disk-cleanup-target-dir');
  (input!.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value: 'D:/work' },
  });
  click(panel.render(), 'disk-cleanup-deep-scan');
  await vi.waitFor(() => {
    expect(invokePlugin).toHaveBeenCalledWith({
      pluginId: 'disk-cleanup',
      method: 'scanDirectory',
      args: { mode: 'deep', targetDir: 'D:/work' },
    });
  });
  await vi.waitFor(() => expect(nodeOf(panel.render(), 'disk-cleanup-summary')).not.toBeNull());
  expect(markup(panel.render())).toContain('本次体检没有发现可清理项');
});

it('声明解析拒绝无效扫描回执并保守处理未知层级', () => {
  expect(parseDiskScan(null)).toBeNull();
  expect(parseDiskScan({ items: [] })).toBeNull();
  expect(parseDiskScan({ ok: false, planId: 'failed', items: [] })).toBeNull();
  expect(formatBytes(0)).toBe('0 B');
  expect(formatBytes(500 * MIB)).toBe('500 MB');
  expect(formatBytes(5 * GIB)).toBe('5.0 GB');
  const parsed = parseDiskScan({
    ok: true,
    planId: 'plan-x',
    items: [
      { id: 'x', path: 'C:\\temp\\x', tier: 'unknown-tier', eligible: true, selectable: true },
      { id: 'git', path: 'C:\\temp\\.GIT', tier: 'safe-cache', eligible: true, selectable: true },
    ],
    totals: {},
  });
  expect(parsed?.items[0]?.tier).toBe('protected');
  expect(parsed?.items[0]?.selectable).toBe(false);
  expect(parsed?.items[1]).toMatchObject({ tier: 'protected', selectable: false });
});

it('清理回执缺少实际明细时，保留清单并显示错误', async () => {
  const invokePlugin = vi.fn<Invoke>(async ({ method }) => method === 'scanDisk'
    ? makeScan()
    : { ok: true, status: 'ok', planId: 'plan-1', results: [] });
  const panel = mountPanel(invokePlugin);
  click(panel.render(), 'disk-cleanup-quick-scan');
  await vi.waitFor(() => expect(nodeOf(panel.render(), 'disk-cleanup-summary')).not.toBeNull());
  click(panel.render(), 'disk-cleanup-execute');
  click(openDialog(panel.render())!.props.footer, 'disk-cleanup-confirm-trash');
  await vi.waitFor(() => {
    expect(findAll(panel.render(), (element) => element.props.role === 'alert')).toHaveLength(1);
  });
  expect(nodeOf(panel.render(), 'disk-cleanup-summary')).not.toBeNull();
  expect(invokePlugin).toHaveBeenCalledTimes(2);
});
