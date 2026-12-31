import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import { createChunkedSseResponse, InMemoryCredentialPort } from '../provider/sse-fixtures.js';
import { boundToolOutput } from '../../src/core/provider/tools.js';
import { TOOL_SPILL_THRESHOLD } from '../../src/core/tools/tool-output-spill.js';
import { createIpcTestHarness } from '../host/ipc-test-harness.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';

test('工具大输出脱敏外置，真实回查分页、搜索、跨会话拒绝和会话删除清理', async () => {
  const h = createIpcTestHarness();
  try {
    const { storage, layout, service, toolExecutor } = h.runtime;
    const workspaceRoot = layout.defaultWorkspaceDir;
    const original = service.createSession({ workspaceRoot, permissionMode: 'ask' });
    const other = service.createSession({ workspaceRoot, permissionMode: 'ask' });
    const storageDir = layout.storageDir;
    const directory = path.join(storageDir, 'tool-outputs', original.id);
    const spill = { storageDir, sessionId: original.id, workspaceRoot };
    const example = ['private', 'synthetic', 'example'].join('-');
    const content = ['开头', 'x'.repeat(TOOL_SPILL_THRESHOLD), `API_KEY=${example}`, 'middle marker', '尾部'].join('\n');
    const small = boundToolOutput('a'.repeat(TOOL_SPILL_THRESHOLD), 32_000, [], spill);
    assert.equal(typeof small, 'string');
    assert.equal(fs.existsSync(directory), false);
    const fallback = boundToolOutput(content, 512, [example]) as { truncated: boolean };
    assert.equal(fallback.truncated, true);
    const out = boundToolOutput(content, 65_536, [example], spill) as {
      spilled: boolean; spillId: string; totalChars: number; totalLines: number; headPreview: string; tailPreview: string;
    };
    assert.equal(out.spilled, true);
    assert.equal(out.totalLines, 5);
    assert.equal(out.headPreview.startsWith('开头'), true);
    assert.equal(out.tailPreview.endsWith('尾部'), true);
    const artifact = path.join(directory, `${out.spillId}.txt`);
    const stored = fs.readFileSync(artifact, 'utf8');
    assert.equal(stored.length, out.totalChars);
    assert.match(stored, /middle marker/);
    assert.ok(!stored.includes(example) && !JSON.stringify(out).includes(example));

    let calls = 0;
    const read = (sessionId: string, args: Record<string, unknown>) => {
      const id = `tool-output-${++calls}`;
      const turn = storage.createTurn({ id, sessionId, providerId: 'fixture', modelId: 'fixture' });
      return toolExecutor.executeTool('read_tool_output', args, { sessionId, turnId: turn.id, callId: id });
    };
    const found = await read(original.id, { spillId: out.spillId, query: 'MIDDLE MARKER' });
    assert.match(JSON.stringify(found), /"line":4.*middle marker/);
    assert.match(JSON.stringify(found), /尾部/);
    const page = await read(original.id, { spillId: out.spillId, startLine: 4, lineCount: 1 });
    assert.match(JSON.stringify(page), /"nextLine":5/);
    assert.ok(!JSON.stringify(page).includes('尾部'));
    assert.match(JSON.stringify(await read(original.id, { spillId: out.spillId, query: 'MIDDLE MARKER', caseSensitive: true })), /"lines":\[\]/);
    for (const [id, spillId] of [[other.id, out.spillId], [original.id, `../${out.spillId}`]] as const) {
      const refused = await read(id, { spillId }) as { ok: boolean };
      assert.equal(refused.ok, false);
      assert.equal(fs.readFileSync(artifact, 'utf8'), stored);
    }
    assert.ok((await h.invoke(IPC_CHANNELS.SESSION_DELETE, { sessionId: original.id, permanent: true })).ok);
    assert.equal(fs.existsSync(directory), false);
    assert.ok(storage.getSession(other.id));
  } finally {
    await h.cleanupAsync();
  }
});

test('外置文件上限按 UTF-8 字节，回查刷新保留顺序且每会话最多 32 份', async () => {
  const h = createIpcTestHarness();
  try {
    const { layout, service, storage, toolExecutor } = h.runtime;
    const workspaceRoot = layout.defaultWorkspaceDir;
    const session = service.createSession({ workspaceRoot });
    const spill = { storageDir: layout.storageDir, sessionId: session.id, workspaceRoot };
    const save = (text: string) => boundToolOutput(text, 512, [], spill) as { spillId: string; notice: string };
    const first = save('甲'.repeat(1_500_000));
    const dir = path.join(layout.storageDir, 'tool-outputs', session.id);
    const file = (id: string) => path.join(dir, `${id}.txt`);
    assert.match(first.notice, /超过 4 MiB/);
    const checked = fs.readFileSync(file(first.spillId));
    assert.ok(checked.length <= 4 * 1024 * 1024 && checked.length > 4 * 1024 * 1024 - 3);
    assert.ok(checked.toString('utf8').endsWith('甲'));
    const prior = fs.readdirSync(dir);
    assert.equal(prior.length, 1);
    const then = new Date(Date.now() - 100_000);
    fs.utimesSync(file(first.spillId), then, then);
    let second = '';
    for (let index = 0; index < 31; index++) {
      const id = save(`${index} ${'b'.repeat(25_000)}`).spillId;
      fs.utimesSync(file(id), then, new Date(then.getTime() + (index + 1) * 1000));
      if (!index) second = id;
    }
    const turn = storage.createTurn({ id: 'touch-spill', sessionId: session.id, providerId: 'fixture', modelId: 'fixture' });
    const reread = await toolExecutor.executeTool('read_tool_output', { spillId: first.spillId },
      { sessionId: session.id, turnId: turn.id, callId: 'touch-spill' }) as { ok: boolean };
    assert.equal(reread.ok, true);
    assert.ok(fs.statSync(file(first.spillId)).mtimeMs > then.getTime() + 31_000);
    const last = save('c'.repeat(25_000));
    assert.equal(fs.readdirSync(dir).length, 32);
    assert.equal(fs.existsSync(file(second)), false);
    assert.equal(fs.existsSync(file(first.spillId)), true);
    assert.equal(fs.existsSync(file(last.spillId)), true);
  } finally {
    await h.cleanupAsync();
  }
});


test('真实协议循环向模型传外置索引，回查结果限长且不重复外置', async () => {
  const h = createIpcTestHarness();
  try {
    const { storage, layout, service, toolExecutor } = h.runtime;
    const session = service.createSession({ workspaceRoot: layout.defaultWorkspaceDir });
    const turn = storage.createTurn({ id: 'protocol-spill', sessionId: session.id, providerId: 'fixture', modelId: 'fixture' });
    storage.saveProviderConfig({ id: 'fixture', name: 'local', protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:12345/v1', defaultModelId: 'fixture' });
    const text = Array.from({ length: 100 }, (_, i) => `行 ${i + 1} ${'x'.repeat(300)}`).join('\n');
    const frames = (...data: unknown[]) => createChunkedSseResponse(data.map((item) => ({ data: item })));
    const requestTool = (id: string, name: string, args: Record<string, unknown>) => frames({ choices: [{
      delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls',
    }] }, '[DONE]');
    let requests = 0;
    const provider = createGenericMultiProtocolProvider({
      storage, credentials: new InMemoryCredentialPort(), authorizeNetwork: async () => {},
      spillDir: layout.storageDir, maxToolOutputChars: 8_192,
      tools: {
        getSchemas: (options) => toolExecutor.getSchemas(options),
        executeTool: (name, args, ctx) => name === 'inspect_app' ? Promise.resolve(text) : toolExecutor.executeTool(name, args, ctx),
      },
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
        const lastTool = body.messages.findLast((message) => message.role === 'tool');
        switch (++requests) {
          case 1: return requestTool('spill', 'inspect_app', {});
          case 2: {
            const summary = JSON.parse(lastTool!.content);
            assert.equal(summary.spilled, true);
            assert.match(summary.headPreview, /行 1/);
            assert.match(summary.tailPreview, /行 100/);
            return requestTool('readback', 'read_tool_output', { spillId: summary.spillId, lineCount: 100 });
          }
          default: {
            const page = JSON.parse(lastTool!.content);
            assert.equal(page.truncated, true);
            assert.equal(page.spilled, undefined);
            return frames({ choices: [{ delta: { content: '回查已完成' }, finish_reason: 'stop' }] }, '[DONE]');
          }
        }
      },
    });
    let result = '';
    for await (const event of provider.streamTurn({
      sessionId: session.id, turnId: turn.id, callId: 'protocol-spill', providerId: 'fixture', modelId: 'fixture',
      messages: [{ role: 'user', content: '输出测试' }], workspaceRoot: session.workspaceRoot,
    }, new AbortController().signal)) if (event.type === 'text-delta') result += event.delta;
    assert.equal(result, '回查已完成');
    assert.equal(requests, 3);
    assert.equal(fs.readdirSync(path.join(layout.storageDir, 'tool-outputs', session.id)).length, 1);
  } finally {
    await h.cleanupAsync();
  }
});
