// 窗口同层验收：原生三键覆盖层不应裁掉主区、顶栏必须为三键留位且可拖动。
// 用法：npm run build 后 node scripts/acceptance/titlebar-layout-acceptance.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const executable = process.env.JSLL_ACCEPTANCE_APP ?? require('electron');
const evidenceDir = path.join(rootDir, 'evidence/titlebar');
const port = Number(process.env.JSLL_TITLEBAR_CDP_PORT ?? 9337);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`等待超时：${label}`);
}

fs.mkdirSync(evidenceDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-titlebar-'));
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'titlebar\n');
}

const env = { ...process.env };
for (const key of ['ELECTRON_RUN_AS_NODE', 'JIUSHILILU_DATA_DIR', 'JIUSHILILU_TEST_ENV_CREDENTIAL', 'JIUSHILILU_TEST_MODE']) {
  delete env[key];
}

const child = spawn(executable, [
  ...(process.env.JSLL_ACCEPTANCE_APP ? [] : [rootDir]),
  '--test-mode', '--data-dir', dataDir, `--remote-debugging-port=${port}`,
], { cwd: rootDir, env, stdio: 'ignore' });

let ws;
let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

try {
  const target = await waitFor(async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.find((item) => item.type === 'page' && !item.url.startsWith('devtools://'));
    } catch { return null; }
  }, '渲染窗口', 40000);

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const task = pending.get(message.id);
    if (!task) return;
    clearTimeout(task.timer);
    pending.delete(message.id);
    if (message.error) task.reject(new Error(JSON.stringify(message.error)));
    else task.resolve(message.result);
  };
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP 超时：${method}`)); }, 15000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails));
    }
    return result.result?.value;
  };
  const realClick = async (x, y) => {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const screenshot = async (filename) => {
    const result = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(evidenceDir, `${filename}.png`), Buffer.from(result.data, 'base64'));
  };

  const helpers = `
    const byText = (t) => [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === t);
    const rectOf = (el) => { const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height, w: r.width }; };
    const hitOk = (el) => { if (!el) return false; const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(hit && (hit === el || el.contains(hit))); };
  `;

  const read = () => evaluate(`(() => { ${helpers}
    const root = document.getElementById('root');
    const cs = getComputedStyle(root);
    const canvas = document.querySelector('.workspace-canvas');
    const frame = document.querySelector('.window-topbar[data-window-controls]');
    const bar = document.querySelector('.window-topbar') || document.querySelector('.window-topbar-left');
    const leftBar = document.querySelector('.window-topbar-left');
    const btn = byText('设置');
    const frameStyle = frame ? getComputedStyle(frame) : null;
    const barStyle = bar ? getComputedStyle(bar) : null;
    const leftStyle = leftBar ? getComputedStyle(leftBar) : null;
    return {
      h: window.innerHeight, w: window.innerWidth,
      display: cs.display, direction: cs.flexDirection,
      hasCustomTitlebar: Boolean(document.querySelector('.app-titlebar')),
      frame: frame ? rectOf(frame) : null,
      framePadRight: frameStyle ? frameStyle.paddingRight : null,
      frameRegion: frameStyle ? frameStyle.getPropertyValue('-webkit-app-region') : null,
      frameInteractiveCount: frame ? frame.querySelectorAll('button,a,input,select,textarea,[role="button"],[role="switch"],[role="tab"]').length : -1,
      canvas: canvas ? rectOf(canvas) : null,
      bar: bar ? rectOf(bar) : null,
      barPadRight: barStyle ? barStyle.paddingRight : null,
      barRegion: barStyle ? barStyle.getPropertyValue('-webkit-app-region') : null,
      leftRegion: leftStyle ? leftStyle.getPropertyValue('-webkit-app-region') : null,
      contentRight: bar ? Math.max(...[...bar.querySelectorAll('button')].map((b) => b.getBoundingClientRect().right)) : null,
      btn: btn ? rectOf(btn) : null,
      btnHit: hitOk(btn),
      docScrollH: document.documentElement.scrollHeight,
      topbarHeights: [...document.querySelectorAll('.window-topbar,.window-topbar-left')]
        .filter((el) => getComputedStyle(el).display !== 'none')
        .map((el) => Math.round(el.getBoundingClientRect().height)),
      topbarLine: [...document.querySelectorAll('.window-topbar,.window-topbar-left')]
        .filter((el) => getComputedStyle(el).display !== 'none')
        .map((el) => [Math.round(el.getBoundingClientRect().height), el.scrollHeight]),
    };
  })()`);

  const settle = async () => {
    let prev = await read();
    for (let i = 0; i < 25; i += 1) {
      await sleep(200);
      const next = await read();
      if (JSON.stringify(next) === JSON.stringify(prev)) return next;
      prev = next;
    }
    return prev;
  };

  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await waitFor(() => evaluate('Boolean(window.jiushililu && document.querySelector(".window-topbar[data-window-controls]") && document.querySelector(".workspace-canvas"))'), '应用载入');

  // 原生三键覆盖在窗口右上角：任何可交互控件落在该矩形内都会被系统按钮盖住。
  const overlapInControlsArea = () => evaluate(`(() => {
    const w = window.innerWidth;
    const right = w - 138;
    const frame = document.querySelector('.window-topbar[data-window-controls]');
    const frameBottom = frame ? frame.getBoundingClientRect().bottom : 40;
    const els = [...document.querySelectorAll('button,a[href],input,select,textarea,[role="button"],[role="switch"],[role="tab"]')]
      .filter((el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (s.display === 'none' || s.visibility === 'hidden' || r.width === 0 || r.height === 0) return false;
        return r.right > right && r.top < frameBottom - 0.5;
      });
    return els.slice(0, 5).map((el) => el.getAttribute('aria-label') || (el.textContent || '').trim().slice(0, 20));
  })()`);

  const geometry = async (label, options = {}) => {
    const { allowGrow = false } = options;
    let m = await settle();
    // 字号/尺寸切换后布局会再抖一帧，命中测试可能落在过渡中的遮罩上；不稳就再等一次。
    if (m.btn && !m.btnHit) {
      await sleep(400);
      m = await settle();
    }
    check(`${label}：右侧标题栏从窗口顶部起算且高 40px`,
      Boolean(m.frame) && m.frame.top === 0 && Math.abs(m.frame.h - 40) <= 0.5,
      m.frame ? `top=${m.frame.top} h=${m.frame.h} interactive=${m.frameInteractiveCount}` : 'missing');
    check(`${label}：不再有旧自绘标题栏条`, m.hasCustomTitlebar === false);
    check(`${label}：#root 纵向弹性容器`, m.display === 'flex' && m.direction === 'column', `${m.display}/${m.direction}`);
    check(`${label}：主区底部未被裁掉`, m.canvas && m.canvas.bottom <= m.h + 0.5, `bottom=${m.canvas && Math.round(m.canvas.bottom)} 窗口高=${m.h}`);
    check(`${label}：文档无纵向溢出`, m.docScrollH <= m.h + 0.5, `${m.docScrollH} vs ${m.h}`);
    check(`${label}：标题栏为三键留出右侧空间且可拖动`,
      Boolean(m.framePadRight) && parseInt(m.framePadRight, 10) >= 120 && m.frameRegion === 'drag',
      `padRight=${m.framePadRight} region=${m.frameRegion}`);
    check(`${label}：业务顶栏与原生控件共用顶部且可拖动`,
      m.barRegion === 'drag' && (!m.leftRegion || m.leftRegion === 'drag') && Boolean(m.bar && m.frame && Math.abs(m.bar.top - m.frame.top) <= 0.5),
      `barTop=${m.bar && Math.round(m.bar.top)} frameBottom=${m.frame && Math.round(m.frame.bottom)} region=${m.barRegion}/${m.leftRegion}`);
    // 顶栏不低于统一高度，且栏内内容不被裁切（字号放大时按内容增高，不固定死高度）。
    const topbarMin = await evaluate(
      "parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--topbar-h'))",
    );
    check(`${label}：各顶栏不低于统一高度且内容不被裁切`,
      m.topbarLine.length > 0 &&
        m.topbarLine.every(([h, scroll]) => h >= topbarMin - 0.5 && scroll <= h + 0.5),
      m.topbarLine.map(([h, scroll]) => `${h}/${scroll}`).join(','));
    if (!allowGrow) {
      check(`${label}：各顶栏同高`, m.topbarHeights.length > 0 && new Set(m.topbarHeights).size === 1, m.topbarHeights.join(','));
    }
    check(`${label}：设置键在视口内且可点`,
      Boolean(m.btn) && m.btn.bottom <= m.h + 0.5 && m.btnHit,
      m.btn && `bottom=${Math.round(m.btn.bottom)} 可点=${m.btnHit}`);
    const controlsOverlap = await overlapInControlsArea();
    check(`${label}：无控件落在三键覆盖区`, controlsOverlap.length === 0, controlsOverlap.join(' / '));
    return m;
  };

  await geometry('常规 1280×800');
  await screenshot('workspace-1280');

  // 输入台窄化：底部控件可收起文字，但可访问名称、命中尺寸与不溢出必须始终成立。
  const composerState = () => evaluate(`(() => {
    const surface = document.querySelector('.composer-surface');
    if (!surface) return null;
    const visible = (el) => {
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && el.getBoundingClientRect().width > 0;
    };
    const bars = [...surface.querySelectorAll('button')].filter((b) => b.getAttribute('aria-label'));
    const row = surface.lastElementChild;
    const rowRect = row ? row.getBoundingClientRect() : null;
    return {
      width: Math.round(surface.getBoundingClientRect().width),
      // 只统计真正渲染出来的文字标签：收起的标签仍留在 DOM 里供屏幕阅读器读取，但不算可见文字。
      textLabels: [...surface.querySelectorAll('.composer-wide-only')].filter(visible)
        .map((s) => (s.textContent || '').trim()).filter(Boolean),
      compactShown: [...surface.querySelectorAll('.composer-compact-only')].some(visible),
      // 档位色条只在模型支持多档推理时出现；未配置模型或单档模型没有它，属正常。
      hasEffortBar: Boolean(surface.querySelector('.composer-compact-only')),
      unnamed: bars.filter((b) => !(b.getAttribute('aria-label') || '').trim()).length,
      tooSmall: bars.filter((b) => b.getBoundingClientRect().height < 24).length,
      overflow: rowRect ? Math.round(rowRect.right - surface.getBoundingClientRect().right) : null,
      scrollOverflow: surface.scrollWidth - surface.clientWidth,
    };
  })()`);
  const wideComposer = await composerState();
  check('输入台宽态：底部控件显示文字且悬停区合规',
    Boolean(wideComposer) && wideComposer.textLabels.length >= 2 && wideComposer.compactShown === false &&
      wideComposer.unnamed === 0 && wideComposer.tooSmall === 0,
    wideComposer && `width=${wideComposer.width} labels=${wideComposer.textLabels.join('/')}`);

  assert.equal(await evaluate(`(() => { ${helpers} byText('设置')?.click(); return true; })()`), true);
  await waitFor(() => evaluate('Boolean(document.querySelector(\'[role="dialog"][aria-label="设置"]\'))'), '打开设置');
  const settingsMetrics = await evaluate(`(() => {
    const el = document.querySelector('[role="dialog"][aria-label="设置"]');
    const frame = el?.querySelector('.window-topbar[data-window-controls]');
    const fr = frame ? frame.getBoundingClientRect() : null;
    const hit = document.elementFromPoint(400, 17);
    return {
      top: el ? Math.round(el.getBoundingClientRect().top) : null,
      frameTop: fr ? Math.round(fr.top) : null,
      frameHeight: fr ? Math.round(fr.height) : null,
      frameRegion: frame ? getComputedStyle(frame).getPropertyValue('-webkit-app-region').trim() : null,
      frameVisibleAbove: Boolean(hit && (hit === frame || frame?.contains(hit))),
    };
  })()`);
  check('设置页自己的 40px 顶栏与原生按钮同层且保持可拖',
    settingsMetrics.top !== null &&
      Math.abs(settingsMetrics.top) <= 1 &&
      settingsMetrics.frameTop === 0 &&
      settingsMetrics.frameHeight === 40 &&
      settingsMetrics.frameRegion === 'drag' &&
      settingsMetrics.frameVisibleAbove === true,
    JSON.stringify(settingsMetrics));
  const settingsOverlap = await overlapInControlsArea();
  check('设置页通用：无控件落在三键覆盖区', settingsOverlap.length === 0, settingsOverlap.join(' / '));
  // 供应商页是首例：切换过去再扫一遍（导航 label 为「供应商」，与「工具模型」并列）。
  assert.equal(
    await evaluate(`(() => { ${helpers} (byText('供应商') ?? byText('模型'))?.click(); return true; })()`),
    true,
  );
  await waitFor(
    () =>
      evaluate(
        "Boolean(document.querySelector('[aria-label=\"已接入供应商\"]')) || Boolean(document.querySelector('[aria-label=\"搜索供应商\"]'))",
      ),
    '进入供应商页',
  );
  await sleep(400);
  const modelsOverlap = await overlapInControlsArea();
  check('模型页：无控件落在三键覆盖区', modelsOverlap.length === 0, modelsOverlap.join(' / '));
  const addButton = await evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('添加供应商'));
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    const list = document.querySelector('[aria-label="已接入供应商"]');
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    return {
      bg: getComputedStyle(btn).backgroundColor,
      height: Math.round(r.height),
      belowList: list ? r.top >= list.getBoundingClientRect().bottom - 2 : true,
      accent,
    };
  })()`);
  if (!addButton) {
    // 空接入状态：模型页落在接入目录。先用自定义供应商走一遍真实接入，回到供应商列表再核对主按钮位置。
    const catalog = await evaluate(`(() => ({
      search: Boolean(document.querySelector('[aria-label="搜索供应商"]')),
      custom: [...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes('自定义供应商')),
    }))()`);
    check('模型页空接入状态落在接入目录并给出自定义入口', catalog.search && catalog.custom, JSON.stringify(catalog));
    // 本地端点不需要 Key，可就地接入，避免验收依赖真实凭证或外网。
    await evaluate(`(() => { ${helpers}
      const card = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('自定义供应商'));
      card?.click();
      return true;
    })()`);
    await waitFor(() => evaluate('Boolean(document.querySelector("#provider-name"))'), '自定义供应商表单');
    const fillInput = (selector, value) => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await fillInput('#provider-name', '验收临时供应商');
    await fillInput('#provider-base-url', 'http://127.0.0.1:9/v1');
    await fillInput('#provider-default-model', 'acceptance-probe');
    await evaluate(`(() => { ${helpers} byText('保存并接入')?.click(); return true; })()`);
    await waitFor(
      () => evaluate('Boolean(document.querySelector(\'[aria-label="已接入供应商"]\'))'),
      '保存后回到供应商列表',
    );
  }
  const placedButton = await evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('添加供应商'));
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    const list = document.querySelector('[aria-label="已接入供应商"]');
    // 按钮自身就在列表容器内，须以「最后一个供应商条目」的下沿为基准，不能用容器外框。
    const entries = list
      ? [...list.querySelectorAll('button')].filter((b) => !(b.textContent || '').includes('添加供应商'))
      : [];
    const lastBottom = entries.length > 0
      ? Math.max(...entries.map((b) => b.getBoundingClientRect().bottom))
      : null;
    const probe = document.createElement('div');
    probe.style.background = 'var(--accent)';
    document.body.appendChild(probe);
    const accentRgb = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return {
      height: Math.round(r.height),
      bg: getComputedStyle(btn).backgroundColor,
      isPrimary: getComputedStyle(btn).backgroundColor === accentRgb,
      belowList: lastBottom === null ? null : r.top >= lastBottom - 2,
    };
  })()`);
  check('模型页「添加供应商」为主操作大按钮且在列表下方',
    Boolean(placedButton) && placedButton.height >= 34 && placedButton.isPrimary && placedButton.belowList === true,
    JSON.stringify(placedButton));

  // 成员与候选分离（#37）：成员列表里不得出现未选中候选，也不得出现只对候选成立的「加入列表」。
  const memberList = await evaluate(`(() => {
    const list = document.querySelector('[data-model-list="members"]');
    if (!list) return { found: false };
    const rows = [...list.querySelectorAll('li')];
    return {
      found: true,
      count: rows.length,
      allMembers: rows.every((li) => li.getAttribute('data-member') === 'true'),
      hasIncludeButton: [...list.querySelectorAll('button')].some((b) => (b.textContent || '').includes('加入列表')),
      hasNewBadge: rows.some((li) => (li.textContent || '').includes('新增')),
    };
  })()`);
  check('模型成员列表只含已加入模型（无候选混入）',
    memberList.found === false
      ? true
      : memberList.allMembers === true && memberList.hasIncludeButton === false && memberList.hasNewBadge === false,
    JSON.stringify(memberList));
  await screenshot('settings-models-1280');

  // 顶部拖拽带不得吞掉点击：用真实鼠标点在「返回工作区」中心。
  const backRect = await evaluate(`(() => { ${helpers}
    const back = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('返回工作区'));
    if (!back) return null; const r = back.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.ok(backRect, '设置页应有「返回工作区」按钮');
  await realClick(backRect.x, backRect.y);
  await sleep(500);
  const backClosed = await evaluate('!document.querySelector(\'[role="dialog"][aria-label="设置"]\')');
  check('顶部「返回工作区」真实点击可关设置（拖拽区不吞点击）', backClosed, `point=${Math.round(backRect.x)},${Math.round(backRect.y)}`);
  if (!backClosed) {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    }
    await waitFor(() => evaluate('!document.querySelector(\'[role="dialog"][aria-label="设置"]\')'), 'Esc 退出设置');
    check('Esc 可退出设置', true);
  }

  await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 720, deviceScaleFactor: 1, mobile: false });
  await geometry('窄窗 900×720');
  const narrowComposer = await composerState();
  check('输入台窄态：收起文字为纯图标，仍有可访问名称且不溢出',
    Boolean(narrowComposer) && narrowComposer.textLabels.length === 0 &&
      narrowComposer.unnamed === 0 && narrowComposer.tooSmall === 0 && narrowComposer.overflow <= 0.5 &&
      narrowComposer.scrollOverflow <= 0.5,
    narrowComposer && `width=${narrowComposer.width} labels=${JSON.stringify(narrowComposer.textLabels)} overflow=${narrowComposer.overflow}/${narrowComposer.scrollOverflow}`);
  await screenshot('workspace-900');

  // 最小形态 560×480：窗口下限已下调，此档必须无横向溢出。
  await send('Emulation.setDeviceMetricsOverride', { width: 560, height: 480, deviceScaleFactor: 1, mobile: false });
  await sleep(700);
  const minForm = await evaluate(`(() => {
    const de = document.documentElement;
    const composer = document.querySelector('.composer-surface');
    const canvas = document.querySelector('.workspace-canvas');
    const region = (el) => (el ? getComputedStyle(el).getPropertyValue('-webkit-app-region') : null);
    // 关键不变量：正文容器绝不能是 no-drag 且带巨大滚动矩形——那会把顶栏 drag 区挖掉。
    const scrollHost = document.querySelector('[aria-label="对话时间线"]');
    return {
      w: window.innerWidth,
      overflowX: de.scrollWidth - de.clientWidth,
      canvasRegion: region(canvas),
      scrollHostRegion: region(scrollHost),
      composerW: composer ? Math.round(composer.getBoundingClientRect().width) : null,
      composerVisible: Boolean(composer && composer.getBoundingClientRect().width > 0),
    };
  })()`);
  check('最小形态 560×480：无横向溢出且输入台仍可用',
    minForm.overflowX <= 0.5 && minForm.composerVisible,
    `overflowX=${minForm.overflowX} composerW=${minForm.composerW}`);
  check('最小形态：画布与滚动正文都不参与拖拽（否则会挖掉顶栏拖拽区）',
    minForm.canvasRegion !== 'drag' && minForm.scrollHostRegion !== 'drag' && minForm.scrollHostRegion !== 'no-drag',
    `canvas=${minForm.canvasRegion} scrollHost=${minForm.scrollHostRegion}`);
  const minControlsOverlap = await overlapInControlsArea();
  check('最小形态 560×480：无控件落在三键覆盖区', minControlsOverlap.length === 0, minControlsOverlap.join(' / '));
  await screenshot('workspace-560');

  await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 720, deviceScaleFactor: 1, mobile: false });
  await sleep(500);

  await evaluate(`document.documentElement.style.setProperty('--user-font-size', '20px'); true`);
  await geometry('窄窗 900×720 + 字号 20px', { allowGrow: true });
  await screenshot('workspace-900-font20');

  await evaluate(`document.documentElement.style.removeProperty('--user-font-size'); true`);
  await send('Emulation.clearDeviceMetricsOverride', {});
} finally {
  try { ws?.close(); } catch { /* 已关闭 */ }
  child.kill();
  await sleep(500);
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n证据目录：${evidenceDir}`);
if (failed > 0) {
  console.error(`窗口同层验收失败 ${failed} 项。`);
  process.exit(1);
}
console.log('窗口同层验收全部通过。');
