import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import { build } from 'vite';
import { expect, it } from 'vitest';

const electronPath = createRequire(import.meta.url)('electron') as string;

const fixture = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { RightWorkbench } from '@renderer/components/workbench/RightWorkbench';
import { PluginIconBadge } from '@renderer/components/plugins/PluginIconBadge';
import { HardwareLiveMetrics } from '@renderer/components/plugins/HardwareLiveMetrics';
import { BrowserStartPage } from '@renderer/components/workbench/BrowserStartPage';
import { HARDWARE_DIAGNOSTICS_PLUGIN_ID as pluginId, HARDWARE_DIAGNOSTICS_SLOT_ID as slotId } from '@shared/plugin';
import '@renderer/styles/tokens.css';
import '@renderer/styles/app.css';

const declaration = { id: slotId, slot: 'workbench.tab', uiKind: 'key-value-panel', title: '硬件深度体检', icon: 'cpu', invokeMethod: 'inspect' };
const plugin = { manifest: { id: pluginId, name: '硬件体检', uiSlots: [declaration] }, enabled: true, loadError: null };
const menu = { id: 'menu', title: '工作台', kind: 'menu', pane: 'primary' };
window.calls = [];
window.jiushililu = { invokePlugin(request) {
  if (request.args?.temperatureOnly) return Promise.resolve([{ name: 'NVIDIA 示例显卡', temperature: '52 °C' }]);
  return new Promise((resolve, reject) => window.calls.push({ request, resolve, reject }));
}};
const noop = () => {};
function Fixture() {
  const [tab, setTab] = React.useState(menu);
  return React.createElement(React.Fragment, null,
    React.createElement('div', { id: 'badge', hidden: true }, React.createElement(PluginIconBadge, { pluginId })),
    React.createElement(RightWorkbench, {
      sessionId: 'test', workspaceRoot: '', sessionFileChanges: [], themeMode: 'light',
      tabs: [tab], activePrimaryTabId: tab.id, activeSecondaryTabId: null, splitOpen: false, isFullscreen: false,
      onAddTab: noop, onSelectTab: noop, onCloseTab: noop, onToggleSplit: noop,
      onToggleFullscreen: noop, onCloseWorkbench: noop, plugins: [plugin],
      onAddPluginTab(id, slot, title) {
        setTab({ id: 'plugin-tab', kind: 'plugin', title, pane: 'primary', selectedPluginId: id, selectedSlotId: slot });
      },
    }),
  );
}
const root = createRoot(document.getElementById('root'));
root.render(React.createElement(Fixture));
window.hardwareSubscription = 0;
window.jiushililu.subscribeHardware = (callback) => {
  window.hardwareSubscription++;
  window.sampleHardware = callback;
  return () => { window.hardwareSubscription--; };
};
window.showLiveMetrics = () => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  root.render(React.createElement('div', { id: 'live-wrapper' }, React.createElement(HardwareLiveMetrics, { active: true })));
};
function StartPageFixture() {
  const [recentUrls, setRecentUrls] = React.useState(['https://[::1]:9876/page', 'https://example.test/']);
  return React.createElement('div', { className: '@container/browser-pane relative h-screen' },
    React.createElement(BrowserStartPage, {
      address: '', busy: false, recentUrls, onChangeAddress: noop, onSubmitAddress: noop,
      onNavigate: (url) => { window.openedShortcut = url; },
      onRemoveRecent: (url) => setRecentUrls((current) => current.filter((item) => item !== url)),
      onClearHistory: () => setRecentUrls([]),
    }));
}
window.showStartPage = () => root.render(React.createElement(StartPageFixture));
window.resetStartPage = () => { root.unmount(); createRoot(document.getElementById('root')).render(React.createElement(StartPageFixture)); };
`;

// 只启动 Chromium 渲染实际工作台，桌面插件调用由可控桥接响应驱动。
const electronMain = String.raw`
const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
for (const name of ['userData', 'sessionData']) app.setPath(name, path.join(__dirname, 'profile'));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 560, height: 480, webPreferences: { backgroundThrottling: false } });
  try {
    win.webContents.on('console-message', (details) => {
      if (details.level === 'error') console.error(details.message);
    });
    await win.loadFile(path.join(__dirname, 'index.html'));
    const page = async (body) => win.webContents.executeJavaScript(body);
    const until = async (condition) => {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await page(condition)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('等待界面状态超时：' + condition + '\n' + await page('document.body.innerText'));
    };
    win.webContents.debugger.attach('1.3');
    const dispatchMouseEvent = (type, options) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...options });
    const click = async (expression) => {
      const { x, y } = await page('(() => { const button = ' + expression + '; button.scrollIntoView({block: "nearest"}); const r = button.getBoundingClientRect(); const x = Math.floor(r.x + r.width / 2); const y = Math.floor(r.y + r.height / 2); if (!button.contains(document.elementFromPoint(x, y)) || button.disabled) throw Error("按钮当前不可点击：" + button.textContent + " " + x + "," + y); return { x, y }; })()');
      for (const type of ['mousePressed', 'mouseReleased']) {
        await dispatchMouseEvent(type, { x, y, button: 'left', clickCount: 1 });
      }
    };
    const moreButton = '[...document.querySelectorAll("button[aria-expanded]")].find((button) => button.textContent.trim() === "更多")';
    const menuButton = '[...document.querySelectorAll("button")].find((button) => button.textContent.includes("硬件深度体检"))';
    const refreshButton = 'document.querySelector(\'button[aria-label="刷新硬件体检"]\')';
    const retryButton = '[...document.querySelectorAll("button")].find((button) => button.textContent === "重试")';
    await until(moreButton);
    assert.equal(await page('Boolean(' + menuButton + ')'), false, '默认首页仅显示4张固定卡，插件入口收在「更多」内');
    await click(moreButton);
    await until(menuButton);
    assert.equal(await page('Boolean((' + menuButton + ').querySelector(".lucide-cpu"))'), true, '菜单入口使用 CPU 图标');
    assert.equal(await page('Boolean(document.querySelector("#badge .lucide-cpu"))'), true, '旧清单卡片使用 CPU 回退图标');
    await click(menuButton);
    await until('window.calls.length === 1');
    assert.deepEqual(await page('window.calls[0].request'), { pluginId: 'hardware-diagnostics', method: 'inspect' });
    assert.equal(await page('Boolean(document.querySelector(\'[role="tab"] .lucide-cpu\'))'), true, '打开后的页签使用 CPU 图标');
    const busy = 'document.querySelector("section[aria-labelledby]").hasAttribute("aria-busy")';
    await until(busy);
    assert.equal(await page('(' + refreshButton + ').disabled'), true);
    await page('window.calls[0].resolve({ sections: [ { id: "disk-a", title: "硬盘一", items: [{key: "型号", value: "已读型号"}, {key: "型号", value: "重复名称"}, {key: "温度", value: null}] }, {title: "硬盘二", items: [{key: "型号", value: "长型号".repeat(35)}, ...Array.from({length: 22}, (_, index) => ({key: "条目" + index, value: index}))]} ] })');
    await until('document.body.innerText.includes("重复名称") && !(' + busy + ')');
    assert.deepEqual(await page('[...document.querySelectorAll("h3")].map((h) => h.textContent)'), ['硬盘一', '硬盘二']);
    assert.equal(await page('[...document.querySelectorAll("dt")].filter((entry) => entry.textContent === "型号").length'), 3);
    assert.equal(await page('[...document.querySelectorAll("dd")].some((entry) => entry.textContent === "—" && entry.className.includes("--text-muted"))'), true);
    const row = 'document.querySelector("dl > div")';
    assert.equal(await page('getComputedStyle(' + row + ').gridTemplateColumns.split(" ").length'), 2, '宽面板横排键值');
    await page('document.getElementById("root").style.width = "280px"');
    assert.equal(await page('getComputedStyle(' + row + ').gridTemplateColumns.split(" ").length'), 1, '窄面板堆叠键值');
    const scroll = 'document.querySelector("section[aria-labelledby]").closest(".overflow-y-auto")';
    assert.equal(await page('(() => { const scroller = ' + scroll + '; return scroller.scrollHeight > scroller.clientHeight && scroller.scrollWidth === scroller.clientWidth; })()'), true);
    const point = await page('(() => { const scroller = ' + scroll + '; const rect = scroller.getBoundingClientRect(); const x = Math.floor(rect.x + rect.width / 2); const y = Math.floor(rect.y + rect.height / 2); if (!scroller.contains(document.elementFromPoint(x, y))) throw Error("滚轮未命中插件面板"); return { x, y }; })()');
    const wheel = (deltaY) => dispatchMouseEvent('mouseWheel', { ...point, deltaX: 0, deltaY });
    await wheel(1600);
    await until('(' + scroll + ').scrollTop > 0');
    await wheel(-1600);
    await until('(' + scroll + ').scrollTop === 0');
    await click(refreshButton);
    await until('window.calls.length === 2 && ' + busy);
    await page('window.calls[1].reject(new Error("读取超时"))');
    await until('document.querySelector(\'[role="alert"]\')?.textContent.includes("读取超时")');
    assert.equal(await page('document.body.innerText.includes("已读型号") && document.body.innerText.includes("上次成功的数据")'), true, '刷新失败保留旧快照');
    await click(retryButton);
    await until('window.calls.length === 3 && ' + busy);
    assert.equal(await page('(' + retryButton + ').disabled'), true);
    await page('window.calls[2].resolve({ items: [{ key: "旧格式", value: 0 }] })');
    await until('document.body.innerText.includes("旧格式") && !(' + busy + ')');
    assert.deepEqual(await page('[...document.querySelectorAll("dd")].map((entry) => entry.textContent)'), ['0']);
    assert.equal(await page('Boolean(document.querySelector(\'[role="alert"]\')) || document.body.innerText.includes("已读型号")'), false);
    await click(refreshButton);
    await until('window.calls.length === 4');
    await page('window.calls[3].resolve({ items: [], sections: [] })');
    await until('document.body.innerText.includes("暂无状态信息") && !(' + busy + ')');
    assert.equal(await page('document.querySelectorAll("dd").length'), 0);

    await page('window.showLiveMetrics()');
    await until('window.hardwareSubscription === 1');
    await page('for (let seq = 1; seq <= 2; seq++) window.sampleHardware({ sampleSeq: seq, sampledAt: new Date(Date.now() + seq).toISOString(), cpuPercent: 30 + seq, memoryUsedBytes: 10, memoryTotalBytes: 20, gpu: { name: "NVIDIA 示例显卡", utilizationPercent: 50, vramUsedBytes: 8, vramTotalBytes: 10 } }); undefined');
    await until('document.querySelectorAll(\'[data-testid="hardware-live-metrics"] svg[role="img"]\').length === 4');
    await until('document.querySelector(\'[data-testid="hardware-live-metrics"]\').textContent.includes("52 °C")');
    assert.deepEqual(await page('[...document.querySelectorAll(\'[role="meter"]\')].map((node) => node.getAttribute("aria-valuenow"))'), ['32', '50', '50', '80']);
    await page('document.getElementById("live-wrapper").hidden = true');
    await until('window.hardwareSubscription === 0');
    await page('document.getElementById("live-wrapper").hidden = false');
    await until('window.hardwareSubscription === 1');
    await page('window.showStartPage()');
    await until('window.hardwareSubscription === 0 && document.querySelector(\'[data-testid="browser-start-page"]\')');
    const button = (text) => '[...document.querySelectorAll("button")].find(node => node.textContent.trim() === ' + JSON.stringify(text) + ' || node.getAttribute("aria-label") === ' + JSON.stringify(text) + ')';
    await click(button('[::1]:9876'));
    assert.equal(await page('window.openedShortcut'), 'https://[::1]:9876');
    await click(button('添加站点'));
    await until('document.querySelector(\'[aria-label="快捷站点网址"]\')');
    await click(button('取消'));
    await until('!document.querySelector(\'[aria-label="快捷站点网址"]\')');
    await click(button('添加站点'));
    await page('document.querySelector(\'[aria-label="快捷站点网址"]\').focus()');
    await win.webContents.debugger.sendCommand('Input.insertText', { text: 'shortcut.test' });
    await click('[...document.querySelectorAll("button")].find(node => node.textContent.trim() === "添加站点")');
    await until(button('shortcut.test'));
    await page('window.resetStartPage()');
    await until(button('shortcut.test'));
    await click(button('移除快捷站点 shortcut.test'));
    await until('!(' + button('shortcut.test') + ')');
    await click(button('从最近访问移除 example.test'));
    await until('!(' + button('https://example.test/') + ')');
    await click(button('清空最近访问'));
    await until('!(' + button('清空最近访问') + ') && !(' + button('[::1]:9876') + ')');
    console.log('工作台真渲染验证通过');
  } finally {
    win.destroy();
  }
}).then(() => app.exit(0), (err) => { console.error(err); app.exit(1); });
`;

it('从工作台打开分组插件，验证宽窄布局、滚动、失败快照及重试', async () => {
  const directory = await mkdtemp(resolve('node_modules/.jsll-plugin-panel-'));
  const profile = join(directory, 'profile');
  let child: ReturnType<typeof execFile> | undefined;
  try {
    const rendererEntry = join(directory, 'fixture.js');
    await writeFile(rendererEntry, fixture);
    await mkdir(profile);
    await build({
      configFile: false,
      logLevel: 'error',
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      oxc: { jsx: { development: false } },
      resolve: { alias: { '@renderer': resolve('src/renderer/src'), '@shared': resolve('src/shared') } },
      plugins: [tailwindcss()],
      build: {
        outDir: directory,
        emptyOutDir: false,
        minify: false,
        lib: { entry: rendererEntry, name: 'PluginPanelFixture', formats: ['iife'], fileName: () => 'panel.js', cssFileName: 'panel' },
      },
    });
    await writeFile(join(directory, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="panel.css"><div id="root" style="height:100vh;width:450px"></div><script src="panel.js"></script>');
    const entry = join(directory, 'main.cjs');
    await writeFile(entry, electronMain);
    const stdout = await new Promise<string>((resolve, reject) => {
      child = execFile(electronPath, [`--user-data-dir=${profile}`, entry], { timeout: 18_000 }, (error, output, stderr) => {
        if (error) reject(new Error(`${error.message}\n${output}\n${stderr}`, { cause: error }));
        else resolve(output);
      });
    });
    expect(stdout).toContain('工作台真渲染验证通过');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}, 45_000);
