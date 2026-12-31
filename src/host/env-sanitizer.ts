
const ALLOWED_ENV_KEYS_UPPER = new Set([
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'USERNAME',
  'USERDOMAIN',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'PSMODULEPATH',
  'TERM',
  'COLORTERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
]);

const SENSITIVE_KEY_PATTERNS = [
  /KEY/i,
  /TOKEN/i,
  /SECRET/i,
  /PASSWORD/i,
  /PASSWD/i,
  /CREDENTIAL/i,
  /AUTH/i,
  /COOKIE/i,
  /PRIVATE/i,
  /APIVAULT/i,
  /BEARER/i,
  /^API_/i,
  /_API$/i,
  /^NODE_OPTIONS$/i,
  /^ELECTRON_/i,
  /^JIUSHILILU_/i,
];

const SENSITIVE_VALUE_PATTERNS = [/apivault/i, /api_database\.env/i];

export interface SanitizeEnvOptions {
  sourceEnv?: NodeJS.ProcessEnv;
  overrides?: Record<string, string>;
  knownSecrets?: readonly string[];
}

export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

export function isSensitiveEnvValue(value: string, knownSecrets: readonly string[]): boolean {
  if (SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value))) {
    return true;
  }
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4 && value.includes(secret)) {
      return true;
    }
  }
  return false;
}

export function sanitizeChildEnv(
  options: SanitizeEnvOptions = {},
): Record<string, string> {
  const sourceEnv = options.sourceEnv ?? process.env;
  const knownSecrets = (options.knownSecrets ?? []).filter(
    (s) => typeof s === 'string' && s.trim().length > 0,
  );
  const result: Record<string, string> = {};

  for (const [rawKey, rawValue] of Object.entries(sourceEnv)) {
    if (typeof rawValue !== 'string') {
      continue;
    }
    const upperKey = rawKey.toUpperCase();
    if (!ALLOWED_ENV_KEYS_UPPER.has(upperKey)) {
      continue;
    }
    if (isSensitiveEnvKey(rawKey)) {
      continue;
    }
    if (isSensitiveEnvValue(rawValue, knownSecrets)) {
      continue;
    }
    result[rawKey] = rawValue;
  }

  result.TERM = result.TERM || 'xterm-256color';
  result.LANG = result.LANG || 'en_US.UTF-8';

  if (options.overrides) {
    for (const [k, v] of Object.entries(options.overrides)) {
      if (typeof v !== 'string') {
        continue;
      }
      if (isSensitiveEnvKey(k) || isSensitiveEnvValue(v, knownSecrets)) {
        continue;
      }
      result[k] = v;
    }
  }

  return result;
}
