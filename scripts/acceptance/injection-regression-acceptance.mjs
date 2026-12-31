// 设置页第二批 C 批真实轮次回归（真实 DeepSeek 官方按量 API，授权内）。
// 轮次 1：官方 deepseek 协议默认模型 —— 注入不参与官方链路，验证无回归。
// 轮次 2：通用 openai-compatible 协议 + --effort high —— 参考数据真实映射注入
//         （thinking/reasoning_effort）发往真实端点并被接受。
// CLI 无自动批准开关（fail-closed 安全设计）：经 node-pty 提供真实 TTY，
// 仅对 readOnly 无工具轮次的外发审批提示应答 y；内容全合成。
// 凭证仅按需注入子进程环境，不回显、不落盘、不入日志。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..', '..');
const cliBin = path.join(rootDir, 'out', 'cli', 'bin.js');
const storageModuleUrl = pathToFileURL(
  path.join(rootDir, 'out', 'core', 'sqlite-storage.js'),
).href;
const TEST_MARKER = '.jiushililu-test-dir';
const VAULT_FILE = process.env.JSLL_VAULT_FILE ?? process.env.M90_TEST_ENV_FILE ?? '';
const require = createRequire(import.meta.url);
const pty = require('node-pty');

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

const APPROVAL_PROMPT = '是否批准此次操作';
// 仅对模型外发类审批应答 y（readOnly 无工具轮次唯一会出现的审批类型）；
// 其他类型审批一律不应答，由 CLI fail-closed 拒绝。
const NETWORK_APPROVAL_MARKERS = ['发送外部模型数据', '模型列表'];

function runCliPty(args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = pty.spawn(process.execPath, [cliBin, ...args], {
      name: 'xterm-color',
      cols: 120,
      rows: 30,
      cwd,
      env,
    });
    let out = '';
    let approvals = 0;
    let rejected = 0;
    let cursor = 0;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('CLI 轮次超时（120s）'));
    }, 120000);
    child.onData((data) => {
      out += data;
      // 按审批区间分段：只看「上一提示结束 → 当前提示开始」之间的详情，
      // 避免前序网络审批的标记污染后续非网络审批的分类。
      let idx = out.indexOf(APPROVAL_PROMPT, cursor);
      while (idx !== -1) {
        const segment = out.slice(cursor, idx);
        const isNetworkApproval = NETWORK_APPROVAL_MARKERS.some((m) => segment.includes(m));
        if (isNetworkApproval) {
          approvals += 1;
          child.write('y\r');
        } else {
          rejected += 1;
          child.write('n\r');
        }
        cursor = idx + APPROVAL_PROMPT.length;
        idx = out.indexOf(APPROVAL_PROMPT, cursor);
      }
    });
    child.onExit(({ exitCode }) => {
      clearTimeout(timer);
      resolve({ status: exitCode, output: out, approvals, rejected });
    });
  });
}

async function main() {
  assert.ok(fs.existsSync(cliBin), `缺少 CLI 产物：${cliBin}（先 npm run build:cli）`);
  const key = readDeepSeekKey();

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-injection-regress-'));
  const dataDir = path.join(tmpRoot, 'data');
  const storageDir = path.join(dataDir, 'storage');
  const workspaceDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_MARKER), 'injection-regression\n', 'utf8');
  fs.writeFileSync(path.join(storageDir, TEST_MARKER), 'injection-regression\n', 'utf8');

  const cleanEnv = { ...process.env };
  for (const k of [
    'ELECTRON_RUN_AS_NODE', 'ELECTRON_PATH', 'JIUSHILILU_DATA_DIR', 'JIUSHILILU_TEST_MODE',
    'JIUSHILILU_TEST_ENV_CREDENTIAL', 'DEEPSEEK_API_KEY',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'http_proxy', 'https_proxy',
  ]) {
    delete cleanEnv[k];
  }
  cleanEnv.JIUSHILILU_TEST_ENV_CREDENTIAL = '1';
  cleanEnv.DEEPSEEK_API_KEY = key;
  // CLI EnvCredentialPort 按供应商 ID 映射环境变量（deepseek-generic → 下式）。
  cleanEnv.JIUSHILILU_DEEPSEEK_GENERIC_API_KEY = key;

  const baseArgs = ['--test-mode', `--data-dir=${dataDir}`];

  try {
    // 预置通用供应商（真实 DeepSeek OpenAI 兼容端点 + 参考数据收录模型）。
    // CLI --data-dir 解析出的存储目录为 dataDir/storage，预置须落在同一库。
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

    // 轮次 1：官方协议回归（注入不参与 deepseek 官方链路）。
    const official = await runCliPty(
      ['run', '只回复两个字：收到', '--mode', 'readOnly', ...baseArgs],
      cleanEnv,
      workspaceDir,
    );
    assert.equal(
      official.status,
      0,
      `官方协议真实轮次失败（exit=${official.status}）：${official.output.slice(-800)}`,
    );
    assert.ok(official.output.includes('收到'), `官方轮次响应异常：${official.output.slice(-400)}`);
    assert.ok(official.approvals >= 1, '官方轮次应经过真实外发审批');
    assert.equal(official.rejected, 0, 'readOnly 合成轮次不应出现非外发审批');
    console.log('[injection-regression] 轮次 1 官方 deepseek 协议真实轮次通过（无回归）。');

    // 轮次 2：通用协议 + 显式档位 → 真实映射注入发往真实端点。
    const generic = await runCliPty(
      [
        'run', '只回复两个字：明白', '--mode', 'readOnly',
        '--provider', 'deepseek-generic', '--model', 'deepseek-flash', '--effort', 'high',
        ...baseArgs,
      ],
      cleanEnv,
      workspaceDir,
    );
    assert.equal(
      generic.status,
      0,
      `通用协议注入轮次失败（exit=${generic.status}）：${generic.output.slice(-800)}`,
    );
    assert.ok(generic.output.includes('明白'), `通用轮次响应异常：${generic.output.slice(-400)}`);
    assert.ok(generic.approvals >= 1, '通用轮次应经过真实外发审批');
    assert.equal(generic.rejected, 0, 'readOnly 合成轮次不应出现非外发审批');
    console.log('[injection-regression] 轮次 2 通用协议 + effort=high 真实映射注入轮次通过。');
    console.log('[injection-regression] C 批真实 DeepSeek 回归全部通过。');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  }
}

await main();
// node-pty 的 conpty 句柄可能阻止事件循环自然退出；验收完成后显式退出。
process.exit(0);