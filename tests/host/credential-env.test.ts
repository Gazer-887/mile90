import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { EnvCredentialPort } from '../../src/host/credential-cli.js';
import {
  SafeStorageCredentialPort,
  type SafeStorageLike,
} from '../../src/host/credential-desktop.js';
import { sanitizeChildEnv } from '../../src/host/env-sanitizer.js';

function createFakeSafeStorage(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString(plainText: string): Buffer {
      // 测试专用可逆伪密文，绝不与明文相等
      const raw = Buffer.from(plainText, 'utf8');
      const xor = Buffer.from(raw.map((b, idx) => b ^ ((0x5a + idx) & 0xff)));
      return Buffer.concat([Buffer.from('FAKE_ENC_V1:', 'utf8'), xor]);
    },
    decryptString(encrypted: Buffer): string {
      const prefix = Buffer.from('FAKE_ENC_V1:', 'utf8');
      assert.ok(encrypted.subarray(0, prefix.length).equals(prefix));
      const body = encrypted.subarray(prefix.length);
      const plain = Buffer.from(body.map((b, idx) => b ^ ((0x5a + idx) & 0xff)));
      return plain.toString('utf8');
    },
  };
}

test('SafeStorageCredentialPort fake roundtrip、路径防遍历、原子落盘与无明文 fallback', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-cred-'));
  try {
    const credDir = path.join(tmp, 'credentials');
    const port = new SafeStorageCredentialPort({
      credentialsDir: credDir,
      safeStorage: createFakeSafeStorage(true),
    });

    assert.equal(await port.hasKey('deepseek'), false);
    assert.equal(await port.getKey('deepseek'), null);

    const fakeSecret = ['sk', 'fake', 'roundtrip', '12345678'].join('-');
    await port.setKey('deepseek', fakeSecret);

    assert.equal(await port.hasKey('deepseek'), true);
    assert.equal(await port.getKey('deepseek'), fakeSecret);

    // 确认磁盘文件只包含密文，绝不含明文片段
    const diskContent = fs.readFileSync(
      path.join(credDir, 'deepseek.cred.json'),
      'utf8',
    );
    assert.equal(diskContent.includes(fakeSecret), false);
    assert.equal(diskContent.includes('roundtrip'), false);

    await port.deleteKey('deepseek');
    assert.equal(await port.hasKey('deepseek'), false);
    assert.equal(await port.getKey('deepseek'), null);

    // 路径遍历与系统保留名拒绝
    for (const badId of ['../outside', 'a/b', 'a\\b', 'CON', 'NUL', '..']) {
      await assert.rejects(
        () => port.setKey(badId, 'sk-123456'),
        (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
      );
    }

    // safeStorage 不可用时拒绝明文 fallback
    const unavailablePort = new SafeStorageCredentialPort({
      credentialsDir: credDir,
      safeStorage: createFakeSafeStorage(false),
    });
    await assert.rejects(
      () => unavailablePort.setKey('deepseek', 'sk-no-fallback'),
      (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('EnvCredentialPort 仅显式读 DEEPSEEK_API_KEY，不伪装共享 Electron safeStorage', async () => {
  const port = new EnvCredentialPort({
    DEEPSEEK_API_KEY: '  sk-cli-env-test-001  ',
  });

  assert.equal(await port.hasKey('deepseek'), true);
  assert.equal(await port.getKey('deepseek'), 'sk-cli-env-test-001');
  assert.equal(await port.hasKey('other-provider'), false);

  await assert.rejects(
    () => port.setKey('deepseek', 'sk-cannot-persist'),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
  );
  await assert.rejects(
    () => port.deleteKey('deepseek'),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
  );
});

test('sanitizeChildEnv 从允许名单净化并由真实子进程验证不泄露敏感变量', () => {
  const fakeSecret = ['sk', 'fake', 'env', '99999999'].join('-');
  const cleanEnv = sanitizeChildEnv({
    sourceEnv: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      DEEPSEEK_API_KEY: fakeSecret,
      OPENAI_API_KEY: ['sk', 'openai', 'leak', '0000'].join('-'),
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      MY_AUTH_TOKEN: 'tok-123',
      DB_PASSWORD: 'pw-123',
      USER_CREDENTIAL: ['cred', 'fake', '0000'].join('-'),
      APIVAULT_DIR: 'C:\\mock-secrets\\api_database.env',
      NODE_OPTIONS: '--require evil.js',
      ELECTRON_RUN_AS_NODE: '1',
      JIUSHILILU_DATA_DIR: 'C:\\mock-data\\Mile90Data',
    },
    knownSecrets: [fakeSecret],
  });

  assert.equal(cleanEnv.DEEPSEEK_API_KEY, undefined);
  assert.equal(cleanEnv.OPENAI_API_KEY, undefined);
  assert.equal(cleanEnv.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(cleanEnv.MY_AUTH_TOKEN, undefined);
  assert.equal(cleanEnv.DB_PASSWORD, undefined);
  assert.equal(cleanEnv.USER_CREDENTIAL, undefined);
  assert.equal(cleanEnv.APIVAULT_DIR, undefined);
  assert.equal(cleanEnv.NODE_OPTIONS, undefined);
  assert.equal(cleanEnv.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(cleanEnv.JIUSHILILU_DATA_DIR, undefined);
  assert.ok(cleanEnv.PATH);
  assert.equal(cleanEnv.TERM, 'xterm-256color');

  // 真实子进程环境断言
  const childStdout = execFileSync(
    process.execPath,
    [
      '-e',
      'console.log(JSON.stringify({ key: process.env.DEEPSEEK_API_KEY ?? null, token: process.env.MY_AUTH_TOKEN ?? null, hasPath: Boolean(process.env.PATH) }))',
    ],
    { env: cleanEnv, encoding: 'utf8' },
  );
  const parsed = JSON.parse(childStdout.trim()) as {
    key: string | null;
    token: string | null;
    hasPath: boolean;
  };
  assert.equal(parsed.key, null);
  assert.equal(parsed.token, null);
  assert.equal(parsed.hasPath, true);
});
