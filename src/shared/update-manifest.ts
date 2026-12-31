import { z } from 'zod';
import semver from 'semver';

export const UPDATE_MANIFEST_SCHEMA_VERSION = 1 as const;
export const UPDATE_MANIFEST_SIGNATURE_DOMAIN = 'jsll-update-manifest:v1:';
export const UPDATE_MANIFEST_MAX_RELEASE_NOTES_LENGTH = 20_000;

const STRICT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isStrictSemVer(version: string): boolean {
  return typeof version === 'string' && STRICT_SEMVER_RE.test(version);
}

export function compareSemVer(candidate: string, current: string): -1 | 0 | 1 | null {
  if (typeof candidate !== 'string' || typeof current !== 'string') return null;
  const left = STRICT_SEMVER_RE.exec(candidate);
  const right = STRICT_SEMVER_RE.exec(current);
  if (!left || !right) return null;

  const leftPre = left[4]?.split('.') ?? [];
  const rightPre = right[4]?.split('.') ?? [];
  const leftCore = left.slice(1, 4);
  const rightCore = right.slice(1, 4);
  // node-semver 的核心号有长度与整数上限，长数字预发布标识会被转成 Number。
  if (semver.valid(candidate) && semver.valid(current) &&
    ![...leftPre, ...rightPre].some((identifier) => /^\d{16,}$/.test(identifier))) {
    return semver.compare(candidate, current) as -1 | 0 | 1;
  }

  return compareIdentifiers(leftCore, rightCore) || compareIdentifiers(leftPre, rightPre, true);
}

function compareIdentifiers(left: string[], right: string[], prerelease = false): -1 | 0 | 1 {
  if (prerelease && (left.length === 0 || right.length === 0)) {
    return left.length === right.length ? 0 : left.length === 0 ? 1 : -1;
  }
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === b) continue;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    if (aNumeric && a.length !== b.length) return a.length < b.length ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const compared = compareSemVer(candidate, current);
  return compared !== null && compared > 0;
}

function isAllowedHttpsUrl(rawUrl: string): boolean {
  // URL 会丢弃部分控制字符，签名字段须保存实际解析的地址。
  // eslint-disable-next-line no-control-regex
  if (!/^https:\/\/[^/@?#]+(?=[/?]|$)/i.test(rawUrl) || /[\s\u0000-\u001f\u007f\\#]/u.test(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.hash;
  } catch {
    return false;
  }
}

export const updateManifestSchema = z
  .object({
    schemaVersion: z.literal(UPDATE_MANIFEST_SCHEMA_VERSION),
    keyId: z.string().regex(/^[0-9a-f]{16}$/),
    version: z.string().refine(isStrictSemVer),
    platform: z.enum(['win32', 'darwin', 'linux']),
    arch: z.enum(['x64', 'arm64']),
    artifact: z.enum(['setup', 'portable']),
    size: z.number().int().positive().safe(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    url: z.string().refine(isAllowedHttpsUrl),
    releaseNotes: z.string().max(UPDATE_MANIFEST_MAX_RELEASE_NOTES_LENGTH).nullable(),
    signature: z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]==$/),
  })
  .strict();

export type UpdateManifest = z.infer<typeof updateManifestSchema>;

export type UpdateManifestVerificationReason =
  | 'verified'
  | 'invalid-manifest'
  | 'no-trusted-keys'
  | 'untrusted-key'
  | 'invalid-signature';

export interface UpdateManifestVerificationResult {
  valid: boolean;
  reason: UpdateManifestVerificationReason;
  keyId: string | null;
}

export function normalizeUpdatePublicKeyPem(publicKeyPem: string): string {
  return publicKeyPem.replace(/\r\n/g, '\n').trim();
}

export function serializeUpdateManifestPayload(manifest: UpdateManifest): Uint8Array {
  const unsigned = {
    schemaVersion: manifest.schemaVersion,
    keyId: manifest.keyId,
    version: manifest.version,
    platform: manifest.platform,
    arch: manifest.arch,
    artifact: manifest.artifact,
    size: manifest.size,
    sha256: manifest.sha256,
    url: manifest.url,
    releaseNotes: manifest.releaseNotes,
  };
  return new TextEncoder().encode(
    `${UPDATE_MANIFEST_SIGNATURE_DOMAIN}${JSON.stringify(unsigned)}`,
  );
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function decodePublicKeyPem(publicKeyPem: string): Uint8Array {
  const match = /^-----BEGIN PUBLIC KEY-----\n([A-Za-z0-9+/=\n]+)\n-----END PUBLIC KEY-----$/.exec(
    normalizeUpdatePublicKeyPem(publicKeyPem),
  );
  if (!match) throw new Error('可信公钥必须是 SPKI PEM');
  return decodeBase64(match[1].replaceAll('\n', ''));
}

export async function computeUpdateSignerKeyId(publicKeyPem: string): Promise<string> {
  const normalized = normalizeUpdatePublicKeyPem(publicKeyPem);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    toArrayBuffer(new TextEncoder().encode(normalized)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

export async function verifyUpdateManifest(
  raw: unknown,
  trustedPublicKeys: readonly string[],
): Promise<UpdateManifestVerificationResult> {
  const parsed = updateManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const rawKeyId =
      typeof raw === 'object' && raw !== null && 'keyId' in raw && typeof raw.keyId === 'string'
        ? raw.keyId
        : null;
    return { valid: false, reason: 'invalid-manifest', keyId: rawKeyId };
  }
  if (trustedPublicKeys.length === 0) {
    return { valid: false, reason: 'no-trusted-keys', keyId: parsed.data.keyId };
  }

  const manifest = parsed.data;
  const payload = serializeUpdateManifestPayload(manifest);
  const signature = decodeBase64(manifest.signature);
  let matchedTrustedKey = false;

  for (const publicKeyPem of trustedPublicKeys) {
    let keyId: string;
    try {
      keyId = await computeUpdateSignerKeyId(publicKeyPem);
    } catch {
      continue;
    }
    if (keyId !== manifest.keyId) continue;
    matchedTrustedKey = true;

    try {
      const key = await crypto.subtle.importKey(
        'spki',
        toArrayBuffer(decodePublicKeyPem(publicKeyPem)),
        { name: 'Ed25519' },
        false,
        ['verify'],
      );
      if (key.type !== 'public') continue;
      const valid = await crypto.subtle.verify(
        'Ed25519',
        key,
        toArrayBuffer(signature),
        toArrayBuffer(payload),
      );
      if (valid) return { valid: true, reason: 'verified', keyId };
    } catch {
      // 单个可信密钥格式错误不应掩盖其他可信密钥的验证结果。
    }
  }

  return {
    valid: false,
    reason: matchedTrustedKey ? 'invalid-signature' : 'untrusted-key',
    keyId: manifest.keyId,
  };
}
