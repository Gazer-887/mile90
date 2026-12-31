import type { PresetCategory } from './provider-presets.js';

export type BrandId =
  | 'deepseek'
  | 'anthropic'
  | 'moonshot'
  | 'qianfan'
  | 'google'
  | 'openai'
  | 'xai'
  | 'mistral'
  | 'openrouter'
  | 'zhipu'
  | 'qwen'
  | 'ark'
  | 'minimax'
  | 'xiaomi'
  | 'stepfun'
  | 'opencode'
  | 'generic';

export type KnownBrandId = Exclude<BrandId, 'generic'>;

/**
 * 原创中性单色双字母徽标（九十里路统一排版，不含任何第三方矢量图形或标志性品牌配色）。
 */
export const BRAND_BADGE_LABELS: Readonly<Record<KnownBrandId, string>> = {
  deepseek: 'DS',
  anthropic: 'AN',
  moonshot: 'KM',
  qianfan: 'QF',
  google: 'GE',
  openai: 'OA',
  xai: 'XA',
  mistral: 'MI',
  openrouter: 'OR',
  zhipu: 'ZP',
  qwen: 'BL',
  ark: 'AR',
  minimax: 'MM',
  xiaomi: 'XM',
  stepfun: 'SF',
  opencode: 'OC',
};

export interface OfficialBrandEndpointRule {
  /** 精确官方 API 主机（小写 ASCII，不含通配或尾部点号）。 */
  readonly exactHosts: readonly string[];
  /** 仅用于官方按地域分区的严格主机正则（禁止放行共享云平台任意租户子域）。 */
  readonly hostPatterns?: readonly RegExp[];
}

/**
 * 官方 API 主机唯一真源（宿主、预设与渲染层共用）。
 * 规则：
 * 1. 只收经官方 API 文档核实的精确 API 主机或严格地域前缀模式；
 * 2. 禁止对共享云域（如 *.volces.com、*.aliyuncs.com）做宽泛后缀匹配，防止第三方租户子域冒充官方；
 * 3. 要求 HTTPS 且仅允许标准 443 端口、禁止 URL 内嵌用户信息、禁止尾点或非 ASCII 混淆域。
 */
export const OFFICIAL_BRAND_ENDPOINT_RULES: Readonly<Record<KnownBrandId, OfficialBrandEndpointRule>> = {
  deepseek: {
    exactHosts: ['api.deepseek.com'],
  },
  anthropic: {
    exactHosts: ['api.anthropic.com'],
  },
  moonshot: {
    exactHosts: ['api.moonshot.cn', 'api.moonshot.ai', 'api.kimi.com'],
  },
  qianfan: {
    exactHosts: ['qianfan.baidubce.com'],
  },
  google: {
    exactHosts: ['generativelanguage.googleapis.com'],
  },
  openai: {
    exactHosts: ['api.openai.com'],
  },
  xai: {
    exactHosts: ['api.x.ai'],
  },
  mistral: {
    exactHosts: ['api.mistral.ai'],
  },
  openrouter: {
    exactHosts: ['openrouter.ai', 'api.openrouter.ai'],
  },
  zhipu: {
    exactHosts: ['open.bigmodel.cn', 'api.z.ai'],
  },
  qwen: {
    exactHosts: [
      'dashscope.aliyuncs.com',
      'dashscope-intl.aliyuncs.com',
      'dashscope-us.aliyuncs.com',
      'coding.dashscope.aliyuncs.com',
      'coding-intl.dashscope.aliyuncs.com',
      'token-plan.cn-beijing.maas.aliyuncs.com',
      'token-plan.cn-shanghai.maas.aliyuncs.com',
      'token-plan.cn-hangzhou.maas.aliyuncs.com',
      'token-plan.cn-shenzhen.maas.aliyuncs.com',
      'token-plan.cn-hongkong.maas.aliyuncs.com',
      'token-plan.ap-southeast-1.maas.aliyuncs.com',
      'token-plan.ap-northeast-1.maas.aliyuncs.com',
      'token-plan.us-east-1.maas.aliyuncs.com',
      'token-plan.us-west-1.maas.aliyuncs.com',
      'token-plan.eu-central-1.maas.aliyuncs.com',
    ],
  },
  ark: {
    exactHosts: [
      'ark.cn-beijing.volces.com',
      'ark.cn-shanghai.volces.com',
      'ark.cn-guangzhou.volces.com',
      'ark.cn-hongkong.volces.com',
      'ark.ap-southeast.bytepluses.com',
      'ark.eu-west.bytepluses.com',
    ],
  },
  minimax: {
    exactHosts: ['api.minimax.cn', 'api.minimaxi.com', 'api.minimax.io'],
  },
  xiaomi: {
    exactHosts: [
      'token-plan-cn.xiaomimimo.com',
      'token-plan-sgp.xiaomimimo.com',
      'token-plan-ams.xiaomimimo.com',
      'api.xiaomimimo.com',
    ],
  },
  stepfun: {
    exactHosts: ['api.stepfun.com'],
  },
  opencode: {
    exactHosts: ['opencode.ai'],
  },
};

/** 属于多厂商聚合或多模型云接入平台的官方品牌（按主机区分 DashScope 主域与百炼多模型 Token Plan）。 */
const ALWAYS_MULTI_VENDOR_OFFICIAL_BRANDS: ReadonlySet<KnownBrandId> = new Set([
  'openrouter',
  'opencode',
  'ark',
  'qianfan',
]);

export function isMultiVendorOfficialEndpoint(brand: KnownBrandId, normalizedHost: string): boolean {
  if (ALWAYS_MULTI_VENDOR_OFFICIAL_BRANDS.has(brand)) return true;
  if (brand === 'qwen' && normalizedHost.startsWith('token-plan.') && normalizedHost.endsWith('.maas.aliyuncs.com')) {
    return true;
  }
  return false;
}

const PRESET_BRAND_MAP: Readonly<Record<string, KnownBrandId>> = {
  deepseek: 'deepseek',
  anthropic: 'anthropic',
  'kimi-moonshot': 'moonshot',
  'kimi-code': 'moonshot',
  qianfan: 'qianfan',
  'qianfan-token-plan': 'qianfan',
  'google-gemini': 'google',
  openai: 'openai',
  xai: 'xai',
  mistral: 'mistral',
  openrouter: 'openrouter',
  'zhipu-glm': 'zhipu',
  bailian: 'qwen',
  'bailian-token-plan': 'qwen',
  ark: 'ark',
  'ark-coding-plan': 'ark',
  minimax: 'minimax',
  'minimax-m-plan': 'minimax',
  'xiaomi-mimo-token-plan': 'xiaomi',
  'step-plan': 'stepfun',
  'opencode-go': 'opencode',
  'opencode-zen': 'opencode',
};

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const DNS_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const RFC1123_LOWER_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const STRICT_IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;

function isStrictIpv4Hostname(host: string): boolean {
  if (!STRICT_IPV4_RE.test(host)) return false;
  return host.split('.').every((part) => {
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

/**
 * 校验端点主机名本身的结构合法性（在将其归类为本地、官方或合法自定义中转之前）：
 * - 允许标准 IPv6 字面量（`[...]`）、标准点分十进制 IPv4、合法 DNS/IDN（UTS #46 规整后的 ASCII 标签满足 RFC 1123）及合法单段内网主机名；
 * - 拒绝单独连字符 `-`、首尾连字符、空标签（`..`）、下划线、超长标签（>63）、超长域名（>253）、非规范 IPv4 简写与纯数字顶级域。
 */
export function isValidEndpointHostname(normalizedHost: string, rawHost?: string): boolean {
  const host = normalizedHost.toLowerCase();
  if (!host) return false;

  if (host.startsWith('[') && host.endsWith(']')) {
    if (host.includes(' ') || host.includes('@')) return false;
    try {
      if (new URL(`http://${host}`).hostname !== host) return false;
      if (
        rawHost !== undefined &&
        new URL(`http://${rawHost}`).hostname !== host
      ) {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  if (isStrictIpv4Hostname(host)) {
    if (rawHost !== undefined && rawHost.toLowerCase() !== host) {
      return false;
    }
    return true;
  }

  const dnsBody = host.endsWith('.') ? host.slice(0, -1) : host;
  if (!dnsBody || dnsBody.length > 253) return false;
  if (dnsBody.startsWith('.') || dnsBody.endsWith('.') || dnsBody.includes('..')) return false;
  if (!/^[a-z0-9.-]+$/.test(dnsBody)) return false;

  const labels = dnsBody.split('.');
  for (const label of labels) {
    if (!RFC1123_LOWER_LABEL_RE.test(label)) return false;
  }
  const lastLabel = labels[labels.length - 1] ?? '';
  if (/^\d+$/.test(lastLabel)) return false;
  return true;
}

/**
 * 在 URL 解析器执行 UTS #46 / IDNA 规范化之前校验原始主机名：
 * 仅放行纯 ASCII 合法 DNS 主机（拒绝全角字符、非 ASCII 混淆、尾点、空标签、
 * 单连字符/首尾连字符、超长标签及 Punycode `xn--`）。不影响路径与查询参数字符。
 */
export function isStrictAsciiDnsHostname(rawHost: string): boolean {
  if (!rawHost || rawHost.length > 253) return false;
  if (!/^[A-Za-z0-9.-]+$/.test(rawHost)) return false;
  if (rawHost.startsWith('.') || rawHost.endsWith('.') || rawHost.includes('..')) return false;
  const labels = rawHost.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return false;
    if (label.toLowerCase().startsWith('xn--')) return false;
  }
  return true;
}

interface RawUrlAuthority {
  scheme: string;
  rawAuthority: string;
  rawHost: string;
  hasUserinfo: boolean;
  hasBackslash: boolean;
}

/** 在 `new URL()` 标准化前切出 scheme 与 authority（到首个 `/`、`?` 或 `#`），避免误伤合法路径。 */
function extractRawUrlAuthority(trimmed: string): RawUrlAuthority | null {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(trimmed);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  const rawAuthority = match[2];
  const hasBackslash = rawAuthority.includes('\\');
  const hasUserinfo = rawAuthority.includes('@');
  const hostPortPart = hasUserinfo ? rawAuthority.slice(rawAuthority.lastIndexOf('@') + 1) : rawAuthority;
  let rawHost = hostPortPart;
  if (hostPortPart.startsWith('[')) {
    const closeIdx = hostPortPart.indexOf(']');
    rawHost = closeIdx === -1 ? hostPortPart : hostPortPart.slice(0, closeIdx + 1);
  } else {
    const colonIdx = hostPortPart.lastIndexOf(':');
    if (colonIdx !== -1 && /^[0-9]+$/.test(hostPortPart.slice(colonIdx + 1))) {
      rawHost = hostPortPart.slice(0, colonIdx);
    }
  }
  return { scheme, rawAuthority, rawHost, hasUserinfo, hasBackslash };
}

/**
 * 与宿主 IPC 守卫共用的供应商端点基础安全校验：
 * - 拒绝空串、控制字符、模板占位符 `{...}`、authority 反斜杠与 URL 内嵌用户信息；
 * - 远端必须使用 `https:`；仅本机回环（`127.0.0.1` / `localhost` / `[::1]`）允许 `http:`。
 */
export function isAllowedProviderEndpointUrl(raw: string): boolean {
  const parsed = parseProviderEndpoint(raw);
  return parsed.status === 'local' || parsed.status === 'remote';
}

export type ParsedProviderEndpoint =
  | { status: 'unset' }
  | { status: 'invalid'; host: string | null; reason: 'invalid-url' | 'invalid-host' | 'userinfo-forbidden' | 'https-required' | 'placeholder-or-nul' }
  | { status: 'local'; host: string; port: string; rawHost: string }
  | {
      status: 'remote';
      host: string;
      rawHost: string;
      rawHostIsStrictAsciiDns: boolean;
      rawHostNormalizedDiffers: boolean;
      port: string;
      standardHttpsPort: boolean;
      hasQueryOrHash: boolean;
    };

/** 解析并按宿主同等安全口径分类端点 URL（先验地址与主机合法性，再判官方归属与中转，保留原始主机名以便识别规范化混淆）。 */
export function parseProviderEndpoint(baseUrl?: string): ParsedProviderEndpoint {
  const trimmed = (baseUrl ?? '').trim();
  if (!trimmed) return { status: 'unset' };
  if (hasAsciiControlChar(trimmed) || /\{[^}]*\}/.test(trimmed)) {
    return { status: 'invalid', host: null, reason: 'placeholder-or-nul' };
  }
  const rawAuth = extractRawUrlAuthority(trimmed);
  if (!rawAuth || rawAuth.hasBackslash) {
    return { status: 'invalid', host: null, reason: 'invalid-url' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { status: 'invalid', host: null, reason: 'invalid-url' };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) {
    return { status: 'invalid', host: null, reason: 'invalid-url' };
  }
  if (rawAuth.hasUserinfo || parsed.username !== '' || parsed.password !== '') {
    return { status: 'invalid', host, reason: 'userinfo-forbidden' };
  }
  if (!isValidEndpointHostname(host, rawAuth.rawHost)) {
    return { status: 'invalid', host, reason: 'invalid-host' };
  }
  if (isLoopbackHostname(host)) {
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { status: 'local', host, port: parsed.port, rawHost: rawAuth.rawHost };
    }
    return { status: 'invalid', host, reason: 'https-required' };
  }
  if (parsed.protocol !== 'https:') {
    return { status: 'invalid', host, reason: 'https-required' };
  }
  const standardHttpsPort = parsed.port === '' || parsed.port === '443';
  const hasQueryOrHash = parsed.search !== '' || parsed.hash !== '';
  const rawHost = rawAuth.rawHost;
  const rawHostIsStrictAsciiDns = isStrictAsciiDnsHostname(rawHost);
  const rawHostNormalizedDiffers = rawHost.toLowerCase() !== host;
  return {
    status: 'remote',
    host,
    rawHost,
    rawHostIsStrictAsciiDns,
    rawHostNormalizedDiffers,
    port: parsed.port,
    standardHttpsPort,
    hasQueryOrHash,
  };
}

/**
 * 按 URL 解析器归一后的主机名查找所属官方品牌（供身份认证与模型归属隔离共用）。
 * 不在此层拒绝尾点等非严格形式：徽标严格认证由 officialBrandOfHost 另行校验 rawHost 规范度；
 * 模型参考分类必须保留尾点官方主机的归属，才能归入 official-noncanonical 拒绝而非落入 custom-relay。
 */
export function matchOfficialBrandByHostname(normalizedHost: string): KnownBrandId | null {
  const lower = normalizedHost.toLowerCase().replace(/\.+$/, '');
  if (!lower) return null;
  for (const [brand, rule] of Object.entries(OFFICIAL_BRAND_ENDPOINT_RULES) as Array<[KnownBrandId, OfficialBrandEndpointRule]>) {
    if (rule.exactHosts.includes(lower)) {
      return brand;
    }
    if (rule.hostPatterns?.some((re) => re.test(lower))) {
      return brand;
    }
  }
  return null;
}

/**
 * 仅在端点通过安全校验（HTTPS、标准 443 端口、无用户信息、无查询/片段、
 * 原始主机名为合法纯 ASCII DNS 且未被 URL 解析器改写）且精确命中官方主机白名单时返回官方品牌 ID；
 * 其余全部返回 null。
 */
export function officialBrandOfHost(baseUrl?: string): KnownBrandId | null {
  const parsed = parseProviderEndpoint(baseUrl);
  if (
    parsed.status !== 'remote' ||
    !parsed.standardHttpsPort ||
    parsed.hasQueryOrHash ||
    !parsed.rawHostIsStrictAsciiDns ||
    parsed.rawHostNormalizedDiffers
  ) {
    return null;
  }
  return matchOfficialBrandByHostname(parsed.host);
}

export type ModelReferenceEndpointKind =
  | 'unset'
  | 'invalid'
  | 'local'
  | 'custom-relay'
  | 'official-strict'
  | 'official-noncanonical';

export interface ModelReferenceEndpointClassification {
  kind: ModelReferenceEndpointKind;
  strictOfficialBrand: KnownBrandId | null;
  hostOwnerBrand: KnownBrandId | null;
  isMultiVendorPlatform: boolean;
  host: string | null;
}

/**
 * 为模型参考解析提供与供应商身份完全同源的端点分类：
 * - 官方主机即使携带查询参数、片段、非标准端口或全角规范化混淆，仍识别出 `hostOwnerBrand`
 *   并归入 `official-noncanonical`，绝不退化为自定义中转的宽松匹配。
 */
export function classifyEndpointForModelReference(baseUrl?: string): ModelReferenceEndpointClassification {
  const parsed = parseProviderEndpoint(baseUrl);
  if (parsed.status === 'unset') {
    return { kind: 'unset', strictOfficialBrand: null, hostOwnerBrand: null, isMultiVendorPlatform: false, host: null };
  }
  if (parsed.status === 'invalid') {
    return { kind: 'invalid', strictOfficialBrand: null, hostOwnerBrand: null, isMultiVendorPlatform: false, host: parsed.host };
  }
  if (parsed.status === 'local') {
    return { kind: 'local', strictOfficialBrand: null, hostOwnerBrand: null, isMultiVendorPlatform: false, host: parsed.host };
  }
  const hostOwnerBrand = matchOfficialBrandByHostname(parsed.host);
  if (hostOwnerBrand) {
    const isStrict =
      parsed.standardHttpsPort &&
      !parsed.hasQueryOrHash &&
      parsed.rawHostIsStrictAsciiDns &&
      !parsed.rawHostNormalizedDiffers;
    if (isStrict) {
      return {
        kind: 'official-strict',
        strictOfficialBrand: hostOwnerBrand,
        hostOwnerBrand,
        isMultiVendorPlatform: isMultiVendorOfficialEndpoint(hostOwnerBrand, parsed.host),
        host: parsed.host,
      };
    }
    return {
      kind: 'official-noncanonical',
      strictOfficialBrand: null,
      hostOwnerBrand,
      isMultiVendorPlatform: false,
      host: parsed.host,
    };
  }
  return {
    kind: 'custom-relay',
    strictOfficialBrand: null,
    hostOwnerBrand: null,
    isMultiVendorPlatform: false,
    host: parsed.host,
  };
}

export function brandOfPreset(presetId?: string | null): KnownBrandId | null {
  const key = (presetId ?? '').trim().toLowerCase();
  return Object.hasOwn(PRESET_BRAND_MAP, key) ? PRESET_BRAND_MAP[key] : null;
}

/**
 * 仅用于「快速接入目录」卡片在创建前展示预设目录徽标（例如无默认地址的订阅预设）。
 * 已配置或编辑中的供应商严禁使用本函数代替实际端点身份验证。
 */
export function catalogBrandOfPreset(presetId?: string | null, baseUrlTemplate?: string): BrandId {
  return officialBrandOfHost(baseUrlTemplate) ?? brandOfPreset(presetId) ?? 'generic';
}

/**
 * 计算供应商的系统核验身份：严格且唯一依赖实际可信的官方 HTTPS 端点。
 * 空地址、无效地址、非 HTTPS、非标准端口、自定义中转或本地网关一律返回 'generic'，
 * 绝不凭名称、presetId、协议类型或自定义图标认定官方身份。
 */
export function brandOf(input: {
  baseUrl?: string;
  name?: string;
  presetId?: string | null;
  protocol?: string;
}): BrandId {
  return officialBrandOfHost(input.baseUrl) ?? 'generic';
}

export type ProviderAccessKind =
  | 'official-preset'
  | 'official-host'
  | 'local-gateway'
  | 'custom-endpoint'
  | 'invalid-endpoint'
  | 'unset';

export type ProviderCredentialKind =
  | 'subscription-key'
  | 'local-optional'
  | 'api-key';

export interface ProviderEndpointSummary {
  host: string | null;
  accessKind: ProviderAccessKind;
  credentialKind: ProviderCredentialKind;
  officialBrand: KnownBrandId | null;
}

/** 计算配置前与详情页展示的真实主机、接入类型与凭证种类，与宿主安全校验保持严格一致。 */
export function describeProviderEndpoint(input: {
  baseUrl?: string;
  presetId?: string | null;
  presetCategory?: PresetCategory | null;
  protocol?: string;
  authMode?: string | null;
}): ProviderEndpointSummary {
  const parsed = parseProviderEndpoint(input.baseUrl);
  if (parsed.status === 'unset') {
    return {
      host: null,
      accessKind: 'unset',
      credentialKind: input.presetCategory === 'subscription' ? 'subscription-key' : 'api-key',
      officialBrand: null,
    };
  }
  if (parsed.status === 'invalid') {
    return {
      host: parsed.host,
      accessKind: 'invalid-endpoint',
      credentialKind: 'api-key',
      officialBrand: null,
    };
  }
  if (parsed.status === 'local') {
    return {
      host: parsed.port ? `${parsed.host}:${parsed.port}` : parsed.host,
      accessKind: 'local-gateway',
      credentialKind: 'local-optional',
      officialBrand: null,
    };
  }
  const officialBrand = officialBrandOfHost(input.baseUrl);
  const baseDisplayHost = parsed.rawHostNormalizedDiffers ? parsed.rawHost : parsed.host;
  const displayHost = parsed.port && parsed.port !== '443' ? `${baseDisplayHost}:${parsed.port}` : baseDisplayHost;
  if (officialBrand) {
    const presetBrand = brandOfPreset(input.presetId);
    const accessKind: ProviderAccessKind = presetBrand === officialBrand ? 'official-preset' : 'official-host';
    const credentialKind: ProviderCredentialKind =
      input.presetCategory === 'subscription' && accessKind === 'official-preset'
        ? 'subscription-key'
        : 'api-key';
    return { host: displayHost, accessKind, credentialKind, officialBrand };
  }
  return {
    host: displayHost,
    accessKind: 'custom-endpoint',
    credentialKind: 'api-key',
    officialBrand: null,
  };
}
