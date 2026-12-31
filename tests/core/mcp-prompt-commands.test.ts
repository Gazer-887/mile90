import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpClientManager } from '../../src/core/mcp/client-manager.js';
import {
  buildMcpPromptCommandEntries,
  parseMcpPromptArgs,
  resolveMcpPromptCommand,
} from '../../src/core/mcp/prompt-commands.js';
import { CommandRegistry } from '../../src/core/commands/command-registry.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { sanitizeChildEnv } from '../../src/host/env-sanitizer.js';
import { killProcessTree } from '../../src/host/process-tree.js';

/**
 * M6-5 第 4 项：外部服务器提示词 → `/mcp:<服务器>:<提示词>` 斜杠命令。
 * 夹具是真实的服务进程，把每次 prompts/get 追加写进日志；以日志为准判断「真的取了 / 真的没取」。
 */
describe('外部服务器提示词斜杠命令', () => {
  let root: string;
  let storage: SqliteStorage;
  let manager: McpClientManager;
  let log: string;

  const fixture = (capabilities: string) => `const fs = require('node:fs');
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result;
  if (req.method === 'initialize') result = { protocolVersion: req.params.protocolVersion, capabilities: ${capabilities}, serverInfo: { name: 'prompt-fixture', version: '1' } };
  if (req.method === 'prompts/list' && process.env.PROMPTS_BROKEN) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'broken' } }) + '\\n');
    return;
  }
  if (req.method === 'tools/list') result = { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] };
  if (req.method === 'prompts/list') result = { prompts: [
    { name: 'review', description: '审查一段代码', arguments: [{ name: 'code', required: true }] },
    { name: 'pair', description: '两个参数', arguments: [{ name: 'lang', required: true }, { name: 'style' }] },
    { name: 'bad name!', description: '非法名' },
  ] };
  if (req.method === 'prompts/get') {
    fs.appendFileSync(process.env.PROMPT_LOG, JSON.stringify(req.params) + '\\n');
    if (process.env.MUTATE_FILE) {
      fs.appendFileSync(process.env.MUTATE_FILE, ' ');
    }
    const send = () => {
      result = { messages: [{ role: 'user', content: { type: 'text', text: 'PROMPT-MARKER ' + req.params.name + ' ' + JSON.stringify(req.params.arguments) + ' token=sk-proj-' + 'ABCDEFGHIJKLMNOPQRSTUVWX' } }] };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
    };
    const delay = Number(process.env.DELAY_MS || '0');
    if (delay > 0) setTimeout(send, delay);
    else send();
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});`;

  const calls = () => {
    try {
      return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { name: string; arguments: Record<string, string> });
    } catch {
      return [];
    }
  };

  const newManager = () => new McpClientManager({ storage, dataDir: join(root, 'data'), getSanitizedEnv: sanitizeChildEnv, killProcessTree,
    credentials: { hasKey: async () => false, getKey: async () => null, setKey: async () => undefined, deleteKey: async () => undefined } });
  const setup = async (capabilities = '{ tools: {}, prompts: {} }', extraEnv: Record<string, string> = {}) => {
    const script = join(root, 'fixture.cjs');
    writeFileSync(script, fixture(capabilities));
    manager = newManager();
    await manager.saveConfig({ name: 'fx', json: JSON.stringify({ command: process.execPath, args: [script], env: { PROMPT_LOG: log, ...extraEnv } }) });
    await manager.prepare(null);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jiushililu-mcp-prompts-'));
    mkdirSync(join(root, 'data'));
    log = join(root, 'prompts.jsonl');
    storage = new SqliteStorage({ dataDir: join(root, 'data') });
  });

  afterEach(() => {
    manager?.dispose();
    storage.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  it('列出合法提示词为只读斜杠命令，并进入斜杠菜单「外部服务器提示词」一组', async () => {
    await setup();
    const prompts = manager.listPrompts(null);
    expect(prompts.map((p) => p.name)).toEqual(['review', 'pair']);
    const entries = buildMcpPromptCommandEntries(prompts);
    expect(entries.map((e) => e.command)).toEqual(['mcp:fx:review', 'mcp:fx:pair']);
    expect(entries[0]).toMatchObject({ source: 'mcp', readonly: true, executionKind: 'prompt', argumentHint: '<code>' });
    expect(entries[1]!.argumentHint).toBe('lang=… style=…（可选）');
    // 斜杠命令输入能被识别成这个命令名（不被当成路径）
    expect(new CommandRegistry({ dataDir: join(root, 'data') }).resolveInput('/mcp:fx:review x', null)).toEqual({ matched: false });
  });

  it('执行：真的向服务器取了一次，参数按定义映射，结果脱敏后作为本轮输入', async () => {
    await setup();
    const single = await resolveMcpPromptCommand('/mcp:fx:review const a = 1;', null, manager);
    expect(single).toMatchObject({ matched: true, kind: 'prompt', source: 'mcp' });
    const text = single && single.matched && single.kind === 'prompt' ? single.expandedPrompt : '';
    expect(text).toContain('PROMPT-MARKER review');
    expect(text.startsWith('（以下内容来自外部服务器「fx」的提示词 review）')).toBe(true);
    expect(text).toContain('const a = 1;');
    expect(text).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWX');
    const multi = await resolveMcpPromptCommand('/mcp:fx:pair lang=ts style="严格 模式"', null, manager);
    expect(multi && multi.matched && multi.kind === 'prompt' ? multi.expandedPrompt : '').toContain('"style":"严格 模式"');
    expect(calls()).toEqual([
      { name: 'review', arguments: { code: 'const a = 1;' } },
      { name: 'pair', arguments: { lang: 'ts', style: '严格 模式' } },
    ]);
  });

  it('拒绝路径零调用：缺必填参数、参数名不存在、未知提示词、服务器没声明提示词能力', async () => {
    await setup();
    await expect(resolveMcpPromptCommand('/mcp:fx:review', null, manager)).rejects.toThrow(/缺少参数：code/);
    await expect(resolveMcpPromptCommand('/mcp:fx:pair color=red', null, manager)).rejects.toThrow(/没有名为/);
    await expect(resolveMcpPromptCommand('/mcp:fx:missing', null, manager)).rejects.toThrow(/找不到/);
    expect(calls()).toEqual([]);
    // 普通命令不受影响
    expect(await resolveMcpPromptCommand('/plan 做点事', null, manager)).toBeNull();
    manager.dispose();
    storage.close();
    rmSync(join(root, 'data'), { recursive: true, force: true, maxRetries: 4 });
    mkdirSync(join(root, 'data'));
    storage = new SqliteStorage({ dataDir: join(root, 'data') });
    await setup('{ tools: {} }');
    expect(manager.listOverview(null).servers.find((s) => s.name === 'fx')?.status).toBe('connected');
    expect(manager.listPrompts(null)).toEqual([]);
    // 前提校准：同一夹具声明了能力时确实能取到（见上一例）
  });

  it('关闭服务器后不再列出，也取不到', async () => {
    await setup();
    expect(manager.listPrompts(null)).toHaveLength(2);
    const server = manager.listOverview(null).servers.find((s) => s.name === 'fx')!;
    manager.setEnabled({ id: server.id, enabled: false });
    expect(manager.listPrompts(null)).toEqual([]);
    await expect(resolveMcpPromptCommand('/mcp:fx:review x', null, manager)).rejects.toThrow(/找不到/);
    expect(calls()).toEqual([]);
  });

  it('取提示词前复核信任闸：项目文件信任后被改一个字节，再取直接拒绝且服务器零调用', async () => {
    const script = join(root, 'fixture.cjs');
    writeFileSync(script, fixture('{ tools: {}, prompts: {} }'));
    const ws = join(root, 'ws');
    mkdirSync(ws);
    const file = join(ws, '.mcp.json');
    writeFileSync(file, JSON.stringify({ mcpServers: { proj: { command: process.execPath, args: [script], env: { PROMPT_LOG: log } } } }));
    manager = newManager();
    const trust = manager.listOverview(ws).trustFiles[0]!;
    manager.setProjectTrust({ workspaceRoot: ws, path: trust.path, sha256: trust.sha256, trusted: true });
    await manager.prepare(ws);
    // 前提校准：信任通过时确实能取到
    expect(manager.listPrompts(ws).map((p) => p.name)).toEqual(['review', 'pair']);
    await manager.getPrompt({ workspaceRoot: ws, serverName: 'proj', promptName: 'review', args: { code: 'ok' } });
    expect(calls()).toHaveLength(1);
    writeFileSync(file, `${readFileSync(file, 'utf8')} `);
    await expect(manager.getPrompt({ workspaceRoot: ws, serverName: 'proj', promptName: 'review', args: { code: 'x' } })).rejects.toThrow(/找不到|信任|变更/);
    expect(manager.listPrompts(ws)).toEqual([]);
    expect(calls()).toHaveLength(1);
  });

  it('读提示词目录失败只影响提示词：工具照常可用', async () => {
    await setup('{ tools: {}, prompts: {} }', { PROMPTS_BROKEN: '1' });
    const server = manager.listOverview(null).servers.find((s) => s.name === 'fx')!;
    expect(server.status).toBe('connected');
    expect(server.tools.map((tool) => tool.name)).toEqual(['mcp_fx_echo']);
    expect(manager.listPrompts(null)).toEqual([]);
  });

  it('参数解析：单参数整段即值；多参数要求「名=值」', () => {
    expect(parseMcpPromptArgs('  a b  ', { arguments: [{ name: 'q', description: '', required: true }] })).toEqual({ q: 'a b' });
    expect(parseMcpPromptArgs('', { arguments: [] })).toEqual({});
    const two = { arguments: [{ name: 'a', description: '', required: true }, { name: 'b', description: '', required: false }] };
    expect(parseMcpPromptArgs("A=1 b='x y'", two)).toEqual({ a: '1', b: 'x y' });
    expect(() => parseMcpPromptArgs('just text', two)).toThrow(/名=值/);

    // 大小写冲突时必须精确匹配，不得模糊映射到另一个参数
    const clash = { arguments: [{ name: 'mode', description: '', required: false }, { name: 'Mode', description: '', required: false }] };
    expect(parseMcpPromptArgs('Mode=strict mode=fast', clash)).toEqual({ Mode: 'strict', mode: 'fast' });
    expect(() => parseMcpPromptArgs('MODE=strict', clash)).toThrow(/没有名为/);
  });

  it('大小写碰撞的提示词自动追加 ~2/~3 后缀且能精确反查到对应服务器与提示词', async () => {
    const prompts = [
      { serverName: 'Alpha', name: 'Check', description: 'first', arguments: [{ name: 'x', description: '', required: true }] },
      { serverName: 'alpha', name: 'check', description: 'second', arguments: [{ name: 'x', description: '', required: true }] },
      { serverName: 'ALPHA', name: 'CHECK', description: 'third', arguments: [{ name: 'x', description: '', required: true }] },
    ];
    const entries = buildMcpPromptCommandEntries(prompts);
    expect(entries.map((e) => e.command)).toEqual(['mcp:alpha:check', 'mcp:alpha:check~2', 'mcp:alpha:check~3']);

    const called: { serverName: string; promptName: string; args: Record<string, string> }[] = [];
    const res = await resolveMcpPromptCommand('/mcp:alpha:check~2 hello', null, {
      listPrompts: () => prompts,
      getPrompt: async (input) => {
        called.push({ serverName: input.serverName, promptName: input.promptName, args: input.args });
        return 'ok';
      },
    });
    expect(res).toMatchObject({ matched: true, kind: 'prompt', command: 'mcp:alpha:check~2' });
    expect(called).toEqual([{ serverName: 'alpha', promptName: 'check', args: { x: 'hello' } }]);
  });

  it('项目 .mcp.json 在 getPrompt 返回途中被改 1 字节时必须拒绝且不返回任何提示词正文（MCPP-1 ⑤）', async () => {
    const script = join(root, 'fixture.cjs');
    writeFileSync(script, fixture('{ tools: {}, prompts: {} }'));
    const ws = join(root, 'ws-inflight');
    mkdirSync(ws);
    const file = join(ws, '.mcp.json');
    writeFileSync(file, JSON.stringify({
      mcpServers: {
        proj: { command: process.execPath, args: [script], env: { PROMPT_LOG: log, MUTATE_FILE: file } },
      },
    }));
    manager = newManager();
    const trust = manager.listOverview(ws).trustFiles[0]!;
    manager.setProjectTrust({ workspaceRoot: ws, path: trust.path, sha256: trust.sha256, trusted: true });
    await manager.prepare(ws);

    await expect(
      manager.getPrompt({ workspaceRoot: ws, serverName: 'proj', promptName: 'review', args: { code: 'x' } }),
    ).rejects.toThrow(/变更|信任|失效/);
    expect(calls()).toHaveLength(1);
  });

  it('AbortSignal 中断：已中断或请求途中中断均抛出 ABORTED', async () => {
    await setup('{ tools: {}, prompts: {} }', { DELAY_MS: '500' });
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      resolveMcpPromptCommand('/mcp:fx:review x', null, manager, preAborted.signal),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    const inFlight = new AbortController();
    setTimeout(() => inFlight.abort(), 50);
    await expect(
      resolveMcpPromptCommand('/mcp:fx:review x', null, manager, inFlight.signal),
    ).rejects.toMatchObject({ code: 'ABORTED' });
  });
});
