// 导出给 execution-gate 复用同一凭证判据，避免两处维护不同的敏感键名规则
export const SENSITIVE_NAME = /(?:key|token|secret|auth|passw|cookie|credential|bearer|session[-_]?id|dsn)/i;
// 结构性凭证：值本身就带口令，键名再普通也是明文凭证（如 DATABASE_URL=postgres://u:p@host/db）。
// 口令正则与遮盖函数见 redactor.ts 的 redactCredentialUrls（刻意不并入全局默认脱敏）。
const HIGH_ENTROPY_CANDIDATE = /^[A-Za-z0-9+/=_.~-]{24,512}$/;
/**
 * 高熵长串判定：用来兜住「键名普通、格式也不像已知令牌」的随机密钥。
 *
 * 误报不是无害的——项目配置里被判成明文会直接拒绝连接，网址查询参数被判中会让整份配置报错——
 * 所以口径从严（2026-11-24 独立复核 P1 与回看 P2）：长度 24–512；不含路径分隔符和点（排除路径、文件名、
 * 版本号）；**大写、小写、数字三类齐全**；数字至少分散在两处（排除 `OrderService2024ReleaseBuild`、
 * `PaymentGatewayServiceV2Prod` 这类「名称 + 年份或版本」）；香农熵 ≥ 3.5 比特/字符。
 * UUID、十六进制摘要、普通长名称因此不再命中；纯小写或纯十六进制的密钥多半带着 TOKEN / KEY 一类键名，
 * 由键名规则兜底。随机 32 位字母数字密钥的命中率约 97%（24 位约 91%），漏掉的同样由键名规则兜底。
 */
export function looksHighEntropy(value: string): boolean {
  if (!HIGH_ENTROPY_CANDIDATE.test(value) || /[\\/.]/.test(value)) return false;
  if (![/[a-z]/, /[A-Z]/, /[0-9]/].every((pattern) => pattern.test(value))) return false;
  if ((value.match(/[0-9]+/g) ?? []).length < 2) return false;
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy >= 3.5;
}
