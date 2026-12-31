export interface RedactionOptions {
  redactEnvAssignments?: boolean;
}

export interface RedactionResult {
  text: string;
  redactedCount: number;
  matchedPatterns: string[];
}

interface SecretPatternSpec {
  id: string;
  regex: RegExp;
  replace: (...args: string[]) => string;
}

const SECRET_PATTERNS: readonly SecretPatternSpec[] = [
  {
    id: 'pem_private_key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[REDACTED:PRIVATE_KEY]',
  },
  {
    id: 'sk_token',
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
    replace: () => '[REDACTED:API_KEY]',
  },
  {
    id: 'github_token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: () => '[REDACTED:GITHUB_TOKEN]',
  },
  {
    id: 'aws_access_key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => '[REDACTED:AWS_KEY]',
  },
  {
    id: 'google_api_key',
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: () => '[REDACTED:GOOGLE_KEY]',
  },
  {
    id: 'slack_token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replace: () => '[REDACTED:SLACK_TOKEN]',
  },
  {
    id: 'jwt_token',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => '[REDACTED:JWT]',
  },
  {
    id: 'bearer_token',
    regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
    replace: (_full, prefix = 'Bearer ') => `${prefix}[REDACTED:BEARER_TOKEN]`,
  },
];

const ENV_ASSIGNMENT_REGEX =
  /^([+-]?\s*(?:export\s+)?[A-Za-z0-9_]*(?:API_KEY|SECRET_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|ACCESS_KEY|AUTH_KEY|DSN)[A-Za-z0-9_]*\s*=\s*)(.+)$/gim;

/** 网址中的「用户:口令@」与连接串里的 `Password=`/`Pwd=` 口令。 */
// 协议名限长 32：不限长时每个起点都会把整串吃完再回退找「:」，长参数上是平方级耗时（2026-11-24 实测 8000 字参数拖慢数十秒）。
export const URL_USERINFO_PASSWORD = /([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]{1,256}:)([^\s@/]{1,512})(@)/gi;
export const CONNECTION_STRING_PASSWORD = /((?:^|[;\s])(?:password|pwd)\s*=\s*)([^;\s]+)/gi;

/**
 * 只遮盖网址与连接串中的口令部分。
 *
 * 刻意**不并入** `redactSensitiveText` 的默认规则：后者也作用于读文件结果，开发配置里常见的
 * 本地口令（如 `postgres://postgres:postgres@localhost`）被遮掉后模型就无法照原文编辑。
 * 需要更严口径的场景（外部服务器配置、发给外部服务器的参数预览）显式调用本函数。
 */
export function redactCredentialUrls(text: string): string {
  return text
    .replace(new RegExp(URL_USERINFO_PASSWORD.source, URL_USERINFO_PASSWORD.flags), '$1[REDACTED]$3')
    .replace(new RegExp(CONNECTION_STRING_PASSWORD.source, CONNECTION_STRING_PASSWORD.flags), '$1[REDACTED]');
}

export function redactSensitiveText(
  text: string,
  options?: RedactionOptions,
): RedactionResult {
  if (!text) {
    return { text, redactedCount: 0, matchedPatterns: [] };
  }

  let output = text;
  let redactedCount = 0;
  const matched = new Set<string>();

  for (const spec of SECRET_PATTERNS) {
    const regex = new RegExp(spec.regex.source, spec.regex.flags);
    output = output.replace(regex, (...args: unknown[]) => {
      redactedCount += 1;
      matched.add(spec.id);
      const stringArgs = args.filter((a): a is string => typeof a === 'string');
      return spec.replace(...stringArgs);
    });
  }

  const redactEnv = options?.redactEnvAssignments ?? true;
  if (redactEnv) {
    const envRegex = new RegExp(ENV_ASSIGNMENT_REGEX.source, ENV_ASSIGNMENT_REGEX.flags);
    output = output.replace(envRegex, (_full: string, prefix: string, value: string) => {
      const trimmedVal = value.trim();
      if (
        !trimmedVal ||
        trimmedVal === '""' ||
        trimmedVal === "''" ||
        trimmedVal.startsWith('[REDACTED')
      ) {
        return `${prefix}${value}`;
      }
      redactedCount += 1;
      matched.add('env_secret_assignment');
      return `${prefix}[REDACTED]`;
    });
  }

  return {
    text: output,
    redactedCount,
    matchedPatterns: [...matched],
  };
}

export function sanitizeErrorMessage(
  err: unknown,
  options?: { maxLength?: number },
): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = redactSensitiveText(raw).text;
  const maxLength = options?.maxLength ?? 500;
  if (redacted.length <= maxLength) {
    return redacted;
  }
  return `${redacted.slice(0, maxLength)}...[truncated]`;
}
