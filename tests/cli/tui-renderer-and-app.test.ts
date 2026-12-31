import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { expect, test, vi } from 'vitest';
import { runCli } from '../../src/cli/index.js';
import { ComposerDraft, TERMINAL_RESTORE_SEQ } from '../../src/cli/tui/input-engine.js';
import { TuiRenderer } from '../../src/cli/tui/renderer.js';
import { displayWidth } from '../../src/cli/tui/terminal-width.js';
import { VoiceBridge } from '../../src/cli/tui/voice-bridge.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { createChunkedSseResponse, InMemoryCredentialPort } from '../provider/sse-fixtures.js';

test('notice 外部文本剥离 ANSI 控制序列，仅内部 styled 通知保留着色', () => {
  const status = {
    session: '会话', workspace: 'project', model: 'model-x', effort: 'high', permission: 'ask' as const,
    context: 0.35, contextMax: 1_000_000, tokens: 1, cost: null, cache: null, state: 'idle' as const,
  };
  const frames: string[] = [];
  const renderer = new TuiRenderer((text) => frames.push(text), () => ({ columns: 100, rows: 12 }));
  renderer.append('notice', 'retry \x1b[31mRED\x1b[0m \x1b[2Jdone');
  renderer.render({ draft: new ComposerDraft(), status });
  const output = frames.join('');
  expect(output).not.toContain('\x1b[31m');
  expect(output).not.toContain('\x1b[2J');
  expect(stripVTControlCharacters(output)).toContain('retry RED done');

  const styledFrames: string[] = [];
  const styled = new TuiRenderer((text) => styledFrames.push(text), () => ({ columns: 100, rows: 12 }));
  styled.append('notice', '\x1b[38;2;110;181;149mOK\x1b[0m', { styled: true });
  styled.render({ draft: new ComposerDraft(), status });
  expect(styledFrames.join('')).toContain('\x1b[38;2;110;181;149mOK');
});

test('底栏十项、同步重绘、独立历史备屏和窄窗宽度', () => {
  let columns = 220;
  const frames: string[] = [];
  const renderer = new TuiRenderer((text) => frames.push(text), () => ({ columns, rows: 8 }));
  const draft = new ComposerDraft();
  const status = {
    session: '重构会话 #12345678', workspace: 'project (main*)', model: 'model-x', effort: 'high',
    permission: 'ask' as const, context: 0.21, contextMax: 1_000_000, tokens: 800, cost: 0.05,
    cache: 0.75, outputRate: 82, state: 'idle' as const,
  };
  renderer.render({ draft, status });
  expect(frames[0]?.startsWith('\x1b[?2026h')).toBe(true);
  expect(frames[0]?.endsWith('\x1b[?2026l')).toBe(true);
  for (const item of ['model-x', '高', '○ 询问', '1M ○ 21%', '≡ 75%', '⚡82 t/s',
    '\x1b[38;2;168;159;166m○ 询问']) {
    expect(frames.join('')).toContain(item);
  }
  // 真彩输入盒：圆角边框、深色底与淡灰占位提示。
  expect(frames.join('')).toContain('╭');
  expect(frames.join('')).toContain('\x1b[48;2;27;25;31m');
  expect(frames.join('')).toContain('输入任务，/ 命令，@ 文件或子智能体');
  const history = Array.from({ length: 18 }, (_, i) => '历史段落 ' + i).join('\n');
  renderer.append('assistant', history + '\n~~~diff\n+新增行\n-移除行\n~~~');
  const committed = frames.join('');
  expect(committed).toContain('\x1b[38;2;110;181;149m+新增行');
  expect(committed).toContain('\x1b[38;2;217;112;120m-移除行');
  renderer.openHistory();
  expect(frames.join('')).toContain('\x1b[?1049h\x1b[?1000h\x1b[?1006h');
  const bottom = frames.at(-1);
  renderer.scroll(-10);
  expect(frames.at(-1)).not.toBe(bottom);
  expect(frames.at(-1)).toContain('历史段落 7');
  renderer.closeViewer();
  expect(frames.join('')).toContain('\x1b[?1000l\x1b[?1006l\x1b[?1049l');
  columns = 28;
  const before = frames.length;
  renderer.render({ draft, status });
  expect(frames.slice(before).join('')).not.toContain('历史段落');
  const lines = stripVTControlCharacters(frames.at(-1)!).split('\n');
  expect(lines.some((line) => line.includes('询问'))).toBe(true);
  expect(lines.join('')).not.toContain('82 t/s');
  expect(lines.join('')).not.toContain('≡');
  for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(27);
});

function isolatedTerminal(fetchImpl?: typeof globalThis.fetch, explicit = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-tui-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'work');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n');
  const runtime = createTestHostRuntime({ kind: 'desktop', explicitDataDir: dataDir });
  try {
    runtime.storage.saveProviderConfig({
      id: 'local', name: '离线测试', protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:19999/v1', defaultModelId: 'normal', models: ['normal', 'second'],
    });
  } finally {
    runtime.dispose();
  }
  const stdin = Object.assign(new PassThrough(), { setRawMode: vi.fn(), isRaw: false });
  const stdout = Object.assign(new PassThrough(), { columns: 180, rows: 24 });
  const signals = new EventEmitter();
  let output = '';
  let errors = '';
  stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const credentialPort = new InMemoryCredentialPort();
  void credentialPort.setKey('local', 'fake-key');
  const done = runCli([...(explicit ? ['tui'] : []), '--data-dir', dataDir, '--cwd', workspace,
    '--provider', 'local', '--model', 'normal', ...(fetchImpl ? ['--mode', 'ask'] : [])], {
    io: { isTTY: true, stderr: (text) => { errors += text; } },
    tui: { stdin, stdout, signals },
    testMode: true,
    env: { ...process.env, LC_ALL: 'zh_CN.UTF-8' },
    credentialPort,
    fetchImpl,
  });
  return {
    workspace, stdin, stdout, signals, done,
    read: () => output, errors: () => errors,
    key: (text: string) => stdin.write(text),
    wait: (text: string, since = 0) => vi.waitFor(() => expect(output.slice(since), errors).toContain(text), {
      interval: 20, timeout: 8_000,
    }),
    async cleanup() {
      stdin.end();
      await done;
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    },
  };
}

test('裸 TTY 常驻，斜杠命令、文件补全、备屏返回和退出', async () => {
  const terminal = isolatedTerminal(undefined, false);
  try {
    fs.writeFileSync(path.join(terminal.workspace, 'readme.txt'), '可补全');
    await terminal.wait('\x1b[?2004h');
    await terminal.wait('● 极速');
    terminal.key('/help\r');
    await terminal.wait('/compact');
    terminal.key('/mode readOnly\r');
    await terminal.wait('只读');
    const start = terminal.read().length;
    terminal.key('/status\r');
    await terminal.wait(terminal.workspace, start);
    terminal.key('@read\t');
    await terminal.wait('@readme.txt');
    terminal.key('\x1b[5~');
    await terminal.wait('\x1b[?1049h\x1b[?1000h\x1b[?1006h');
    terminal.key('\x1b[<64;4;5M\x1b[Bq');
    await terminal.wait('\x1b[?1000l\x1b[?1006l\x1b[?1049l');
    terminal.key('\x03/quit\r');
    expect(await terminal.done, terminal.errors()).toBe(0);
    expect(terminal.read().endsWith(TERMINAL_RESTORE_SEQ)).toBe(true);
    expect(terminal.stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
  } finally {
    await terminal.cleanup();
  }
});

test('同一真实宿主会话向模型回传问答，审批后才写入文件并继续对话', async () => {
  let step = 0;
  const requests: string[] = [];
  const toolResponse = (name: string, args: object) => createChunkedSseResponse([
    { data: { choices: [{ delta: { tool_calls: [{ index: 0, id: 'tool-' + step, function: {
      name, arguments: JSON.stringify(args),
    } }] }, finish_reason: 'tool_calls' }] } }, { data: '[DONE]' },
  ]);
  const terminal = isolatedTerminal(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { stream: boolean };
    if (!body.stream) return Response.json({ choices: [{ message: { content: '[]' } }] });
    requests.push(JSON.stringify(body));
    step += 1;
    if (step === 1) return toolResponse('ask_user_question', { questions: [
      { question: '颜色怎么选？', options: [{ label: '红' }, { label: '蓝' }] },
    ] });
    if (step === 2) return toolResponse('write_file', { path: 'confirmed.txt', content: '已经允许' });
    return createChunkedSseResponse([
      { data: { choices: [{ delta: { content: step === 3 ? '保存好了' : '继续完成' }, finish_reason: 'stop' }] } },
      { data: '[DONE]' },
    ]);
  });
  try {
    await terminal.wait('\x1b[?2004h');
    terminal.key('问完再保存\r');
    await terminal.wait('颜色怎么选？');
    terminal.key('2\r');
    await terminal.wait('[Y] 允许');
    const file = path.join(terminal.workspace, 'confirmed.txt');
    expect(fs.existsSync(file)).toBe(false);
    const beforePaste = terminal.read().length;
    terminal.key('\x1b[200~y\r\x1b[201~');
    await terminal.wait('[Y] 允许', beforePaste);
    expect(fs.existsSync(file)).toBe(false);
    terminal.key('y');
    await terminal.wait('保存好了');
    expect(requests[1]).toContain('蓝');
    expect(fs.readFileSync(file, 'utf8')).toBe('已经允许');
    terminal.key('继续这条会话\r');
    await terminal.wait('继续完成');
    expect(requests[3]).toContain('问完再保存');
    terminal.key('/quit\r');
    expect(await terminal.done, terminal.errors()).toBe(0);
  } finally {
    await terminal.cleanup();
  }
});

test('输入流异常时退回普通终端并恢复 raw mode', async () => {
  const terminal = isolatedTerminal();
  try {
    await terminal.wait('\x1b[?2004h');
    terminal.stdin.destroy(new Error('输入流断开'));
    expect(await terminal.done).toBe(1);
    expect(terminal.errors()).toContain('输入流断开');
    expect(terminal.read().endsWith(TERMINAL_RESTORE_SEQ)).toBe(true);
    expect(terminal.stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
  } finally {
    await terminal.cleanup();
  }
});

test('语音桥从安装目录加载共享插件，报告采集状态并转写 16 kHz PCM', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-voice-'));
  const base = path.join(root, 'data');
  const repository = path.join(root, 'repository');
  const capture = new VoiceBridge(base, undefined, repository);
  try {
    expect(await capture.status()).toMatchObject({ ready: false, canCapture: false });
    const plugin = path.join(base, 'plugins', 'voice-input');
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'index.mjs'), [
      'let dataDir;',
      'export async function activate(context) { dataDir = context.dataDir; }',
      'export function deactivate() {}',
      'export function status() { return { installed: true, message: dataDir }; }',
      'export async function transcribePcm({ samples, sampleRate, language }) {',
      '  return { text: [samples[0], sampleRate, language].join("/") };',
      '}',
    ].join('\n'));
    const bridge = new VoiceBridge(base, undefined, repository);
    try {
      expect(await bridge.status()).toEqual({
        ready: true, canCapture: false, message: path.join(base, 'plugin-data', 'voice-input'),
      });
      expect(await bridge.transcribePcm(new Float32Array([0.5]))).toBe('0.5/16000/zh');
      await expect(bridge.record(new AbortController().signal, new AbortController().signal))
        .rejects.toThrow('此终端无法采集麦克风');
    } finally {
      await bridge.dispose();
    }
  } finally {
    await capture.dispose();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  }
});
