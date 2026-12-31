// 内置浏览器宿主验收：从真实预加载桥（window.jiushililuBrowser）走 IPC → BrowserService → WebContentsView。
//
// 为什么不点界面：页签注册由并行批次接（RightWorkbench/App.tsx 不归本批写），
// 但桥、通道、主进程服务、真实 Chromium 视图都是本批交付物，可以从真实入口直接验证。
//
// 用法：npm run build 后 node scripts/acceptance/browser-host-acceptance.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const executable = process.env.JSLL_ACCEPTANCE_APP ?? require('electron');
const evidenceDir = path.join(rootDir, 'evidence/browser');
const port = Number(process.env.JSLL_BROWSER_CDP_PORT ?? 9341);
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-browser-'));
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'browser\n');
}

// 本地静态页：不依赖外网，验收导航/快照/交互/截图全链路。
const siteDir = path.join(tmp, 'site');
fs.mkdirSync(siteDir, { recursive: true });
fs.writeFileSync(
  path.join(siteDir, 'index.html'),
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>验收页 A</title></head>
<body>
  <h1>浏览器宿主验收</h1>
  <label for="name">昵称</label>
  <input id="name" placeholder="请输入昵称" />
  <button id="go" type="button">提交</button>
  <select id="pick"><option value="a">甲</option><option value="b">乙</option></select>
  <input id="agree" type="checkbox" />
  <p id="out">等待操作</p>
  <script>
    document.getElementById('go').addEventListener('click', () => {
      const name = document.getElementById('name').value;
      document.getElementById('out').textContent = '已提交:' + name;
    });
    // 写入可识别的站点数据：关闭页签后必须被清空，用于验收「关闭即销毁」。
    try {
      localStorage.setItem('jsll-browser-probe', 'secret-'.repeat(200));
      sessionStorage.setItem('jsll-browser-probe', 'secret-'.repeat(200));
    } catch (err) {
      console.error('storage write failed', err);
    }
    console.log('fixture-ready');
  </script>
</body></html>`,
  'utf8',
);
fs.writeFileSync(
  path.join(siteDir, 'second.html'),
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>验收页 B</title></head>
<body><h1>第二页</h1><a id="back" href="/index.html">回第一页</a></body></html>`,
  'utf8',
);

const http = await import('node:http');
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const file = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
  const abs = path.join(siteDir, file);
  if (!fs.existsSync(abs)) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(abs));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const sitePort = server.address().port;
const baseUrl = `http://127.0.0.1:${sitePort}`;

const env = { ...process.env };
for (const key of [
  'ELECTRON_RUN_AS_NODE',
  'JIUSHILILU_DATA_DIR',
  'JIUSHILILU_TEST_ENV_CREDENTIAL',
  'JIUSHILILU_TEST_MODE',
]) {
  delete env[key];
}

const child = spawn(
  executable,
  [
    ...(process.env.JSLL_ACCEPTANCE_APP ? [] : [rootDir]),
    '--test-mode',
    '--data-dir',
    dataDir,
    `--remote-debugging-port=${port}`,
  ],
  { cwd: rootDir, env, stdio: 'ignore' },
);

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
    } catch {
      return null;
    }
  }, '渲染窗口', 40000);

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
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
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP 超时：${method}`));
    }, 30000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails),
      );
    }
    return result.result?.value;
  };

  // 1. 桥存在（预加载暴露的独立命名空间）。渲染层首帧可能还没执行完模块，
  //    这里等桥真正挂上再断言，避免把「还没挂」误判成「没挂」。
  const bridgeShape = await waitFor(async () => {
    const shape = await evaluate(`(() => {
      const b = window.jiushililuBrowser;
      if (!b) return null;
      return {
        keys: Object.keys(b).sort(),
        hasCreate: typeof b.createPage === 'function',
        hasSubscribe: typeof b.subscribe === 'function',
      };
    })()`);
    return shape?.hasCreate ? shape : null;
  }, '浏览器桥挂载', 20000).catch(() => null);
  check('预加载暴露 window.jiushililuBrowser', Boolean(bridgeShape?.hasCreate));
  check(
    '浏览器桥方法齐全（页签/导航/截图/接管/授权）',
    Boolean(
      bridgeShape &&
        ['listPages', 'createPage', 'closePage', 'navigate', 'captureDraft', 'commitCapture', 'setTakeover', 'revokeGrants'].every(
          (key) => bridgeShape.keys.includes(key),
        ),
    ),
    bridgeShape ? `${bridgeShape.keys.length} 个方法` : '缺失',
  );

  // 2. 初始无页签
  const initial = await evaluate('window.jiushililuBrowser.listPages()');
  check('初始状态没有浏览器页签', Array.isArray(initial) && initial.length === 0);

  // 3. 创建页签并导航到本地站点
  const created = await evaluate(
    `window.jiushililuBrowser.createPage(${JSON.stringify(`${baseUrl}/index.html`)})`,
  );
  check('创建页签成功', Boolean(created?.pageId), created?.pageId ?? '');
  check('页签标题同步为页面标题', created?.title === '验收页 A', created?.title ?? '');
  check('页签地址为导航目标', String(created?.url ?? '').startsWith(baseUrl), created?.url ?? '');
  const pageId = created?.pageId;

  // 4. 设置视图坐标与显隐（渲染层平时由面板同步，这里模拟）
  await evaluate(
    `window.jiushililuBrowser.setBounds(${JSON.stringify(pageId)}, { x: 40, y: 40, width: 640, height: 480 })`,
  );
  await evaluate(`window.jiushililuBrowser.setVisible(${JSON.stringify(pageId)}, true)`);
  await sleep(400);
  check('视图坐标与显隐设置未报错', true);

  // 5. 导航到第二页，再后退回来
  await evaluate(
    `window.jiushililuBrowser.navigate(${JSON.stringify(pageId)}, ${JSON.stringify(`${baseUrl}/second.html`)})`,
  );
  const afterSecond = await evaluate(
    `window.jiushililuBrowser.listPages().then((p) => p[0])`,
  );
  check('第二次导航标题更新', afterSecond?.title === '验收页 B', afterSecond?.title ?? '');
  check('页签记录可后退', afterSecond?.canGoBack === true);
  const back = await evaluate(`window.jiushililuBrowser.goBack(${JSON.stringify(pageId)})`);
  check('后退回到第一页', back?.title === '验收页 A', back?.title ?? '');

  // 6. 危险协议被拒绝：不改变当前地址
  const blocked = await evaluate(`(async () => {
    try {
      await window.jiushililuBrowser.navigate(${JSON.stringify(pageId)}, 'file:///C:/Windows/win.ini');
      return { rejected: false };
    } catch (err) {
      return { rejected: true, message: String(err && (err.message || err)) };
    }
  })()`);
  check('file:// 导航被拒绝', blocked?.rejected === true, blocked?.message ?? '');
  const stillOnA = await evaluate(`window.jiushililuBrowser.listPages().then((p) => p[0])`);
  check('拒绝后地址未被改动', stillOnA?.title === '验收页 A', stillOnA?.title ?? '');

  // 7. 截图冻结帧（面板批注底图）→ 落盘
  const draft = await evaluate(`window.jiushililuBrowser.captureDraft(${JSON.stringify(pageId)})`);
  check(
    '冻结帧返回 PNG data URL 与尺寸',
    typeof draft?.dataUrl === 'string' &&
      draft.dataUrl.startsWith('data:image/png;base64,') &&
      draft.width > 0 &&
      draft.height > 0,
    draft ? `${draft.width}×${draft.height}` : '',
  );
  const committed = await evaluate(
    `window.jiushililuBrowser.commitCapture({
      pageId: ${JSON.stringify(pageId)},
      captureId: ${JSON.stringify(draft?.captureId ?? 'cap_x')},
      crop: null,
      annotations: [{ id: 'a1', type: 'rect', x: 0.1, y: 0.1, x2: 0.5, y2: 0.4 }, { id: 'a2', type: 'text', x: 0.2, y: 0.2, text: '看这里' }],
    })`,
  );
  check(
    '截图落盘到数据目录并回传路径/哈希/尺寸',
    typeof committed?.path === 'string' &&
      committed.path.includes('browser') &&
      fs.existsSync(committed.path) &&
      fs.statSync(committed.path).size > 0 &&
      /^[0-9a-f]{64}$/.test(String(committed.sha256)),
    committed ? `${path.basename(committed.path)} ${committed.width}×${committed.height}` : '',
  );
  check('截图带回页面标题与网址（发送前核对）', committed?.title === '验收页 A' && String(committed?.url ?? '').startsWith(baseUrl));
  check('截图保留批注（2 条）', Array.isArray(committed?.annotations) && committed.annotations.length === 2);

  // 8. 接管：接管后 Agent 动作被拒
  await evaluate(`window.jiushililuBrowser.setTakeover(${JSON.stringify(pageId)}, true)`);
  const takeoverState = await evaluate(
    `window.jiushililuBrowser.listPages().then((p) => p[0])`,
  );
  check('接管标记同步到页签状态', takeoverState?.takenOver === true);
  const takeoverSummary = await evaluate(
    `window.jiushililuBrowser.setTakeover(${JSON.stringify(pageId)}, false)`,
  );
  check(
    '交还返回接管摘要（标题/网址/时间）',
    Boolean(takeoverSummary?.endedAt && takeoverSummary?.title === '验收页 A'),
    takeoverSummary ? `${takeoverSummary.navigations.length} 次跳转` : 'null',
  );

  // 9. 撤销域名授权不报错；关闭页签后站点数据必须清空。
  await evaluate(`window.jiushililuBrowser.revokeGrants('sess_probe')`);
  await evaluate(`window.jiushililuBrowser.closePage(${JSON.stringify(pageId)})`);
  const afterClose = await evaluate('window.jiushililuBrowser.listPages()');
  check('关闭页签后列表为空', Array.isArray(afterClose) && afterClose.length === 0);

  // 分区数据核对：页面里写过可识别的 localStorage/sessionStorage 标记。
  // 判定口径是「标记是否还能在磁盘上找到」，而不是「目录是否不存在」——
  // Chromium 会重建 Cache/Network/DIPS 等内部库的空骨架，那不是站点数据，不虚报为残留。
  const partitionsDir = path.join(dataDir, 'electron-userdata', 'Partitions');
  const partitionPath = path.join(partitionsDir, `jsll-browser-${pageId}`);
  await sleep(800);
  const markerHits = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      try {
        const buf = fs.readFileSync(full);
        if (buf.includes('jsll-browser-probe') || buf.includes('secret-secret-secret')) {
          markerHits.push(path.relative(partitionPath, full));
        }
      } catch {
        // 被占用读不到时跳过（不影响结论：能读到的都已经不含标记）
      }
    }
  };
  walk(partitionPath);
  check(
    '关闭页签后站点数据已清空（写入的 localStorage/sessionStorage 标记不再留存）',
    markerHits.length === 0,
    markerHits.length === 0 ? '磁盘上未找到标记' : markerHits.join(', '),
  );

  // 10. 截图落在数据目录内（不落工作区）
  check(
    '截图落在宿主数据目录 browser/captures 下',
    fs.existsSync(path.join(dataDir, 'storage', 'browser', 'captures')),
  );

  await send('Page.captureScreenshot', { format: 'png' }).then((result) => {
    fs.writeFileSync(
      path.join(evidenceDir, 'browser-host.png'),
      Buffer.from(result.data, 'base64'),
    );
  });
} catch (err) {
  failed += 1;
  console.error('验收异常：', err instanceof Error ? err.stack || err.message : String(err));
} finally {
  try {
    ws?.close();
  } catch {
    // ignore
  }
  child.kill();
  server.close();
  await sleep(300);
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
