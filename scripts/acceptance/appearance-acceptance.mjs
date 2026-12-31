// 验证从设置页配置、在工作区生效：设置实色不透图，工作区真实解码并绘制 PNG。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const executable = process.env.JSLL_ACCEPTANCE_APP ?? require('electron');
const settingsUrl = pathToFileURL(path.join(rootDir, 'out/host/app-settings-schema.js')).href;
const desktopUrl = pathToFileURL(path.join(rootDir, 'out/shared/desktop.js')).href;
const evidenceDir = path.join(rootDir, 'evidence', process.env.JSL_ACCEPTANCE_PACKET ?? 'ds-1');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`等待超时：${label}`);
}

// 四个不同色块可区分「真实图片」与「只有背景色」，不能再用单色 1px 图验收。
function wallpaperFixture() {
  function chunk(type, bytes) {
    const data = Buffer.concat([Buffer.from(type), bytes]);
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([length, data, checksum]);
  }
  const width = 320;
  const height = 200;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const pixels = Buffer.alloc(height * (1 + width * 3));
  const colors = [[224, 52, 88], [30, 126, 222], [36, 180, 136], [238, 188, 40]];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const color = colors[(y >= height / 2 ? 2 : 0) + (x >= width / 2 ? 1 : 0)];
      const offset = y * (1 + width * 3) + 1 + x * 3;
      pixels.set(color, offset);
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    // 真实壁纸编码约2.7MB：合法的PNG文本块令回归样本同样超过CSS变量长度限制。
    chunk('tEXt', Buffer.concat([Buffer.from('Comment\0'), Buffer.alloc(2_100_000, 65)])),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

async function runScenario({ theme, customEnabled, port, name, packId = 'neutral' }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-appearance-'));
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
  for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
    fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'appearance\n');
  }
  const { AppSettingsStore } = await import(settingsUrl);
  const { DEFAULT_HOST_APP_SETTINGS } = await import(desktopUrl);
  new AppSettingsStore(path.join(dataDir, 'settings.json')).update({
    theme,
    locale: 'zh-CN',
    onboardingCompleted: true,
    customTheme: {
      ...DEFAULT_HOST_APP_SETTINGS.customTheme,
      // 壁纸归「启用自定义外观」开关管：三个场景都以开启态起步，关闭态由末尾无壁纸步骤覆盖。
      enabled: true,
      packId,
      backgroundImageUrl: wallpaperFixture(),
      surfaceColor: customEnabled ? (theme === 'dark' ? '#242936' : '#fdfcfd') : null,
      accentColor: '#7148b0',
      foregroundColor: theme === 'dark' ? '#f5f4f6' : '#223044',
      surfaceOpacity: 0.78,
      blurPx: 0,
      overlayOpacity: 0.08,
    },
  });
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'JIUSHILILU_DATA_DIR', 'JIUSHILILU_TEST_ENV_CREDENTIAL', 'JIUSHILILU_TEST_MODE']) delete env[key];
  const child = spawn(executable, [
    ...(process.env.JSLL_ACCEPTANCE_APP ? [] : [rootDir]),
    '--test-mode', '--data-dir', dataDir, `--remote-debugging-port=${port}`,
  ], { cwd: rootDir, env, stdio: 'ignore' });
  let ws;
  try {
    const target = await waitFor(async () => {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return list.find((item) => item.type === 'page' && !item.url.startsWith('devtools://'));
      } catch { return null; }
    }, `${name} 渲染窗口`, 40000);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let seq = 0;
    const pending = new Map();
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const task = pending.get(message.id);
      if (task) {
        clearTimeout(task.timer);
        pending.delete(message.id);
        if (message.error) task.reject(new Error(JSON.stringify(message.error)));
        else task.resolve(message.result);
      }
    };
    const send = (method, params) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP 超时：${method}`)); }, 15000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails));
      return result.result?.value;
    };
    const screenshot = async (filename, selector) => {
      const result = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(evidenceDir, `${name}-${filename}.png`), Buffer.from(result.data, 'base64'));
      return evaluate(`(async () => {
        const image = new Image();
        image.src = 'data:image/png;base64,${result.data}';
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width; canvas.height = image.height;
        const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
        const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        const settings = ${JSON.stringify(selector)}.includes('role="dialog"');
        const xs = settings ? [0.02, 0.98] : [0.18, 0.82];
        const y = settings ? 0.01 : 0.13;
        return xs.map(x => Array.from(context.getImageData(Math.floor(r.left + r.width*x), Math.floor(r.top + r.height*y), 1, 1).data));
      })()`);
    };
    const click = (text) => evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find(b =>
        b.getClientRects().length > 0 &&
        (b.getAttribute('aria-label') || b.querySelector(':scope > span')?.textContent.trim() || b.textContent.trim()) === ${JSON.stringify(text)}
      );
      if (!button) return false;
      button.focus(); button.click(); return true;
    })()`);
    const press = async (key, code) => {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code });
    };
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => evaluate('Boolean(window.jiushililu && document.documentElement?.dataset.hasWallpaper === "true")'), `${name} 设置已载入`);
    const workspaceAlpha = () => evaluate(`(() => {
      const color = getComputedStyle(document.querySelector('.workspace-canvas main.shell-pane-main')).backgroundColor;
      const c = document.createElement('canvas').getContext('2d'); c.fillStyle = color; c.fillRect(0,0,1,1);
      return c.getImageData(0,0,1,1).data[3];
    })()`);
    assert.ok(Math.abs(await workspaceAlpha() - 199) <= 1, '种子78%应完整透图，不再封顶到50%');

    // 先验证当前缺陷：设置页不得继承全局的壁纸/透明度，也不应看见底下的工作区。
    assert.equal(await click('设置'), true);
    await waitFor(() => evaluate('Boolean(document.querySelector("[aria-label=设置][role=dialog] > main") && document.querySelector("[aria-label=设置][role=dialog] > aside"))'), `${name} 打开设置`);
    const settingsStyle = () => evaluate(`(() => {
      const d = document.querySelector('[aria-label="设置"][role="dialog"]');
      const color = value => {
        const c = document.createElement('canvas').getContext('2d');
        c.fillStyle = value; c.fillRect(0, 0, 1, 1);
        return Array.from(c.getImageData(0, 0, 1, 1).data);
      };
      return [d, d.querySelector('aside'), d.querySelector('main')].map(el => {
        const s = getComputedStyle(el);
        return { rgba: color(s.backgroundColor), backdrop: s.backdropFilter, image: s.backgroundImage };
      });
    })()`);
    const neutralCanvas = theme === 'dark' ? [17, 16, 19, 255] : [243, 239, 237, 255];
    const neutralSidebar = theme === 'dark' ? [20, 19, 23, 255] : [244, 240, 238, 255];
    const neutralSurface = theme === 'dark' ? [25, 23, 28, 255] : [252, 251, 250, 255];
    for (const [index, style] of (await settingsStyle()).entries()) {
      assert.deepEqual(style.rgba, index === 0 ? neutralCanvas : index === 1 ? neutralSidebar : neutralSurface, `${name} 设置必须使用中性实色基底，不继承旧风格包`);
      assert.equal(style.backdrop, 'none', `${name} 设置页面不能继承壁纸磨砂`);
      assert.equal(style.image, 'none', `${name} 设置页面不能铺壁纸`);
    }
    const settingsBefore = await screenshot('settings', '[aria-label="设置"][role="dialog"] > main');
    await press('Escape', 27);
    await waitFor(() => evaluate('!document.querySelector("[aria-label=设置][role=dialog]")'), `${name} 返回工作区`);

    // 图片必须被解码，并能在主区截图中看出不同图案，而非只有 CSS 变量或背景色。
    const decoded = await evaluate(`(async () => {
      const workspace = document.querySelector('.workspace-canvas');
      const img = workspace.querySelector('.wallpaper-layer img');
      if (!img) return null;
      await img.decode();
      return { width: img.naturalWidth, height: img.naturalHeight, src: img.getAttribute('src').slice(0, 22) };
    })()`);
    assert.deepEqual(
      { width: decoded?.width, height: decoded?.height },
      { width: 320, height: 200 },
      `${name} 工作区必须加载真实 PNG`,
    );
    assert.equal(await evaluate('Boolean(document.querySelector(".workspace-canvas .wallpaper-scrim"))'), true, '壁纸遮罩层应存在');
    assert.equal(await evaluate('getComputedStyle(document.body, "::before").backgroundImage'), 'none', '壁纸不能挂在 body 上');
    const pixels = await screenshot('workspace', '.workspace-canvas main.shell-pane-main');
    const colorDistance = Math.hypot(...pixels[0].slice(0, 3).map((value, index) => value - pixels[1][index]));
    assert.ok(pixels[0][0] > pixels[1][0] && pixels[1][2] > pixels[0][2] && colorDistance > 30, `${name} 主区必须画出PNG左红右蓝色块：${JSON.stringify(pixels)}`);

    // 外观页改为草稿：修改先不落盘，应用后才批量保存。
    assert.equal(await click('设置'), true);
    assert.equal(await click('外观'), true);
    const text = await evaluate('document.querySelector("[aria-label=设置][role=dialog]").textContent');
    for (const label of ['默认中性', '石墨灰', '暖陶']) assert.equal(text.includes(label), false, `不应恢复主题包卡片：${label}`);
    assert.equal(await click('卡片与材质'), true);
    const beforeDraft = await evaluate('(async () => await window.jiushililu.getSettings())()');
    const enabled = await evaluate('document.querySelector("[aria-label=启用自定义外观]").getAttribute("aria-checked") === "true"');
    if (!enabled) await evaluate('document.querySelector("[aria-label=启用自定义外观]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector("[aria-label=卡片背景不透明度][role=slider]"))'), '承载面滑条');
    await evaluate('document.querySelector("[aria-label=卡片背景不透明度][role=slider]").focus()');
    await press('Home', 36);
    await waitFor(() => evaluate('document.body.innerText.includes("外观草稿尚未应用")'), '草稿待应用');
    assert.equal(
      await evaluate('(async () => (await window.jiushililu.getSettings()).customTheme.surfaceOpacity)()'),
      beforeDraft.customTheme.surfaceOpacity,
      '草稿修改不得提前写入宿主',
    );

    // 未保存离开必须先提醒，继续调整后仍保留草稿。等两个渲染帧让父组件 guard effect 同步。
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await click('返回工作区'), true);
    await waitFor(() => evaluate('document.body.innerText.includes("外观改动尚未应用")'), '未保存离开提醒');
    assert.equal(await click('继续调整'), true);
    await waitFor(() => evaluate('!document.body.innerText.includes("外观改动尚未应用")'), '关闭离开提醒');

    // 按住透视：设置层退场，松开后恢复。
    await evaluate(`(() => {
      const button = document.querySelector('button[aria-label="按住透视工作区"]');
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1 }));
      return Boolean(button);
    })()`);
    await waitFor(() => evaluate('document.querySelector("[aria-label=设置][role=dialog]")?.dataset.settingsPeeking === "true"'), '按住透视');
    await waitFor(() => evaluate('getComputedStyle(document.querySelector("[aria-label=设置][role=dialog]")).opacity === "0"'), '设置层完全退场');
    await screenshot('peek-workspace', '.workspace-canvas main.shell-pane-main');
    await evaluate('window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }))');
    await waitFor(() => evaluate('document.querySelector("[aria-label=设置][role=dialog]")?.dataset.settingsPeeking !== "true"'), '松开恢复设置');

    // 应用外观后一次性落盘，设置页仍保持实色。
    assert.equal(await click('应用外观'), true);
    await waitFor(async () => (await evaluate('(async () => (await window.jiushililu.getSettings()).customTheme.surfaceOpacity)()')) === 0.45, '应用外观写入宿主');
    for (const style of await settingsStyle()) assert.equal(style.rgba[3], 255, '调工作区透明度后设置仍为实色');
    const settingsAfter = await screenshot('settings-after-slider', '[aria-label="设置"][role="dialog"] > main');
    assert.deepEqual(settingsAfter, settingsBefore, '设置内容区的空白处不受工作区壁纸/透明度影响');

    // 放弃改动恢复已应用值，不产生第二次写盘。
    await evaluate('document.querySelector("[aria-label=卡片背景不透明度][role=slider]").focus()');
    await press('End', 35);
    await waitFor(() => evaluate('document.body.innerText.includes("外观草稿尚未应用")'), '第二次草稿待应用');
    assert.equal(await click('放弃改动'), true);
    await waitFor(() => evaluate('!document.body.innerText.includes("外观草稿尚未应用")'), '放弃改动');
    assert.equal(await evaluate('(async () => (await window.jiushililu.getSettings()).customTheme.surfaceOpacity)()'), 0.45, '放弃改动不得写盘');

    await click('返回工作区');
    await waitFor(() => evaluate('!document.querySelector("[aria-label=设置][role=dialog]")'), '关闭设置');
    const alpha = await workspaceAlpha();
    assert.ok(Math.abs(alpha - 115) <= 2, `45% 承载面应保留约一半透图，实际 ${alpha}/255`);
    await screenshot('applied-workspace', '.workspace-canvas main.shell-pane-main');

    // 无壁纸路径仍可恢复实色画布，消除旧的全局透明副作用。
    await evaluate('(async () => window.jiushililu.updateSettings({customTheme:{backgroundImageUrl:null,enabled:false}}))()');
    await send('Page.reload', {});
    await waitFor(() => evaluate('Boolean(window.jiushililu && document.documentElement?.dataset.hasWallpaper === "false")'), '无壁纸重载');
    assert.equal(await evaluate('Boolean(document.querySelector(".workspace-canvas .wallpaper-layer img"))'), false, '移除壁纸后图层应消失');
    assert.equal(await workspaceAlpha(), 255, '关闭壁纸和自定义外观后主区必须恢复实色');
    await screenshot('no-wallpaper', '.workspace-canvas main.shell-pane-main');
    console.log(`[appearance] ${name}：设置实色、真实 PNG/截图像素、外观草稿/应用/放弃/透视、无壁纸恢复均通过`);
  } finally {
    if (ws) ws.close();
    try { execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 }); } catch { /* already exited */ }
    await sleep(300);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  }
}

fs.mkdirSync(evidenceDir, { recursive: true });
for (const [index, scenario] of [
  { name: 'base-light', theme: 'light', customEnabled: false },
  { name: 'custom-light', theme: 'light', customEnabled: true, packId: 'graphite' },
  { name: 'custom-dark', theme: 'dark', customEnabled: true, packId: 'warm-clay' },
].entries()) await runScenario({ ...scenario, port: 9351 + index });
console.log('[appearance] 壁纸仅在工作区生效验收通过。');
