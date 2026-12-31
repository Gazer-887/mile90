import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { runCli } from '../../src/cli/index.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import * as inspect from '../../src/core/tools/inspect-tools.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { createRuntimeDiagnostics } from '../../src/main/runtime-diagnostics.js';
import { redactCrashText } from '../../src/main/crash-log-writer.js';
import type { Message } from '../../src/shared/contracts.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import { createChunkedSseResponse, InMemoryCredentialPort } from '../provider/sse-fixtures.js';

test.each(['snapshot', 'error'])('inspect_app 同一条合成诊断跨出口脱敏 %s', async mode => {
  const ctx = createIsolatedTestContext('jsll-inspect-exits-');
  const marker = 'probe-' + randomUUID().slice(0, 8);
  const needles = [randomUUID(), randomUUID()];
  const sample = marker + ' postgres://test:' + needles[0] + '@db.invalid/path; Password=' + needles[1] + ';';
  const output: string[] = [];
  const requests: string[] = [];
  const errors: string[] = [];
  const lines: string[] = [];
  const original = inspect.runInspectAppTool;
  // 只替换快照中一处数据。检查、入库、下一次请求和导出均使用真实入口。
  const probe = vi.spyOn(inspect, 'runInspectAppTool').mockImplementation((provider, args, context) =>
    original(async input => {
      const raw = await provider(input);
      if (mode === 'error') throw new Error(sample);
      return { ...raw, workspace: { workspaceRoot: ctx.workspaceDir, extraRoots: [sample] } };
    }, args, context));
  try {
    fs.writeFileSync(path.join(ctx.rootDir, TEST_DIR_MARKER_FILE), 'isolated-test\n');
    const runtime = createTestHostRuntime({ kind: 'desktop', explicitDataDir: ctx.rootDir });
    try {
      runtime.storage.saveProviderConfig({
        id: 'local', name: '本机测试', protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:19999/v1', defaultModelId: 'normal', models: ['normal'],
      });
    } finally { runtime.dispose(); }
    const credentialPort = new InMemoryCredentialPort();
    await credentialPort.setKey('local', 'fixture-only');
    const code = await runCli(['-p', '检查工作区', '--json', '--data-dir', ctx.rootDir,
      '--cwd', ctx.workspaceDir, '--provider', 'local', '--model', 'normal'], {
      testMode: true, credentialPort,
      io: { stdout: s => output.push(s), stderr: s => errors.push(s), isTTY: false },
      fetchImpl: async (_url, init) => {
        const body = String(init?.body);
        requests.push(body);
        if (!JSON.parse(body).stream) return Response.json({ choices: [{ message: { content: '[]' } }] });
        const choice = requests.length === 1
          ? { delta: { tool_calls: [{ index: 0, id: 'inspect-case', function: {
            name: 'inspect_app', arguments: '{"section":"workspace"}',
          } }] }, finish_reason: 'tool_calls' }
          : { delta: { content: '检查结束' }, finish_reason: 'stop' };
        return createChunkedSseResponse([{ data: { choices: [choice] } }, { data: '[DONE]' }]);
      },
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(needles.every(needle => sample.includes(needle))).toBe(true);
    const store = new SqliteStorage({ dataDir: ctx.dataDir, requireTestMarker: true });
    try {
      const session = store.listSessions()[0]!;
      const messages = store.listMessages(session.id);
      const tool = messages.find(m => m.role === 'tool' && m.toolName === 'inspect_app')!;
      expect(tool).toBeDefined();
      expect(tool.status).toBe(mode === 'error' ? 'failed' : 'completed');
      // 宿主测试通过 Vitest 的渲染别名挂载真实工具行，避免把整个桌面工程引入 Node 编译目标。
      const { ToolGroupSection } = await vi.importActual<{
        ToolGroupSection: ComponentType<{
          open: boolean; defaultRowOpen: boolean; onToggle: () => void; contentId: string;
          fileChanges: never[]; group: { key: string; kind: string; items: Message[] };
        }>;
      }>('@renderer/components/chat/TimelineList');
      const html = renderToStaticMarkup(createElement(ToolGroupSection, {
        open: true, defaultRowOpen: true, onToggle: () => {}, contentId: 'tools',
        fileChanges: [], group: { key: 'g', kind: 'explore', items: [tool] },
      }));
      const diag = createRuntimeDiagnostics({ enabled: true, redact: redactCrashText,
        append: async line => { lines.push(line); } });
      try {
        const frame = { url: 'file:///F:/fixture/index.html' };
        diag.captureRendererError({ mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false },
          { level: 'error', message: tool.content, frame },
          { rendererHtmlPath: 'F:/fixture/index.html' });
        await diag.withWritesPaused(async () => {});
      } finally { await diag.stop(); }
      const events = store.listRunEvents(session.id);
      const exits = { result: tool.content, history: JSON.stringify(messages), events: JSON.stringify(events),
        display: html, diagnostic: lines.join(''), request: requests.slice(1).flatMap(body => JSON.parse(body).messages ?? [])
          .filter(message => message.role === 'tool' && message.tool_call_id === tool.toolCallId)
          .map(message => message.content).join('') };
      for (const [label, text] of Object.entries(exits)) {
        expect(text.includes(marker), label).toBe(true);
        for (const needle of needles) expect(text.includes(needle), label + " 含合成口令").toBe(false);
      }
      const stdout = output.join('');
      for (const needle of needles) expect((stdout + errors.join('') + requests.join('')).includes(needle)).toBe(false);
      const exported = stdout.trim().split('\n').map(line => JSON.parse(line))
        .filter(event => event.type === 'tool.result');
      expect(exported).toHaveLength(1);
      expect(exported[0]).toMatchObject({ toolName: 'inspect_app', callId: tool.toolCallId,
        sessionId: session.id, isError: mode === 'error' });
      expect(JSON.stringify(exported).includes(marker)).toBe(false);
      if (mode === 'snapshot') expect(code).toBe(0);
    } finally { store.close(); }
  } finally {
    probe.mockRestore();
    ctx.cleanup();
  }
});
