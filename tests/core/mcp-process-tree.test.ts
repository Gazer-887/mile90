import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpClientManager } from '../../src/core/mcp/client-manager.js';
import { killProcessTree } from '../../src/host/process-tree.js';
import { sanitizeChildEnv } from '../../src/host/env-sanitizer.js';

/**
 * M6-4 独立复核 P1-4（2026-11-24）：Windows 作业对象回收整棵服务进程树的真实测试。
 * 夹具服务器启动后再拉起一个常驻孙进程，并把「自己 / 父进程（包装层）/ 孙进程」的进程号写进文件。
 * 三种结束方式都要轮询确认服务进程与孙进程全部消失：主动关闭、调用超时、包装层被强杀（模拟宿主崩溃）。
 */
interface Pids { self: number; parent: number; grandchild: number }

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe.skipIf(process.platform !== 'win32')('Windows MCP 服务进程树回收', () => {
  let root: string;
  let pidFile: string;
  let manager: McpClientManager;
  const spawned: number[] = [];

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'jiushililu-mcp-tree-'));
    pidFile = join(root, 'pids.json');
    const script = join(root, 'tree-fixture.cjs');
    writeFileSync(script, `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ self: process.pid, parent: process.ppid, grandchild: child.pid }));
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result;
  if (req.method === 'initialize') result = { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'tree', version: '1' } };
  if (req.method === 'tools/list') result = { tools: [{ name: 'hang', inputSchema: { type: 'object' } }] };
  if (req.method === 'tools/call') return; // 永不回复，用来触发调用超时
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});`);
    const data = new Map<string, unknown>();
    manager = new McpClientManager({
      storage: { getAppState: (key) => data.get(key), setAppState: (key, value) => void data.set(key, value) },
      credentials: { hasKey: async () => false, getKey: async () => null, setKey: async () => undefined, deleteKey: async () => undefined },
      dataDir: root,
      getSanitizedEnv: () => sanitizeChildEnv(),
      killProcessTree,
      // 包装层首次启动要在 PowerShell 里编译 C#，全量并行跑测试时可达数秒；超时放宽，避免把「启动慢」误判成回收失败。
      timeoutMs: 15_000,
    });
    await manager.saveConfig({ name: 'tree', json: JSON.stringify({
      command: process.execPath, args: [script], env: { PID_FILE: pidFile },
    }) });
    await manager.prepare(null);
  }, 40_000);

  afterEach(() => {
    manager.dispose();
    // 兜底：即使断言失败也不在用户机器上留下幽灵进程
    for (const pid of spawned) if (alive(pid)) killProcessTree(pid);
    spawned.length = 0;
    rmSync(root, { force: true, recursive: true, maxRetries: 4 });
  });

  async function startedTree(): Promise<Pids> {
    const pids = await waitFor(() => existsSync(pidFile) && JSON.parse(readFileSync(pidFile, 'utf8')) as Pids, 20_000, '夹具写出进程号');
    await waitFor(() => manager.listOverview(null).servers[0]?.status === 'connected', 20_000, '服务器连接完成');
    spawned.push(pids.grandchild, pids.self, pids.parent);
    // 前提校准：三个进程此刻都活着，且包装层不是测试进程本身
    expect(pids.parent).not.toBe(process.pid);
    expect([alive(pids.parent), alive(pids.self), alive(pids.grandchild)]).toEqual([true, true, true]);
    expect(manager.listOverview(null).servers[0]?.status).toBe('connected');
    return pids;
  }

  async function expectTreeGone(pids: Pids): Promise<void> {
    // 包装层、服务进程、孙进程三者都要退出（复核 P2：只看后两者会漏掉包装层残留）
    await waitFor(() => !alive(pids.parent) && !alive(pids.self) && !alive(pids.grandchild), 10_000, '整棵服务进程树退出');
  }

  it('主动关闭：服务进程与孙进程全部回收', async () => {
    const pids = await startedTree();
    manager.dispose();
    await expectTreeGone(pids);
  }, 60_000);

  it('调用超时：熔断后服务进程与孙进程全部回收', async () => {
    const pids = await startedTree();
    const target = manager.resolveTool('mcp_tree_hang', null, 'tree')!;
    await expect(manager.callTool(target, {})).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(manager.listOverview(null).servers[0]?.status).toBe('failed');
    await expectTreeGone(pids);
  }, 60_000);

  it('包装层被强杀（模拟宿主崩溃）：作业对象关闭，服务进程与孙进程随之退出', async () => {
    const pids = await startedTree();
    process.kill(pids.parent);
    await expectTreeGone(pids);
  }, 60_000);
});
