import { translate } from '../../shared/i18n/index.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { McpConfigInput, McpServerDefinition } from '../../shared/contracts.js';
import { localizedValidationError } from '../errors.js';
import { CONNECTION_STRING_PASSWORD, redactCredentialUrls, redactSensitiveText, URL_USERINFO_PASSWORD } from '../security/redactor.js';
import { looksHighEntropy, SENSITIVE_NAME } from '../security/credential-policy.js';
export { looksHighEntropy, SENSITIVE_NAME } from '../security/credential-policy.js';
import { validateMcpUrl } from './transport.js';

export const MCP_CONFIG_LIMIT = 262_144;
/**
 * 应用内托管配置（app_state）的总量上限。托管配置由多次「各自不超过单文件上限」的保存合并而成，
 * 不能复用外来文件的 256KB 上限去重新解析——否则累计超限后全部托管服务器会一起消失且无法在界面恢复。
 * 保存前按本上限拒绝，保证写进去的配置一定读得回来。
 */
export const MCP_MANAGED_LIMIT = 1_048_576;
export const MCP_SERVER_LIMIT = 64;
const SECRET_ONLY_REF = /^\${SECRET:mcp-secret-[0-9a-f-]{36}}$/;
export const SECRET_REF = /\${SECRET:(mcp-secret-[0-9a-f-]{36})}/g;
export const ENV_REF = /\${([A-Za-z_][A-Za-z0-9_]*)}/g;
const DANGEROUS_ENV = /^(?:node_options|electron_.*|jiushililu_.*|ld_preload|dyld_.*)$/i;
const RESERVED_HEADER = /^(?:host|connection|content-length|transfer-encoding|proxy-.*|accept|content-type|mcp-.*|origin)$/i;
const nameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/);
const record = z.record(z.string().min(1).max(128), z.string().max(16384));
const flags = {
  enabled: z.boolean().optional(),
  disabled: z.boolean().optional(),
  loading: z.enum(['auto', 'always-full', 'always-deferred']).optional(),
};
const stdio = z.object({
  ...flags,
  type: z.literal('stdio').optional(),
  command: z.string().min(1).max(1024),
  args: z.array(z.string().max(8192)).max(128).optional(),
  env: record.optional(),
}).strict();
const http = z.object({
  ...flags,
  type: z.enum(['http', 'streamable-http', 'streamableHttp', 'sse']).optional(),
  url: z.string().min(1).max(4096),
  headers: record.optional(),
}).strict();
const fileConfig = z.object({
  mcpServers: z.record(nameSchema, z.unknown()),
}).strict();
const standardRedaction = { redactEnvAssignments: true } as const;

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function redactMcpText(value: string, secrets: readonly string[] = []): string {
  let text = value;
  for (const secret of secrets) {
    if (secret) text = text.replaceAll(secret, '[REDACTED]');
  }
  return redactSensitiveText(redactCredentialUrls(text), standardRedaction).text;
}

function hasStructuralSecret(value: string): boolean {
  return new RegExp(URL_USERINFO_PASSWORD.source, 'i').test(value) ||
    new RegExp(CONNECTION_STRING_PASSWORD.source, 'i').test(value) ||
    looksHighEntropy(value);
}

export function hasLiteralSecret(key: string, value: string): boolean {
  if (!value || SECRET_ONLY_REF.test(value)) return false;
  const remaining = value.replace(ENV_REF, '').replace(SECRET_REF, '').trim();
  if (!remaining || (remaining !== value.trim() && /^(?:basic|bearer)$/i.test(remaining))) return false;
  return SENSITIVE_NAME.test(key) || redactSensitiveText(value, standardRedaction).redactedCount > 0 ||
    hasStructuralSecret(remaining);
}

/** 单台服务器定义校验；托管配置按台调用，一台坏了只跳过那一台。 */
export function parseMcpServer(raw: unknown): McpServerDefinition {
  const local = stdio.safeParse(raw);
  if (local.success) {
    const { command, args = [], env = {}, enabled, disabled, loading = 'auto' } = local.data;
    if (!command.trim() || [command, ...args].some((arg, i, all) =>
      /\0/.test(arg) || redactMcpText(arg) !== arg ||
      (/^--?[\w-]*(?:api-key|token|password|secret)[\w-]*(?:=|$)/i.test(arg) &&
        (arg.includes('=') || i < all.length - 1)))) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpLaunchCredential'));
    }
    for (const key of Object.keys(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || DANGEROUS_ENV.test(key)) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpEnvName'));
      }
    }
    if (process.platform === 'win32' &&
      new Set(Object.keys(env).map((key) => key.toUpperCase())).size !== Object.keys(env).length) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpEnvDuplicate'));
    }
    return { type: 'stdio', command, args, env, enabled: enabled ?? !disabled, loading };
  }
  const remote = http.safeParse(raw);
  if (!remote.success) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpConfigFormat'));
  const { url: rawUrl, headers = {}, type, enabled, disabled, loading = 'auto' } = remote.data;
  const normalizedUrl = parseMcpRemoteUrl(rawUrl);
  for (const [key, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || RESERVED_HEADER.test(key) || /[\r\n\0]/.test(value)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpHeaderInvalid'));
    }
  }
  if (new Set(Object.keys(headers).map((key) => key.toLowerCase())).size !== Object.keys(headers).length) {
    throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpHeaderDuplicate'));
  }
  return { type: type === 'sse' ? 'sse' : 'http', url: normalizedUrl, headers, enabled: enabled ?? !disabled, loading };
}

function parseMcpRemoteUrl(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd > 0) {
    const scheme = rawUrl.slice(0, schemeEnd);
    const afterScheme = rawUrl.slice(schemeEnd + 3);
    const sepIdx = afterScheme.search(/[/?#]/);
    const authority = sepIdx === -1 ? afterScheme : afterScheme.slice(0, sepIdx);
    if (scheme.includes('${') || authority.includes('${')) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpUrlReference'));
    }
  }
  if (rawUrl.includes('#')) {
    throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpUrlPolicy'));
  }
  const placeholders = new Map<string, string>();
  let prefix = '__MCP_PH_';
  while (rawUrl.includes(prefix)) prefix += 'X_';
  const replaceRef = (match: string): string => {
    const token = `${prefix}${placeholders.size}__`;
    placeholders.set(token, match);
    return token;
  };
  const safeUrl = rawUrl.replace(SECRET_REF, replaceRef).replace(ENV_REF, replaceRef);
  const url = validateMcpUrl(safeUrl);
  const restore = (text: string): string => {
    let restored = text;
    for (const [token, original] of placeholders) {
      restored = restored.replaceAll(token, original);
    }
    return restored;
  };
  if ([...url.searchParams].some(([key, value]) => hasLiteralSecret(restore(key), restore(value))) ||
    redactMcpText(decodeURIComponentSafe(url.pathname)) !== decodeURIComponentSafe(url.pathname)) {
    throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpUrlCredential'));
  }
  if (placeholders.size === 0) return url.href;
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const sepIdx = afterScheme.search(/[/?]/);
  if (sepIdx === -1) return url.href;
  const rawSuffix = afterScheme.slice(sepIdx);
  return rawSuffix.startsWith('/') ? `${url.origin}${rawSuffix}` : `${url.origin}/${rawSuffix}`;
}

function decodeURIComponentSafe(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** 托管配置里的服务器名称是否合法（与外来文件同一套规则）。 */
export function isValidMcpServerName(name: string): boolean {
  return nameSchema.safeParse(name).success;
}

export function parseMcpConfig(input: Pick<McpConfigInput, 'json' | 'name'>): Record<string, McpServerDefinition> {
  if (Buffer.byteLength(input.json) > MCP_CONFIG_LIMIT) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpConfigSize'));
  let raw: unknown;
  try {
    raw = JSON.parse(input.json.replace(/^\uFEFF/, ''));
  } catch {
    throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpConfigJson'));
  }
  if (input.name !== undefined) {
    if (!nameSchema.safeParse(input.name).success) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpServerName'));
    }
    return Object.fromEntries([[input.name, parseMcpServer(raw)]]);
  }
  const parsed = fileConfig.safeParse(raw);
  if (!parsed.success) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpConfigObject'));
  const entries = Object.entries(parsed.data.mcpServers);
  if (entries.length > MCP_SERVER_LIMIT) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpConfigServerLimit'));
  return Object.fromEntries(entries.map(([name, definition]) => [name, parseMcpServer(definition)]));
}

export function credentialsOf(definition: McpServerDefinition): Record<string, string> {
  return (definition.type === 'stdio' ? definition.env : definition.headers) ?? {};
}

export function literalCount(definitions: Record<string, McpServerDefinition>): number {
  return Object.values(definitions).reduce((count, definition) =>
    count + Object.entries(credentialsOf(definition)).filter(([key, value]) => hasLiteralSecret(key, value)).length, 0);
}
