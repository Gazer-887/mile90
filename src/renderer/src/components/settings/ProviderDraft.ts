import { t as translateSetting } from '@shared/i18n/index.js';
import type {
  ModelProtocolAssignment,
  ProviderAuthMode,
  ProviderConfigPublic,
  ProviderCustomIcon,
  ProviderFacePublic,
  ProviderProtocol,
  ProviderRequestIdentity,
  SaveProviderConfigInput,
} from '@shared/contracts';
import type { ModelOptionConfig } from '@shared/model-config/types';
import { getProviderPreset, type ProviderPreset } from '@shared/provider-presets';
import { parseProviderEndpoint } from '@shared/provider-identity';
import type { ModelMetadata, ProbeProviderProtocolsInput, TestProviderConnectionInput } from '@renderer/types/bridge';

export interface ProviderDraft {
  id: string;
  isNew: boolean;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  modelsUrl?: string;
  /**
   * 并存协议面；faces[0] 为默认面。默认面的地址与认证由上面的 protocol/baseUrl/authMode
   * 承担（表单里默认面就是「API 格式 + Base URL」），其余面只在检测加入或高级折叠里增删。
   */
  faces: ProviderFacePublic[];
  defaultModelId: string;
  authMode: ProviderAuthMode | null;
  requestIdentity: ProviderRequestIdentity;
  presetId: string | null;
  models: string[];
  modelOptions: Record<string, ModelOptionConfig>;
  trialModelId: string;
  customHeaders: Record<string, string>;
  customHeaderRows: CustomHeaderRow[];
  customIcon: ProviderCustomIcon | null;
}

export interface CustomHeaderRow {
  id: number;
  name: string;
  value: string;
}

export const CUSTOM_HEADER_LIMIT = 20;
const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade',
  'proxy-authorization', 'te', 'trailer', 'authorization', 'x-api-key', 'x-goog-api-key',
]);

export function customHeaderRowError({ name, value }: CustomHeaderRow) {
  if (!name && !value) return null;
  if (/[\r\n]/.test(name) || name.includes('\0') || !/^[!#$%&'*+\-.^_\x60|~0-9A-Za-z]{1,128}$/.test(name.trim())) {
    return 'settings.providerExtras.invalidHeaderName';
  }
  if (FORBIDDEN_HEADERS.has(name.trim().toLowerCase())) return 'settings.providerExtras.forbiddenHeader';
  if (/[\r\n]/.test(value) || value.includes('\0') || value.length > 4096) {
    return 'settings.providerExtras.invalidHeaderValue';
  }
  return null;
}

export function customHeaderRecord(rows: CustomHeaderRow[]): Record<string, string> {
  const entries = new Map<string, [string, string]>();
  for (const row of rows) {
    const name = row.name.trim();
    if (name) entries.set(name.toLowerCase(), [name, row.value]);
  }
  return Object.fromEntries(entries.values());
}

function headerRowsOf(headers: Record<string, string>): CustomHeaderRow[] {
  return Object.entries(headers).map(([name, value], id) => ({ id, name, value }));
}

function draftHeaders(target: ProviderDraft) {
  const rows = target.customHeaderRows.length ? target.customHeaderRows : headerRowsOf(target.customHeaders);
  if (rows.length > CUSTOM_HEADER_LIMIT) {
    return { ok: false, error: translateSetting('settings.providerExtras.headerLimit') } as const;
  }
  for (const row of rows) {
    const error = customHeaderRowError(row);
    if (error) return { ok: false, error: translateSetting(error) } as const;
  }
  return { ok: true, headers: customHeaderRecord(rows) } as const;
}

export interface ConnState {
  state: 'testing' | 'connected' | 'denied' | 'failed';
  text: string;
  message?: string;
  latencyMs?: number | null;
}

export interface MergedModelRow {
  modelId: string;
  isDefault: boolean;
  meta: ModelMetadata | null;
  /** 最近一次刷新后的差异：退役 / 仍有效；未刷新为 null。候选不进入成员行。 */
  freshness: 'retired' | 'active' | null;
}

export interface DraftFieldErrors {
  name?: string;
  baseUrl?: string;
  defaultModelId?: string;
  key?: string;
  authMode?: string;
}

export const PROTOCOL_LABEL: Record<ProviderProtocol, string> = {
  get 'openai-compatible'() { return translateSetting('settings.b.providerDraft.openaiCompatible'); },
  'openai-responses': 'OpenAI Responses',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
};

export const PROTOCOL_OPTIONS: Array<{ value: ProviderProtocol; label: string }> = [
  { value: 'openai-compatible', get label() { return PROTOCOL_LABEL['openai-compatible']; } },
  { value: 'openai-responses', label: PROTOCOL_LABEL['openai-responses'] },
  { value: 'anthropic', label: PROTOCOL_LABEL.anthropic },
  { value: 'gemini', label: PROTOCOL_LABEL.gemini },
];

/** 协议可读短名：给支持协议胶囊与模型行的生效协议徽章用；完整名放在 title 里。 */
export const PROTOCOL_SHORT: Record<ProviderProtocol, string> = {
  'openai-compatible': 'OpenAI',
  'openai-responses': 'Responses',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
};

/** 支持行的协议顺序与表单「API 格式」选项一致，两处不各写一份。 */
const PROTOCOL_ORDER: ProviderProtocol[] = PROTOCOL_OPTIONS.map((option) => option.value);

/**
 * 已声明协议压缩成一行可读协议名（如「OpenAI / Responses / Anthropic / Gemini」）。
 * 顺序取 PROTOCOL_ORDER，缺面不占位；不显示地址、modelsUrl、默认面等后端参数。
 */
export function protocolSupportLabel(faces: Array<{ protocol: ProviderProtocol }>): string {
  return PROTOCOL_ORDER.filter((protocol) => faces.some((face) => face.protocol === protocol))
    .map((protocol) => PROTOCOL_SHORT[protocol])
    .join(' / ');
}

const LOCAL_ENDPOINT_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** 本机回环的明文 http 才视为本地端点；其余地址都必须 https。 */
export function isLocalEndpoint(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' && LOCAL_ENDPOINT_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

export function validateBaseUrl(raw: string): { ok: boolean; reason?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: translateSetting('settings.b.providerDraft.enterTheEndpointUrl') };
  }
  if (/\{[^}]*\}/.test(trimmed)) {
    return { ok: false, reason: translateSetting('settings.b.providerDraft.replaceThePlaceholderWithYourActualEndpoint') };
  }
  const parsed = parseProviderEndpoint(trimmed);
  if (parsed.status === 'invalid') {
    if (parsed.reason === 'userinfo-forbidden') {
      return { ok: false, reason: translateSetting('settings.b.providerDraft.keepUsernamesAndPasswordsOutOfThe') };
    }
    if (parsed.reason === 'https-required') {
      return {
        ok: false,
        reason: translateSetting('settings.b.providerDraft.useHttpsForRemoteEndpointsLocalLoopback'),
      };
    }
    return { ok: false, reason: translateSetting('settings.b.providerDraft.enterAValidEndpointUrl') };
  }
  if (parsed.status !== 'local' && parsed.status !== 'remote') {
    return { ok: false, reason: translateSetting('settings.b.providerDraft.enterAValidEndpointUrl') };
  }
  // 保存后会按路由拼接请求地址，查询参数和片段会让拼接结果失效。
  if ((parsed.status === 'remote' && parsed.hasQueryOrHash) || /[?#]/.test(trimmed)) {
    return { ok: false, reason: translateSetting('settings.b.providerDraft.keepQueryParametersAndFragmentsOutOf') };
  }
  return { ok: true };
}

/**
 * O / R 使用 Bearer，Anthropic 和 Gemini 的默认认证可由预设指定。
 */
export function faceAuthMode(
  protocol: ProviderProtocol,
  preset?: ProviderPreset,
): ProviderAuthMode {
  if (protocol !== 'anthropic' && protocol !== 'gemini') return 'bearer';
  const presetAuth = preset?.authDefault[protocol];
  if (presetAuth === 'bearer') return presetAuth;
  return protocol === 'gemini' ? 'x-goog-api-key' : 'x-api-key';
}

function resolveFaceAuth(protocol: ProviderProtocol, auth: ProviderAuthMode | null | undefined, preset?: ProviderPreset) {
  if (auth === 'bearer' || (protocol === 'anthropic' && auth === 'x-api-key') ||
    (protocol === 'gemini' && auth === 'x-goog-api-key')) return auth;
  return faceAuthMode(protocol, preset);
}

function presetOf(draft: ProviderDraft): ProviderPreset | undefined {
  return draft.presetId ? getProviderPreset(draft.presetId) : undefined;
}

function trimFace(face: ProviderFacePublic, preset?: ProviderPreset): ProviderFacePublic {
  const baseUrl = face.baseUrl.trim().replace(/\/+$/, '');
  const modelsUrl = face.modelsUrl?.trim();
  const authMode = resolveFaceAuth(face.protocol, face.authMode, preset);
  return {
    protocol: face.protocol,
    baseUrl,
    ...(modelsUrl ? { modelsUrl } : {}),
    authMode,
    ...(face.pathMode ? { pathMode: face.pathMode } : {}),
  };
}

export interface ProviderFacePatch {
  baseUrl?: string;
  modelsUrl?: string | null;
  authMode?: ProviderAuthMode | null;
  pathMode?: 'versioned' | 'as-is' | null;
}

/**
 * 草稿的协议面（faces[0] 为默认面）：默认面由顶层 protocol/baseUrl/authMode/modelsUrl 投影，
 * 其余面从草稿里取，按协议去重。顶层字段是默认面的唯一真源，避免草稿内两处漂移。
 */
export function draftFaces(target: ProviderDraft): ProviderFacePublic[] {
  const preset = presetOf(target);
  const defaultPathMode =
    target.faces.find((face) => face.protocol === target.protocol)?.pathMode ?? null;
  const defaultModelsUrl = target.modelsUrl?.trim();
  const defaultFace: ProviderFacePublic = {
    protocol: target.protocol,
    baseUrl: target.baseUrl.trim().replace(/\/+$/, ''),
    ...(defaultModelsUrl ? { modelsUrl: defaultModelsUrl } : {}),
    ...(target.authMode || target.protocol === 'gemini'
      ? { authMode: resolveFaceAuth(target.protocol, target.authMode, preset) }
      : {}),
    ...(defaultPathMode ? { pathMode: defaultPathMode } : {}),
  };

  const seen = new Set<ProviderProtocol>([defaultFace.protocol]);
  const faces: ProviderFacePublic[] = [defaultFace];
  for (const face of target.faces) {
    if (seen.has(face.protocol)) continue;
    seen.add(face.protocol);
    faces.push(trimFace(face, preset));
  }
  return faces;
}

/** 检测加入一个协议面；该协议已声明（含默认面）时原样返回，不重复面也不悄悄改地址。 */
export function withFaceAdded(draft: ProviderDraft, face: ProviderFacePublic): ProviderDraft {
  const current = draftFaces(draft);
  if (current.some((item) => item.protocol === face.protocol)) return draft;
  // 追加到末尾：已声明的面保持原有次序，新面不插队到既有兼供面之前。
  return {
    ...draft,
    faces: [...current, trimFace(face, presetOf(draft))],
  };
}

/** 给尚未声明的协议手动补一面，默认复用预设或当前默认面地址并可立即编辑。 */
export function withManualFaceAdded(
  draft: ProviderDraft,
  protocol: ProviderProtocol,
): ProviderDraft {
  const current = draftFaces(draft);
  if (current.some((item) => item.protocol === protocol)) return draft;

  const preset = presetOf(draft);
  const presetFace = preset?.faces.find((face) => face.protocol === protocol);
  const baseUrl =
    presetFace?.baseUrlTemplate && presetFace.baseUrlTemplate.trim()
      ? presetFace.baseUrlTemplate
      : draft.baseUrl.trim();
  const nextFace = trimFace(
    {
      protocol,
      baseUrl,
      ...(presetFace?.modelsUrl ? { modelsUrl: presetFace.modelsUrl } : {}),
      authMode: faceAuthMode(protocol, preset),
      ...(presetFace?.pathMode ? { pathMode: presetFace.pathMode } : {}),
    },
    preset,
  );
  return {
    ...draft,
    faces: [...current, nextFace],
  };
}

/** 高级折叠里移除一个兼供面；默认面不可在这里移除（它由 API 格式与 Base URL 承担）。 */
export function withFaceRemoved(draft: ProviderDraft, protocol: ProviderProtocol): ProviderDraft {
  if (protocol === draft.protocol) return draft;
  return { ...draft, faces: draftFaces(draft).filter((face) => face.protocol !== protocol) };
}

/** 更新草稿中任意协议面的配置；更新默认面时同步顶层字段。 */
export function withFaceUpdated(
  draft: ProviderDraft,
  protocol: ProviderProtocol,
  patch: ProviderFacePatch,
): ProviderDraft {
  const current = draftFaces(draft);
  const target = current.find((face) => face.protocol === protocol);
  if (!target) return draft;

  const preset = presetOf(draft);
  const nextBaseUrl = patch.baseUrl !== undefined ? patch.baseUrl : target.baseUrl;
  const rawModelsUrl =
    patch.modelsUrl !== undefined ? patch.modelsUrl : target.modelsUrl;
  const nextModelsUrl = rawModelsUrl === null ? undefined : rawModelsUrl;
  const nextAuthMode = resolveFaceAuth(protocol, patch.authMode !== undefined ? patch.authMode : target.authMode, preset);
  const rawPathMode =
    patch.pathMode !== undefined ? patch.pathMode : target.pathMode;
  const nextPathMode = rawPathMode === null ? undefined : rawPathMode;

  const updatedFace: ProviderFacePublic = {
    protocol,
    baseUrl: nextBaseUrl,
    ...(nextModelsUrl && nextModelsUrl.trim() ? { modelsUrl: nextModelsUrl } : {}),
    authMode: nextAuthMode,
    ...(nextPathMode ? { pathMode: nextPathMode } : {}),
  };

  const nextFaces = current.map((face) =>
    face.protocol === protocol ? updatedFace : face,
  );

  if (protocol === draft.protocol) {
    return {
      ...draft,
      baseUrl: nextBaseUrl,
      modelsUrl: nextModelsUrl,
      authMode: nextAuthMode,
      faces: nextFaces,
    };
  }

  return {
    ...draft,
    faces: nextFaces,
  };
}

/** 高级折叠里改兼供面地址；默认面地址改上面那个 Base URL 字段。 */
export function withFaceAddress(
  draft: ProviderDraft,
  protocol: ProviderProtocol,
  baseUrl: string,
): ProviderDraft {
  if (protocol === draft.protocol) return draft;
  return withFaceUpdated(draft, protocol, { baseUrl });
}

/**
 * 模型级协议归属补丁：选默认面等于「跟随默认」，直接删覆盖，不留冗余记录。
 * 存储为整体替换语义，返回完整 modelProtocols（空对象表示清空全部覆盖）。
 */
export function buildModelProtocols(
  provider: ProviderConfigPublic,
  modelId: string,
  protocol: ProviderProtocol | null,
): Record<string, ModelProtocolAssignment> {
  // 起点先剪掉非成员的残留归属，避免一次无关写入把幽灵记录带回去。
  const next: Record<string, ModelProtocolAssignment> = pruneModelProtocols(
    provider,
    modelsOfProvider(provider),
  );
  if (!protocol || protocol === provider.protocol) {
    delete next[modelId];
  } else {
    next[modelId] = { defaultProtocol: protocol };
  }
  return next;
}

/** 模型生效协议：模型级归属优先，缺省用默认面。界面据此显示协议徽章。 */
export function effectiveModelProtocol(
  provider: ProviderConfigPublic,
  modelId: string,
): { protocol: ProviderProtocol; overridden: boolean } {
  const assigned = provider.modelProtocols?.[modelId]?.defaultProtocol;
  if (assigned) return { protocol: assigned, overridden: true };
  return { protocol: provider.protocol, overridden: false };
}

export function effectiveModelFace(provider: ProviderConfigPublic, modelId: string) {
  const { protocol } = effectiveModelProtocol(provider, modelId);
  return provider.faces?.find(face => face.protocol === protocol) ??
    (protocol === provider.protocol ? { protocol, baseUrl: provider.baseUrl } : null);
}

/** 已声明的协议（含缺省单面），供成员行与支持行逐项列出可选面。 */
export function declaredProtocols(provider: ProviderConfigPublic): ProviderProtocol[] {
  const faces =
    provider.faces && provider.faces.length > 0
      ? provider.faces
      : [{ protocol: provider.protocol }];
  return PROTOCOL_ORDER.filter((protocol) => faces.some((face) => face.protocol === protocol));
}

/**
 * 只保留仍属成员的模型协议归属。移除模型/退役后残留的归属会指向不存在的成员，
 * 下次同名模型再加回来时会静默套用旧协议——在写库补丁里顺手剪掉。
 */
export function pruneModelProtocols(
  provider: ProviderConfigPublic,
  models: string[],
): Record<string, ModelProtocolAssignment> {
  const keep = new Set(models);
  const next: Record<string, ModelProtocolAssignment> = {};
  for (const [modelId, assignment] of Object.entries(provider.modelProtocols ?? {})) {
    if (keep.has(modelId)) next[modelId] = assignment;
  }
  return next;
}

export function fromProviderRecord(p: ProviderConfigPublic): ProviderDraft {
  const preset = p.presetId ? getProviderPreset(p.presetId) : undefined;
  const face = preset?.faces.find((f) => f.protocol === p.protocol);
  const authMode: ProviderAuthMode | null =
    p.authMode ?? p.faces?.find(item => item.protocol === p.protocol)?.authMode ??
    (p.protocol === 'anthropic' ? null : faceAuthMode(p.protocol, preset));
  // faces[0] 是默认面（存储层保证与顶层字段一致）；旧记录缺 faces 时用顶层单面构造。
  const declaredFaces: ProviderFacePublic[] =
    Array.isArray(p.faces) && p.faces.length > 0
      ? p.faces.map((item) => ({ ...item }))
      : [
          {
            protocol: p.protocol,
            baseUrl: p.baseUrl,
            ...(authMode ? { authMode } : {}),
          },
        ];
  const models = Array.isArray(p.models)
    ? p.models.filter((m) => typeof m === 'string' && m.trim().length > 0)
    : [];
  if (p.defaultModelId && !models.includes(p.defaultModelId)) {
    models.unshift(p.defaultModelId);
  }
  return {
    id: p.id,
    isNew: false,
    name: p.name,
    protocol: p.protocol,
    baseUrl: p.baseUrl,
    // modelsUrl 只用于连接测试；优先取默认面已存的值，缺省回退到预设对应协议面。
    modelsUrl: declaredFaces[0]?.modelsUrl ?? face?.modelsUrl ?? undefined,
    faces: declaredFaces,
    defaultModelId: p.defaultModelId,
    authMode,
    requestIdentity: p.requestIdentity ?? 'default',
    presetId: p.presetId ?? null,
    models,
    modelOptions: p.modelOptions ?? {},
    trialModelId: '',
    customHeaders: { ...p.customHeaders },
    customHeaderRows: headerRowsOf(p.customHeaders ?? {}),
    customIcon: p.customIcon ?? null,
  };
}

export function makeUniqueProviderId(baseId: string, existing: ProviderConfigPublic[]): string {
  const clean = baseId.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^[-._]+/, '') || 'custom';
  // 与宿主 allocateUniqueProviderId 同口径：凭证槽位在 Windows 上大小写不敏感。
  const used = new Set(existing.map(p => p.id.toLowerCase()));
  if (clean.length <= 64 && !used.has(clean.toLowerCase())) return clean;
  for (let n = 2; ; n++) {
    const tag = '-' + n;
    const prefix = clean.slice(0, 64 - tag.length).replace(/[-._]+$/, '') || 'custom';
    const candidate = prefix + tag;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

export function makeUniqueProviderName(baseName: string, existing: ProviderConfigPublic[]): string {
  const name = baseName.trim();
  const names = new Set(existing.map(p => p.name.trim()));
  if (name.length <= 128 && !names.has(name)) return name;
  for (let n = 2; ; n++) {
    const tag = ' (' + n + ')';
    const prefix = name.slice(0, Math.max(1, 128 - tag.length)).trimEnd() || 'custom';
    const candidate = prefix + tag;
    if (!names.has(candidate)) return candidate;
  }
}

export function newDraftFromPreset(
  preset: ProviderPreset,
  faceIndex: number,
  existing: ProviderConfigPublic[],
): ProviderDraft {
  // 预设声明的全部协议面都带进草稿：选中的那个做默认面（排在首位），其余面同时可用。
  const picked = preset.faces[faceIndex] ?? preset.faces[0];
  const orderedFaces = picked
    ? [picked, ...preset.faces.filter((item) => item !== picked)]
    : preset.faces;
  const faces: ProviderFacePublic[] = orderedFaces.map((item) =>
    trimFace(
      {
        protocol: item.protocol,
        baseUrl: item.baseUrlTemplate,
        ...(item.modelsUrl ? { modelsUrl: item.modelsUrl } : {}),
        ...(item.pathMode ? { pathMode: item.pathMode } : {}),
      },
      preset,
    ),
  );

  const defaultFace = faces[0];
  return {
    id: makeUniqueProviderId(preset.id, existing),
    isNew: true,
    name: makeUniqueProviderName(preset.displayName, existing),
    protocol: defaultFace?.protocol ?? 'openai-compatible',
    baseUrl: defaultFace?.baseUrl ?? '',
    modelsUrl: defaultFace?.modelsUrl ?? undefined,
    faces,
    defaultModelId: preset.defaultModelPlaceholder ?? '',
    // 表单不单列认证方式，Anthropic 未定预设时按官方 x-api-key 落地，避免没有可控入口的死路。
    authMode: defaultFace?.authMode ?? faceAuthMode('openai-compatible', preset),
    requestIdentity: preset.requestIdentity,
    presetId: preset.id,
    models: [],
    modelOptions: {},
    trialModelId: '',
    customHeaders: {},
    customHeaderRows: [],
    customIcon: null,
  };
}

export function newCustomDraft(existing: ProviderConfigPublic[]): ProviderDraft {
  return {
    id: makeUniqueProviderId('custom', existing),
    isNew: true,
    name: '',
    protocol: 'openai-compatible',
    baseUrl: '',
    faces: [{ protocol: 'openai-compatible', baseUrl: '', authMode: 'bearer' }],
    defaultModelId: '',
    authMode: 'bearer',
    requestIdentity: 'default',
    presetId: null,
    models: [],
    modelOptions: {},
    trialModelId: '',
    customHeaders: {},
    customHeaderRows: [],
    customIcon: null,
  };
}

export function applyProtocolChange(
  draft: ProviderDraft,
  preset: ProviderPreset | undefined,
  nextProtocol: ProviderProtocol,
): ProviderDraft {
  const presetFace = preset?.faces.find((f) => f.protocol === nextProtocol);
  const previousFaces = draftFaces(draft);
  const declaredTarget = previousFaces.find((item) => item.protocol === nextProtocol);
  const nextAuth = resolveFaceAuth(nextProtocol, declaredTarget?.authMode, preset);
  const nextBaseUrl = declaredTarget
    ? declaredTarget.baseUrl || presetFace?.baseUrlTemplate || draft.baseUrl
    : (presetFace?.baseUrlTemplate ?? draft.baseUrl);
  const nextModelsUrl = declaredTarget ? declaredTarget.modelsUrl : presetFace?.modelsUrl;
  const nextPathMode = declaredTarget ? declaredTarget.pathMode : presetFace?.pathMode;
  const previousDefault = previousFaces[0];

  // 切换默认面只换「谁是默认」，不能顺手删掉用户已经声明的其他面：
  // 多面配置里旧默认面降为兼供面保留；单面配置没有可保留的面，默认面就地替换。
  const keepAsExtra =
    previousDefault && previousDefault.protocol !== nextProtocol && previousFaces.length > 1
      ? [previousDefault]
      : [];

  return {
    ...draft,
    protocol: nextProtocol,
    baseUrl: nextBaseUrl,
    modelsUrl: nextModelsUrl ?? undefined,
    authMode: nextAuth,
    faces: [
      {
        protocol: nextProtocol,
        baseUrl: nextBaseUrl,
        ...(nextModelsUrl ? { modelsUrl: nextModelsUrl } : {}),
        authMode: nextAuth,
        ...(nextPathMode ? { pathMode: nextPathMode } : {}),
      },
      ...keepAsExtra,
      ...previousFaces.filter(
        (item) =>
          item.protocol !== nextProtocol &&
          item.protocol !== previousDefault?.protocol &&
          // 预设声明过该协议时，其余面属于用户选中的预设，保留；自定义供应商只换默认面本身。
          (presetFace || item.protocol !== draft.protocol),
      ),
    ],
  };
}

export function validateDraft(
  draft: ProviderDraft,
  options: {
    keyInput: string;
    keyConfigured: boolean;
    requireKey: boolean;
    requireDefaultModel?: boolean;
    requireName?: boolean;
  },
): DraftFieldErrors {
  const errors: DraftFieldErrors = {};
  const requireName = options.requireName ?? true;
  const requireDefaultModel = options.requireDefaultModel ?? true;

  if (requireName && !draft.name.trim()) {
    errors.name = translateSetting('settings.b.providerDraft.enterTheProviderName');
  }

  const urlCheck = validateBaseUrl(draft.baseUrl);
  if (!urlCheck.ok) {
    errors.baseUrl = urlCheck.reason ?? translateSetting('settings.b.providerDraft.checkTheEndpointUrl');
  }

  if (requireDefaultModel && !draft.defaultModelId.trim()) {
    errors.defaultModelId = translateSetting('settings.b.providerDraft.enterTheDefaultModelId');
  }

  if (draft.protocol === 'anthropic' && !draft.authMode) {
    errors.authMode = translateSetting('settings.b.providerDraft.selectAnAuthenticationMethod');
  }

  const hasKey = options.keyConfigured || options.keyInput.trim().length > 0;
  if (options.requireKey && !hasKey && !isLocalEndpoint(draft.baseUrl)) {
    errors.key = translateSetting('settings.b.providerDraft.remoteEndpointsRequireAnApiKey');
  }

  return errors;
}

export function firstErrorField(errors: DraftFieldErrors): keyof DraftFieldErrors | null {
  const order: Array<keyof DraftFieldErrors> = [
    'name',
    'baseUrl',
    'defaultModelId',
    'authMode',
    'key',
  ];
  for (const field of order) {
    if (errors[field]) return field;
  }
  return null;
}

/** 收集草稿中可用于探测/测试的有效协议面，空地址的未填兼供面跳过，非法地址显式报错。 */
export function collectValidDraftFaces(
  target: ProviderDraft,
): { ok: true; faces: ProviderFacePublic[] } | { ok: false; error: string } {
  const allFaces = draftFaces(target);
  const validFaces: ProviderFacePublic[] = [];
  for (const face of allFaces) {
    if (!face.baseUrl.trim()) {
      continue;
    }
    const baseCheck = validateBaseUrl(face.baseUrl);
    if (!baseCheck.ok) {
      return {
        ok: false,
        error: translateSetting('settings.b.providerDraft.invalidEndpointUrl', { p1: PROTOCOL_LABEL[face.protocol], p2: baseCheck.reason ?? translateSetting('settings.b.providerDraft.checkTheEndpointUrl') }),
      };
    }
    if (face.modelsUrl?.trim()) {
      const modelsCheck = validateBaseUrl(face.modelsUrl);
      if (!modelsCheck.ok) {
        return {
          ok: false,
          error: translateSetting('settings.b.providerDraft.invalidModelCatalogUrl', { p1: PROTOCOL_LABEL[face.protocol], p2: modelsCheck.reason ?? translateSetting('settings.b.providerDraft.checkTheEndpointUrl') }),
        };
      }
    }
    validFaces.push(face);
  }
  return { ok: true, faces: validFaces };
}

export function buildDraftConnectionTestInput(
  target: ProviderDraft,
  options: { apiKeyInput?: string; persistCache?: boolean } = {},
): { ok: true; input: TestProviderConnectionInput } | { ok: false; error: string } {
  const baseCheck = validateBaseUrl(target.baseUrl);
  if (!baseCheck.ok) {
    return { ok: false, error: baseCheck.reason ?? translateSetting('settings.b.providerDraft.checkTheEndpointUrl') };
  }
  const facesResult = collectValidDraftFaces(target);
  if (!facesResult.ok) return facesResult;
  const headers = draftHeaders(target);
  if (!headers.ok) return headers;

  const trimmedModelId = target.defaultModelId.trim();
  const trimmedModelsUrl = target.modelsUrl?.trim();
  const trimmedKey = options.apiKeyInput?.trim();
  const persistCache = options.persistCache ?? !target.isNew;

  return {
    ok: true,
    input: {
      providerId: target.id,
      customHeaders: headers.headers,
      protocol: target.protocol,
      baseUrl: target.baseUrl.trim().replace(/\/+$/, ''),
      ...(trimmedModelId ? { modelId: trimmedModelId } : {}),
      authMode: target.authMode,
      requestIdentity: target.requestIdentity,
      ...(trimmedModelsUrl ? { modelsUrl: trimmedModelsUrl } : {}),
      ...(facesResult.faces.length > 0 ? { faces: facesResult.faces } : {}),
      ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      persistCache,
    },
  };
}

export function buildDraftProbeProtocolsInput(
  target: ProviderDraft,
  options: { apiKeyInput?: string } = {},
): { ok: true; input: ProbeProviderProtocolsInput } | { ok: false; error: string } {
  const urlCheck = validateBaseUrl(target.baseUrl);
  if (!urlCheck.ok && !target.presetId) {
    return { ok: false, error: urlCheck.reason ?? translateSetting('settings.b.providerDraft.enterTheEndpointUrlFirst') };
  }
  const facesResult = collectValidDraftFaces(target);
  if (!facesResult.ok) return facesResult;
  const headers = draftHeaders(target);
  if (!headers.ok) return headers;

  const trimmedModelId = target.defaultModelId.trim();
  const trialModelId = target.trialModelId.trim();
  if (trialModelId.length > 128) {
    return { ok: false, error: translateSetting('settings.providerExtras.trialModelTooLong') };
  }
  const trimmedModelsUrl = target.modelsUrl?.trim();
  const trimmedKey = options.apiKeyInput?.trim();

  return {
    ok: true,
    input: {
      ...(target.isNew ? {} : { providerId: target.id }),
      ...(urlCheck.ok ? { baseUrl: target.baseUrl.trim().replace(/\/+$/, '') } : {}),
      ...(urlCheck.ok && trimmedModelsUrl ? { modelsUrl: trimmedModelsUrl } : {}),
      ...(target.requestIdentity ? { requestIdentity: target.requestIdentity } : {}),
      presetId: target.presetId,
      ...(facesResult.faces.length > 0 ? { faces: facesResult.faces } : {}),
      ...(trimmedModelId ? { modelId: trimmedModelId } : {}),
      ...(trialModelId ? { trialModelId } : {}),
      customHeaders: headers.headers,
      ...(trimmedKey ? { apiKey: trimmedKey } : {}),
    },
  };
}

export function buildProviderSaveInput(
  target: ProviderDraft,
): { ok: true; input: SaveProviderConfigInput } | { ok: false; error: string } {
  const trimmedName = target.name.trim();
  if (!trimmedName) {
    return { ok: false, error: translateSetting('settings.b.providerDraft.enterTheProviderName') };
  }
  const urlCheck = validateBaseUrl(target.baseUrl);
  if (!urlCheck.ok) {
    return { ok: false, error: urlCheck.reason ?? translateSetting('settings.b.providerDraft.checkTheEndpointUrl') };
  }
  if (target.protocol === 'anthropic' && !target.authMode) {
    return { ok: false, error: translateSetting('settings.b.providerDraft.selectAnAnthropicAuthenticationMethodBearerOr') };
  }
  const effectiveAuth = resolveFaceAuth(target.protocol, target.authMode, presetOf(target));
  const faces = draftFaces(target);
  const headers = draftHeaders(target);
  if (!headers.ok) return headers;

  // 兼供面地址由高级折叠维护：写库前逐个校验，给出可定位的错误，不静默丢弃面。
  for (const face of faces.slice(1)) {
    const faceCheck = validateBaseUrl(face.baseUrl);
    if (!faceCheck.ok) {
      return {
        ok: false,
        error: translateSetting('settings.b.providerDraft.invalidEndpointUrl', { p1: PROTOCOL_LABEL[face.protocol], p2: faceCheck.reason ?? translateSetting('settings.b.providerDraft.checkTheEndpointUrl') }),
      };
    }
  }
  for (const face of faces) {
    if (face.modelsUrl) {
      const modelsCheck = validateBaseUrl(face.modelsUrl);
      if (!modelsCheck.ok) {
        return {
          ok: false,
          error: translateSetting('settings.b.providerDraft.invalidModelCatalogUrl', { p1: PROTOCOL_LABEL[face.protocol], p2: modelsCheck.reason ?? translateSetting('settings.b.providerDraft.checkTheEndpointUrl') }),
        };
      }
    }
  }

  const trimmedDefaultModel = target.defaultModelId.trim() || target.models[0] || '';
  if (!trimmedDefaultModel) {
    return { ok: false, error: translateSetting('settings.b.providerDraft.enterTheDefaultModelId') };
  }

  const modelsSet = new Set(target.models.map((m) => m.trim()).filter((m) => m.length > 0));
  modelsSet.add(trimmedDefaultModel);

  return {
    ok: true,
    input: {
      ...(target.isNew ? { createNew: true } : {}),
      id: target.id,
      name: trimmedName,
      protocol: target.protocol,
      baseUrl: target.baseUrl.trim().replace(/\/+$/, ''),
      faces,
      defaultModelId: trimmedDefaultModel,
      authMode: effectiveAuth,
      requestIdentity: target.requestIdentity,
      presetId: target.presetId,
      models: Array.from(modelsSet),
      modelOptions: target.modelOptions,
      customHeaders: headers.headers,
      customIcon: target.customIcon,
    },
  };
}

export function modelsOfProvider(provider: ProviderConfigPublic): string[] {
  const models = Array.isArray(provider.models)
    ? provider.models.filter((m) => typeof m === 'string' && m.trim().length > 0)
    : [];
  return models.includes(provider.defaultModelId)
    ? models
    : [provider.defaultModelId, ...models];
}

/**
 * 「模型」成员列表的行数据。只包含 models 里的成员——刷新发现的候选绝不进入这里，
 * 否则用户没选过的模型会和已选模型并列，列表变成能力清单而不是收藏（#37）。
 */
export function buildMemberModelRows(
  provider: ProviderConfigPublic,
  knownMetadata: ModelMetadata[],
  fetched: ModelMetadata[] = [],
): MergedModelRow[] {
  const metaById = new Map<string, ModelMetadata>();
  for (const meta of knownMetadata) {
    if (meta.providerId === provider.id) metaById.set(meta.modelId, meta);
  }
  for (const meta of fetched) metaById.set(meta.modelId, meta);

  const latestIds = new Set(fetched.map((meta) => meta.modelId));
  return modelsOfProvider(provider).map((modelId) => ({
    modelId,
    isDefault: provider.defaultModelId === modelId,
    meta: metaById.get(modelId) ?? null,
    freshness: latestIds.size === 0 ? null : latestIds.has(modelId) ? 'active' : 'retired',
  }));
}

/** 刷新后与当前可用列表的差异。候选项只在此处存在，不进入「模型」成员列表。 */
export interface RefreshDiff {
  /** 端点有、用户尚未加入的模型。 */
  added: ModelMetadata[];
  /** 用户已加入、但端点最新清单里没有的模型。 */
  retired: string[];
}

export function computeRefreshDiff(
  provider: ProviderConfigPublic,
  fetched: ModelMetadata[],
): RefreshDiff {
  const current = modelsOfProvider(provider);
  const latestIds = new Set(fetched.map((meta) => meta.modelId));
  return {
    added: fetched.filter((meta) => !current.includes(meta.modelId)),
    retired: current.filter((modelId) => !latestIds.has(modelId)),
  };
}

/**
 * 变更面板的默认勾选：新增项一律不勾（不用就不放）；退役项默认勾上，
 * 但默认模型不能在这里退役（先换默认），所以排除。
 */
export function defaultRetireSelection(
  provider: ProviderConfigPublic,
  retired: string[],
): string[] {
  return retired.filter((modelId) => modelId !== provider.defaultModelId);
}

/**
 * 把变更面板的勾选落成一次写库补丁。默认模型不在结果里时顺移到第一个成员，
 * 保证「默认模型必须属于成员」不变量。会清空列表时返回 null，由调用方报错。
 */
export function applyRefreshChanges(
  provider: ProviderConfigPublic,
  addSelected: string[],
  retireSelected: string[],
): { models: string[]; defaultModelId: string } | null {
  const current = modelsOfProvider(provider);
  const retireSafe = retireSelected.filter((id) => id !== provider.defaultModelId);
  const models = Array.from(
    new Set([...current.filter((id) => !retireSafe.includes(id)), ...addSelected]),
  ).filter(Boolean);
  if (models.length === 0) return null;
  return {
    models,
    defaultModelId: models.includes(provider.defaultModelId)
      ? provider.defaultModelId
      : (models[0] as string),
  };
}

export function buildProviderPatchInput(
  provider: ProviderConfigPublic,
  patch: {
    models?: string[];
    defaultModelId?: string;
    modelOptions?: Record<string, ModelOptionConfig>;
  },
): SaveProviderConfigInput {
  const defaultModelId = (patch.defaultModelId ?? provider.defaultModelId).trim();
  const source = patch.models ?? modelsOfProvider(provider);
  const models = Array.from(new Set([...source.map((m) => m.trim()), defaultModelId].filter(Boolean)));
  const authMode: ProviderAuthMode =
    resolveFaceAuth(provider.protocol, provider.authMode ?? provider.faces?.find(face => face.protocol === provider.protocol)?.authMode);
  // 成员变化时顺手剪掉指向已移除模型的协议归属，避免旧归属残留到同名新模型上。
  // 本来就没有归属的供应商不带这个字段，补丁不往库里塞空对象。
  const hasAssignments = Object.keys(provider.modelProtocols ?? {}).length > 0;
  return {
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    defaultModelId,
    authMode,
    requestIdentity: provider.requestIdentity ?? 'default',
    presetId: provider.presetId ?? null,
    models,
    // 存储为整体替换语义：补丁必须携带已有模型级配置，否则增删模型会清空高级配置。
    modelOptions: patch.modelOptions ?? provider.modelOptions ?? {},
    ...(provider.customHeaders !== undefined ? { customHeaders: provider.customHeaders } : {}),
    ...(provider.customIcon !== undefined ? { customIcon: provider.customIcon } : {}),
    ...(hasAssignments ? { modelProtocols: pruneModelProtocols(provider, models) } : {}),
  };
}
