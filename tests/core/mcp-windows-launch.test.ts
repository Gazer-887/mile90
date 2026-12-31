import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { wrapWindowsMcpLaunch } from '../../src/core/mcp/windows-job.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

/** 造一个假的 node 工具链目录：只有包装器会检查的那几个文件。 */
function toolchain(): string {
  const root = mkdtempSync(join(tmpdir(), 'jsll-mcp-launch-'));
  roots.push(root);
  mkdirSync(join(root, 'node_modules', 'npm', 'bin'), { recursive: true });
  writeFileSync(join(root, 'node.exe'), '');
  writeFileSync(join(root, 'node_modules', 'npm', 'bin', 'npx-cli.js'), '');
  writeFileSync(join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js'), '');
  return root;
}

function planOf(env: Record<string, string>): { command: string; args: string; cwd: string } {
  return JSON.parse(env.JIUSHILILU_MCP_LAUNCH!) as { command: string; args: string; cwd: string };
}

it('Windows 启动包装：npm/npx 改用 node 直跑脚本并保留引号参数，其余程序原样交给包装层', () => {
  const root = toolchain();
  const base = {
    cwd: root,
    env: { PATH: `"${join(root, 'missing')}";${root}`, SYSTEMROOT: process.env.SYSTEMROOT ?? 'C:/Windows' },
  };

  // 裸命令名、带扩展名、大小写不同，三种写法都要能找到同一套脚本。
  for (const [command, script] of [['npx', 'npx-cli.js'], ['npx.cmd', 'npx-cli.js'], ['NPM', 'npm-cli.js']] as const) {
    const launch = wrapWindowsMcpLaunch({ ...base, command, args: ['-y', 'server "x"'] });
    const plan = planOf(launch.env);
    expect(plan.command).toBe(join(root, 'node.exe'));
    expect(plan.args.startsWith(`"${join(root, 'node_modules', 'npm', 'bin', script)}" `)).toBe(true);
    expect(plan.args.endsWith('"server \\"x\\""')).toBe(true);
    expect(launch.command.endsWith('powershell.exe')).toBe(true);
    expect(launch.args.at(-1)).toMatch(/^[A-Za-z0-9+/=]+$/);
  }

  // 普通程序不改写；找不到 npm/npx 脚本或缺系统目录时给出明确原因。
  expect(planOf(wrapWindowsMcpLaunch({ ...base, command: 'node', args: ['server.js'] }).env))
    .toEqual({ command: 'node', args: '"server.js"', cwd: root });
  expect(() => wrapWindowsMcpLaunch({ ...base, command: 'npx', args: [], env: { PATH: root } })).toThrow(/系统目录/);
  expect(() => wrapWindowsMcpLaunch({
    ...base, command: 'npx', args: [], env: { PATH: join(root, 'missing'), SYSTEMROOT: base.env.SYSTEMROOT },
  })).toThrow(/npm 或 npx/);
  expect(() => wrapWindowsMcpLaunch({ ...base, command: join(root, 'missing', 'npx.cmd'), args: [] }))
    .toThrow(/npm 或 npx/);
});
