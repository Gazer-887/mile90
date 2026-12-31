import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

const originalMarkdown = '\uFEFF---\r\ntitle: Note\r\n---\r\n# Markdown\r\n';

async function withMarkdownWorkspace(run: (fixture: {
  workspace: string;
  outside: string;
  readOnlyId: string;
  bytes: Uint8Array;
  write: (patch?: Record<string, unknown>) => Promise<IpcEnvelope<string>>;
}) => Promise<void>) {
  const h = createIpcTestHarness();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-images-'));
  try {
    const workspace = path.join(temp, 'workspace');
    const outside = path.join(temp, 'outside');
    fs.mkdirSync(workspace);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(workspace, 'note.md'), originalMarkdown);
    fs.writeFileSync(path.join(outside, 'other.md'), '# Outside');
    const session = h.runtime.service.createSession({ workspaceRoot: workspace });
    const readOnly = h.runtime.service.createSession({ workspaceRoot: workspace, permissionMode: 'readOnly' });
    const bytes = new Uint8Array(Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNu8AAAAASUVORK5CYII=',
      'base64',
    ));
    const input = { sessionId: session.id, markdownPath: 'note.md', mimeType: 'image/png', bytes };
    const write = (patch: Record<string, unknown> = {}) =>
      h.invoke<string>(IPC_CHANNELS.WORKBENCH_PASTE_MARKDOWN_IMAGE, { ...input, ...patch });
    await run({ workspace, outside, readOnlyId: readOnly.id, bytes, write });
  } finally {
    h.cleanup();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

test('Markdown 粘图拒绝越界、链接穿越、无效图片和只读会话', () =>
  withMarkdownWorkspace(async ({ workspace, outside, readOnlyId, write }) => {
    for (const patch of [
      { markdownPath: '../outside/other.md' },
      { markdownPath: 'nested/../note.md' },
      { markdownPath: path.join(outside, 'other.md') },
      { mimeType: 'image/svg+xml' },
      { mimeType: 'image/gif' },
      { bytes: new Uint8Array(10 * 1024 * 1024 + 1) },
      { sessionId: readOnlyId },
      { filename: 'override.png' },
    ]) {
      const result = await write(patch);
      assert.ok(!result.ok, JSON.stringify(result));
      assert.equal(result.error.code, 'VALIDATION_ERROR');
    }
    assert.equal(fs.existsSync(path.join(workspace, '.assets')), false);
    fs.symlinkSync(outside, path.join(workspace, '.assets'), process.platform === 'win32' ? 'junction' : 'dir');
    const linked = await write();
    assert.ok(!linked.ok);
    assert.equal(linked.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(fs.readdirSync(outside), ['other.md']);
  }),
);

test('Markdown 粘图在同级目录创建图片并保留源文档', () =>
  withMarkdownWorkspace(async ({ workspace, bytes, write }) => {
    const [first, second] = await Promise.all([write(), write()]);
    assert.ok(first.ok, JSON.stringify(first));
    assert.ok(second.ok, JSON.stringify(second));
    assert.notEqual(first.data, second.data);
    for (const result of [first, second]) {
      assert.match(result.data, /^\.assets\/\d+-[a-f0-9]{8}-[a-f0-9]{8}\.png$/);
      assert.deepEqual(fs.readFileSync(path.join(workspace, result.data)), Buffer.from(bytes));
    }
    assert.equal(fs.readFileSync(path.join(workspace, 'note.md'), 'utf8'), originalMarkdown);
  }),
);
