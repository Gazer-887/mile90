// 安装包安装后验收：静默安装 NSIS 安装包到无空格临时目录 → 校验安装后的应用与 CLI
// 在带测试标记的隔离数据目录下可运行、原生模块（node-pty / ripgrep）真正从安装路径加载、
// 安装后桌面发起真实流式轮次并持写入租约期间安装后 CLI 同会话写入被 LEASE_CONFLICT 拒绝、
// 桌面与 CLI 跨入口共享同一库 → 静默卸载。
// 前置：先构建 out/ 与安装包（npm run build:cli 与 node scripts/build/run-dist.mjs）；需要 DEEPSEEK_API_KEY，
// 缺失即失败（不做静默降级，避免核心验收空跑仍报通过）。凭证仅按需注入子进程环境，不回显、不落盘、不入日志。
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..', '..');
const releaseDir = path.join(rootDir, 'release');
const { version } = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const setupExe = path.join(releaseDir, `Jiushililu-Setup-${version}-x64.exe`);
const portableExe = path.join(releaseDir, `Jiushililu-Portable-${version}-x64.exe`);
const TEST_MARKER = '.jiushililu-test-dir';
const CDP_PORT = Number(process.env.JSLL_CDP_PORT ?? 9335);
const APP_EXE = '九十里路.exe';
const CLI_CMD = 'jsll.cmd';
const UNINSTALLER = 'Uninstall 九十里路.exe';
const VAULT_FILE = process.env.JSLL_VAULT_FILE ?? process.env.M90_TEST_ENV_FILE ?? '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[install] ${m}`);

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
  try { execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 }); } catch { /* ignore */ }
}

function runCmd(cmdPath, args, opts = {}) {
  return spawnSync('cmd.exe', ['/c', cmdPath, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: opts.timeout ?? 40000, env: opts.env ?? process.env,
  });
}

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
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        return list.find((t) => t.type === 'page' && !String(t.url).startsWith('devtools://')) ?? null;
      } catch { return null; }
    },
    { timeoutMs: 40000, label: '安装后应用 CDP 目标' },
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('CDP ws 连接失败')); });
  let seq = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const evaluate = async (expression) => {
    const reply = await new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); });
    if (reply.result?.exceptionDetails) throw new Error(JSON.stringify(reply.result.exceptionDetails));
    return reply.result?.result?.value;
  };
  return { evaluate, close: () => ws.close() };
}

// 工作目录须位于 os.tmpdir() 下（测试模式仅允许临时目录内的隔离数据目录），且路径无空格（NSIS /D 限制）
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-install-accept-'));
const installDir = path.join(workRoot, 'app');
const dataDir = path.join(workRoot, 'data');
const storageDir = path.join(dataDir, 'storage');
const unmarkedDir = path.join(workRoot, 'unmarked');
const key = readDeepSeekKey();

function prepareDirs() {
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(unmarkedDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_MARKER), 'install-accept\n', 'utf8');
  fs.writeFileSync(path.join(storageDir, TEST_MARKER), 'install-accept\n', 'utf8');
}

async function runChecks() {
  assert.ok(!/\s/.test(workRoot), `工作目录不得含空格（NSIS /D 限制），实际 ${workRoot}`);
  assert.ok(fs.existsSync(setupExe), `缺少 NSIS 安装包：${setupExe}`);
  assert.ok(fs.existsSync(portableExe), `缺少便携包：${portableExe}`);
  log(`安装包就绪：setup=${path.basename(setupExe)} portable=${path.basename(portableExe)}`);

  // 1. 静默安装（/D 必须最后且不加引号；路径无空格）
  const installRes = spawnSync(setupExe, ['/S', `/D=${installDir}`], { encoding: 'utf8', timeout: 180000, windowsHide: true });
  assert.equal(installRes.status, 0, `静默安装应成功，退出码 ${installRes.status}`);
  await waitFor(() => fs.existsSync(path.join(installDir, APP_EXE)), { timeoutMs: 60000, label: '安装后主程序出现' });
  log(`已静默安装到 ${installDir}`);

  // 2. 校验安装产物与原生模块文件（全部用相对片段，避免与 installDir 重复拼接）
  const unpackedRel = path.join('resources', 'app.asar.unpacked', 'node_modules');
  for (const rel of [
    APP_EXE, CLI_CMD, 'jiushililu.cmd',
    path.join('resources', 'app.asar'),
    path.join(unpackedRel, 'node-pty', 'prebuilds', 'win32-x64', 'winpty-agent.exe'),
    path.join(unpackedRel, '@vscode', 'ripgrep-win32-x64', 'bin', 'rg.exe'),
  ]) {
    assert.ok(fs.existsSync(path.join(installDir, rel)), `安装产物缺失：${rel}`);
  }
  log('安装产物与原生模块文件就位 ✓');

  // 2b. 原生模块真实可运行（非仅文件存在）：直接运行安装路径下的 rg.exe
  const rgExe = path.join(installDir, unpackedRel, '@vscode', 'ripgrep-win32-x64', 'bin', 'rg.exe');
  const rgVer = spawnSync(rgExe, ['--version'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(rgVer.status, 0, `安装路径下 rg.exe 应可运行：${rgVer.stderr}`);
  assert.ok(/ripgrep/i.test(rgVer.stdout), `rg.exe --version 输出异常：${rgVer.stdout}`);
  log('安装路径下 ripgrep 真实可运行 ✓');

  // 3. 安装后的 CLI：帮助、隔离初始化、未标记目录拒绝（拒绝须为明确原因，而非任何失败）
  const cliHelp = runCmd(path.join(installDir, CLI_CMD), ['--help']);
  assert.equal(cliHelp.status, 0, `安装后 CLI --help 应成功：status=${cliHelp.status} stderr=${cliHelp.stderr}`);
  assert.ok(cliHelp.stdout.includes('run'), '安装后 CLI 帮助应含 run');

  const cliSessions = runCmd(path.join(installDir, CLI_CMD), ['sessions', '--test-mode', `--data-dir=${dataDir}`]);
  assert.equal(cliSessions.status, 0, `安装后 CLI sessions 应成功：status=${cliSessions.status} stdout=${cliSessions.stdout} stderr=${cliSessions.stderr}`);
  assert.ok(fs.existsSync(path.join(storageDir, 'jiushililu.db')), '安装后 CLI 应在隔离目录创建数据库');

  const cliUnmarked = runCmd(path.join(installDir, CLI_CMD), ['sessions', '--test-mode', `--data-dir=${unmarkedDir}`]);
  assert.ok(typeof cliUnmarked.status === 'number' && cliUnmarked.status !== 0, `安装后 CLI 应拒绝未标记目录（拒绝须为真实非零退出），实际 status=${cliUnmarked.status}`);
  assert.ok(/测试标记/.test(String(cliUnmarked.stderr)), `拒绝原因应为缺测试标记文件，实际 stderr=${cliUnmarked.stderr}`);
  log('安装后 CLI 隔离初始化与未标记目录拒绝 ✓');

  // 4. 安装后的桌面：隔离冷启动、桥接可用、创建会话，且安装后的 CLI 能看到该会话
  const env = { ...process.env, JIUSHILILU_TEST_MODE: '1', JIUSHILILU_DATA_DIR: dataDir };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'DEEPSEEK_API_KEY', 'JIUSHILILU_TEST_ENV_CREDENTIAL']) delete env[k];
  env.JIUSHILILU_TEST_ENV_CREDENTIAL = '1';
  env.DEEPSEEK_API_KEY = key;
  const desktopChild = spawn(path.join(installDir, APP_EXE), ['--test-mode', '--data-dir', dataDir, `--remote-debugging-port=${CDP_PORT}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let desktopErr = '';
  desktopChild.stderr.on('data', (d) => { desktopErr += String(d); });
  let cdp = null;
  const installCli = path.join(installDir, CLI_CMD);
  try {
    try {
      cdp = await connectCdp();
    } catch (err) {
      console.error(`[install][诊断] 桌面输出：${desktopErr.trim().slice(-800)}`);
      throw err;
    }
    await waitFor(
      async () => (await cdp.evaluate('typeof window.jiushililu === "object" && !!window.jiushililu.send')),
      { timeoutMs: 30000, label: '安装后应用预加载桥' },
    );
    const wsDir = path.join(dataDir, 'default-workspace').replace(/\\/g, '\\\\');
    const session = await cdp.evaluate(`window.jiushililu.createSession({ title: 'install-accept', workspaceRoot: "${wsDir}", permissionMode: 'readOnly' })`);
    assert.ok(session.id, '安装后桌面应能创建会话');

    // 4a. 原生模块 node-pty 真实加载：从安装后应用创建 PTY 并取得回显
    const pty = await cdp.evaluate(`window.jiushililu.workbenchPtyCreate({ sessionId: "${session.id}", shell: 'powershell', cols: 80, rows: 24 })`);
    assert.ok(pty && pty.ptyId, '安装后应用应能创建 PTY（node-pty 在安装路径加载）');
    await cdp.evaluate(`(() => { window.__pty = ''; window.jiushililu.workbenchPtySubscribe("${pty.ptyId}", (e) => { if (e && e.type === 'data') window.__pty += (e.data || ''); }); return 'sub'; })()`);
    await cdp.evaluate(`window.jiushililu.workbenchPtyWrite("${pty.ptyId}", "echo jsll-pty-ok\\r")`);
    await waitFor(
      async () => { const v = await cdp.evaluate('window.__pty'); return v && v.includes('jsll-pty-ok') ? v : null; },
      { timeoutMs: 15000, label: '安装后 PTY 回显' },
    );
    await cdp.evaluate(`window.jiushililu.workbenchPtyClose("${pty.ptyId}")`);
    log('安装后应用 PTY 真实回显（node-pty 从安装路径加载）✓');

    // 4b. 安装后 CLI 跨入口可见桌面创建的会话（同一库）
    const cliSees = runCmd(installCli, ['sessions', '--test-mode', `--data-dir=${dataDir}`]);
    assert.equal(cliSees.status, 0, `安装后 CLI sessions 应成功：${cliSees.stderr}`);
    assert.ok(cliSees.stdout.includes(session.id), `安装后 CLI 应能看到桌面创建的会话 ${session.id}，实际：${cliSees.stdout}`);
    log('安装后桌面创建会话 + CLI 跨入口可见（同一库）✓');

    // 4c. 安装后应用完整真实流程：桌面真实流式轮次持租约期间，安装后 CLI 同会话写入被 LEASE_CONFLICT 拒绝
    await cdp.evaluate(
      `(() => {
         window.__leaseResult = { status: 'running' };
         window.jiushililu.send({ sessionId: "${session.id}", text: "请把数字 1 到 100 逐行输出，每行一个数字，不要使用任何工具。", providerId: 'deepseek' })
           .then((r) => { window.__leaseResult = { status: 'ok', totalTokens: r.usage?.total?.totalTokens ?? null }; })
           .catch((e) => { window.__leaseResult = { status: 'err', code: e?.code ?? null, message: e?.message ?? String(e) }; });
         return 'started';
       })()`,
    );
    const leaseHolder = await waitFor(
      async () => {
        const st = runCmd(installCli, ['status', session.id, '--test-mode', `--data-dir=${dataDir}`]);
        const m = /当前写入租约：由 (\S+) 持有/.exec(st.stdout || '');
        if (m) return m[1];
        const r = await cdp.evaluate('window.__leaseResult');
        if (r && r.status === 'err') throw new Error(`安装后桌面发送提前失败：${r.code} ${r.message}`);
        return null;
      },
      { timeoutMs: 20000, intervalMs: 300, label: '安装后桌面写入租约出现' },
    );
    assert.ok(leaseHolder.startsWith('proc_'), `桌面租约持有者应为主进程标识，实际 ${leaseHolder}`);
    log(`安装后桌面已持租约：holder=${leaseHolder}`);

    const conflict = runCmd(installCli, ['run', 'hi', '--session', session.id, '--provider', 'deepseek', '--test-mode', `--data-dir=${dataDir}`]);
    assert.equal(conflict.status, 1, `安装后 CLI 冲突应退出码 1，实际 ${conflict.status}\n${conflict.stdout}\n${conflict.stderr}`);
    assert.ok(String(conflict.stderr).includes('LEASE_CONFLICT'), `安装后 CLI 应报告 LEASE_CONFLICT，实际 ${conflict.stderr}`);
    log('安装后 CLI 同会话写入被 LEASE_CONFLICT 拒绝 ✓');

    const approvalDeadline = Date.now() + 90000;
    for (;;) {
      const pending = await cdp.evaluate(`window.jiushililu.getPendingApprovals("${session.id}").then((a) => a.map((x) => x.id))`);
      for (const approvalId of pending) {
        await cdp.evaluate(`window.jiushililu.respondApproval({ sessionId: "${session.id}", approvalId: "${approvalId}", decision: "approved" })`);
      }
      const r = await cdp.evaluate('window.__leaseResult');
      if (r && r.status !== 'running') break;
      if (Date.now() > approvalDeadline) throw new Error('等待安装后桌面真实轮次完成超时');
      await sleep(400);
    }
    const final = await cdp.evaluate('window.__leaseResult');
    assert.equal(final.status, 'ok', `安装后桌面真实轮次应成功，实际 ${JSON.stringify(final)}`);
    assert.ok(typeof final.totalTokens === 'number' && final.totalTokens > 0, `安装后轮次用量应为正数，实际 ${final.totalTokens}`);

    // 4d. 轮次结束后：有真实助手消息、租约已释放、CLI 可再次看到结果
    const detailRes = runCmd(installCli, ['result', session.id, '--test-mode', `--data-dir=${dataDir}`]);
    assert.equal(detailRes.status, 0, `安装后 CLI result 应成功：${detailRes.stderr}`);
    assert.ok(/\[最终输出\]/.test(detailRes.stdout), `安装后会话应有最终输出，实际 ${detailRes.stdout.slice(0, 200)}`);
    const statusAfter = runCmd(installCli, ['status', session.id, '--test-mode', `--data-dir=${dataDir}`]);
    assert.ok(/当前写入租约：空闲/.test(statusAfter.stdout), `轮次结束后租约应释放，实际 ${statusAfter.stdout}`);
    log(`安装后桌面真实流式轮次完成并释放租约 ✓ totalTokens=${final.totalTokens}`);
  } finally {
    if (cdp) cdp.close();
    killTree(desktopChild.pid);
    await sleep(1000);
  }
}

async function uninstall() {
  const uninstaller = path.join(installDir, UNINSTALLER);
  if (!fs.existsSync(uninstaller)) {
    log(`未找到卸载程序：${uninstaller}（保留现场）`);
    return false;
  }
  const res = spawnSync(uninstaller, ['/S'], { encoding: 'utf8', timeout: 120000, windowsHide: true });
  let removed = false;
  for (let i = 0; i < 60; i += 1) {
    if (!fs.existsSync(path.join(installDir, APP_EXE))) { removed = true; break; }
    await sleep(500);
  }
  log(`卸载结果：退出码=${res.status} 主程序移除=${removed}`);
  return removed;
}

prepareDirs();
let checkError = null;
try {
  await runChecks();
} catch (err) {
  checkError = err;
}

const removed = await uninstall();
fs.rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

if (checkError) throw checkError;
assert.equal(removed, true, '卸载后主程序应移除');
console.log('[install-acceptance] 安装包构建与安装后验收通过。');
