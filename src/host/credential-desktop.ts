import { t } from '../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { unsupported, validationError } from '../core/errors.js';
import { isPathSameOrInside } from '../core/paths.js';
import type { CredentialPort } from '../core/ports.js';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

const PROVIDER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

export function validateProviderIdForPath(providerId: string): string {
  if (typeof providerId !== 'string') {
    throw validationError(t('errors.credential.providerIdType'));
  }
  const trimmed = providerId.trim();
  if (!trimmed || !PROVIDER_ID_PATTERN.test(trimmed)) {
    throw validationError(t('errors.credential.providerIdFormat'));
  }
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw validationError(t('errors.credential.providerIdPath'));
  }
  const upperBase = trimmed.split('.')[0]?.toUpperCase() ?? '';
  if (WINDOWS_RESERVED_NAMES.has(upperBase)) {
    throw validationError(t('errors.credential.providerIdReserved'));
  }
  return trimmed;
}

interface EncryptedCredentialEnvelope {
  version: 1;
  providerId: string;
  cipherBase64: string;
  updatedAt: string;
}

function resolveCredentialPath(credentialsDir: string, providerId: string) {
  const safeId = validateProviderIdForPath(providerId);
  const filePath = path.resolve(credentialsDir, `${safeId}.cred.json`);
  if (!isPathSameOrInside(filePath, credentialsDir)) {
    throw validationError(t('errors.credential.credentialPathProtected'));
  }
  return { safeId, filePath };
}

export async function deleteLegacyCredential(credentialsDir: string, providerId: string): Promise<void> {
  const { filePath } = resolveCredentialPath(credentialsDir, providerId);
  fs.rmSync(filePath, { force: true });
}

export class SafeStorageCredentialPort implements CredentialPort {
  private readonly credentialsDir: string;
  private readonly safeStorage: SafeStorageLike;

  constructor(options: {
    credentialsDir: string;
    safeStorage: SafeStorageLike;
  }) {
    if (!options.credentialsDir || !options.credentialsDir.trim()) {
      throw validationError(t('errors.credential.requiredCredentialDirectory'));
    }
    this.credentialsDir = path.resolve(options.credentialsDir);
    this.safeStorage = options.safeStorage;
  }

  async hasKey(providerId: string): Promise<boolean> {
    const { filePath } = resolveCredentialPath(this.credentialsDir, providerId);
    if (!fs.existsSync(filePath)) {
      return false;
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<EncryptedCredentialEnvelope>;
      return (
        parsed.version === 1 &&
        typeof parsed.cipherBase64 === 'string' &&
        parsed.cipherBase64.length > 0
      );
    } catch {
      return false;
    }
  }

  async setKey(providerId: string, apiKey: string): Promise<void> {
    const { safeId, filePath } = resolveCredentialPath(this.credentialsDir, providerId);
    if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
      throw validationError(t('errors.credential.requiredCredential'));
    }
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw unsupported(
        t('errors.credential.encryptionUnavailable'),
      );
    }

    fs.mkdirSync(this.credentialsDir, { recursive: true });

    const encrypted = this.safeStorage.encryptString(apiKey.trim());
    const envelope: EncryptedCredentialEnvelope = {
      version: 1,
      providerId: safeId,
      cipherBase64: encrypted.toString('base64'),
      updatedAt: new Date().toISOString(),
    };
    const payload = JSON.stringify(envelope, null, 2);

    const tmpPath = path.join(
      this.credentialsDir,
      `.${safeId}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );

    try {
      const fd = fs.openSync(tmpPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  async getKey(providerId: string): Promise<string | null> {
    const { safeId, filePath } = resolveCredentialPath(this.credentialsDir, providerId);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw unsupported(
        t('errors.credential.decryptionUnavailable'),
      );
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    let parsed: Partial<EncryptedCredentialEnvelope>;
    try {
      parsed = JSON.parse(raw) as Partial<EncryptedCredentialEnvelope>;
    } catch {
      throw validationError(t('errors.credential.credentialMalformed', { provider: safeId }));
    }
    if (
      parsed.version !== 1 ||
      parsed.providerId !== safeId ||
      typeof parsed.cipherBase64 !== 'string' ||
      parsed.cipherBase64.length === 0
    ) {
      throw validationError(t('errors.credential.credentialMismatch', { provider: safeId }));
    }

    const cipherBuf = Buffer.from(parsed.cipherBase64, 'base64');
    const plain = this.safeStorage.decryptString(cipherBuf);
    return plain.trim() || null;
  }

  legacyPathFor(providerId: string): string {
    return resolveCredentialPath(this.credentialsDir, providerId).filePath;
  }

  async deleteKey(providerId: string): Promise<void> {
    await deleteLegacyCredential(this.credentialsDir, providerId);
  }
}
