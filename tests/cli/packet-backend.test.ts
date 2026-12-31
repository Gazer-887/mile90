import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, vi } from 'vitest';
import { assertCliSchemaSupported, formatCliHelp, runCli } from '../../src/cli/index.js';
import { retrySandboxCommand, SessionRunner, type SessionRunnerRuntime } from '../../src/cli/session-runner.js';
import { leaseConflict } from '../../src/core/errors.js';
import type { AcquireLeaseInput, LeaseAcquireResult } from '../../src/core/ports.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { resolveHostDataLayout } from '../../src/host/data-dir.js';
import type { HostAppRuntime } from '../../src/host/app-runtime.js';

test('旧 CLI 以只读方式发现更高数据库版本并在创建宿主前退出', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-schema-'));
  const marker = path.join(dir, TEST_DIR_MARKER_FILE);
  fs.writeFileSync(marker, 'test\n');
  const { dbPath } = resolveHostDataLayout({ explicitDataDir: dir, testMode: true });
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE schema_migrations(version INTEGER); INSERT INTO schema_migrations VALUES(23)');
    db.close();
    const before = fs.readFileSync(dbPath);
    expect(() => assertCliSchemaSupported(dbPath)).toThrow(/23.*22.*m90/);
    const stderr = vi.fn();
    await expect(runCli(['sessions', '--test-mode', '--data-dir', dir], { io: { isTTY: false, stderr } })).resolves.toBe(1);
    expect(stderr.mock.calls.flat().join('')).toMatch(/23.*22.*m90/);
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
  } finally {
    fs.unlinkSync(dbPath);
    fs.unlinkSync(marker);
    fs.rmdirSync(path.dirname(dbPath));
    fs.rmdirSync(dir);
  }
  expect(formatCliHelp()).toMatch(/m90 \/ mile90/);
  expect(formatCliHelp()).not.toMatch(/jiushililu|\bjsll\b|无法解密/);
});

test('沙箱直跑重试只接收受拦截的原始记录，确认后持有会话租约执行', async () => {
  const session = { id: 'session', workspaceRoot: 'D:/workspace', permissionMode: 'ask' };
  const tool = {
    id: 'message', role: 'tool', toolName: 'run_command', turnId: 'turn',
    content: JSON.stringify({ input: { command: 'echo hello' }, output: { sandboxBlocked: true } }),
  };
  const lease = { acquired: true, lease: { holderProcessId: 'cli', expiresAt: '2099-01-01' } };
  const execute = vi.fn(async () => ({ ok: true, stdout: 'hello', exitCode: 0, sandboxMode: 'direct' }));
  const acquire = vi.fn(() => lease);
  const release = vi.fn();
  const runtime = {
    storage: { getSession: () => session, listMessages: () => [tool], acquireSessionLease: acquire, releaseSessionLease: release },
    service: { processId: 'cli', executeCommandDirect: execute },
  } as unknown as HostAppRuntime;

  await expect(retrySandboxCommand(runtime, 'session', 'message', async () => false))
    .rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
  expect(acquire).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  await expect(retrySandboxCommand(runtime, 'session', 'message', async () => true))
    .resolves.toMatchObject({ ok: true, output: 'hello', sandboxMode: 'direct' });
  expect(execute).toHaveBeenCalledWith({ command: 'echo hello', cwd: session.workspaceRoot }, expect.objectContaining({ sessionId: 'session', turnId: 'turn' }));
  expect(acquire.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[0]!);
  expect(release).toHaveBeenCalledWith({ sessionId: 'session', leaseToken: expect.any(String) });
  tool.content = JSON.stringify({ input: { command: '[REDACTED]' }, output: { sandboxBlocked: true } });
  await expect(retrySandboxCommand(runtime, 'session', 'message', async () => true))
    .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(execute).toHaveBeenCalledTimes(1);
});

test('CLI 只有在本轮租约获取成功后才写共享会话权限', async () => {
  const session = { id: 'session', workspaceRoot: 'D:/workspace', permissionMode: 'ask' };
  const desktopLease = {
    sessionId: session.id, holderProcessId: 'desktop', leaseToken: 'desktop-token',
    acquiredAt: '2026-12-06', heartbeatAt: '2026-12-06', expiresAt: '2099-01-01',
  };
  let heldByDesktop = true;
  let fenced = false;
  const update = vi.fn((_id: string, permissionMode: string) => {
    expect(fenced).toBe(true);
    session.permissionMode = permissionMode;
    return session;
  });
  const storage = {
    acquireSessionLease: (input: AcquireLeaseInput): LeaseAcquireResult => heldByDesktop
      ? { acquired: false, conflict: desktopLease }
      : { acquired: true, recoveredStaleRun: false, lease: { ...desktopLease, ...input } },
    withSessionLease: (_id: string, token: string, apply: () => void) => {
      expect(token).toBe('turn-token');
      fenced = true;
      try { apply(); } finally { fenced = false; }
    },
  };
  const runtime = {
    storage,
    getSettings: () => DEFAULT_HOST_APP_SETTINGS,
    service: {
      processId: 'cli',
      getSession: () => session,
      subscribe: () => () => {},
      setPermissionMode: update,
      async send() {
        await Promise.resolve();
        const result = storage.acquireSessionLease({ sessionId: session.id, holderProcessId: 'cli', leaseToken: 'turn-token', ttlMs: 30_000 });
        if (!result.acquired) throw leaseConflict(session.id, result.conflict.holderProcessId, result.conflict.expiresAt);
        expect(session.permissionMode).toBe('readOnly');
        return { turn: { id: 'turn', status: 'completed' }, usage: {}, assistantMessage: null };
      },
    },
  } as unknown as SessionRunnerRuntime;
  const runner = new SessionRunner({ runtime, interactive: true });
  const input = { sessionId: session.id, prompt: 'hello', permissionMode: 'readOnly' as const, providerId: 'local', modelId: 'model' };
  await expect(runner.run(input)).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
  expect(update).not.toHaveBeenCalled();
  expect(session.permissionMode).toBe('ask');
  heldByDesktop = false;
  await expect(runner.run(input)).resolves.toMatchObject({ status: 'completed' });
  expect(update).toHaveBeenCalledExactlyOnceWith(session.id, 'readOnly');
});
