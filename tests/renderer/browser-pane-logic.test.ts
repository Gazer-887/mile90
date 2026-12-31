import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'vitest';
import type { BrowserSettings } from '../../src/shared/desktop.js';

/**
 * 渲染层纯逻辑（地址栏归一化、原生视图显隐判定、裁剪换算、核对卡文案）。
 *
 * 用动态 import 而不是静态引入：本测试属于 node 侧工程，静态引入渲染层模块会让
 * tsconfig.node 把渲染层源码纳入编译范围（TS6307）。这与 `editor-tabs.test.ts` 同口径。
 */
interface PaneLogic {
  normalizeAddressInput(raw: string): string | null;
  resolveOmniboxInput(raw: string, settings?: Pick<BrowserSettings, 'searchEngine' | 'customSearchUrl'>): string | null;
  normalizeBrowserStartShortcut(raw: string): string | null;
  recentLocalServices(urls: readonly string[]): Array<{ port: number; url: string }>;
  shouldShowNativeView(input: {
    connected: boolean;
    cssVisible: boolean;
    width: number;
    height: number;
    overlayOpen: boolean;
    active: boolean;
  }): boolean;
  annotationToCropRect(
    crop: { x: number; y: number; width: number; height: number },
    imageWidth: number,
    imageHeight: number,
  ): { x: number; y: number; width: number; height: number };
  buildCaptureReviewText(input: {
    title: string;
    url: string;
    name: string;
    width: number;
    height: number;
    sizeBytes: number;
    annotations: readonly { type: string; text?: string }[];
  }): string;
}

const MODULE_URL = pathToFileURL(
  path.resolve(
    process.cwd(),
    'src/renderer/src/components/workbench/browser-pane-logic.ts',
  ),
).href;

async function loadLogic(): Promise<PaneLogic> {
  return (await import(MODULE_URL)) as PaneLogic;
}

test('normalizeAddressInput: 裸域名补 https，保留路径与端口', async () => {
  const logic = await loadLogic();
  assert.equal(logic.normalizeAddressInput('example.com'), 'https://example.com');
  assert.equal(
    logic.normalizeAddressInput('example.com/a/b?x=1'),
    'https://example.com/a/b?x=1',
  );
  assert.equal(logic.normalizeAddressInput('localhost:5173'), 'http://localhost:5173');
  assert.equal(
    logic.normalizeAddressInput('127.0.0.1:5173'),
    'http://127.0.0.1:5173',
    '回环地址默认使用 HTTP',
  );
  assert.equal(logic.normalizeAddressInput('[::1]:3000/test'), 'http://[::1]:3000/test');
  assert.equal(logic.normalizeAddressInput('https://example.com/x'), 'https://example.com/x');
});

test('normalizeAddressInput: 非 http/https 协议一律拒绝', async () => {
  const logic = await loadLogic();
  for (const raw of [
    'file:///C:/Windows/win.ini',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'about:blank',
    'chrome://settings',
  ]) {
    assert.equal(logic.normalizeAddressInput(raw), null, `应拒绝：${raw}`);
  }
  assert.equal(logic.normalizeAddressInput(''), null);
  assert.equal(logic.normalizeAddressInput('   '), null);
  assert.equal(logic.normalizeAddressInput('随便一句话'), null);
});

test('Omnibox 搜索使用所选引擎并拒绝危险协议', async () => {
  const logic = await loadLogic();
  assert.equal(logic.resolveOmniboxInput('two words'), 'https://www.bing.com/search?q=two%20words');
  assert.equal(logic.resolveOmniboxInput('two words', { searchEngine: 'duckduckgo', customSearchUrl: '' }), 'https://duckduckgo.com/?q=two%20words');
  assert.equal(logic.resolveOmniboxInput('A & B', { searchEngine: 'custom', customSearchUrl: 'https://example.test/find?q={query}' }), 'https://example.test/find?q=A%20%26%20B');
  assert.equal(logic.resolveOmniboxInput('javascript:alert(1)'), null);
});

test('浏览器起始页只保存安全站点，并从历史提取回环服务端口', async () => {
  const logic = await loadLogic();
  assert.equal(logic.normalizeBrowserStartShortcut(' EXAMPLE.com '), 'https://example.com/');
  assert.equal(logic.normalizeBrowserStartShortcut('https://user:password@example.com'), null);
  assert.equal(logic.normalizeBrowserStartShortcut('file:///tmp/hidden'), null);
  assert.deepEqual(logic.recentLocalServices([
    'http://127.0.0.1:4321/test', 'https://[::1]:7432/', 'http://localhost:4321/',
    'http://example.test:9999/', 'javascript:alert(1)', 'https://localhost/',
  ]), [{ port: 4321, url: 'http://127.0.0.1:4321' }, { port: 7432, url: 'https://[::1]:7432' }]);
});

test('shouldShowNativeView: 只有全部条件满足才显示原生视图', async () => {
  const logic = await loadLogic();
  const base = {
    connected: true,
    cssVisible: true,
    width: 640,
    height: 480,
    overlayOpen: false,
    active: true,
  };
  assert.equal(logic.shouldShowNativeView(base), true);

  // 浮层打开必须隐藏，否则下拉/对话框被网页盖住点不到。
  assert.equal(logic.shouldShowNativeView({ ...base, overlayOpen: true }), false);
  // 页签切走（visibility:hidden）必须隐藏。
  assert.equal(logic.shouldShowNativeView({ ...base, cssVisible: false }), false);
  assert.equal(logic.shouldShowNativeView({ ...base, active: false }), false);
  // 元素被卸载或尺寸塌陷（折叠、全屏切换瞬间）也必须隐藏。
  assert.equal(logic.shouldShowNativeView({ ...base, connected: false }), false);
  assert.equal(logic.shouldShowNativeView({ ...base, width: 0 }), false);
  assert.equal(logic.shouldShowNativeView({ ...base, height: 3 }), false);
});

test('annotationToCropRect: 归一化坐标换成像素并夹在图片范围内', async () => {
  const logic = await loadLogic();
  assert.deepEqual(
    logic.annotationToCropRect({ x: 0.25, y: 0.5, width: 0.5, height: 0.25 }, 800, 600),
    { x: 200, y: 300, width: 400, height: 150 },
  );
  // 越界裁剪被夹回图片内，宽度至少 1px。
  const clamped = logic.annotationToCropRect({ x: 1, y: 1, width: 1, height: 1 }, 800, 600);
  assert.equal(clamped.x, 799);
  assert.equal(clamped.y, 599);
  assert.equal(clamped.width, 1);
  assert.equal(clamped.height, 1);
});

test('buildCaptureReviewText: 核对卡必须列出标题、网址、截图与每条批注', async () => {
  const logic = await loadLogic();
  const text = logic.buildCaptureReviewText({
    title: '示例页',
    url: 'https://example.com/docs',
    name: 'shot.png',
    width: 800,
    height: 600,
    sizeBytes: 2048,
    annotations: [
      { type: 'rect' },
      { type: 'arrow' },
      { type: 'text', text: '这里的按钮文案不对' },
    ],
  });
  assert.equal(text.includes('页面标题：示例页'), true);
  assert.equal(text.includes('网址：https://example.com/docs'), true);
  assert.equal(text.includes('截图：shot.png（800×600，2 KB）'), true);
  assert.equal(text.includes('1. 框选区域'), true);
  assert.equal(text.includes('2. 箭头指向'), true);
  assert.equal(text.includes('3. 文字批注「这里的按钮文案不对」'), true);
});

test('buildCaptureReviewText: 无批注与空标题如实标注，不省略字段', async () => {
  const logic = await loadLogic();
  const text = logic.buildCaptureReviewText({
    title: '',
    url: '',
    name: 'shot.png',
    width: 100,
    height: 100,
    sizeBytes: 512,
    annotations: [],
  });
  assert.equal(text.includes('页面标题：（无标题）'), true);
  assert.equal(text.includes('网址：（空白页）'), true);
  assert.equal(text.includes('批注：（无）'), true);
});
