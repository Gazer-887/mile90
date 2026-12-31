import { translate, type Locale } from './i18n/index.js';

/**
 * 本地插件与组合包容器契约（M6-6）。
 *
 * 向后兼容既有 `voice-input` 等 `kind: 'capability'` 插件清单（保留 `slots`），
 * 并扩展支持纯声明式组合包（`kind: 'bundle'`，禁止携带 `entry`）、
 * 4 大声明式 UI 槽位（`uiSlots`）、6 类配置字段（`configSchema`）、
 * 信任状态（`PluginTrustState`）与内容哈希吊销。
 */

export const HARDWARE_DIAGNOSTICS_PLUGIN_ID = 'hardware-diagnostics';
export const HARDWARE_DIAGNOSTICS_SLOT_ID = 'hardware-overview';

export const DISK_CLEANUP_PLUGIN_ID = 'disk-cleanup';
export const DISK_CLEANUP_SLOT_ID = 'disk-cleanup-panel';

export const PLUGIN_SLOTS = [
  'composer.toolbar',
  'header.status',
  'workbench.tab',
  'settings.page',
] as const;

export type PluginSlot = (typeof PLUGIN_SLOTS)[number];

export const PLUGIN_KINDS = ['bundle', 'capability'] as const;

export type PluginKind = (typeof PLUGIN_KINDS)[number];

export const PLUGIN_SCOPES = ['builtin', 'global', 'project'] as const;

export type PluginScope = (typeof PLUGIN_SCOPES)[number];

export const PLUGIN_UI_KINDS = [
  'action',
  'picker-grid',
  'status-badge',
  'key-value-panel',
  'config-form',
  /** 带勾选清单与执行/深度扫描双按钮的声明式面板（磁盘体检与清理）。 */
  'action-checklist-panel',
] as const;

export type PluginUiKind = (typeof PLUGIN_UI_KINDS)[number];

export type PluginTrustState =
  | 'builtin'
  | 'not-required'
  | 'trusted'
  | 'untrusted'
  | 'hash-changed'
  | 'revoked';

export type PluginConfigField =
  | {
      key: string;
      type: 'string' | 'boolean' | 'number' | 'directory';
      label: string;
      description?: string;
      defaultValue?: unknown;
      required?: boolean;
    }
  | {
      key: string;
      type: 'select';
      label: string;
      description?: string;
      options: Array<{ value: string; label: string }>;
      defaultValue?: string;
      required?: boolean;
    }
  | {
      key: string;
      type: 'secret';
      label: string;
      description?: string;
      required?: boolean;
    };

export interface PluginUiSlotDeclaration {
  slot: PluginSlot;
  id: string;
  title: string;
  uiKind: PluginUiKind;
  invokeMethod?: string;
  /** `action-checklist-panel` 主执行按钮调用的插件方法（可选）。 */
  executeMethod?: string;
  /** `action-checklist-panel` 深度扫描按钮调用的插件方法（可选）。 */
  deepScanMethod?: string;
  icon?: string;
  description?: string;
}

export interface PluginProvides {
  skillsDir?: string;
  rulesDir?: string;
  commandsDir?: string;
  hooksFile?: string;
  agentsDir?: string;
  mcpFile?: string;
}

export interface PluginProvidesSummary {
  skills: boolean;
  rules: boolean;
  commands: boolean;
  hooks: boolean;
  agents: boolean;
  mcp: boolean;
}

export interface PluginAgentToolDeclaration {
  name: string;
  description: string;
  invokeMethod: string;
  parameters: Record<string, unknown>;
  readOnly?: boolean;
  /**
   * true = 该工具永不自动放行，逐次强制人工审批。
   *
   * 供磁盘清理这类「删除/移动用户文件」的高危插件使用：即使会话处于 `full` / `autoEdit`，
   * 或 `PermissionRequest` 钩子返回 allow，执行闸也必须弹出审批卡并校验审批绑定。
   */
  requireExplicitApproval?: boolean;
  /** 单次调用超时（毫秒），合法范围 `1_000–120_000`；缺省由执行器按 15 秒处理。 */
  timeoutMs?: number;
}

/**
 * capability 插件 `activate(context)` 的宿主上下文契约。
 *
 * 运行时由插件宿主注入。`baseDataDir` / `protectedRoots` / `trashPath` 供磁盘清理等
 * 高危内置插件在不自行猜测宿主路径、也不直接删除文件的前提下执行受控操作。
 */
export interface PluginActivateContext {
  pluginId: string;
  /** 插件自己的数据目录：`<pluginDataRoot>/<id>` 或 `<pluginDir>/data`。 */
  dataDir: string;
  /** 主程序版本，供插件做兼容判断。 */
  appVersion: string;
  /** 应用数据根；插件只读用于禁区判定，不得自行改写。 */
  baseDataDir?: string;
  /** 宿主不可触碰的受保护根；插件扫描与清理时必须跳过。 */
  protectedRoots?: string[];
  /** 宿主注入的系统回收站能力（Electron `shell.trashItem`）；缺省时插件不得直删。 */
  trashPath?: (absPath: string) => Promise<void>;
}

/**
 * 插件清单（`plugins/<id>/manifest.json`）。
 * 校验规则见 `validatePluginManifest`。
 */
export interface PluginManifest {
  schemaVersion?: 1;
  id: string;
  name: string;
  version: string;
  /** `'bundle'` 纯声明组合包禁止带 `entry`；`'capability'` 仅限内置或全局显式信任。 */
  kind: PluginKind;
  description: string;
  /** 保留既有简单槽位名数组，兼容已有 voice-input 清单。 */
  slots?: PluginSlot[];
  /** 富声明式 UI 槽位组件定义（渲染层纯 JSON 驱动，不运行插件 JS）。 */
  uiSlots?: PluginUiSlotDeclaration[];
  /** 入口脚本相对路径（ESM），仅 `kind: 'capability'` 可用，项目级禁止。 */
  entry?: string;
  /** 可选：插件自己的设置页地址（相对路径）。 */
  settingsPage?: string;
  /** 可选：声明的能力标识（如 `voice-input`、`agent:tools`），供主程序按需接线。 */
  capabilities?: string[];
  /** 声明供 Agent 调用的安全工具（仅 `kind: 'capability'` 且声明 `agent:tools` 权限后生效）。 */
  agentTools?: PluginAgentToolDeclaration[];
  /** 组合包按命名空间挂载的子资产相对路径（内置资产优先）。 */
  provides?: PluginProvides;
  /** 6 类声明式配置表单定义。 */
  configSchema?: PluginConfigField[];
  /** 安装/信任前向用户展示的权限声明。 */
  permissions?: string[];
  /** 卡片图标：仅内置白名单名称，缺省回退拼图。 */
  icon?: PluginIconName;
}

export const PLUGIN_ICON_NAMES = ['puzzle', 'smile', 'mic', 'sparkles', 'box', 'palette', 'cpu', 'hard-drive'] as const;
export type PluginIconName = (typeof PLUGIN_ICON_NAMES)[number];

export interface PluginTrustRecord {
  pluginId: string;
  contentSha256: string;
  trustedAt: string;
  scope: PluginScope;
}

export interface PluginRevocationEntry {
  pluginId?: string;
  sha256: string;
  /** version = 仅吊销匹配摘要版本；plugin = 吊销整插件（需同时指定 pluginId）。 */
  scope?: 'version' | 'plugin';
  reason: string;
  revokedAt: string;
}

export interface OfficialPluginCatalogItem {
  id: string;
  name: string;
  version: string;
  kind: PluginKind;
  description: string;
  permissions: string[];
  installed: boolean;
  installedVersion: string | null;
  updateAvailable: boolean;
  hasExistingData: boolean;
  /** 同 ID 安装的官方来源未获确认，由「已安装」页管理。 */
  installConflict?: boolean;
  /** 来自内置 manifest 的白名单图标名。 */
  icon?: PluginIconName;
}

export interface PluginConfigSnapshot {
  pluginId: string;
  values: Record<string, unknown>;
  /** 仅标记哪些 secret 键已存入系统凭证库，绝不向渲染层返回明文。 */
  secretKeysSet: string[];
  updatedAt: string | null;
}

/** 插件列表项：清单 + 运行时状态。 */
export interface PluginSummary {
  manifest: PluginManifest;
  /** 插件目录绝对路径。 */
  dir: string;
  enabled: boolean;
  /** 加载失败时的可读原因；正常为 null。 */
  loadError: string | null;
  scope?: PluginScope;
  contentSha256?: string | null;
  trustState?: PluginTrustState;
  revocationReason?: string | null;
  hasConfigSchema?: boolean;
  providesSummary?: PluginProvidesSummary;
}

export interface PluginListResult {
  plugins: PluginSummary[];
  /** 用户全局插件根目录，空态时展示给用户。 */
  pluginsDir: string;
  /** 当前工作区项目级插件目录（若打开工作区）。 */
  workspacePluginsDir?: string | null;
}

/** 插件能力调用：只转发到已启用插件的具名导出函数。 */
export interface PluginInvokeInput {
  pluginId: string;
  /** 插件模块导出的函数名（如 `status` / `install` / `transcribePcm`）。 */
  method: string;
  /** 传给该函数的参数；必须可 JSON 序列化。 */
  args?: unknown;
}

/** `.jsllpack` 包内 `signature.json` 签名文档格式（Ed25519）。 */
export interface PluginSignatureDocument {
  schemaVersion: 1;
  keyId: string;
  algorithm: 'Ed25519';
  publicKeyPem: string;
  contentSha256: string;
  signatureBase64: string;
  signedAt?: string;
}

export interface PluginTrustedSigner {
  keyId: string;
  publicKeyPem: string;
  label: string;
  addedAt: string;
  isLocalSelf?: boolean;
}

export type PluginTrustTier = 'green' | 'yellow' | 'red';

export interface JsllPackInspection {
  /** 宿主针对本次检视签发的一次性不可变预览凭据（防确认间隙替换攻击 P0-01）。 */
  previewToken?: string;
  packPath: string;
  manifest: PluginManifest;
  contentSha256: string;
  entryCount: number;
  totalBytes: number;
  signature: {
    present: boolean;
    valid: boolean;
    trustedSigner: boolean;
    keyId: string | null;
    publicKeyPem: string | null;
    error: string | null;
  };
  trustTier: PluginTrustTier;
  trustReason: string;
  revoked: boolean;
  revocationReason: string | null;
  permissions: string[];
  providesSummary: PluginProvidesSummary;
  hasHooksOrMcp: boolean;
  alreadyInstalled: boolean;
  installedVersion: string | null;
}

export interface JsllPackExportResult {
  outputPath: string;
  sha256: string;
  signed: boolean;
  signerKeyId: string | null;
  fileCount: number;
  redactedItems: string[];
}

export interface JsllPackInstallResult {
  plugin: PluginSummary;
  preservedDataDir: boolean;
  trustedCapability: boolean;
  trustTier: PluginTrustTier;
  /** 新版提交激活后清理旧版本目录产生的非致命遗留告警（S12）。 */
  cleanupWarnings?: string[];
}

export interface LocalMarketSource {
  id: string;
  name: string;
  dirPath: string;
  addedAt: string;
}

export interface LocalMarketPackageItem {
  sourceId: string;
  sourceName: string;
  id: string;
  name: string;
  version: string;
  kind: PluginKind;
  description: string;
  file: string;
  packPath: string;
  sha256: string;
  signed: boolean;
  signerKeyId?: string | null;
  permissions: string[];
  trustTier: PluginTrustTier;
  trustReason: string;
  revoked: boolean;
  revocationReason: string | null;
  installedVersion: string | null;
  updateAvailable: boolean;
  /** 来自包内 manifest 的白名单图标名。 */
  icon?: PluginIconName;
}

export interface LocalMarketOverview {
  sources: LocalMarketSource[];
  items: LocalMarketPackageItem[];
  errors: Array<{ sourceId: string; sourceName: string; message: string }>;
}

export interface PluginSigningStatus {
  hasKeypair: boolean;
  keyId: string | null;
  publicKeyPem: string | null;
  trustedSigners: PluginTrustedSigner[];
}

export interface PluginPickFileResult {
  canceled: boolean;
  path: string | null;
  error?: string;
}

export function isSafePluginRelativePath(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return false;
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const segments = normalized.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.length === 0) return false;
  return !segments.some((s) => s === '..');
}

function validateUiSlots(raw: unknown):
  | { ok: true; value: PluginUiSlotDeclaration[] }
  | { ok: false; reason: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.uiSlotsArray') };
  }
  const list: PluginUiSlotDeclaration[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.uiSlotObject') };
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.slot !== 'string' || !(PLUGIN_SLOTS as readonly string[]).includes(obj.slot)) {
      return {
        ok: false,
        reason: translate('zh-CN', 'common.plugin.validation.uiSlotUnsupported', { slot: String(obj.slot), allowed: PLUGIN_SLOTS.join(' / ') }),
      };
    }
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.uiSlotId', { id: String(obj.id) }) };
    }
    if (seenIds.has(id)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.uiSlotDuplicate', { id }) };
    }
    seenIds.add(id);

    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    if (!title || title.length > 64) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.uiSlotTitle', { id }) };
    }
    if (
      typeof obj.uiKind !== 'string' ||
      !(PLUGIN_UI_KINDS as readonly string[]).includes(obj.uiKind)
    ) {
      return {
        ok: false,
        reason: translate('zh-CN', 'common.plugin.validation.uiSlotKind', { id, allowed: PLUGIN_UI_KINDS.join(' / ') }),
      };
    }

    const methods: Pick<PluginUiSlotDeclaration, 'invokeMethod' | 'executeMethod' | 'deepScanMethod'> = {};
    for (const field of ['invokeMethod', 'executeMethod', 'deepScanMethod'] as const) {
      const rawMethod = obj[field];
      if (rawMethod === undefined) continue;
      if (
        typeof rawMethod !== 'string' ||
        !/^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/.test(rawMethod.trim())
      ) {
        return {
          ok: false,
          reason: field === 'invokeMethod'
            ? translate('zh-CN', 'common.plugin.validation.uiSlotMethod', { id })
            : translate('zh-CN', 'common.plugin.validation.uiSlotMethodField', { id, field }),
        };
      }
      methods[field] = rawMethod.trim();
    }

    const icon =
      typeof obj.icon === 'string' && obj.icon.trim() ? obj.icon.trim().slice(0, 64) : undefined;
    const description =
      typeof obj.description === 'string' && obj.description.trim()
        ? obj.description.trim().slice(0, 200)
        : undefined;

    list.push({
      slot: obj.slot as PluginSlot,
      id,
      title,
      uiKind: obj.uiKind as PluginUiKind,
      ...methods,
      ...(icon ? { icon } : {}),
      ...(description ? { description } : {}),
    });
  }
  return { ok: true, value: list };
}

function validateConfigSchema(raw: unknown):
  | { ok: true; value: PluginConfigField[] }
  | { ok: false; reason: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.configArray') };
  }
  const fields: PluginConfigField[] = [];
  const seenKeys = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.configObject') };
    }
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === 'string' ? obj.key.trim() : '';
    if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(key)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.configKey', { key: String(obj.key) }) };
    }
    if (seenKeys.has(key)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.configDuplicate', { key }) };
    }
    seenKeys.add(key);

    const label = typeof obj.label === 'string' ? obj.label.trim() : '';
    if (!label || label.length > 80) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.configLabel', { key }) };
    }
    const description =
      typeof obj.description === 'string' && obj.description.trim()
        ? obj.description.trim().slice(0, 240)
        : undefined;
    const required = obj.required === true ? true : obj.required === false ? false : undefined;

    if (obj.type === 'select') {
      if (!Array.isArray(obj.options) || obj.options.length === 0) {
        return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.configSelectOptions', { key }) };
      }
      const options: Array<{ value: string; label: string }> = [];
      for (const opt of obj.options) {
        if (typeof opt !== 'object' || opt === null || Array.isArray(opt)) {
          return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.configOptionObject', { key }) };
        }
        const o = opt as Record<string, unknown>;
        const value = typeof o.value === 'string' ? o.value.trim() : '';
        const optLabel = typeof o.label === 'string' ? o.label.trim() : '';
        if (!value || !optLabel) {
          return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.configOptionFields', { key }) };
        }
        options.push({ value, label: optLabel });
      }
      const defaultValue = typeof obj.defaultValue === 'string' ? obj.defaultValue : undefined;
      fields.push({
        key,
        type: 'select',
        label,
        ...(description ? { description } : {}),
        options,
        ...(defaultValue !== undefined ? { defaultValue } : {}),
        ...(required !== undefined ? { required } : {}),
      });
    } else if (obj.type === 'secret') {
      fields.push({
        key,
        type: 'secret',
        label,
        ...(description ? { description } : {}),
        ...(required !== undefined ? { required } : {}),
      });
    } else if (
      obj.type === 'string' ||
      obj.type === 'boolean' ||
      obj.type === 'number' ||
      obj.type === 'directory'
    ) {
      fields.push({
        key,
        type: obj.type,
        label,
        ...(description ? { description } : {}),
        ...(obj.defaultValue !== undefined ? { defaultValue: obj.defaultValue } : {}),
        ...(required !== undefined ? { required } : {}),
      });
    } else {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.configType', { key, type: String(obj.type) }) };
    }
  }
  return { ok: true, value: fields };
}

function validateProvides(raw: unknown):
  | { ok: true; value: PluginProvides }
  | { ok: false; reason: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.providesObject') };
  }
  const obj = raw as Record<string, unknown>;
  const keys = [
    'skillsDir',
    'rulesDir',
    'commandsDir',
    'hooksFile',
    'agentsDir',
    'mcpFile',
  ] as const;
  const provides: PluginProvides = {};
  for (const key of keys) {
    if (obj[key] !== undefined) {
      if (!isSafePluginRelativePath(obj[key])) {
        return {
          ok: false,
          reason: translate('zh-CN', 'common.plugin.validation.providesPath', { key }),
        };
      }
      provides[key] = obj[key].trim();
    }
  }
  return { ok: true, value: provides };
}

export function summarizeProvides(provides?: PluginProvides): PluginProvidesSummary {
  return {
    skills: Boolean(provides?.skillsDir),
    rules: Boolean(provides?.rulesDir),
    commands: Boolean(provides?.commandsDir),
    hooks: Boolean(provides?.hooksFile),
    agents: Boolean(provides?.agentsDir),
    mcp: Boolean(provides?.mcpFile),
  };
}

function validateAgentTools(raw: unknown):
  | { ok: true; value: PluginAgentToolDeclaration[] }
  | { ok: false; reason: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolsArray') };
  }
  const tools: PluginAgentToolDeclaration[] = [];
  const seenNames = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolObject') };
    }
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!/^[a-z0-9_]{2,48}$/.test(name)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolName', { name: String(obj.name) }) };
    }
    if (seenNames.has(name)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolDuplicate', { name }) };
    }
    seenNames.add(name);
    const description = typeof obj.description === 'string' ? obj.description.trim() : '';
    if (!description || description.length > 500) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolDescription', { name }) };
    }
    const invokeMethod = typeof obj.invokeMethod === 'string' ? obj.invokeMethod.trim() : '';
    if (!/^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/.test(invokeMethod)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolMethod', { name }) };
    }
    if (
      typeof obj.parameters !== 'object' ||
      obj.parameters === null ||
      Array.isArray(obj.parameters)
    ) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolParameters', { name }) };
    }
    let requireExplicitApproval: boolean | undefined;
    if (obj.requireExplicitApproval !== undefined) {
      if (typeof obj.requireExplicitApproval !== 'boolean') {
        return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolExplicitApproval', { name }) };
      }
      requireExplicitApproval = obj.requireExplicitApproval;
    }
    let timeoutMs: number | undefined;
    if (obj.timeoutMs !== undefined) {
      if (
        typeof obj.timeoutMs !== 'number' ||
        !Number.isInteger(obj.timeoutMs) ||
        obj.timeoutMs < 1_000 ||
        obj.timeoutMs > 120_000
      ) {
        return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolTimeout', { name }) };
      }
      timeoutMs = obj.timeoutMs;
    }
    tools.push({
      name,
      description,
      invokeMethod,
      parameters: obj.parameters as Record<string, unknown>,
      ...(obj.readOnly === true ? { readOnly: true } : obj.readOnly === false ? { readOnly: false } : {}),
      ...(requireExplicitApproval !== undefined ? { requireExplicitApproval } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }
  return { ok: true, value: tools };
}

const PLUGIN_MANIFEST_REASON_KEYS = [
  'common.plugin.validation.uiSlotsArray',
  'common.plugin.validation.uiSlotObject',
  'common.plugin.validation.configArray',
  'common.plugin.validation.configObject',
  'common.plugin.validation.providesObject',
  'common.plugin.validation.agentToolsArray',
  'common.plugin.validation.agentToolObject',
  'common.plugin.validation.manifestObject',
  'common.plugin.validation.schemaVersion',
  'common.plugin.validation.manifestId',
  'common.plugin.validation.manifestName',
  'common.plugin.validation.manifestVersion',
  'common.plugin.validation.manifestKind',
  'common.plugin.validation.manifestDescription',
  'common.plugin.validation.slotsArray',
  'common.plugin.validation.slotsDuplicate',
  'common.plugin.validation.permissions',
  'common.plugin.validation.bundleEntry',
  'common.plugin.validation.bundleContent',
  'common.plugin.validation.capabilitySlots',
  'common.plugin.validation.entryPath',
  'common.plugin.validation.settingsPath',
  'common.plugin.validation.capabilitiesArray',
  'common.plugin.validation.agentToolsKind',
  'common.plugin.validation.agentToolsCapability',
  'common.plugin.validation.agentToolsPermission',
] as const;

const pluginManifestReasonKeys = new Map(
  PLUGIN_MANIFEST_REASON_KEYS.map(key => [translate('zh-CN', key), key] as const),
);

/** 仅对完整匹配的原始诊断译显，保留动态参数及其他错误原文。 */
export function localizePluginManifestLoadError(reason: string, locale: Locale): string {
  const key = pluginManifestReasonKeys.get(reason);
  return key === undefined ? reason : translate(locale, key);
}

/** 清单校验：任何一条不过就整条拒绝（不加载半个插件）。 */
export function validatePluginManifest(raw: unknown):
  | {
      ok: true;
      manifest: PluginManifest;
    }
  | {
      ok: false;
      reason: string;
    } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.manifestObject') };
  }
  const m = raw as Record<string, unknown>;

  if (m.schemaVersion !== undefined && m.schemaVersion !== 1) {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.schemaVersion') };
  }

  const id = typeof m.id === 'string' ? m.id.trim() : '';
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.manifestId') };
  }
  const name = typeof m.name === 'string' ? m.name.trim() : '';
  if (!name || name.length > 64) {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.manifestName') };
  }
  const version = typeof m.version === 'string' ? m.version.trim() : '';
  if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(version)) {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.manifestVersion') };
  }
  if (m.kind !== 'bundle' && m.kind !== 'capability') {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.manifestKind') };
  }
  const kind: PluginKind = m.kind;

  const description = typeof m.description === 'string' ? m.description.trim() : '';
  if (!description || description.length > 200) {
    return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.manifestDescription') };
  }

  let slots: PluginSlot[] | undefined;
  if (m.slots !== undefined) {
    if (!Array.isArray(m.slots) || m.slots.length === 0) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.slotsArray') };
    }
    const parsedSlots: PluginSlot[] = [];
    for (const slot of m.slots) {
      if (typeof slot !== 'string' || !(PLUGIN_SLOTS as readonly string[]).includes(slot)) {
        return {
          ok: false,
          reason: translate('zh-CN', 'common.plugin.validation.slotUnsupported', { slot: String(slot), allowed: PLUGIN_SLOTS.join(' / ') }),
        };
      }
      parsedSlots.push(slot as PluginSlot);
    }
    if (new Set(parsedSlots).size !== parsedSlots.length) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.slotsDuplicate') };
    }
    slots = parsedSlots;
  }

  let uiSlots: PluginUiSlotDeclaration[] | undefined;
  if (m.uiSlots !== undefined) {
    const res = validateUiSlots(m.uiSlots);
    if (!res.ok) return res;
    uiSlots = res.value;
  }

  let provides: PluginProvides | undefined;
  if (m.provides !== undefined) {
    const res = validateProvides(m.provides);
    if (!res.ok) return res;
    provides = res.value;
  }

  let configSchema: PluginConfigField[] | undefined;
  if (m.configSchema !== undefined) {
    const res = validateConfigSchema(m.configSchema);
    if (!res.ok) return res;
    configSchema = res.value;
  }

  let permissions: string[] | undefined;
  if (m.permissions !== undefined) {
    if (
      !Array.isArray(m.permissions) ||
      m.permissions.some((p) => typeof p !== 'string' || !p.trim() || p.length > 160)
    ) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.permissions') };
    }
    permissions = m.permissions.map((p) => (p as string).trim());
  }

  let entry: string | undefined;
  if (kind === 'bundle') {
    if (m.entry !== undefined && m.entry !== null && String(m.entry).trim() !== '') {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.bundleEntry') };
    }
    const hasAnyDeclaration =
      (provides && Object.values(provides).some(Boolean)) ||
      (uiSlots && uiSlots.length > 0) ||
      (configSchema && configSchema.length > 0) ||
      (slots && slots.length > 0);
    if (!hasAnyDeclaration) {
      return {
        ok: false,
        reason: translate('zh-CN', 'common.plugin.validation.bundleContent'),
      };
    }
  } else {
    if (slots === undefined && (!uiSlots || uiSlots.length === 0)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.capabilitySlots') };
    }
    if (!isSafePluginRelativePath(m.entry)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.entryPath') };
    }
    entry = m.entry.trim();
  }

  let settingsPage: string | undefined;
  if (m.settingsPage !== undefined) {
    if (!isSafePluginRelativePath(m.settingsPage)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.settingsPath') };
    }
    settingsPage = m.settingsPage.trim();
  }

  // 图标只接受白名单名称，不接受路径/URL/data：渲染层不运行插件 JS，
  // 若允许任意资源地址就等于让未信任插件读取本地文件或发起网络请求。
  let icon: PluginIconName | undefined;
  if (m.icon !== undefined) {
    const normalized = typeof m.icon === 'string' ? m.icon.trim().toLowerCase() : '';
    if (!PLUGIN_ICON_NAMES.includes(normalized as PluginIconName)) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.icon', { allowed: PLUGIN_ICON_NAMES.join(' / ') }) };
    }
    icon = normalized as PluginIconName;
  }

  let capabilities: string[] | undefined;
  if (m.capabilities !== undefined) {
    if (
      !Array.isArray(m.capabilities) ||
      m.capabilities.some((c) => typeof c !== 'string' || !c.trim())
    ) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.capabilitiesArray') };
    }
    capabilities = m.capabilities.map((c) => (c as string).trim());
  }

  let agentTools: PluginAgentToolDeclaration[] | undefined;
  if (m.agentTools !== undefined) {
    if (kind !== 'capability') {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolsKind') };
    }
    if (!capabilities?.includes('agent:tools')) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolsCapability') };
    }
    if (!permissions || permissions.length === 0) {
      return { ok: false, reason: translate('zh-CN', 'common.plugin.validation.agentToolsPermission') };
    }
    const res = validateAgentTools(m.agentTools);
    if (!res.ok) return res;
    agentTools = res.value;
  }

  return {
    ok: true,
    manifest: {
      ...(m.schemaVersion === 1 ? { schemaVersion: 1 as const } : {}),
      id,
      name,
      version,
      kind,
      description,
      ...(slots ? { slots } : {}),
      ...(uiSlots ? { uiSlots } : {}),
      ...(entry ? { entry } : {}),
      ...(settingsPage ? { settingsPage } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(agentTools ? { agentTools } : {}),
      ...(provides ? { provides } : {}),
      ...(configSchema ? { configSchema } : {}),
      ...(permissions ? { permissions } : {}),
      ...(icon ? { icon } : {}),
    },
  };
}
