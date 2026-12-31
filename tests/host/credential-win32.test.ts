import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import type { CredentialPort } from '../../src/core/ports.js';
import {
  CompositeCredentialPort,
  SharedWin32CredentialPort,
  Win32CredManCredentialPort,
  buildWin32CredentialTarget,
  computeDataDirCredentialScope,
  type PowerShellExecutionResult,
  type PowerShellRunner,
} from '../../src/host/credential-win32.js';

class FakeCredentialPort implements CredentialPort {
  readonly keys = new Map<string, string>();
  readonly gets: string[] = [];
  readonly sets: string[] = [];
  readonly deletes: string[] = [];
  getError: Error | null = null;
  setError: Error | null = null;
  deleteError: Error | null = null;

  async hasKey(providerId: string): Promise<boolean> {
    return this.keys.has(providerId);
  }

  async getKey(providerId: string): Promise<string | null> {
    this.gets.push(providerId);
    if (this.getError) throw this.getError;
    return this.keys.get(providerId) ?? null;
  }

  async setKey(providerId: string, apiKey: string): Promise<void> {
    this.sets.push(providerId);
    if (this.setError) throw this.setError;
    this.keys.set(providerId, apiKey);
  }

  async deleteKey(providerId: string): Promise<void> {
    this.deletes.push(providerId);
    if (this.deleteError) throw this.deleteError;
    this.keys.delete(providerId);
  }
}

function createMockCredManStore(hasLegacyFile: (target: string) => boolean = () => false): {
  runner: PowerShellRunner;
  scripts: Array<{ script: string; stdin: string | undefined }>;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
  const scripts: Array<{ script: string; stdin: string | undefined }> = [];
  const decodeTarget = (script: string): string => {
    const match = script.match(/FromBase64String\('([^']*)'\)/);
    assert.ok(match, '脚本必须内嵌 base64 目标名');
    return Buffer.from(match[1]!, 'base64').toString('utf8');
  };
  const runner: PowerShellRunner = async (script, stdin, timeoutMs) => {
    assert.equal(timeoutMs > 0, true);
    scripts.push({ script, stdin });
    const target = decodeTarget(script);
    const result = (stdout: string): PowerShellExecutionResult => ({
      code: 0,
      stdout,
      stderr: '',
    });
    if (script.includes('[System.IO.File]::Exists($legacyPath)')) {
      if (!store.has(target) && hasLegacyFile(target) && stdin) store.set(target, stdin);
      const value = store.get(target);
      return result(value ? `FOUND ${Buffer.from(value).toString('base64')}` : 'MISS');
    }
    if (script.includes('[Mile90CredMan]::Read($target)')) {
      const value = store.get(target);
      return result(value ? `FOUND ${Buffer.from(value, 'utf8').toString('base64')}` : 'MISS');
    }
    if (script.includes('[Mile90CredMan]::Write(')) {
      store.set(target, stdin ?? '');
      return result('OK');
    }
    if (script.includes('[Mile90CredMan]::Delete($target)')) {
      store.delete(target);
      return result('OK');
    }
    return { code: 1, stdout: '', stderr: '未识别的动作' };
  };
  return { runner, scripts, store };
}

test('数据目录作用域稳定：大小写归一、不同路径隔离、目标名带前缀与 provider', () => {
  const base = path.resolve(os.tmpdir(), 'mile90-scope-test');
  const scopeA = computeDataDirCredentialScope(base);
  const scopeUpper = computeDataDirCredentialScope(base.toUpperCase());
  const scopeOther = computeDataDirCredentialScope(path.resolve(os.tmpdir(), 'mile90-scope-test-2'));

  assert.match(scopeA, /^[0-9a-f]{12}$/);
  assert.equal(scopeA, scopeUpper, 'Windows 路径不区分大小写，作用域必须一致');
  assert.notEqual(scopeA, scopeOther, '不同数据目录必须隔离凭据');

  assert.equal(
    buildWin32CredentialTarget({ scope: scopeA, providerId: 'deepseek' }),
    `mile90:${scopeA}:deepseek`,
  );
  assert.throws(
    () => buildWin32CredentialTarget({ scope: 'not-hex', providerId: 'deepseek' }),
    (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
  );
  assert.throws(
    () => buildWin32CredentialTarget({ scope: scopeA, providerId: '../escape' }),
    (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
  );
});

test.skipIf(process.platform !== 'win32')('数据目录联接与真实路径共用凭证作用域', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mile90-scope-alias-'));
  try {
    const real = path.join(root, 'real');
    const alias = path.join(root, 'alias');
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias, 'junction');
    assert.equal(computeDataDirCredentialScope(alias), computeDataDirCredentialScope(real));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Win32 凭证失败只报告退出码，不传递子进程载荷或异常内容', async () => {
  const value = 'fake-credential-for-error-test';
  const encoded = Buffer.from(value).toString('base64');
  const port = new Win32CredManCredentialPort({
    baseDataDir: os.tmpdir(),
    platform: 'win32',
    runner: async (_script, stdin) => {
      if (stdin) throw new Error(value);
      return { code: 1, stdout: 'FOUND ' + encoded, stderr: value };
    },
  });
  for (const operation of [() => port.getKey('test'), () => port.setKey('test', value)]) {
    await assert.rejects(operation, (error: unknown) => {
      assert.ok(isCoreError(error));
      assert.equal(error.code, 'UNSUPPORTED');
      assert.ok(!error.message.includes(value));
      assert.ok(!error.message.includes(encoded));
      return true;
    });
  }
});

test('桌面迁移旧凭证后，CLI 更新和删除均立即对桌面生效', async () => {
  const legacy = new FakeCredentialPort();
  const { runner, store } = createMockCredManStore((target) => legacy.keys.has(target.split(':').at(-1)!));
  const options = { baseDataDir: os.tmpdir(), platform: 'win32' as const, runner };
  const desktop = new SharedWin32CredentialPort(new Win32CredManCredentialPort(options), {
    getKey: legacy.getKey.bind(legacy),
    deleteKey: legacy.deleteKey.bind(legacy),
    legacyPathFor: (id) => path.join(os.tmpdir(), id + '.cred.json'),
  });
  const cliStore = new Win32CredManCredentialPort(options);
  const cli = new SharedWin32CredentialPort(cliStore, { deleteKey: legacy.deleteKey.bind(legacy) });

  await legacy.setKey('existing', 'legacy-value');
  assert.equal(await desktop.getKey('existing'), 'legacy-value');
  assert.equal(await cli.getKey('existing'), 'legacy-value');
  assert.equal(legacy.keys.has('existing'), false);

  await legacy.setKey('existing', 'outdated-copy');
  await cli.setKey('existing', 'rotated-value');
  assert.equal(await desktop.getKey('existing'), 'rotated-value');
  await legacy.setKey('existing', 'outdated-copy');
  await cli.deleteKey('existing');
  assert.equal(store.has(cliStore.targetNameFor('existing')), false);
  assert.equal(await desktop.getKey('existing'), null);
  assert.equal(legacy.keys.has('existing'), false);
});

test('旧凭证解密后收到并发更新或删除时，待迁移副本不会覆盖系统库', async () => {
  const legacy = new FakeCredentialPort();
  const { runner } = createMockCredManStore((target) => legacy.keys.has(target.split(':').at(-1)!));
  const store = new Win32CredManCredentialPort({ baseDataDir: os.tmpdir(), platform: 'win32', runner });
  const cli = new SharedWin32CredentialPort(store, { deleteKey: legacy.deleteKey.bind(legacy) });
  const desktop = new SharedWin32CredentialPort(store, {
    async getKey(id) {
      const previous = await legacy.getKey(id);
      if (id === 'rotate') await cli.setKey(id, 'new-value');
      else await cli.deleteKey(id);
      return previous;
    },
    deleteKey: legacy.deleteKey.bind(legacy),
    legacyPathFor: (id) => path.join(os.tmpdir(), id + '.cred.json'),
  });
  await legacy.setKey('rotate', 'legacy-value');
  await legacy.setKey('revoke', 'legacy-value');
  assert.equal(await desktop.getKey('rotate'), 'new-value');
  assert.equal(await cli.getKey('rotate'), 'new-value');
  assert.equal(await desktop.getKey('revoke'), null);
  assert.equal(await cli.hasKey('revoke'), false);
});

test('CompositeCredentialPort：读取按序回退、写主存储并尽力镜像、镜像失败不阻断', async () => {
  const first = new FakeCredentialPort();
  const second = new FakeCredentialPort();
  const mirror = new FakeCredentialPort();

  first.keys.set('shared', 'from-first');
  second.keys.set('shared', 'from-second');
  second.keys.set('only-second', 'fallback');

  const composite = new CompositeCredentialPort({
    readPorts: [first, second],
    writePort: first,
    mirrorPorts: [mirror],
  });

  assert.equal(await composite.getKey('shared'), 'from-first');
  assert.deepEqual(second.gets, [], '第一读取源命中后不应继续探测');

  assert.equal(await composite.getKey('only-second'), 'fallback');
  assert.equal(await composite.hasKey('only-second'), true);
  assert.equal(await composite.hasKey('missing'), false);

  first.getError = new Error('first read broken');
  assert.equal(await composite.getKey('only-second'), 'fallback', '读取源故障应回退到下一个');
  first.getError = null;

  await composite.setKey('mirrored', 'secret-value');
  assert.equal(first.keys.get('mirrored'), 'secret-value');
  assert.equal(mirror.keys.get('mirrored'), 'secret-value');

  mirror.setError = new Error('mirror unavailable');
  const mirrorErrors: string[] = [];
  const tolerant = new CompositeCredentialPort({
    readPorts: [first],
    writePort: first,
    mirrorPorts: [mirror],
    onMirrorError: (_error, operation) => mirrorErrors.push(operation),
  });
  await tolerant.setKey('mirror-fail', 'still-saved');
  assert.equal(first.keys.get('mirror-fail'), 'still-saved');
  assert.deepEqual(mirrorErrors, ['set'], '镜像失败只观察、不阻断主写入');

  mirror.setError = null;
  await composite.deleteKey('mirrored');
  assert.equal(first.keys.has('mirrored'), false, '主删除必须发生');
  assert.equal(mirror.keys.has('mirrored'), false, '镜像删除尽力同步');

  const readOnly = new CompositeCredentialPort({ readPorts: [first] });
  await assert.rejects(
    () => readOnly.setKey('x', 'y'),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
  );
  await assert.rejects(
    () => readOnly.deleteKey('x'),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
  );
});

test('Win32CredManCredentialPort：非 Win32 读取降级、写入明确 UNSUPPORTED', async () => {
  const store = createMockCredManStore();
  let calls = 0;
  const port = new Win32CredManCredentialPort({
    baseDataDir: path.join(os.tmpdir(), 'mile90-non-win32'),
    platform: 'linux',
    runner: async (...args) => {
      calls += 1;
      return store.runner(...args);
    },
  });

  assert.equal(port.isSupported(), false);
  assert.equal(await port.hasKey('deepseek'), false);
  assert.equal(await port.getKey('deepseek'), null);
  await assert.rejects(
    () => port.setKey('deepseek', 'sk-never-sent'),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
  );
  await assert.rejects(
    () => port.deleteKey('deepseek'),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
  );
  assert.equal(calls, 0, '非 Win32 不应拉起 PowerShell');
});

test('Win32CredManCredentialPort：脚本参数拼装、往返与错误脱敏（注入执行器）', async () => {
  const { runner, scripts, store } = createMockCredManStore();
  const baseDataDir = path.join(os.tmpdir(), 'mile90-mock-roundtrip');
  const port = new Win32CredManCredentialPort({
    baseDataDir,
    targetPrefix: 'mile90test',
    platform: 'win32',
    persist: 'enterprise',
    runner,
  });
  const scope = computeDataDirCredentialScope(baseDataDir);
  const target = `mile90test:${scope}:deepseek`;

  assert.equal(await port.hasKey('deepseek'), false);
  assert.equal(await port.getKey('deepseek'), null);

  const secret = ['sk', 'mock', 'credman', crypto.randomUUID()].join('-');
  await port.setKey('deepseek', secret);
  assert.equal(store.get(target), secret);
  assert.equal(await port.hasKey('deepseek'), true);
  assert.equal(await port.getKey('deepseek'), secret);
  await port.deleteKey('deepseek');
  assert.equal(await port.hasKey('deepseek'), false);

  const writeScript = scripts.find((item) => item.script.includes('[Mile90CredMan]::Write('));
  assert.ok(writeScript);
  assert.equal(writeScript!.script.includes('CredWriteW'), true, '脚本必须调用 CredWriteW');
  assert.equal(writeScript!.script.includes('CRED_PERSIST'), false, '常量应在 C# 内定义，不出现在脚本正文');
  assert.equal(
    /Write\(\$target, \[System\.Text\.Encoding\]::UTF8\.GetBytes\(\$secret\), 3\)/.test(
      writeScript!.script,
    ),
    true,
    'enterprise 持久化档位应以 3 传给 CredWriteW',
  );
  assert.equal(writeScript!.script.includes(secret), false, '密钥绝不能出现在命令行脚本里');
  assert.equal(writeScript!.stdin, secret, '密钥只经 stdin 送入');

  // 错误里出现密钥时必须脱敏，绝不能让调用方/日志拿到明文。
  const leaky = new Win32CredManCredentialPort({
    baseDataDir,
    targetPrefix: 'mile90test',
    platform: 'win32',
    runner: async (_script, stdin) => ({
      code: 1,
      stdout: '',
      stderr: `CredWriteW failed for ${stdin ?? ''} / ${Buffer.from(stdin ?? '', 'utf8').toString('base64')}`,
    }),
  });
  await assert.rejects(
    () => leaky.setKey('deepseek', secret),
    (err) => {
      const message = err instanceof Error ? err.message : String(err);
      return isCoreError(err) && err.code === 'UNSUPPORTED' && !message.includes(secret);
    },
  );
});

test.skipIf(process.platform !== 'win32')(
  'Win32 凭据管理器真实往返（唯一测试前缀，finally 清理）',
  { timeout: 120_000 },
  async () => {
    const providerId = `test${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const port = new Win32CredManCredentialPort({
      baseDataDir: path.join(os.tmpdir(), 'mile90-live-roundtrip'),
      targetPrefix: 'mile90test',
      scope: '0123456789ab',
    });
    const secret = ['sk', '测试', 'credman', crypto.randomUUID()].join('-');
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mile90-live-migrate-'));
    const legacyPath = path.join(legacyDir, 'legacy.cred.json');
    try {
      await port.deleteKey(providerId);
      assert.equal(await port.hasKey(providerId), false);
      fs.writeFileSync(legacyPath, 'legacy-envelope-fixture');
      assert.equal(await port.migrateKey(providerId, secret, legacyPath), secret);
      await port.setKey(providerId, secret);
      assert.equal(await port.migrateKey(providerId, 'stale-fixture', legacyPath), secret);
      assert.equal(await port.hasKey(providerId), true);
      assert.equal(await port.getKey(providerId), secret);
      fs.rmSync(legacyPath);
      await port.deleteKey(providerId);
      assert.equal(await port.migrateKey(providerId, secret, legacyPath), null);
      assert.equal(await port.hasKey(providerId), false);
    } finally {
      try {
        await port.deleteKey(providerId);
      } catch {
        // 清理失败不覆盖真实断言
      }
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  },
);

test('真实临时目录作用域与目标名可复现（回归：scope 不能依赖调用时机）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mile90-scope-'));
  try {
    const first = computeDataDirCredentialScope(root);
    const second = computeDataDirCredentialScope(path.join(root, '.'));
    assert.equal(first, second);
    assert.equal(first.length, 12);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
