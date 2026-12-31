// 设置页第二批 D 批真机验收：模型高级配置编辑器全交互闭环。
// 链路：CDP 驱动真实桌面渲染层 → 预加载桥 → IPC → 主进程存储。
// 覆盖：入口/智能开关/覆盖与推荐分层/来源面板/恢复/映射校验/请求预览/保存持久化/
//       Esc 与焦点返回/窄窗/深色主题/外观页壁纸承载面复核（快照②）。
// 不调用真实模型 API（预览为本地计算）；凭证不涉及。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..', '..');
const require = createRequire(import.meta.url);
const electronExe = require('electron');
const storageModuleUrl = pathToFileURL(path.join(rootDir, 'out', 'core', 'sqlite-storage.js')).href;
const TEST_MARKER = '.jiushililu-test-dir';
const CDP_PORT = Number(process.env.JSLL_CDP_PORT ?? 9337);
const EVIDENCE_DIR = path.join(rootDir, 'evidence', 'model-options-ui');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(findValue, { timeoutMs = 20000, intervalMs = 250, label = '条件' }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await findValue();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await sleep(intervalMs);
  }
}

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
  } catch {
    // ignore
  }
}

async function connectCdp() {
  const target = await waitFor(
    async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
        const list = await res.json();
        return list.find((t) => t.type === 'page' && !String(t.url).startsWith('devtools://')) ?? null;
      } catch {
        return null;
      }
    },
    { timeoutMs: 40000, label: 'CDP 渲染页目标' },
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('CDP WebSocket 连接失败'));
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    const result = reply.result ?? {};
    if (result.exceptionDetails) {
      throw new Error(`渲染层求值异常：${JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails)}`);
    }
    return result.result?.value;
  };
  const screenshot = async (name) => {
    const reply = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(EVIDENCE_DIR, `${name}.png`), Buffer.from(reply.result.data, 'base64'));
  };
  const setViewport = (width, height) =>
    send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  return { evaluate, screenshot, setViewport, close: () => ws.close() };
}

// 渲染层 DOM 助手（注入一次，复用）
const DOM_HELPERS = `
window.__ui = {
  clickByText(selector, text) {
    const els = [...document.querySelectorAll(selector)];
    const el = els.find((e) => e.textContent.trim().includes(text));
    if (!el) return false;
    el.click();
    return true;
  },
  clickByLabel(label) {
    const el = document.querySelector('[aria-label="' + label + '"]');
    if (!el) return false;
    el.focus();
    el.click();
    return true;
  },
  setInput(selector, value) {
    const el = document.querySelector(selector);
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  },
  setSelect(selector, value) {
    const el = document.querySelector(selector);
    if (!el) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  },
  pressEscape() {
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    return true;
  },
  editorDialog() {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')];
    return dialogs.find((d) => d.textContent.includes('智能配置')) ?? null;
  },
  dialogTitle() {
    const d = window.__ui.editorDialog();
    if (!d) return null;
    const h = d.querySelector('h1, h2, h3');
    return h ? h.textContent.trim() : null;
  },
  clickInEditor(text) {
    const d = window.__ui.editorDialog();
    if (!d) return false;
    const el = [...d.querySelectorAll('button')].find((b) => b.textContent.trim().includes(text));
    if (!el) return false;
    el.click();
    return true;
  },
  clickSummaryInEditor(text) {
    const d = window.__ui.editorDialog();
    if (!d) return false;
    const el = [...d.querySelectorAll('summary')].find((s) => s.textContent.trim().includes(text));
    if (!el) return false;
    el.click();
    return true;
  },
  bodyHas(text) {
    return document.body.innerText.includes(text);
  },
};
true;
`;

async function main() {
  for (const entry of ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html']) {
    assert.ok(fs.existsSync(path.join(rootDir, entry)), `缺少产物：${entry}（先 npm run build）`);
  }
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-model-options-ui-'));
  const dataDir = path.join(tmpRoot, 'data');
  const storageDir = path.join(dataDir, 'storage');
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_MARKER), 'model-options-ui\n', 'utf8');
  fs.writeFileSync(path.join(storageDir, TEST_MARKER), 'model-options-ui\n', 'utf8');

  // 预置供应商：真实公开端点地址（匹配参考数据推荐），不发起真实请求。
  const { SqliteStorage } = await import(storageModuleUrl);
  const storage = new SqliteStorage({ dataDir: storageDir, requireTestMarker: true });
  storage.saveProviderConfig({
    id: 'deepseek-generic',
    name: 'DeepSeek 通用协议',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com',
    defaultModelId: 'deepseek-flash',
    models: ['deepseek-flash'],
  });
  storage.close();

  const cleanEnv = { ...process.env };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_PATH', 'DEEPSEEK_API_KEY', 'JIUSHILILU_TEST_ENV_CREDENTIAL']) {
    delete cleanEnv[k];
  }

  let child = null;
  let cdp = null;
  let childLog = '';
  try {
    child = spawn(
      electronExe,
      [rootDir, '--test-mode', '--data-dir', dataDir, `--remote-debugging-port=${CDP_PORT}`],
      {
        cwd: rootDir,
        env: { ...cleanEnv, JIUSHILILU_TEST_MODE: '1', JIUSHILILU_DATA_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    child.stdout.on('data', (d) => { childLog += String(d); });
    child.stderr.on('data', (d) => { childLog += String(d); });

    cdp = await connectCdp();
    await waitFor(
      async () => (await cdp.evaluate('typeof window.jiushililu === "object" && !!window.jiushililu.getSettings')),
      { timeoutMs: 30000, label: '预加载桥' },
    );
    await cdp.evaluate(DOM_HELPERS);
    await cdp.setViewport(1280, 800);
    await sleep(500);

    // 1. 打开设置 → 模型分区
    assert.equal(await cdp.evaluate('window.__ui.clickByText("button", "设置")'), true, '未找到设置入口');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("返回工作区")'), { label: '设置覆盖层' });
    assert.equal(await cdp.evaluate('window.__ui.clickByText("button", "模型")'), true, '未找到模型导航');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("DeepSeek 通用协议")'), { label: '供应商列表' });
    await cdp.screenshot('01-models-pane');

    // 2. 打开高级配置编辑器
    assert.equal(
      await cdp.evaluate('window.__ui.clickByLabel("deepseek-flash 高级配置")'),
      true,
      '未找到高级配置入口',
    );
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === 'deepseek-flash', { label: '编辑器对话框' });
    assert.equal(await cdp.evaluate('window.__ui.bodyHas("智能配置")'), true);
    await cdp.screenshot('02-editor-open');

    // 3. 推荐来源面板（公开默认配置匹配）
    await cdp.evaluate('window.__ui.clickSummaryInEditor("推荐来源")');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("mile90-public-reference")'), { label: '推荐来源' });
    assert.equal(await cdp.evaluate('window.__ui.bodyHas("公开模板收录")'), true);
    await cdp.screenshot('03-source-panel');

    // 4. 覆盖上下文窗口并保存
    assert.equal(
      await cdp.evaluate('window.__ui.setInput(\'[role="dialog"] input[aria-label="上下文窗口"]\', "200000")'),
      true,
    );
    assert.equal(await cdp.evaluate('window.__ui.clickInEditor("保存")'), true);
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === null, { label: '保存后关闭' });

    // 5. 重开验证持久化与手动标签
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("deepseek-flash 高级配置")'), true);
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === 'deepseek-flash', { label: '重开编辑器' });
    const persisted = await cdp.evaluate('document.querySelector(\'[role="dialog"] input[aria-label="上下文窗口"]\').value');
    assert.equal(persisted, '200000', '覆盖值未持久化');
    assert.equal(await cdp.evaluate('window.__ui.bodyHas("手动")'), true, '缺少手动来源标签');
    await cdp.screenshot('04-override-persisted');

    // 6. 请求预览（本地真实计算）
    await cdp.evaluate('window.__ui.clickSummaryInEditor("请求预览")');
    assert.equal(
      await cdp.evaluate('window.__ui.setSelect(\'[role="dialog"] select[aria-label="预览推理档位"]\', "high")'),
      true,
    );
    assert.equal(await cdp.evaluate('window.__ui.clickInEditor("生成预览")'), true);
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("reasoning_effort")'), { label: '预览结果' });
    assert.equal(await cdp.evaluate('window.__ui.bodyHas("本地，未发送") || window.__ui.bodyHas("请求预览（本地，未发送）")'), true);
    await cdp.screenshot('05-request-preview');

    // 7. Esc 关闭与焦点返回（焦点恢复在 DOM 移除后的异步帧，等待式断言）
    await cdp.evaluate('window.__ui.pressEscape()');
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === null, { label: 'Esc 关闭' });
    const focusReturned = await waitFor(
      async () => {
        const label = await cdp.evaluate('document.activeElement?.getAttribute("aria-label")');
        return label === 'deepseek-flash 高级配置' ? label : null;
      },
      { timeoutMs: 3000, label: '焦点返回触发位置' },
    ).catch(() => null);
    assert.equal(focusReturned, 'deepseek-flash 高级配置', '关闭后焦点未返回触发位置');

    // 8. 智能开关关闭 → 固化推荐 → 保存验证
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("deepseek-flash 高级配置")'), true);
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === 'deepseek-flash', { label: '三开编辑器' });
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("智能配置")'), true);
    await cdp.evaluate('window.__ui.clickInEditor("保存")');
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === null, { label: '智能关闭保存' });
    const storedConfig = await cdp.evaluate(
      '(async () => { const list = await window.jiushililu.listProviderConfigs(); const p = list.find(x => x.id === "deepseek-generic"); return p.modelOptions?.["deepseek-flash"] ?? null; })()',
    );
    assert.equal(storedConfig.smart, false, '智能开关状态未持久化');
    assert.equal(storedConfig.overrides.contextWindow, 200000, '已有覆盖被智能关闭破坏');
    assert.ok(storedConfig.overrides.maxOutputTokens != null, '关闭智能未固化推荐输出上限');

    // 8b. 智能重开：只撤销自动固化字段，用户手动覆盖保留
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("deepseek-flash 高级配置")'), true);
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === 'deepseek-flash', { label: '智能重开编辑器' });
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("智能配置")'), true);
    await cdp.evaluate('window.__ui.clickInEditor("保存")');
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === null, { label: '智能重开保存' });
    const reopened = await cdp.evaluate(
      '(async () => { const list = await window.jiushililu.listProviderConfigs(); const p = list.find(x => x.id === "deepseek-generic"); return p.modelOptions?.["deepseek-flash"] ?? null; })()',
    );
    assert.equal(reopened.smart, true, '智能重开未持久化');
    assert.equal(reopened.overrides.contextWindow, 200000, '智能重开误删用户手动覆盖');
    assert.equal(reopened.overrides.maxOutputTokens, undefined, '智能重开未撤销自动固化字段');

    // 8c. 预览负向：未选择档位 → 预览不注入推理字段
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("deepseek-flash 高级配置")'), true);
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === 'deepseek-flash', { label: '预览负向编辑器' });
    await cdp.evaluate('window.__ui.clickSummaryInEditor("请求预览")');
    await cdp.evaluate('window.__ui.clickInEditor("生成预览")');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("本地合成预览")'), { label: '负向预览结果' });
    const negativePreview = await cdp.evaluate('window.__ui.editorDialog().querySelector("pre")?.textContent ?? ""');
    assert.equal(negativePreview.includes('reasoning_effort'), false, '未选档位预览不应注入推理字段');

    // 8d. 单字段恢复 + 恢复全部推荐确认流
    assert.equal(
      await cdp.evaluate('window.__ui.setInput(\'[role="dialog"] input[aria-label="上下文窗口"]\', "300000")'),
      true,
    );
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("恢复上下文窗口推荐值")'), true, '未找到单字段恢复按钮');
    const restoredValue = await cdp.evaluate('document.querySelector(\'[role="dialog"] input[aria-label="上下文窗口"]\').value');
    assert.equal(restoredValue, '', '单字段恢复未清空覆盖');
    assert.equal(
      await cdp.evaluate('window.__ui.setInput(\'[role="dialog"] input[aria-label="上下文窗口"]\', "400000")'),
      true,
    );
    assert.equal(await cdp.evaluate('window.__ui.clickInEditor("恢复全部推荐")'), true);
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("将清空")'), { label: '恢复确认提示' });
    await cdp.screenshot('05b-restore-confirm');
    assert.equal(await cdp.evaluate('window.__ui.clickInEditor("确认清空")'), true);
    await cdp.evaluate('window.__ui.clickInEditor("保存")');
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === null, { label: '恢复全部保存' });
    const clearedConfig = await cdp.evaluate(
      '(async () => { const list = await window.jiushililu.listProviderConfigs(); const p = list.find(x => x.id === "deepseek-generic"); return p.modelOptions?.["deepseek-flash"] ?? null; })()',
    );
    assert.deepEqual(clearedConfig.overrides, {}, '恢复全部推荐未清空覆盖');
    assert.equal(clearedConfig.smart, true, '恢复全部推荐不应改动智能开关');

    // 9. 非法映射保存被拦截（编辑器保持打开）
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("deepseek-flash 高级配置")'), true);
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === 'deepseek-flash', { label: '四开编辑器' });
    await cdp.evaluate('window.__ui.clickSummaryInEditor("参数映射")');
    assert.equal(
      await cdp.evaluate('window.__ui.setInput(\'[role="dialog"] textarea[aria-label="推理档位映射"]\', "bad cel syntax")'),
      true,
    );
    await cdp.evaluate('window.__ui.clickInEditor("保存")');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("映射校验失败")'), { label: '映射校验错误' });
    assert.equal((await cdp.evaluate('window.__ui.dialogTitle()')) === 'deepseek-flash', true, '非法映射保存后编辑器不应关闭');
    await cdp.screenshot('06-invalid-map-blocked');
    await cdp.evaluate('window.__ui.pressEscape()');
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === null, { label: '取消关闭' });

    // 10. 窄窗 900×720 与 520px
    await cdp.setViewport(900, 720);
    await sleep(400);
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("deepseek-flash 高级配置")'), true);
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === 'deepseek-flash', { label: '窄窗编辑器' });
    await cdp.screenshot('07-narrow-900');
    await cdp.evaluate('window.__ui.pressEscape()');
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === null, { label: '窄窗关闭' });

    await cdp.setViewport(520, 720);
    await sleep(400);
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("deepseek-flash 高级配置")'), true);
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === 'deepseek-flash', { label: '520px 编辑器' });
    const dialogFits = await cdp.evaluate(`(() => {
      const d = window.__ui.editorDialog();
      if (!d) return false;
      const r = d.getBoundingClientRect();
      return r.left >= 0 && r.right <= window.innerWidth && r.width <= window.innerWidth;
    })()`);
    assert.equal(dialogFits, true, '520px 下编辑器超出视口');
    await cdp.screenshot('07b-narrow-520');
    await cdp.evaluate('window.__ui.pressEscape()');
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === null, { label: '520px 关闭' });

    // 11. 深色主题 + 外观页壁纸/承载面复核（快照②）
    await cdp.setViewport(1280, 800);
    await cdp.evaluate('window.__ui.clickByText("button", "外观")');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("界面主题")'), { label: '外观分区' });
    assert.equal(await cdp.evaluate('window.__ui.clickByText("button", "深色")'), true, '未找到深色主题按钮');
    await sleep(400);
    await cdp.screenshot('08-dark-appearance');
    // 壁纸与承载面控件位于「卡片与材质」折叠板块内的自定义外观，先展开再开启。
    assert.equal(await cdp.evaluate('window.__ui.clickByText("button", "卡片与材质")'), true, '未找到卡片与材质板块');
    await sleep(300);
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("启用自定义外观")'), true, '未找到自定义主题开关');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("卡片背景不透明度")'), { label: '自定义外观板块' });
    const hasWallpaper = await cdp.evaluate('window.__ui.bodyHas("壁纸")');
    const hasSurface = await cdp.evaluate('window.__ui.bodyHas("卡片背景不透明度")');
    assert.equal(hasWallpaper, true, '外观页缺少壁纸控件（快照②复核）');
    assert.equal(hasSurface, true, '外观页缺少承载面控件（快照②复核）');
    await cdp.screenshot('08b-custom-surface');
    await cdp.evaluate('window.__ui.clickByLabel("启用自定义外观")');
    await sleep(200);
    await cdp.evaluate('window.__ui.clickByText("button", "浅色")');
    await sleep(300);

    // 12. 大字号复核
    await cdp.evaluate('window.__ui.setInput(\'input[type="range"]\', "20")');
    await sleep(300);
    await cdp.evaluate('window.__ui.clickByText("button", "模型")');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("DeepSeek 通用协议")'), { label: '大字号模型分区' });
    await cdp.evaluate('window.__ui.clickByLabel("deepseek-flash 高级配置")');
    await waitFor(async () => (await cdp.evaluate('window.__ui.dialogTitle()')) === 'deepseek-flash', { label: '大字号编辑器' });
    await cdp.screenshot('09-large-font');
    await cdp.evaluate('window.__ui.pressEscape()');

    console.log('[model-options-ui] D 批真机验收全部通过：入口/分层/来源/持久化/预览/Esc 焦点/智能固化/非法映射拦截/窄窗/深色/大字号/壁纸承载面。');
    console.log(`[model-options-ui] 截图证据：${EVIDENCE_DIR}`);
  } catch (err) {
    try {
      if (cdp) await cdp.screenshot('failure');
    } catch {
      // ignore
    }
    if (childLog.trim()) {
      console.error(`[model-options-ui][诊断] 桌面输出：${childLog.trim().slice(-800)}`);
    }
    throw err;
  } finally {
    if (cdp) cdp.close();
    if (child) killTree(child.pid);
    await sleep(300);
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  }
}

await main();
process.exit(0);