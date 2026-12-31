import { t } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { validationError } from '../errors.js';
import { isPathSameOrInside } from '../paths.js';
import type {
  PluginSignatureDocument,
  PluginSigningStatus,
  PluginTrustedSigner,
} from '../../shared/plugin.js';

export const PLUGIN_TRUSTED_SIGNERS_STATE_KEY = 'plugin_trusted_signers_v1';
export const PLUGIN_SIGNING_CRED_PREFIX = 'plugin-signing:';
export const PLUGIN_SIGNING_PRIVATE_KEY_CRED_KEY = `${PLUGIN_SIGNING_CRED_PREFIX}ed25519-private-key`;

export function isPluginSigningCredentialKey(key: string): boolean {
  return key.startsWith(PLUGIN_SIGNING_CRED_PREFIX);
}

export interface PluginSigningSecretStore {
  getSecret(key: string): string | null | Promise<string | null>;
  setSecret(key: string, value: string): void | Promise<void>;
  deleteSecret?(key: string): void | Promise<void>;
}

export interface PluginSigningStoreOptions {
  baseDataDir?: string | null;
  readState?: (key: string) => unknown;
  writeState?: (key: string, value: unknown) => void;
  secretStore?: PluginSigningSecretStore | null;
  /** 仅允许测试目录在无加密凭证库时回退到明文私钥文件；生产环境默认 false。 */
  allowPlaintextFallback?: boolean;
  clock?: ClockPort;
}

export interface SignatureVerifyResult {
  valid: boolean;
  trustedSigner: boolean;
  keyId: string | null;
  publicKeyPem: string | null;
  error: string | null;
}

function normalizePem(pem: string): string {
  return pem.replace(/\r\n/g, '\n').trim();
}

function deriveEd25519PublicPem(privateKeyPem: string): string {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw validationError(t('errors.coreExt.signing.invalidLocalKey'));
  }
  const pubKey = crypto.createPublicKey(privKey);
  return normalizePem(pubKey.export({ type: 'spki', format: 'pem' }).toString());
}

function assertValidEd25519PublicPem(publicKeyPem: string): string {
  const norm = normalizePem(publicKeyPem);
  if (!norm) {
    throw validationError(t('errors.coreExt.signing.emptyPem'));
  }
  let keyObj: crypto.KeyObject;
  try {
    keyObj = crypto.createPublicKey(norm);
  } catch (err) {
    throw validationError(
      t('errors.coreExt.signing.invalidPem'),
      err instanceof Error ? err.message : String(err),
    );
  }
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw validationError(t('errors.coreExt.signing.ed25519Required'));
  }
  return normalizePem(keyObj.export({ type: 'spki', format: 'pem' }).toString());
}

/**
 * 计算规范化 Ed25519 公钥 PEM 的短标识（UTF-8 SHA-256 前 16 位十六进制小写）。
 */
export function computeKeyId(publicKeyPem: string): string {
  const norm = normalizePem(publicKeyPem);
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 16).toLowerCase();
}

/**
 * 生成一对 Ed25519 SPKI/PKCS8 PEM 密钥对。
 */
export function generateEd25519Keypair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKeyPem: normalizePem(publicKey),
    privateKeyPem: normalizePem(privateKey),
  };
}

/**
 * 对 `.jsllpack` 内容哈希进行 Ed25519 签名，生成 `signature.json` 文档。
 */
export function signContentSha256(
  contentSha256: string,
  privateKeyPem: string,
  publicKeyPem: string,
  nowIso?: string,
): PluginSignatureDocument {
  const normSha = contentSha256.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normSha)) {
    throw validationError(t('errors.coreExt.signing.invalidContentHash'));
  }
  const normPub = normalizePem(publicKeyPem);
  const message = `jsllpack:v1:${normSha}`;
  const signatureBase64 = crypto
    .sign(null, Buffer.from(message, 'utf8'), privateKeyPem)
    .toString('base64');

  return {
    schemaVersion: 1,
    keyId: computeKeyId(normPub),
    algorithm: 'Ed25519',
    publicKeyPem: normPub,
    contentSha256: normSha,
    signatureBase64,
    signedAt: nowIso ?? new Date().toISOString(),
  };
}

/**
 * 校验 `signature.json` 文档与实际包内容哈希是否一致、Ed25519 签名是否有效、是否命中可信签名者。
 */
export function verifySignatureDocument(
  doc: unknown,
  actualContentSha256: string,
  trustedSigners: readonly PluginTrustedSigner[],
): SignatureVerifyResult {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    return {
      valid: false,
      trustedSigner: false,
      keyId: null,
      publicKeyPem: null,
      get error() { return t('errors.coreExt.signing.signatureObject'); },
    };
  }
  const raw = doc as Partial<PluginSignatureDocument>;
  if (raw.schemaVersion !== 1) {
    return {
      valid: false,
      trustedSigner: false,
      keyId: typeof raw.keyId === 'string' ? raw.keyId : null,
      publicKeyPem: null,
      get error() { return t('errors.coreExt.signing.signatureVersion', { version: String(raw.schemaVersion) }); },
    };
  }
  if (raw.algorithm !== 'Ed25519') {
    return {
      valid: false,
      trustedSigner: false,
      keyId: typeof raw.keyId === 'string' ? raw.keyId : null,
      publicKeyPem: null,
      get error() { return t('errors.coreExt.signing.algorithm', { algorithm: String(raw.algorithm) }); },
    };
  }
  if (
    typeof raw.publicKeyPem !== 'string' ||
    !raw.publicKeyPem.trim() ||
    typeof raw.keyId !== 'string' ||
    !raw.keyId.trim() ||
    typeof raw.contentSha256 !== 'string' ||
    typeof raw.signatureBase64 !== 'string' ||
    !raw.signatureBase64.trim()
  ) {
    return {
      valid: false,
      trustedSigner: false,
      keyId: typeof raw.keyId === 'string' ? raw.keyId : null,
      publicKeyPem: null,
      get error() { return t('errors.coreExt.signing.missingFields'); },
    };
  }

  const normPub = normalizePem(raw.publicKeyPem);
  const expectedKeyId = computeKeyId(normPub);
  if (raw.keyId.trim().toLowerCase() !== expectedKeyId) {
    return {
      valid: false,
      trustedSigner: false,
      keyId: raw.keyId,
      publicKeyPem: normPub,
      get error() { return t('errors.coreExt.signing.fingerprintMismatch'); },
    };
  }

  const normActual = actualContentSha256.trim().toLowerCase();
  if (raw.contentSha256.trim().toLowerCase() !== normActual) {
    return {
      valid: false,
      trustedSigner: false,
      keyId: expectedKeyId,
      publicKeyPem: normPub,
      get error() { return t('errors.coreExt.signing.contentHashMismatch'); },
    };
  }

  let verified: boolean;
  try {
    const keyObj = crypto.createPublicKey(normPub);
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      return {
        valid: false,
        trustedSigner: false,
        keyId: expectedKeyId,
        publicKeyPem: normPub,
        get error() { return t('errors.coreExt.signing.invalidSigningKey'); },
      };
    }
    const message = `jsllpack:v1:${normActual}`;
    verified = crypto.verify(
      null,
      Buffer.from(message, 'utf8'),
      keyObj,
      Buffer.from(raw.signatureBase64.trim(), 'base64'),
    );
  } catch (err) {
    return {
      valid: false,
      trustedSigner: false,
      keyId: expectedKeyId,
      publicKeyPem: normPub,
      get error() { return t('errors.coreExt.signing.verificationError', { detail: err instanceof Error ? err.message : String(err) }); },
    };
  }

  if (!verified) {
    return {
      valid: false,
      trustedSigner: false,
      keyId: expectedKeyId,
      publicKeyPem: normPub,
      get error() { return t('errors.coreExt.signing.verificationRejected'); },
    };
  }

  const trustedSigner = trustedSigners.some(
    (signer) =>
      signer.keyId.toLowerCase() === expectedKeyId &&
      normalizePem(signer.publicKeyPem) === normPub,
  );

  return {
    valid: true,
    trustedSigner,
    keyId: expectedKeyId,
    publicKeyPem: normPub,
    error: null,
  };
}

/**
 * 本机签名密钥与可信签名者列表管理。
 * 私钥优先存入宿主注入的 `secretStore`（系统凭证库），未提供时回落至 `0o600` 权限本地密钥文件。
 * 绝不向渲染层返回私钥，也绝不把私钥写入 `.jsllpack`。
 */
export class PluginSigningStore {
  private readonly baseDataDir: string | null;
  private readonly readState?: (key: string) => unknown;
  private readonly writeState?: (key: string, value: unknown) => void;
  private readonly secretStore: PluginSigningSecretStore | null;
  private readonly allowPlaintextFallback: boolean | undefined;
  private readonly clock: ClockPort;
  private memoryTrustedSigners: PluginTrustedSigner[] = [];

  constructor(options: PluginSigningStoreOptions = {}) {
    this.baseDataDir =
      typeof options.baseDataDir === 'string' && options.baseDataDir.trim().length > 0
        ? options.baseDataDir.trim()
        : null;
    this.readState = options.readState;
    this.writeState = options.writeState;
    this.secretStore = options.secretStore ?? null;
    this.allowPlaintextFallback = options.allowPlaintextFallback;
    this.clock = options.clock ?? systemClock;
  }

  private canUsePlaintextFallback(): boolean {
    if (this.allowPlaintextFallback === true) return true;
    if (this.allowPlaintextFallback === false) return false;
    if (!this.baseDataDir) return false;
    try {
      const tmpReal = fs.realpathSync.native(os.tmpdir());
      const baseResolved = path.resolve(this.baseDataDir);
      return isPathSameOrInside(baseResolved, tmpReal);
    } catch {
      return false;
    }
  }

  private getFallbackKeyFilePath(): string | null {
    if (!this.baseDataDir) return null;
    return path.join(this.baseDataDir, 'plugin-signing', 'local-ed25519.key');
  }

  private async readPrivateKeyPem(): Promise<string | null> {
    if (this.secretStore) {
      const val = await this.secretStore.getSecret(PLUGIN_SIGNING_PRIVATE_KEY_CRED_KEY);
      return typeof val === 'string' && val.trim().length > 0 ? normalizePem(val) : null;
    }
    if (!this.canUsePlaintextFallback()) {
      return null;
    }
    const keyPath = this.getFallbackKeyFilePath();
    if (!keyPath || !fs.existsSync(keyPath)) {
      return null;
    }
    const raw = fs.readFileSync(keyPath, 'utf8');
    return raw.trim().length > 0 ? normalizePem(raw) : null;
  }

  private async writePrivateKeyPem(privateKeyPem: string): Promise<void> {
    const norm = normalizePem(privateKeyPem);
    if (this.secretStore) {
      await this.secretStore.setSecret(PLUGIN_SIGNING_PRIVATE_KEY_CRED_KEY, norm);
      return;
    }
    if (!this.canUsePlaintextFallback()) {
      throw validationError(t('errors.coreExt.signing.encryptedStoreRequired'));
    }
    const keyPath = this.getFallbackKeyFilePath();
    if (!keyPath) {
      throw validationError(t('errors.coreExt.signing.persistenceUnavailable'));
    }
    fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(keyPath, `${norm}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      // Windows 部分文件系统可能忽略 POSIX chmod，已在 writeFileSync 设 mode
    }
  }

  getTrustedSigners(): PluginTrustedSigner[] {
    const raw = this.readState
      ? this.readState(PLUGIN_TRUSTED_SIGNERS_STATE_KEY)
      : this.memoryTrustedSigners;
    if (!Array.isArray(raw)) return [];
    const list: PluginTrustedSigner[] = [];
    for (const item of raw) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const rec = item as Partial<PluginTrustedSigner>;
      if (
        typeof rec.keyId === 'string' &&
        typeof rec.publicKeyPem === 'string' &&
        rec.publicKeyPem.trim()
      ) {
        const normPub = normalizePem(rec.publicKeyPem);
        list.push({
          keyId: computeKeyId(normPub),
          publicKeyPem: normPub,
          label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : rec.keyId,
          addedAt: typeof rec.addedAt === 'string' ? rec.addedAt : '',
          ...(rec.isLocalSelf ? { isLocalSelf: true } : {}),
        });
      }
    }
    return list;
  }

  private saveTrustedSigners(list: PluginTrustedSigner[]): void {
    this.memoryTrustedSigners = [...list];
    this.writeState?.(PLUGIN_TRUSTED_SIGNERS_STATE_KEY, list);
  }

  async getLocalSigningKeys(): Promise<{
    keyId: string;
    publicKeyPem: string;
    privateKeyPem: string;
  } | null> {
    const privateKeyPem = await this.readPrivateKeyPem();
    if (!privateKeyPem) return null;
    const publicKeyPem = deriveEd25519PublicPem(privateKeyPem);
    return {
      keyId: computeKeyId(publicKeyPem),
      publicKeyPem,
      privateKeyPem,
    };
  }

  async getStatus(): Promise<PluginSigningStatus> {
    const keys = await this.getLocalSigningKeys();
    return {
      hasKeypair: keys !== null,
      keyId: keys?.keyId ?? null,
      publicKeyPem: keys?.publicKeyPem ?? null,
      trustedSigners: this.getTrustedSigners(),
    };
  }

  async generateKeypair(): Promise<PluginSigningStatus> {
    const { publicKeyPem, privateKeyPem } = generateEd25519Keypair();
    await this.writePrivateKeyPem(privateKeyPem);

    const keyId = computeKeyId(publicKeyPem);
    const existing = this.getTrustedSigners().filter(
      (s) => !s.isLocalSelf && s.keyId !== keyId,
    );
    existing.unshift({
      keyId,
      publicKeyPem,
      label: t('errors.coreExt.signing.localSigner'),
      addedAt: this.clock.nowIso(),
      isLocalSelf: true,
    });
    this.saveTrustedSigners(existing);

    return {
      hasKeypair: true,
      keyId,
      publicKeyPem,
      trustedSigners: existing,
    };
  }

  async trustSigner(input: {
    publicKeyPem?: string;
    keyId?: string;
    label?: string;
    trusted: boolean;
  }): Promise<PluginSigningStatus> {
    const current = this.getTrustedSigners();

    if (input.trusted) {
      if (!input.publicKeyPem || !input.publicKeyPem.trim()) {
        throw validationError(t('errors.coreExt.signing.publicKeyRequired'));
      }
      const normPub = assertValidEd25519PublicPem(input.publicKeyPem);
      const keyId = computeKeyId(normPub);
      if (input.keyId && input.keyId.trim().toLowerCase() !== keyId) {
        throw validationError(t('errors.coreExt.signing.suppliedFingerprintMismatch'));
      }
      const existing = current.find((s) => s.keyId === keyId);
      const nextEntry: PluginTrustedSigner = {
        keyId,
        publicKeyPem: normPub,
        label: input.label?.trim() || existing?.label || `签名者 ${keyId}`,
        addedAt: existing?.addedAt || this.clock.nowIso(),
        ...(existing?.isLocalSelf ? { isLocalSelf: true } : {}),
      };
      const filtered = current.filter((s) => s.keyId !== keyId);
      filtered.push(nextEntry);
      this.saveTrustedSigners(filtered);
    } else {
      const targetKeyId = input.keyId?.trim().toLowerCase()
        || (input.publicKeyPem?.trim() ? computeKeyId(input.publicKeyPem) : null);
      if (!targetKeyId) {
        throw validationError(t('errors.coreExt.signing.untrustKeyRequired'));
      }
      const filtered = current.filter((s) => s.keyId !== targetKeyId);
      this.saveTrustedSigners(filtered);
    }

    return this.getStatus();
  }
}
