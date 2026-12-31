import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  compareSemVer,
  computeUpdateSignerKeyId,
  isNewerVersion,
  isStrictSemVer,
  normalizeUpdatePublicKeyPem,
  serializeUpdateManifestPayload,
  updateManifestSchema,
  verifyUpdateManifest,
  type UpdateManifest,
} from '../../src/shared/update-manifest.js';

function generateFixtureKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKeyPem: normalizeUpdatePublicKeyPem(publicKey),
    privateKey,
  };
}

async function signManifest(
  overrides: Partial<Omit<UpdateManifest, 'signature'>> = {},
  keyForId = (pem: string) => pem,
): Promise<{ manifest: UpdateManifest; publicKeyPem: string }> {
  const { publicKeyPem, privateKey } = generateFixtureKeys();
  const unsigned: UpdateManifest = {
    schemaVersion: 1,
    keyId: await computeUpdateSignerKeyId(keyForId(publicKeyPem)),
    version: '1.0.0',
    platform: 'win32',
    arch: 'x64',
    artifact: 'setup',
    size: 1024,
    sha256: 'a'.repeat(64),
    url: 'https://example.invalid/Jiushililu-Setup-1.0.0-x64.exe',
    releaseNotes: '离线更新链验证',
    signature: '',
    ...overrides,
  };
  const signature = crypto
    .sign(null, Buffer.from(serializeUpdateManifestPayload(unsigned)), privateKey)
    .toString('base64');
  return { manifest: { ...unsigned, signature }, publicKeyPem };
}

describe('严格 SemVer 合同', () => {
  it('正式版高于预发布版，非法版本不判为新版', () => {
    expect(isNewerVersion('1.0.0', '1.0.0-rc.1')).toBe(true);
    expect(isNewerVersion('1.0.0-rc.1', '1.0.0')).toBe(false);
    expect(isNewerVersion('not-a-version', '1.0.0')).toBe(false);
    expect(isNewerVersion('1.0.0', 'not-a-version')).toBe(false);
    expect(isNewerVersion('v1.0.0', '1.0.0')).toBe(false);
    expect(isNewerVersion('01.0.0', '1.0.0')).toBe(false);
  });

  it('遵循 SemVer 预发布与构建元数据优先级', () => {
    expect(compareSemVer('1.0.0-rc.10', '1.0.0-rc.2')).toBe(1);
    expect(compareSemVer('1.0.0-1', '1.0.0-alpha')).toBe(-1);
    expect(compareSemVer('1.0.0+build.1', '1.0.0+build.2')).toBe(0);
    expect(compareSemVer('1.0.0-rc.1', '1.0.0-rc.1')).toBe(0);
    expect(isStrictSemVer('1.0.0-01')).toBe(false);
    expect(isStrictSemVer('1.0.0+build.1')).toBe(true);
  });

  it('拒绝末尾换行', () => {
    expect(isNewerVersion('2.0.0\n', '1.0.0')).toBe(false);
  });

  it('精确比较大整数版本号', () => {
    expect(compareSemVer('1.0.0-9007199254740992.z', '1.0.0-9007199254740993.a')).toBe(-1);
    expect(compareSemVer('9007199254740993.0.0', '9007199254740992.0.0')).toBe(1);
    expect(compareSemVer('9007199254740993.0.0+001', '9007199254740993.0.0+002')).toBe(0);
  });
});

describe('离线更新清单与 Ed25519 验签', () => {
  it('合法清单通过验签并报告 keyId', async () => {
    const { manifest, publicKeyPem } = await signManifest();
    await expect(verifyUpdateManifest(manifest, [publicKeyPem])).resolves.toEqual({
      valid: true,
      reason: 'verified',
      keyId: manifest.keyId,
    });
  });

  it('keyId 既用于查找信任锚，也进入签名载荷', async () => {
    const { manifest, publicKeyPem } = await signManifest({ keyId: '0'.repeat(16) });
    const keyId = crypto.createHash('sha256').update(publicKeyPem, 'utf8').digest('hex').slice(0, 16);
    expect(await computeUpdateSignerKeyId(`\r\n${publicKeyPem.replaceAll('\n', '\r\n')}\r\n`)).toBe(keyId);
    await expect(verifyUpdateManifest({ ...manifest, keyId }, [publicKeyPem])).resolves.toMatchObject({
      valid: false, reason: 'invalid-signature', keyId,
    });
  });

  it('匹配 keyId 的错误公钥失败关闭', async () => {
    const badKey = '-----BEGIN PUBLIC KEY-----\ninvalid\n-----END PUBLIC KEY-----';
    const keyId = await computeUpdateSignerKeyId(badKey);
    const { manifest } = await signManifest({ keyId });
    await expect(verifyUpdateManifest(manifest, [badKey])).resolves.toMatchObject({
      valid: false, reason: 'invalid-signature', keyId,
    });
  });

  it('信任锚要求完整的公钥 PEM', async () => {
    const withoutMarkers = (pem: string) => pem.split('\n')[1];
    const { manifest, publicKeyPem } = await signManifest({}, withoutMarkers);
    await expect(verifyUpdateManifest(manifest, [withoutMarkers(publicKeyPem)])).resolves.toMatchObject({
      valid: false, reason: 'invalid-signature',
    });
  });

  it.each([
    ['version', { version: '1.0.1' }],
    ['url', { url: 'https://example.invalid/other.exe' }],
    ['sha256', { sha256: 'b'.repeat(64) }],
    ['size', { size: 1025 }],
    ['platform', { platform: 'linux' }],
    ['arch', { arch: 'arm64' }],
    ['artifact', { artifact: 'portable' }],
    ['releaseNotes', { releaseNotes: null }],
    ['keyId', { keyId: '0'.repeat(16) }],
  ] as const)('篡改 %s 后验签失败', async (_name, patch) => {
    const { manifest, publicKeyPem } = await signManifest();
    await expect(verifyUpdateManifest(manifest, [publicKeyPem])).resolves.toMatchObject({ valid: true });
    const result = await verifyUpdateManifest({ ...manifest, ...patch }, [publicKeyPem]);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('keyId' in patch ? 'untrusted-key' : 'invalid-signature');
  });

  it('篡改签名字节后验签失败', async () => {
    const { manifest, publicKeyPem } = await signManifest();
    const signature = `${manifest.signature[0] === 'A' ? 'B' : 'A'}${manifest.signature.slice(1)}`;
    const result = await verifyUpdateManifest({ ...manifest, signature }, [publicKeyPem]);
    expect(result).toMatchObject({ valid: false, reason: 'invalid-signature' });
  });

  it('错误公钥与空信任锚分别返回 untrusted-key 和 no-trusted-keys', async () => {
    const { manifest } = await signManifest();
    const wrong = generateFixtureKeys();
    await expect(verifyUpdateManifest(manifest, [wrong.publicKeyPem])).resolves.toMatchObject({
      valid: false,
      reason: 'untrusted-key',
    });
    await expect(verifyUpdateManifest(manifest, [])).resolves.toMatchObject({
      valid: false,
      reason: 'no-trusted-keys',
    });
  });

  it('严格拒绝未知字段、非 HTTPS 与非法签名形状', async () => {
    const { manifest, publicKeyPem } = await signManifest();
    expect(updateManifestSchema.safeParse({ ...manifest, extra: true }).success).toBe(false);
    expect(updateManifestSchema.safeParse({ ...manifest, url: 'http://example.invalid/a.exe' }).success).toBe(false);
    expect(updateManifestSchema.safeParse({ ...manifest, signature: 'not-base64' }).success).toBe(false);
    await expect(verifyUpdateManifest({ ...manifest, extra: true }, [publicKeyPem])).resolves.toMatchObject({
      valid: false,
      reason: 'invalid-manifest',
    });
  });

  it('JSON 字段顺序不影响验签', async () => {
    const { manifest, publicKeyPem } = await signManifest();
    const reordered = Object.fromEntries(Object.entries(manifest).reverse());
    await expect(verifyUpdateManifest(reordered, [publicKeyPem])).resolves.toMatchObject({
      valid: true,
      reason: 'verified',
    });
  });

  it.each([
    { url: 'https:example.invalid/a.exe' },
    { url: 'https://@example.invalid/a.exe' },
    { url: 'https://example.invalid/a.exe#' },
    { url: ' https://example.invalid/a.exe' },
    { url: 'https://example.invalid\\a.exe' },
    { size: Number.MAX_SAFE_INTEGER + 1 },
    { releaseNotes: '中'.repeat(20_001) },
    { schemaVersion: 2 },
  ])('从验签入口拒绝不符合字段约束的清单 %#', async (patch) => {
    const { manifest, publicKeyPem } = await signManifest();
    await expect(verifyUpdateManifest(manifest, [publicKeyPem])).resolves.toMatchObject({ valid: true });
    await expect(verifyUpdateManifest({ ...manifest, ...patch }, [publicKeyPem])).resolves.toMatchObject({
      valid: false, reason: 'invalid-manifest',
    });
  });

  it('拒绝解码结果相同的非规范签名，并在坏信任锚后继续查找', async () => {
    const { manifest, publicKeyPem } = await signManifest();
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const alias = `${manifest.signature.slice(0, 85)}${alphabet[alphabet.indexOf(manifest.signature[85]!) + 1]}==`;
    expect(Buffer.from(alias, 'base64')).toEqual(Buffer.from(manifest.signature, 'base64'));
    const malformed = '-----BEGIN PUBLIC KEY-----\ninvalid\n-----END PUBLIC KEY-----';
    const keys = [malformed, publicKeyPem.replaceAll('\n', '\r\n')];
    await expect(verifyUpdateManifest(manifest, keys)).resolves.toMatchObject({ valid: true });
    await expect(verifyUpdateManifest({ ...manifest, signature: alias }, keys)).resolves.toMatchObject({
      valid: false, reason: 'invalid-manifest',
    });
  });
});
