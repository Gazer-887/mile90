// 桌面 ↔ CLI 同会话写入租约互斥端到端实测（真实 DeepSeek 官方按量 API）。
// 链路：CDP 驱动真实桌面渲染层 → 预加载桥 window.jiushililu → IPC → 主进程 HostAppRuntime。
// 断言：桌面发起真实流式轮次持有写入租约期间，CLI 对同一会话的写入请求被 LEASE_CONFLICT 拒绝；
//       轮次完成后租约释放，会话与用量为真实数据。
// 只用合成内容；凭证仅按需注入子进程环境，不回显、不落盘、不入日志。
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const currentFile = fileURLToPath(import.meta.url);
const currentDir = path.dirname(currentFile);
const rootDir = path.resolve(currentDir, '..', '..');
const exePath = path.join(rootDir, 'release', 'win-unpacked', '九十里路.exe');
const cliBin = path.join(rootDir, 'out', 'cli', 'bin.js');
const storageModuleUrl = pathToFileURL(
  path.join(rootDir, 'out', 'core', 'sqlite-storage.js'),
).href;
const TEST_MARKER = '.jiushililu-test-dir';
const CDP_PORT = Number(process.env.JSLL_CDP_PORT ?? 9333);

const VAULT_FILE = process.env.JSLL_VAULT_FILE ?? process.env.M90_TEST_ENV_FILE ?? '';

// 仅定向读取单个键，值不进日志、不落盘、不回显（JSLL_VAULT_FILE 可覆盖凭证库路径）。
function readDeepSeekKey() {
  let text;
  try {
    text = fs.readFileSync(VAULT_FILE, 'utf8');
  } catch {
    throw new Error('未能读取凭证库文件（可用 JSLL_VAULT_FILE 覆盖路径）');
  }
  const line = text.split(/\r?\n/).find((l) => /^\s*DEEPSEEK_API_KEY\s*=/.test(l));
  if (!line) throw new Error('凭证库中未找到 DEEPSEEK_API_KEY 键');
  let value = line.slice(line.indexOf('=') + 1).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  if (!value || /[\r\n\0]/.test(value)) throw new Error('凭证格式无效');
  return value;
}

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
  } catch {
    // ignore
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(findValue, { timeoutMs, intervalMs = 250, label = '条件' }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await findValue();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await sleep(intervalMs);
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
  return { evaluate, close: () => ws.close() };
}

async function main() {
  assert.ok(fs.existsSync(exePath), `缺少解包应用：${exePath}`);
  assert.ok(fs.existsSync(cliBin), `缺少 CLI 产物：${cliBin}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-desktop-lease-e2e-'));
  const dataDir = path.join(tmpRoot, 'data');
  const storageDir = path.join(dataDir, 'storage');
  const workspaceDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  // 桌面校验基础数据目录含标记；诊断用 storage 又要 storage/ 内含标记，两处都建。
  fs.writeFileSync(path.join(dataDir, TEST_MARKER), 'desktop-lease-e2e\n', 'utf8');
  fs.writeFileSync(path.join(storageDir, TEST_MARKER), 'desktop-lease-e2e\n', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'note.txt'), 'alpha\nbeta\n', 'utf8');

  const key = readDeepSeekKey();
  const cleanEnv = { ...process.env };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_PATH', 'JIUSHILILU_DATA_DIR', 'JIUSHILILU_TEST_MODE',
    'JIUSHILILU_TEST_ENV_CREDENTIAL', 'DEEPSEEK_API_KEY',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'http_proxy', 'https_proxy']) {
    delete cleanEnv[k];
  }
  cleanEnv.JIUSHILILU_TEST_ENV_CREDENTIAL = '1';
  cleanEnv.DEEPSEEK_API_KEY = key;

  const { SqliteStorage } = await import(storageModuleUrl);
  const store = new SqliteStorage({ dataDir: storageDir, requireTestMarker: true });

  let child = null;
  let cdp = null;
  try {
    child = spawn(
      exePath,
      ['--test-mode', '--data-dir', dataDir, `--remote-debugging-port=${CDP_PORT}`],
      { env: { ...cleanEnv, JIUSHILILU_TEST_MODE: '1', JIUSHILILU_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let desktopErr = '';
    child.stderr.on('data', (d) => { desktopErr += String(d); });
    child.stdout.on('data', (d) => { desktopErr += String(d); });

    try {
      cdp = await connectCdp();
    } catch (err) {
      console.error(`[e2e][诊断] 桌面输出：${desktopErr.trim().slice(-800)}`);
      throw err;
    }
    await waitFor(
      async () => (await cdp.evaluate('typeof window.jiushililu === "object" && !!window.jiushililu.send')),
      { timeoutMs: 30000, label: '预加载桥 window.jiushililu' },
    );

    // 渲染层归一化 createNormalizedBridge 依赖 Reflect.ownKeys 能枚举真实 contextBridge 对象的方法；
    // 该假设必须在真实对象上验证（合成单测无法替代）。
    const bridgeShape = await cdp.evaluate(
      `(() => {
         const raw = window.jiushililu;
         const fnKeys = Reflect.ownKeys(raw).filter((k) => typeof raw[k] === 'function');
         return {
           fnCount: fnKeys.length,
           hasSend: fnKeys.includes('send'),
           hasGetSettings: fnKeys.includes('getSettings'),
           hasSubscribe: fnKeys.includes('subscribe'),
         };
       })()`,
    );
    assert.ok(
      bridgeShape.fnCount >= 20 && bridgeShape.hasSend && bridgeShape.hasGetSettings && bridgeShape.hasSubscribe,
      `真实 contextBridge 对象应可枚举其方法（渲染层归一化依赖此），实际 ${JSON.stringify(bridgeShape)}`,
    );

    const ws = workspaceDir.replace(/\\/g, '\\\\');
    const session = await cdp.evaluate(
      `window.jiushililu.createSession({ title: 'lease-e2e', workspaceRoot: "${ws}", permissionMode: 'readOnly' })`,
    );
    const sessionId = session.id;
    assert.ok(sessionId, '桌面未能创建会话');

    // UI 已渲染：若归一化后的桥不完整（如枚举失败），应用会显示「未连接/未检测到宿主桥」。
    const bridgeMissingInUi = await cdp.evaluate(
      `document.body.innerText.includes('未检测到桌面宿主桥接') || document.body.innerText.includes('未连接桌面宿主')`,
    );
    assert.equal(bridgeMissingInUi, false, '渲染层 UI 不应报告宿主桥缺失（归一化后桥应完整可用）');

    // 启动真实流式轮次（不 await），租约在 sendInternal 起始即同步获取
    await cdp.evaluate(
      `(() => {
         window.__leaseResult = { status: 'running' };
         window.jiushililu.send({ sessionId: "${sessionId}", text: "请把数字 1 到 200 逐行输出，每行一个数字，不要使用任何工具。", providerId: 'deepseek' })
           .then((r) => { window.__leaseResult = { status: 'ok', totalTokens: r.usage?.total?.totalTokens ?? null }; })
           .catch((e) => { window.__leaseResult = { status: 'err', code: e?.code ?? null, message: e?.message ?? String(e) }; });
         return 'started';
       })()`,
    );

    // 并发：桌面持租约检测 + 自动应答联网审批
    let leaseHeld;
    try {
      leaseHeld = await waitFor(
        async () => {
          const lease = store.getSessionLease(sessionId);
          if (lease && lease.expiresAt > new Date().toISOString()) return lease;
          const r = await cdp.evaluate('window.__leaseResult');
          if (r && r.status === 'err') throw new Error(`桌面发送提前失败：${r.code} ${r.message}`);
          return null;
        },
        { timeoutMs: 20000, intervalMs: 150, label: '桌面写入租约出现' },
      );
    } catch (err) {
      const r = await cdp.evaluate('window.__leaseResult').catch(() => null);
      const sessions = store.listSessions().map((s) => `${s.id}/${s.status}`);
      console.error(`[e2e][诊断] __leaseResult=${JSON.stringify(r)} 库内会话=${JSON.stringify(sessions)} 目标会话=${sessionId}`);
      console.error(`[e2e][诊断] 库路径=${store.getStorageMeta().dbPath}`);
      throw err;
    }
    assert.ok(
      typeof leaseHeld.holderProcessId === 'string' && leaseHeld.holderProcessId.startsWith('proc_'),
      `桌面租约持有者应为主进程标识（proc_ 前缀），实际 ${leaseHeld.holderProcessId}`,
    );
    console.log(`[e2e] 桌面已持租约：holder=${leaseHeld.holderProcessId}`);

    // 关键断言：桌面持租约期间，CLI 对同一会话写入必须被拒
    const cliConflict = spawnSync(
      process.execPath,
      [cliBin, 'run', 'hi', '--session', sessionId, '--provider', 'deepseek', '--test-mode', '--data-dir', dataDir],
      { cwd: rootDir, env: cleanEnv, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(cliConflict.status, 1, `CLI 冲突应退出码 1，实际 ${cliConflict.status}\nstdout=${cliConflict.stdout}\nstderr=${cliConflict.stderr}`);
    assert.ok(
      cliConflict.stderr.includes('LEASE_CONFLICT'),
      `CLI 应报告 LEASE_CONFLICT，实际 stderr=${cliConflict.stderr}`,
    );
    console.log('[e2e] CLI 同会话写入被 LEASE_CONFLICT 拒绝 ✓');

    // 桌面侧核验：CLI 未能篡夺租约
    const leaseAfter = store.getSessionLease(sessionId);
    assert.equal(leaseAfter.holderProcessId, leaseHeld.holderProcessId, 'CLI 冲突请求篡改了桌面租约');

    // 放行联网审批，让真实流式完成（带截止时间，避免卡死）
    const approvalDeadline = Date.now() + 90000;
    for (;;) {
      const pending = await cdp.evaluate(
        `window.jiushililu.getPendingApprovals("${sessionId}").then((a) => a.map((x) => x.id))`,
      );
      for (const approvalId of pending) {
        await cdp.evaluate(
          `window.jiushililu.respondApproval({ sessionId: "${sessionId}", approvalId: "${approvalId}", decision: "approved" })`,
        );
      }
      const r = await cdp.evaluate('window.__leaseResult');
      if (r && r.status !== 'running') break;
      if (Date.now() > approvalDeadline) throw new Error('等待桌面真实轮次完成超时');
      await sleep(400);
    }

    const final = await cdp.evaluate('window.__leaseResult');
    assert.equal(final.status, 'ok', `桌面真实轮次应成功完成，实际 ${JSON.stringify(final)}`);
    assert.ok(
      typeof final.totalTokens === 'number' && final.totalTokens > 0,
      `真实轮次用量应为正数，实际 ${final.totalTokens}`,
    );

    const releasedLease = store.getSessionLease(sessionId);
    assert.ok(!releasedLease || releasedLease.expiresAt <= new Date().toISOString(), '轮次结束后租约应释放');

    const detail = store.getSessionDetail
      ? store.getSessionDetail(sessionId)
      : null;
    const messages = store.listMessages(sessionId);
    const assistant = messages.filter((m) => m.role === 'assistant');
    assert.ok(assistant.length >= 1, '会话应含真实助手消息');
    console.log(`[e2e] 桌面真实轮次完成：assistant 消息 ${assistant.length} 条，totalTokens=${final.totalTokens}`);
    if (detail) console.log(`[e2e] 用量记录 ${detail.usage?.total?.totalTokens ?? '—'}`);

    // 反向验证：另一真实 OS 进程（本驱动，独立于桌面）持租约期间，桌面写同一会话必须被 LEASE_CONFLICT 拒绝。
    // CLI 非 TTY 下因 fail-closed 联网审批无法持续持有租约，故反向由驱动进程作外部持有者，验证桌面侧的受拒行为。
    const session2 = await cdp.evaluate(
      `window.jiushililu.createSession({ title: 'lease-e2e-reverse', workspaceRoot: "${ws}", permissionMode: 'ask' })`,
    );
    const holdToken = `token_driver_${process.pid}`;
    const holder = `proc_driver_${process.pid}`;
    const acquired = store.acquireSessionLease({
      sessionId: session2.id,
      holderProcessId: holder,
      leaseToken: holdToken,
      ttlMs: 8000,
    });
    assert.equal(acquired.acquired, true, '反向测试前驱动应成功持有租约');
    try {
      const desktopRejected = await cdp.evaluate(
        `window.jiushililu.send({ sessionId: "${session2.id}", text: "hi", providerId: "deepseek" })
           .then(() => ({ ok: true }))
           .catch((e) => ({ ok: false, code: e && e.code, name: e && e.name, message: e && e.message, keys: e && Object.keys(e) }))`,
      );
      assert.equal(desktopRejected.ok, false, '外部持租约时桌面写入必须被拒绝');
      assert.equal(
        desktopRejected.code,
        'LEASE_CONFLICT',
        `渲染层应收到带 code 的租约冲突错误（contextBridge 边界不得丢失 code），实际 ${JSON.stringify(desktopRejected)}`,
      );
      assert.ok(
        String(desktopRejected.message).includes(holder),
        `错误信息应指向本次外部持有者 ${holder}，实际 ${desktopRejected.message}`,
      );
      console.log(`[e2e] 桌面同会话写入被拒 ✓（反向：外部进程持租约；渲染层 code=${desktopRejected.code}）`);
    } finally {
      store.releaseSessionLease({ sessionId: session2.id, leaseToken: holdToken });
    }

    // 只针对渲染层错误特征，避免误伤 Electron/Chromium 运行期可能出现的良性 TypeError 文本
    assert.ok(
      !/\[renderer\][^\n]*(Uncaught|TypeError|Error:)|Uncaught \(in promise\)/.test(desktopErr),
      `桌面渲染层不应出现未捕获错误，实际 ${desktopErr.slice(-600)}`,
    );
    console.log('[desktop-cli-lease-acceptance] 桌面 ↔ CLI 同会话写入租约互斥端到端实测通过（正向 CLI 受拒 + 反向桌面受拒）。');
  } finally {
    if (cdp) cdp.close();
    if (child) killTree(child.pid);
    store.close();
    await sleep(400);
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  }
}

await main();
