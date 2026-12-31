import { buildDesktopAppOrigin, parseVaultScopeOrigin } from '../../src/shared/vault.js';
import { spawn, spawnSync } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { NativeVaultPromptDriver, resolveDefaultVaultPromptPath } from '../../src/host/vault-prompt.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof ChildProcess>(),
  spawn: vi.fn(),
}));

test.runIf(process.platform === 'win32')('真实录入程序为 x64，规范化来源并保留账号密码首尾空格', () => {
  const build = spawnSync(process.execPath, ['scripts/build/build-vault-prompt.mjs', '--force'], { stdio: 'inherit' });
  expect(build.status).toBe(0);
  const file = resolveDefaultVaultPromptPath();
  const pe = fs.readFileSync(file);
  expect(pe.readUInt16LE()).toBe(0x5a4d);
  const offset = pe.readUInt32LE(0x3c);
  expect(pe.readUInt32LE(offset)).toBe(0x4550);
  expect(pe.readUInt16LE(offset + 4)).toBe(0x8664);
  expect(pe.readUInt16LE(offset + 24 + 68)).toBe(2);
  // Windows 隔离环境可能禁止创建匿名管道，仅捕获无敏感数据的自检回执。
  const output = path.join(os.tmpdir(), randomUUID() + '.json');
  const fd = fs.openSync(output, 'wx', 0o600);
  try {
    const check = spawnSync(file, ['--self-check'], { stdio: ['ignore', fd, 'inherit'], timeout: 5000 });
    expect(check.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toEqual({
      ok: true, origin: 'https://example.invalid', preserved: true, themeSelfCheck: true,
    });
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(output);
  }
});

test.runIf(process.platform === 'win32')('驱动跨实例互斥、终止子进程并丢弃异常输出', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, killed: false,
    kill: vi.fn((): boolean => child.emit('close', null)),
  });
  const spawnMock = vi.mocked(spawn);
  spawnMock.mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const controller = new AbortController();
  const driver = new NativeVaultPromptDriver();
  const pending = driver.prompt({ mode: 'add', signal: controller.signal });
  expect(await new NativeVaultPromptDriver().prompt({ mode: 'add' })).toEqual({ status: 'busy' });
  expect(spawnMock).toHaveBeenCalledTimes(1);
  expect(spawnMock.mock.calls[0][1]).toEqual([]);
  expect(JSON.parse(child.stdin.read().toString())).toEqual({ mode: 'add', timeoutMs: 120000 });
  const fragment = Buffer.from('incomplete');
  child.stdout.write(fragment);
  controller.abort();
  expect(await pending).toEqual({ status: 'cancelled' });
  expect(child.kill).toHaveBeenCalledOnce();
  expect(fragment.every(byte => byte === 0)).toBe(true);
  spawnMock.mockImplementationOnce(() => { throw Error('private-sample'); });
  expect(await driver.prompt({ mode: 'add' })).toEqual({ status: 'failed' });
});

test.runIf(process.platform === 'win32')('原生请求拒绝超长输入，不回显内容', () => {
  const result = spawnSync(resolveDefaultVaultPromptPath(), [], {
    input: ' '.repeat(32769) + '{"mode":"invalid"}\n', timeout: 5000, encoding: 'utf8', windowsHide: true,
  });
  expect(result.status).toBe(1);
  expect(result.stdout.trim()).toBe('{"status":"failed"}');
  expect(result.stderr).toBe('');
});

test.runIf(process.platform === 'win32')('驱动限制字段和传输长度，非有限超时回落默认值', async () => {
  const driver = new NativeVaultPromptDriver();
  const start = vi.mocked(spawn);
  start.mockReset().mockImplementation(() => { throw new Error('超限请求不得创建进程'); });
  for (const request of [{ alias: 'a'.repeat(81) }, { origin: 'x'.repeat(2049) }, { maskedAccount: 'm'.repeat(32769) }]) {
    expect(await driver.prompt({ mode: 'add', ...request })).toEqual({ status: 'failed' });
  }
  expect(start).not.toHaveBeenCalled();
  for (const timeoutMs of [NaN, Infinity, -Infinity, 5.8, 4500.9]) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, killed: false,
      kill: vi.fn((): boolean => child.emit('close', null)),
    });
    start.mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
    const pending = driver.prompt({ mode: 'add', timeoutMs });
    const request = JSON.parse(child.stdin.read().toString());
    child.stdout.write(JSON.stringify({ status: 'submitted', origin: 'https://example.invalid',
      username: 'a', password: 'x'.repeat(16385) }));
    child.emit('close', 0);
    expect(await pending).toEqual({ status: 'failed' });
    expect(request.timeoutMs).toBe(Number.isFinite(timeoutMs) ? Math.max(1000, Math.floor(timeoutMs)) : 120000);
  }
});

test('原生自检与共享来源校验采用相同桌面规范', () => {
  expect(buildDesktopAppOrigin('C:/Apps/WeChat.exe')).toBe('app://wechat');
  expect(buildDesktopAppOrigin(' Foo.EXE ')).toBe('app://foo');
  expect(buildDesktopAppOrigin('D:\\Apps\\Notepad.exe')).toBe('app://notepad');
  expect(parseVaultScopeOrigin('app://notepad')).toBe('app://notepad');
  expect(parseVaultScopeOrigin('app://a')).toBe('app://a');
  const max128 = 'a'.repeat(128);
  expect(parseVaultScopeOrigin('app://' + max128)).toBe('app://' + max128);
  expect(buildDesktopAppOrigin('a'.repeat(124) + '.exe')).toBe('app://' + 'a'.repeat(124));
  expect(buildDesktopAppOrigin('a'.repeat(128) + '.exe')).toBe('app://' + 'a'.repeat(128));
  expect(buildDesktopAppOrigin('a'.repeat(125) + '.exe')).toBe('app://' + 'a'.repeat(125));
  for (const token of ['', '.exe', '../evil', 'bad/path', 'bad\\path', 'a..b', 'foo.', 'a.exe', 'a.exe.exe',
    'a:1', 'a?b', 'a#b', 'a%20', 'A', 'a_', 'a-', '_a', '-a', 'a b', 'a\n', max128 + 'a'])
    expect(() => parseVaultScopeOrigin('app://' + token), token).toThrow();
  expect(buildDesktopAppOrigin('../evil.exe')).toBe('app://evil');
  for (const badProc of ['', '.exe', 'a.exe.exe', '../foo..bar.exe', 'a b.exe', 'foo..bar.exe', 'a'.repeat(129) + '.exe', 'a'.repeat(133)])
    expect(() => buildDesktopAppOrigin(badProc), badProc).toThrow();
  expect(() => buildDesktopAppOrigin('a'.repeat(129))).toThrow();
});
