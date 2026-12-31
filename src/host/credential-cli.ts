import { t, translate } from '../shared/i18n/index.js';
import { unsupported } from '../core/errors.js';
import type { CredentialPort } from '../core/ports.js';
import { validateProviderIdForPath } from './credential-desktop.js';

export const CLI_CREDENTIAL_BOUNDARY_NOTE =
  translate('zh-CN', 'errors.hostStage.cliCredentialBoundary');

function resolveEnvVarName(providerId: string): string {
  const safeId = validateProviderIdForPath(providerId);
  if (safeId === 'deepseek') {
    return 'DEEPSEEK_API_KEY';
  }
  const normalized = safeId.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase();
  return `JIUSHILILU_${normalized}_API_KEY`;
}

export class EnvCredentialPort implements CredentialPort {
  private readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
  }

  getEnvVarName(providerId: string): string {
    return resolveEnvVarName(providerId);
  }

  async hasKey(providerId: string): Promise<boolean> {
    const envName = resolveEnvVarName(providerId);
    const val = this.env[envName];
    return typeof val === 'string' && val.trim().length > 0;
  }

  async getKey(providerId: string): Promise<string | null> {
    const envName = resolveEnvVarName(providerId);
    const val = this.env[envName];
    if (typeof val !== 'string') {
      return null;
    }
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  async setKey(providerId: string, _apiKey: string): Promise<void> {
    const envName = resolveEnvVarName(providerId);
    throw unsupported(
      t('errors.hostStage.cliSaveCredential', { envName }),
    );
  }

  async deleteKey(providerId: string): Promise<void> {
    const envName = resolveEnvVarName(providerId);
    throw unsupported(
      t('errors.hostStage.cliDeleteCredential', { envName }),
    );
  }
}
