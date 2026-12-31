// 多窗布局真机冒烟：启动真实 Electron，验证布局 IPC、拖出建窗、占位卡回嵌、重启还原。
// 用法：npm run build 后 node scripts/acceptance/workbench-multiwindow-acceptance.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const executable = process.env.JSLL_ACCEPTANCE_APP ?? require('electron');
const evidenceDir = path.join(rootDir, 'evidence/multiwindow');
const port = Number(process.env.JSLL_MULTIWINDOW_CDP_PORT ?? 9341);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(120);
  }
  throw new Error(`等待超时：${label}`);
}

fs.mkdirSync(evidenceDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-multiwindow-'));
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'multiwindow\n');
}

const env = { ...process.env };
for (const key of [
  'ELECTRON_RUN_AS_NODE',
  'JIUSHILILU_DATA_DIR',
  'JIUSHILILU_TEST_ENV_CREDENTIAL',
  'JIUSHILILU_TEST_MODE',
]) {
  delete env[key];
}

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

function launch() {
  const args = [
    ...(process.env.JSLL_ACCEPTANCE_APP ? [] : [rootDir]),
    '--test-mode',
    '--data-dir',
    dataDir,
    `--remote-debugging-port=${port}`,
  ];
  return spawn(executable, args, { cwd: rootDir, env, stdio: 'ignore' });
}

async function connect() {
  // 只连主窗：拖出窗口同样是 page 类型，但它承载单个页签、不暴露布局写入入口。
  const target = await waitFor(async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.find(
        (item) =>
          item.type === 'page' &&
          !item.url.startsWith('devtools://') &&
          !item.url.includes('jsllWindow=detached'),
      );
    } catch {
      return null;
    }
  }, '主窗渲染进程', 40000);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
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
    }, 15000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text ?? '页面执行异常');
    }
    return res.result.value;
  };
  return { ws, evaluate, send };
}

/** 页内调桥接：返回结构化结果，异常转成 { error }。 */
const CALL = (fn, ...args) => `(async () => {
  try {
    const bridge = window.jiushililu;
    if (!bridge) return { error: 'BRIDGE_MISSING' };
    return { value: await bridge.${fn}(${args.map((a) => JSON.stringify(a)).join(', ')}) };
  } catch (err) {
    return { error: err?.code || err?.message || String(err) };
  }
})()`;

let child = launch();
let cdp = null;

try {
  cdp = await connect();
  const { evaluate } = cdp;

  const layoutFile = path.join(dataDir, 'storage', 'workbench-layout.json');

  const hostCheck = await evaluate(CALL('workbenchLayoutGet'));
  check('布局 IPC 可达（主进程唯一状态源）', Boolean(hostCheck?.value), JSON.stringify(hostCheck?.error ?? null));

  const info = await evaluate(CALL('workbenchLayoutGetWindowInfo'));
  check('本窗口身份为主窗', info?.value?.windowId === 'main' && info?.value?.role === 'main');

  // 建两个页签：终端（可拖出）与编辑器（脏时拒绝）
  const added = await evaluate(
    CALL('workbenchLayoutAddTab', { kind: 'terminal', pane: 'primary', title: '终端' }),
  );
  check('新建终端页签', added?.value?.main?.tabs?.length === 1, JSON.stringify(added?.error ?? null));

  const tabId = added?.value?.main?.tabs?.[0]?.id;

  const detached = await evaluate(
    CALL('workbenchLayoutDetachTab', { tabId, sessionId: 'session_missing', bounds: null }),
  );
  check(
    '拖出被拒绝（会话不存在时不留幽灵窗口）',
    Boolean(detached?.error) || detached?.value?.detached?.length === 0,
    JSON.stringify(detached?.error ?? detached?.value?.detached),
  );

  // 脏编辑器禁止拖出：先建编辑器页签并置脏
  const editor = await evaluate(
    CALL('workbenchLayoutAddTab', {
      kind: 'editor',
      pane: 'primary',
      title: 'a.ts',
      selectedFilePath: 'D:/tmp/a.ts',
    }),
  );
  const editorTabId = editor?.value?.main?.tabs?.find((t) => t.kind === 'editor')?.id;
  await evaluate(CALL('workbenchLayoutSetTabDirty', editorTabId, true));
  const dirtyDetach = await evaluate(
    CALL('workbenchLayoutDetachTab', { tabId: editorTabId, sessionId: 's1', bounds: null }),
  );
  check('脏编辑器禁止拖出并给出原因', dirtyDetach?.error === 'VALIDATION_ERROR', JSON.stringify(dirtyDetach?.error));

  // 关闭分栏与页签清理
  await evaluate(CALL('workbenchLayoutCloseTab', editorTabId));
  const closed = await evaluate(CALL('workbenchLayoutGet'));
  check('关闭页签后布局收敛', closed?.value?.main?.tabs?.length === 1, JSON.stringify(closed?.error ?? null));

  // 布局落盘
  await sleep(600);
  check('布局已落盘到应用数据目录', fs.existsSync(layoutFile), layoutFile);
  if (fs.existsSync(layoutFile)) {
    const parsed = JSON.parse(fs.readFileSync(layoutFile, 'utf8'));
    check('落盘结构含版本与页签', parsed.version === 1 && Array.isArray(parsed.layout?.main?.tabs));
    check('布局不含 PTY 进程归属（重启不复活 shell）', parsed.layout.main.tabs.every((t) => t.ptyId === null));
  }

  // 重启还原：先把一个页签拖出到真实窗口，再重启看是否自动回来
  const session = await evaluate(`(async () => {
    try {
      const bridge = window.jiushililu;
      const info = await bridge.getAppInfo();
      const projects = await bridge.listProjects();
      const project = projects[0];
      const created = await bridge.createSession({
        projectId: project?.id ?? null,
        title: '多窗冒烟',
        workspaceRoot: project?.rootPath ?? info.defaultWorkspaceDir,
      });
      return { value: created.id };
    } catch (err) {
      return { error: err?.code || err?.message || String(err) };
    }
  })()`);
  const sessionId = session?.value;

  if (sessionId) {
    const live = await evaluate(
      CALL('workbenchLayoutDetachTab', { tabId, sessionId, bounds: { x: 80, y: 80, width: 880, height: 620 } }),
    );
    check(
      '真实拖出成功（产生独立窗口记录）',
      live?.value?.detached?.length === 1,
      JSON.stringify(live?.error ?? null),
    );

    // 等拖出窗口的渲染进程就绪并出现在 CDP 目标列表
    const detachedTarget = await waitFor(async () => {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return list.find((item) => item.type === 'page' && item.url.includes('jsllWindow=detached'));
      } catch {
        return null;
      }
    }, '拖出窗口', 20000);
    check('拖出窗口是独立渲染进程', Boolean(detachedTarget), detachedTarget?.url ?? '未出现');

    await sleep(400);
    // 落盘是去抖写：拖出窗口首帧会连续触发 resize，写入被顺延。这里按事实轮询，
    // 不用固定等待（固定等待会把「正常的去抖」误判成「没有持久化」）。
    const before = await waitFor(() => {
      try {
        const parsed = JSON.parse(fs.readFileSync(layoutFile, 'utf8'));
        return parsed.layout?.detached?.length === 1 ? parsed : null;
      } catch {
        return null;
      }
    }, '拖出状态落盘', 8000).catch(() => null);
    check(
      '拖出状态已持久化',
      Boolean(before) && before.layout.detached[0].tabId === tabId,
      JSON.stringify(before?.layout?.detached ?? '未落盘'),
    );

    // 重启应用验证还原。这里必须走「真实关窗」而不是强杀：
    // 主窗关闭时拖出窗口会被一起关掉，若实现顺序不对（先关窗再存布局），
    // 每个拖出窗口的 closed 都会回嵌，持久布局就被改写成「没有拖出窗口」。
    // CDP Browser.close 触发 Electron 正常退出流程（before-quit / will-quit 都会走）。
    await cdp.send('Browser.close', {}).catch(() => {});
    const exited = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 15000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!exited) {
      child.kill();
      await sleep(800);
    }
    await sleep(600);

    const persisted = (() => {
      try {
        return JSON.parse(fs.readFileSync(layoutFile, 'utf8'));
      } catch {
        return null;
      }
    })();
    check(
      '正常退出后拖出记录仍保留在布局里（退出不回嵌）',
      persisted?.layout?.detached?.length === 1,
      JSON.stringify(persisted?.layout?.detached ?? '未读到'),
    );

    child = launch();
    cdp = await connect();
    const restored = await cdp.evaluate(CALL('workbenchLayoutGet'));
    check(
      '重启后按持久布局还原拖出窗口',
      restored?.value?.detached?.length === 1,
      JSON.stringify(restored?.error ?? restored?.value?.detached),
    );

    const restoredTarget = await waitFor(async () => {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return list.find((item) => item.type === 'page' && item.url.includes('jsllWindow=detached'));
      } catch {
        return null;
      }
    }, '还原后的拖出窗口', 20000);
    check('还原出的拖出窗口真实存在', Boolean(restoredTarget));

    // 回嵌：关闭拖出窗口后页签回到主窗
    const windowId = restored?.value?.detached?.[0]?.windowId;
    const reattached = await cdp.evaluate(CALL('workbenchLayoutReattach', windowId));
    check(
      '回嵌后页签回主窗且无残留窗口记录',
      reattached?.value?.detached?.length === 0 &&
        reattached?.value?.main?.tabs?.some((t) => t.id === tabId && t.detachedWindowId === null),
      JSON.stringify(reattached?.error ?? null),
    );

    await sleep(500);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    check(
      '回嵌后拖出窗口已销毁（无幽灵窗口）',
      !targets.some((item) => item.url.includes('jsllWindow=detached')),
    );
  } else {
    check('创建冒烟会话', false, JSON.stringify(session?.error));
  }
} catch (err) {
  failed += 1;
  console.error('✗ 验收异常：', err instanceof Error ? err.message : String(err));
} finally {
  try {
    cdp?.ws.close();
  } catch {
    // ignore
  }
  child.kill();
  await sleep(300);
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? '多窗验收：全部通过' : `多窗验收：${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
