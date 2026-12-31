import { resolveStepDisplayLevel, resolveStepAutoCollapse, resolveCollapsedReplyRetention, resolveOutputMotion, outputMotionEqual } from '@shared/desktop.js';
import {
  DEFAULT_WORKBENCH_PINNED_CARDS,
  normalizeWorkbenchPinnedCards,
  type WorkbenchStarterTabKind,
} from '@shared/workbench-window';
import { t } from '@shared/i18n/index.js';
import type { GovernanceBridge } from '@shared/contracts';
import type {
  AppSettings,
  DesktopAppInfo,
  DesktopBridge,
  DesktopShellId,
  ModelMetadata,
  PickDirectoryResult,
  ProbeProviderProtocolsInput,
  ProbeProviderProtocolsResult,
  RendererHostBridge,
  TestProviderConnectionInput,
  TestProviderConnectionResult,
} from '../types/bridge';
import type {
  AppSettingsPatch,
  BrowserSearchEngine,
  BrowserSettings,
  DataDirMigrationResult,
  DesktopAutomationAllowedWindow,
  DesktopAutomationSettings,
  ExternalCliAgentProfile,
  ExternalCliRolePreset,
  ExternalCliSettings,
  FetchProviderFaviconInput,
  FetchProviderFaviconResult,
  ListModelPricingResult,
  SaveModelPricingInput,
  VerifyProviderModelsInput,
  VerifyProviderModelsResult,
  ContextHealthItem,
  LocalQuotaRulesInput,
  QuotaWindowQuery,
  QuotaWindowsResult,
  RetryCommandDirectInput,
  RetryCommandDirectResult,
  UsageContextHealthInput,
  UsageCsvExportResult,
  UsageOverviewResult,
  UsagePageQueryInput,
  UsageQueryInput,
  UsageRequestsResult,
  UsageRetentionResult,
  UsageSessionsResult,
} from '@shared/desktop';
import {
  appProxyProviderOverridesSchema,
  appProxyUrlSchema,
  DEFAULT_BROWSER_SETTINGS,
  DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
  DEFAULT_EXTERNAL_CLI_SETTINGS,
} from '@shared/desktop';
import { sanitizeShortcutOverrides } from '@shared/shortcuts';
import { DISK_CLEANUP_PLUGIN_ID } from '@shared/plugin';
import {
  DEFAULT_APP_SETTINGS,
  MAX_NEW_SESSION_DRAFT_LENGTH,
  NEW_SESSION_DRAFT_STORAGE_KEY,
} from '../types/bridge';
import type {
  ApprovalRequest,
  ClaimHandoffInput,
  ClaimHandoffResult,
  CreateHandoffInput,
  DreamRunResult,
  HandoffState,
  ListMemoryEntriesInput,
  ListUserProfilesInput,
  MemoryEntry,
  MemoryEvent,
  TurnMemoryActivityRecord,
  MemoryJournalEntry,
  MemorySystemConfig,
  MemorySystemStatusSnapshot,
  PagedResult,
  PermissionMode,
  ReflectRunStatus,
  RestoreMemoryInput,
  RestoreMemoryResult,
  RevokeMemoryInput,
  RevokeMemoryResult,
  RollbackUserProfileInput,
  SaveMemoryEntryInput,
  SaveUserProfileInput,
  SessionHandoff,
  ToggleUserProfileInput,
  UpdateMemoryConfigInput,
  UpdateMemoryEntryInput,
  UserProfileItem,
} from '@shared/contracts';
import { classifyError, redactErrorText, PERMISSION_MODES } from '@shared/contracts';
import { isBridgeErrorPayload, type BridgeErrorPayload } from '@shared/bridge-error';
import type { ImportTargetCategory } from '@shared/memory/import-parser';

export const MAX_BACKGROUND_DATA_URL_LENGTH = 16_777_216;
const SAFE_BITMAP_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

const LOCAL_SETTINGS_STORAGE_KEY = `${'jiushililu' + '.ui-prefs'}/app-settings`;

export function isAllowedBackgroundImageUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url.trim()) return false;
  if (url.length > MAX_BACKGROUND_DATA_URL_LENGTH) return false;
  return SAFE_BITMAP_DATA_URL_RE.test(url.trim());
}

export class HostUnavailableError extends Error {
  readonly code: string;
  readonly recoverable: boolean;
  readonly detail: string | null;

  constructor(message: string, code = 'HOST_UNAVAILABLE', detail: string | null = null) {
    super(message);
    this.name = 'HostUnavailableError';
    this.code = code;
    this.recoverable = false;
    this.detail = detail;
  }
}

// 预加载以可克隆纯对象（而非 Error）承载错误信息，约定与载荷类型见 @shared/bridge-error（单一真源）。
// 这里在桥接入口把失败统一还原为带 code 的 Error，使所有调用点无需改动即可依赖 err.code。
export function decodeBridgeError(err: unknown): BridgeErrorPayload | null {
  return isBridgeErrorPayload(err) ? err : null;
}

export function normalizeBridgeError(err: unknown): unknown {
  const payload = decodeBridgeError(err);
  if (!payload) return err;
  const error = new Error(payload.message) as Error & {
    code: string;
    recoverable: boolean;
    detail: string | null;
    retryAfterMs?: number | null;
    providerId?: string | null;
    modelId?: string | null;
  };
  const payloadRecord = payload as unknown as Record<string, unknown>;
  for (const key of ['category', 'displayMessage', 'actionHint'] as const) {
    const value = payloadRecord[key];
    if (typeof value === 'string' && value) Object.assign(error, { [key]: value });
  }
  error.name = 'CoreError';
  error.code = payload.code;
  error.recoverable = payload.recoverable === true;
  error.detail = typeof payload.detail === 'string' ? payload.detail : null;
  if (typeof payload.retryAfterMs === 'number' && Number.isFinite(payload.retryAfterMs)) {
    error.retryAfterMs = payload.retryAfterMs;
  }
  if (typeof payload.providerId === 'string') {
    error.providerId = payload.providerId;
  }
  if (typeof payload.modelId === 'string') {
    error.modelId = payload.modelId;
  }
  return error;
}

const normalizedBridgeCache = new WeakMap<object, object>();

const rawRecord = (value: object): Record<string | symbol, unknown> =>
  value as Record<string | symbol, unknown>;

// 注意：不能用 Proxy 包装——contextBridge 暴露的方法是非可配置且非可写的数据属性，
// Proxy 的 get 返回替代值会触发不变量校验 TypeError（'get' on proxy ... read-only and non-configurable）。
// 因此显式复制到一个新对象上，仅包装函数属性。
export function createNormalizedBridge<T extends object>(raw: T): T {
  const cached = normalizedBridgeCache.get(raw);
  if (cached) return cached as T;

  const source = rawRecord(raw);
  const wrapped: Record<string | symbol, unknown> = {};
  for (const key of Reflect.ownKeys(raw)) {
    const value = source[key];
    if (typeof value !== 'function') {
      wrapped[key] = value;
      continue;
    }
    const fn = value as (...a: unknown[]) => unknown;
    wrapped[key] = (...args: unknown[]) => {
      try {
        const result = fn.apply(raw, args);
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          return (result as Promise<unknown>).catch((err) => {
            throw normalizeBridgeError(err);
          });
        }
        return result;
      } catch (err) {
        throw normalizeBridgeError(err);
      }
    };
  }
  const bridge = wrapped as T;
  normalizedBridgeCache.set(raw, bridge);
  return bridge;
}

/** 已确认官方来源的插件按标识显示本地化名称，其他条目沿用清单名称。 */
export function getOfficialPluginDisplayName(id: string, displayName?: string): string {
  switch (id) {
    case 'hardware-diagnostics': return t('workbench.officialPluginHardwareDiagnostics');
    case 'sticker-pack': return t('workbench.officialPluginStickerPack');
    case 'voice-input': return t('workbench.officialPluginVoiceInput');
    case DISK_CLEANUP_PLUGIN_ID: return t('workbench.officialPluginDiskCleanup');
    default: return displayName || id;
  }
}

export function getBridgeOrNull(): RendererHostBridge | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const raw = window.jiushililu;
  return raw ? createNormalizedBridge(raw) : null;
}

export function getDesktopDriverControls(bridge: RendererHostBridge | null) {
  if (!bridge?.desktopAutomationGetDriverStatus || !bridge.desktopAutomationInstallDriver ||
      !bridge.desktopAutomationCancelDriverInstall || !bridge.desktopAutomationUninstallDriver) return null;
  return {
    status: bridge.desktopAutomationGetDriverStatus,
    install: bridge.desktopAutomationInstallDriver,
    cancel: bridge.desktopAutomationCancelDriverInstall,
    uninstall: bridge.desktopAutomationUninstallDriver,
  };
}

export function requireBridge(): DesktopBridge {
  const bridge = getBridgeOrNull();
  if (!bridge || typeof bridge.listSessions !== 'function') {
    throw new HostUnavailableError(
      t('workbench.hostBridgeUnavailable'),
      'BRIDGE_MISSING',
    );
  }
  return bridge as DesktopBridge;
}

function getLegacyHint(err: unknown): string | null {
  const category = classifyError(err);
  return category ? t(`errors.hint.${category}`) : null;
}

export function formatErrorMessage(err: unknown): {
  title: string;
  message: string;
  code: string | null;
  actionHint: string | null;
  /**
   * 原始细节（CoreError.detail）。此前采集了但所有调用方都丢弃，
   * 用户只能看到概括文案、看不到真正的失败原因（如具体路径、provider 原文）。
   */
  detail: string | null;
} {
  if (err && typeof err === 'object') {
    const record = err as Record<string, unknown>;
    const code = typeof record.code === 'string' ? record.code : null;
    const category = classifyError(record);
    const rawMessage =
      typeof record.message === 'string'
        ? record.message
        : err instanceof Error
          ? err.message
          : t('workbench.hostBridgeUnknownError');

    let actionHint: string | null = null;
    switch (code) {
      case 'UNSUPPORTED':
        actionHint = t('workbench.hostBridgeCapabilityHint');
        break;
      case 'BRIDGE_MISSING':
      case 'HOST_UNAVAILABLE':
        actionHint = t('workbench.hostBridgeDesktopHint');
        break;
      case 'LEASE_CONFLICT':
        actionHint = t('workbench.hostBridgeSessionBusyHint');
        break;
      case 'APPROVAL_DENIED':
        actionHint = t('workbench.hostBridgePermissionDeniedHint');
        break;
      case 'APPROVAL_MISMATCH':
        actionHint = t('workbench.hostBridgeApprovalStaleHint');
        break;
      case 'PROVIDER_ERROR':
        actionHint = t('workbench.hostBridgeProviderHint');
        break;
      case 'VALIDATION_ERROR':
        if (record.recoverable !== false) {
          actionHint = t('workbench.hostBridgeInvalidInputHint');
        }
        break;
      case 'NOT_FOUND':
        actionHint = t('workbench.hostBridgeNotFoundHint');
        break;
      case 'FILE_CHANGED_EXTERNALLY':
        actionHint = t('workbench.hostBridgeFileChangedHint');
        break;
      default:
        break;
    }

    // detail 是宿主给出的原始细节（具体路径、provider 原文等），此前一律丢弃。
    const rawDetail = typeof record.detail === 'string' ? record.detail : null;
    const safeRawMessage = redactErrorText(rawMessage);
    const safeRawDetail = rawDetail === null ? null : redactErrorText(rawDetail);
    const hostDisplay = typeof record.displayMessage === 'string' && record.displayMessage.trim()
      ? redactErrorText(record.displayMessage)
      : null;
    // 这些错误已有具体可读原文（如审批拒绝原因、冷却说明），保留原文；其余命中类别的用本地化恢复摘要。
    const keepRawMessage = code === 'APPROVAL_DENIED' || code === 'VALIDATION_ERROR' || code === 'NOT_FOUND'
      || code === 'LEASE_CONFLICT' || code === 'FILE_CHANGED_EXTERNALLY' || rawDetail === 'route_group_cooling'
      || category !== null && ['validation', 'not_found', 'conflict'].includes(category);
    const message = hostDisplay ?? (!keepRawMessage && category ? t(`errors.recovery.${category}`) : safeRawMessage);
    // 原始 message 被概括摘要替代时并入详情，保证展开与复制完整报错不丢路径、错误码与端点上下文。
    const detail = message !== safeRawMessage && rawMessage !== hostDisplay
      ? safeRawDetail && safeRawDetail !== safeRawMessage && !/^(?:http_\d{3}|network)$/.test(safeRawDetail)
        ? `${safeRawMessage}\n${safeRawDetail}`
        : safeRawMessage
      : safeRawDetail;
    const suppressGenericHint = code === 'VALIDATION_ERROR' && record.recoverable === false;
    return {
      title: code ? t('workbench.hostBridgeOperationFailedCode', { code }) : t('workbench.hostBridgeOperationFailed'),
      message,
      code,
      actionHint: typeof record.actionHint === 'string' && record.actionHint.trim()
        ? redactErrorText(record.actionHint)
        : suppressGenericHint
          ? null
          : category && (!actionHint || code === 'PROVIDER_ERROR') && rawDetail !== 'route_group_cooling'
            ? t(`errors.hint.${category}`)
            : actionHint,
      detail,
    };
  }

  return {
    title: t('workbench.hostBridgeOperationFailed'),
    message: redactErrorText(String(err)),
    code: null,
    actionHint: getLegacyHint(err),
    detail: null,
  };
}

export function isProviderConfigError(err: unknown): boolean {
  return formatErrorMessage(err).code === 'PROVIDER_ERROR';
}

export function createProviderPreflightError(message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.name = 'ProviderPreflightError';
  err.code = 'PROVIDER_ERROR';
  return err;
}

export function sanitizeSettings(raw: Partial<AppSettings> | null | undefined): AppSettings {
  const base = DEFAULT_APP_SETTINGS;
  if (!raw) return { ...base, outputMotion: resolveOutputMotion(undefined), workbenchPinnedCards: [...DEFAULT_WORKBENCH_PINNED_CARDS] };

  const fontSizeNum =
    typeof raw.fontSize === 'number' && Number.isFinite(raw.fontSize)
      ? Math.min(20, Math.max(12, Math.round(raw.fontSize)))
      : base.fontSize;

  const legacyTheme = (raw as { theme?: unknown }).theme;
  const isLegacyCustom = legacyTheme === 'custom';
  const theme: AppSettings['theme'] =
    raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system'
      ? raw.theme
      : isLegacyCustom
        ? 'light'
        : base.theme;

  const defaultPermissionMode =
    typeof raw.defaultPermissionMode === 'string' &&
    (PERMISSION_MODES as readonly string[]).includes(raw.defaultPermissionMode)
      ? (raw.defaultPermissionMode as AppSettings['defaultPermissionMode'])
      : base.defaultPermissionMode;

  const rememberPermissionMode =
    typeof raw.rememberPermissionMode === 'boolean'
      ? raw.rememberPermissionMode
      : base.rememberPermissionMode;

  const lastPermissionMode: AppSettings['lastPermissionMode'] =
    typeof raw.lastPermissionMode === 'string' &&
    (PERMISSION_MODES as readonly string[]).includes(raw.lastPermissionMode)
      ? (raw.lastPermissionMode as PermissionMode)
      : null;

  const rawCustom = raw.customTheme ?? base.customTheme;
  const normalizeHex = (val: unknown): string | null =>
    typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val.trim())
      ? val.trim().toLowerCase()
      : null;
  const optionalColor = (val: unknown) =>
    typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val) ? val.toLowerCase() : null;
  const customThemeAccent = normalizeHex(rawCustom.accentColor) ?? base.customTheme.accentColor;
  const accentColor =
    normalizeHex(raw.accentColor) ??
    ((rawCustom.enabled ?? isLegacyCustom) ? customThemeAccent : null);

  const workingStatusStyle: AppSettings['workingStatusStyle'] =
    raw.workingStatusStyle === 'minimal' || raw.workingStatusStyle === 'lively'
      ? raw.workingStatusStyle
      : (base.workingStatusStyle ?? 'lively');

  const reasoningSliderEffect =
    raw.reasoningSliderEffect === 'huaxin' ||
    raw.reasoningSliderEffect === 'stars' ||
    raw.reasoningSliderEffect === 'petals' ||
    raw.reasoningSliderEffect === 'aurora' ||
    raw.reasoningSliderEffect === 'minimal'
      ? raw.reasoningSliderEffect
      : base.reasoningSliderEffect;

  const sanitizePathList = (value: unknown, fallback: readonly string[] | undefined): string[] =>
    Array.isArray(value)
      ? value.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [...(fallback ?? [])];
  const clampNum = (val: unknown, min: number, max: number, fallback: number): number =>
    typeof val === 'number' && Number.isFinite(val) ? Math.min(max, Math.max(min, val)) : fallback;

  // 旧版 graphite / warm-clay 风格包已废弃，读取时平滑收敛到 neutral（默认花信基底）
  const packId =
    rawCustom.packId === 'neutral' ||
    rawCustom.packId === 'graphite' ||
    rawCustom.packId === 'warm-clay'
      ? 'neutral'
      : base.customTheme.packId;
  const wallpaperVariant =
    rawCustom.wallpaperVariant === 'neutral' ||
    rawCustom.wallpaperVariant === 'balanced' ||
    rawCustom.wallpaperVariant === 'vibrant'
      ? rawCustom.wallpaperVariant
      : base.customTheme.wallpaperVariant;

  const overlayOpacity = clampNum(
    rawCustom.overlayOpacity,
    0,
    0.95,
    base.customTheme.overlayOpacity,
  );
  const blurPx = Math.round(clampNum(rawCustom.blurPx, 0, 30, base.customTheme.blurPx));
  const saturation = Math.round(
    clampNum(rawCustom.saturation, 40, 140, base.customTheme.saturation),
  );
  const surfaceOpacity =
    Math.round(clampNum(rawCustom.surfaceOpacity, 0.45, 1, base.customTheme.surfaceOpacity) * 100) /
    100;
  const wallpaperPositionX = Math.round(
    clampNum(rawCustom.wallpaperPositionX, 0, 100, base.customTheme.wallpaperPositionX),
  );
  const wallpaperPositionY = Math.round(
    clampNum(rawCustom.wallpaperPositionY, 0, 100, base.customTheme.wallpaperPositionY),
  );
  const wallpaperZoom =
    Math.round(clampNum(rawCustom.wallpaperZoom, 1, 10, base.customTheme.wallpaperZoom) * 100) / 100;

  const rawBrowser =
    raw.browser && typeof raw.browser === 'object'
      ? (raw.browser as Partial<Record<keyof BrowserSettings, unknown>>)
      : {};
  const baseBrowser = base.browser ?? DEFAULT_BROWSER_SETTINGS;
  const sanitizeBrowserDomains = (value: unknown, fallback: string[]): string[] => {
    if (!Array.isArray(value)) return fallback;
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item.length <= 255)
      .slice(0, 100);
  };
  const validSearchEngines: readonly BrowserSearchEngine[] = [
    'bing',
    'google',
    'baidu',
    'duckduckgo',
    'custom',
  ];
  const browser: BrowserSettings = {
    externalLinkBehavior:
      rawBrowser.externalLinkBehavior === 'builtin' || rawBrowser.externalLinkBehavior === 'system'
        ? rawBrowser.externalLinkBehavior
        : baseBrowser.externalLinkBehavior,
    htmlFileClickPreview:
      typeof rawBrowser.htmlFileClickPreview === 'boolean'
        ? rawBrowser.htmlFileClickPreview
        : baseBrowser.htmlFileClickPreview,
    searchEngine:
      typeof rawBrowser.searchEngine === 'string' &&
      (validSearchEngines as readonly string[]).includes(rawBrowser.searchEngine)
        ? (rawBrowser.searchEngine as BrowserSearchEngine)
        : baseBrowser.searchEngine,
    customSearchUrl:
      typeof rawBrowser.customSearchUrl === 'string'
        ? rawBrowser.customSearchUrl.trim().slice(0, 2048)
        : baseBrowser.customSearchUrl,
    downloadDir:
      rawBrowser.downloadDir === null
        ? null
        : typeof rawBrowser.downloadDir === 'string' &&
            rawBrowser.downloadDir.trim().length > 0 &&
            rawBrowser.downloadDir.trim().length <= 4096 &&
            !rawBrowser.downloadDir.includes('\0')
          ? rawBrowser.downloadDir.trim()
          : baseBrowser.downloadDir,
    sessionPersistence:
      rawBrowser.sessionPersistence === 'persist' || rawBrowser.sessionPersistence === 'ephemeral'
        ? rawBrowser.sessionPersistence
        : baseBrowser.sessionPersistence,
    allowlistDomains: sanitizeBrowserDomains(
      rawBrowser.allowlistDomains,
      baseBrowser.allowlistDomains,
    ),
    blocklistDomains: sanitizeBrowserDomains(
      rawBrowser.blocklistDomains,
      baseBrowser.blocklistDomains,
    ),
    allowLocalhostSelfSigned:
      typeof rawBrowser.allowLocalhostSelfSigned === 'boolean'
        ? rawBrowser.allowLocalhostSelfSigned
        : baseBrowser.allowLocalhostSelfSigned,
  };

  const rawDesktopAuto =
    raw.desktopAutomation && typeof raw.desktopAutomation === 'object'
      ? (raw.desktopAutomation as Partial<Record<keyof DesktopAutomationSettings, unknown>>)
      : {};
  const baseDesktopAuto = base.desktopAutomation ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS;
  const desktopAutomation: DesktopAutomationSettings = {
    enabled:
      typeof rawDesktopAuto.enabled === 'boolean'
        ? rawDesktopAuto.enabled
        : baseDesktopAuto.enabled,
    allowedWindows: Array.isArray(rawDesktopAuto.allowedWindows)
      ? rawDesktopAuto.allowedWindows
          .filter((item): item is DesktopAutomationAllowedWindow =>
            Boolean(item && typeof item === 'object') &&
            typeof (item as DesktopAutomationAllowedWindow).id === 'string' &&
            typeof (item as DesktopAutomationAllowedWindow).processName === 'string' &&
            typeof (item as DesktopAutomationAllowedWindow).title === 'string' &&
            ((item as DesktopAutomationAllowedWindow).scope === 'session' ||
              (item as DesktopAutomationAllowedWindow).scope === 'persistent') &&
            typeof (item as DesktopAutomationAllowedWindow).grantedAt === 'string',
          )
          .slice(0, 200)
      : baseDesktopAuto.allowedWindows,
    customBlockedApps: Array.isArray(rawDesktopAuto.customBlockedApps)
      ? rawDesktopAuto.customBlockedApps
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0 && item.length <= 255)
          .slice(0, 200)
      : baseDesktopAuto.customBlockedApps,
    pipAutoOpen:
      typeof rawDesktopAuto.pipAutoOpen === 'boolean'
        ? rawDesktopAuto.pipAutoOpen
        : baseDesktopAuto.pipAutoOpen,
    pipHighlightControls:
      typeof rawDesktopAuto.pipHighlightControls === 'boolean'
        ? rawDesktopAuto.pipHighlightControls
        : baseDesktopAuto.pipHighlightControls,
    pipFps:
      rawDesktopAuto.pipFps === 5 || rawDesktopAuto.pipFps === 10 || rawDesktopAuto.pipFps === 15
        ? rawDesktopAuto.pipFps
        : baseDesktopAuto.pipFps,
    emergencyHotkey:
      typeof rawDesktopAuto.emergencyHotkey === 'string' &&
      rawDesktopAuto.emergencyHotkey.trim().length > 0 &&
      rawDesktopAuto.emergencyHotkey.trim().length <= 64
        ? rawDesktopAuto.emergencyHotkey.trim()
        : baseDesktopAuto.emergencyHotkey,
    nonUiaFallback:
      rawDesktopAuto.nonUiaFallback === 'pause' || rawDesktopAuto.nonUiaFallback === 'prompt'
        ? rawDesktopAuto.nonUiaFallback
        : baseDesktopAuto.nonUiaFallback,
  };

  const rawExtCli =
    raw.externalCli && typeof raw.externalCli === 'object'
      ? (raw.externalCli as Partial<Record<keyof ExternalCliSettings, unknown>>)
      : {};
  const baseExtCli = base.externalCli ?? DEFAULT_EXTERNAL_CLI_SETTINGS;
  const validRolePresets: readonly ExternalCliRolePreset[] = ['reviewer', 'builder', 'researcher', 'custom'];
  const externalCli: ExternalCliSettings = {
    enabled:
      typeof rawExtCli.enabled === 'boolean' ? rawExtCli.enabled : baseExtCli.enabled,
    defaultMode:
      rawExtCli.defaultMode === 'read_only' || rawExtCli.defaultMode === 'worktree'
        ? rawExtCli.defaultMode
        : baseExtCli.defaultMode,
    maxConcurrentTasks:
      typeof rawExtCli.maxConcurrentTasks === 'number' && Number.isFinite(rawExtCli.maxConcurrentTasks)
        ? Math.min(6, Math.max(1, Math.round(rawExtCli.maxConcurrentTasks)))
        : baseExtCli.maxConcurrentTasks,
    outboundRedaction:
      typeof rawExtCli.outboundRedaction === 'boolean'
        ? rawExtCli.outboundRedaction
        : baseExtCli.outboundRedaction,
    stripHostCredentials:
      typeof rawExtCli.stripHostCredentials === 'boolean'
        ? rawExtCli.stripHostCredentials
        : baseExtCli.stripHostCredentials,
    profiles: Array.isArray(rawExtCli.profiles)
      ? rawExtCli.profiles
          .filter((item): item is ExternalCliAgentProfile =>
            Boolean(item && typeof item === 'object') &&
            typeof (item as ExternalCliAgentProfile).id === 'string' &&
            typeof (item as ExternalCliAgentProfile).name === 'string' &&
            typeof (item as ExternalCliAgentProfile).executable === 'string',
          )
          .map((item) => {
            const rawRole = (item as ExternalCliAgentProfile).rolePreset;
            const validRole = rawRole && (validRolePresets as readonly string[]).includes(rawRole)
              ? rawRole
              : undefined;
            const rawNotes = (item as ExternalCliAgentProfile).notes;
            const notes = typeof rawNotes === 'string' && rawNotes.trim() ? rawNotes.slice(0, 1000) : undefined;
            return {
              ...item,
              ...(validRole ? { rolePreset: validRole } : { rolePreset: undefined }),
              ...(notes !== undefined ? { notes } : {}),
            };
          })
          .slice(0, 64)
      : baseExtCli.profiles,
  };

  return {
    theme,
    workbenchPinnedCards: normalizeWorkbenchPinnedCards(raw.workbenchPinnedCards),
    sessionOpenMode: raw.sessionOpenMode === 'single' ? 'single' : 'tabs',
    stepDisplayLevel: resolveStepDisplayLevel(raw.stepDisplayLevel),
    stepAutoCollapse: resolveStepAutoCollapse(resolveStepDisplayLevel(raw.stepDisplayLevel), raw.stepAutoCollapse),
    collapsedReplyRetention: resolveCollapsedReplyRetention(raw.collapsedReplyRetention),
    locale: raw.locale === 'auto' || raw.locale === 'zh-CN' || raw.locale === 'en-US'
      ? raw.locale
      : base.locale,
    fontSize: fontSizeNum,
    fontFamily: typeof raw.fontFamily === 'string' && raw.fontFamily.trim() ? raw.fontFamily : null,
    monoFontFamily:
      typeof raw.monoFontFamily === 'string' && raw.monoFontFamily.trim()
        ? raw.monoFontFamily
        : null,
    reducedMotion: Boolean(raw.reducedMotion),
    shortcutOverrides: sanitizeShortcutOverrides(raw.shortcutOverrides),
    reasoningSliderEffect,
    workingStatusStyle,
    outputMotion: resolveOutputMotion(raw.outputMotion),
    accentColor,
    defaultPermissionMode,
    rememberPermissionMode,
    lastPermissionMode,
    defaultProviderId:
      typeof raw.defaultProviderId === 'string' && raw.defaultProviderId.trim()
        ? raw.defaultProviderId
        : null,
    defaultModelId:
      typeof raw.defaultModelId === 'string' && raw.defaultModelId.trim()
        ? raw.defaultModelId
        : null,
    defaultReasoningEffort:
      typeof raw.defaultReasoningEffort === 'string' && raw.defaultReasoningEffort.trim()
        ? raw.defaultReasoningEffort
        : null,
    defaultShell: raw.defaultShell === 'git-bash' ? 'git-bash' : 'powershell',
    approvalTimeoutMs: raw.approvalTimeoutMs === undefined ? base.approvalTimeoutMs : raw.approvalTimeoutMs,
    persistentShell: typeof raw.persistentShell === 'boolean' ? raw.persistentShell : base.persistentShell,
    commandSandboxMode: raw.commandSandboxMode === 'direct' ? 'direct' : base.commandSandboxMode,
    developmentEnvironment: { ...base.developmentEnvironment, ...raw.developmentEnvironment },
    proxy: (() => {
      const rawProxy = raw.proxy;
      if (!rawProxy || typeof rawProxy !== 'object') return base.proxy;
      const url = appProxyUrlSchema.safeParse(rawProxy.mode === 'custom' ? rawProxy.url : undefined);
      const overrides = appProxyProviderOverridesSchema.safeParse(rawProxy.providerOverrides);
      const bypassRules = typeof rawProxy.proxyBypassRules === 'string' ? rawProxy.proxyBypassRules.trim() : undefined;
      const modePart: AppSettings['proxy'] =
        rawProxy.mode === 'custom' && url.success
          ? { mode: 'custom', url: url.data }
          : rawProxy.mode === 'direct'
            ? { mode: 'direct' }
            : { mode: 'system' };
      return {
        ...modePart,
        ...(bypassRules !== undefined && bypassRules.length <= 2048 ? { proxyBypassRules: bypassRules } : {}),
        ...(typeof rawProxy.directCnModels === 'boolean' ? { directCnModels: rawProxy.directCnModels } : {}),
        ...(typeof rawProxy.syncToTerminal === 'boolean' ? { syncToTerminal: rawProxy.syncToTerminal } : {}),
        ...(typeof rawProxy.allowTunFakeIp === 'boolean' ? { allowTunFakeIp: rawProxy.allowTunFakeIp } : {}),
        ...(overrides.success ? { providerOverrides: overrides.data } : {}),
      };
    })(),
    openAtLogin: typeof raw.openAtLogin === 'boolean' ? raw.openAtLogin : base.openAtLogin,
    onboardingCompleted: raw.onboardingCompleted === true,
    scheduleKeepAwake: typeof raw.scheduleKeepAwake === 'boolean' ? raw.scheduleKeepAwake : base.scheduleKeepAwake,
    networkAutoApprove:
      typeof raw.networkAutoApprove === 'boolean'
        ? raw.networkAutoApprove
        : (base.networkAutoApprove ?? true),
    networkAllowedProviders: Array.isArray(raw.networkAllowedProviders)
      ? raw.networkAllowedProviders.filter((x): x is string => typeof x === 'string')
      : (base.networkAllowedProviders ?? []),
    modelRouteGroups: raw.modelRouteGroups ?? base.modelRouteGroups,
    orchestrator: raw.orchestrator ?? base.orchestrator,
    autoCompact: (() => {
      const rawCompact = raw.autoCompact;
      if (!rawCompact || typeof rawCompact !== 'object') return base.autoCompact;
      const value = rawCompact as Partial<AppSettings['autoCompact']>;
      return {
        enabled: typeof value.enabled === 'boolean' ? value.enabled : base.autoCompact.enabled,
        thresholdRatio: typeof value.thresholdRatio === 'number' ? value.thresholdRatio : base.autoCompact.thresholdRatio,
        softTokenCap: typeof value.softTokenCap === 'number' || value.softTokenCap === null
          ? value.softTokenCap
          : base.autoCompact.softTokenCap,
        prune: typeof value.prune === 'boolean' ? value.prune : base.autoCompact.prune,
        background: typeof value.background === 'boolean' ? value.background : base.autoCompact.background,
      };
    })(),
    compressionModelOverride: (() => {
      const rawOverride = (raw as { compressionModelOverride?: unknown }).compressionModelOverride;
      if (rawOverride === null) return null;
      if (typeof rawOverride !== 'object' || rawOverride === null) {
        return base.compressionModelOverride ?? null;
      }
      const rec = rawOverride as { providerId?: unknown; modelId?: unknown };
      return typeof rec.providerId === 'string' && rec.providerId.trim() &&
        typeof rec.modelId === 'string' && rec.modelId.trim()
        ? { providerId: rec.providerId, modelId: rec.modelId }
        : null;
    })(),
    approvalModelOverride: (() => {
      const rawOverride = (raw as { approvalModelOverride?: unknown }).approvalModelOverride;
      if (rawOverride === null) return null;
      if (typeof rawOverride !== 'object' || rawOverride === null) {
        return base.approvalModelOverride ?? null;
      }
      const rec = rawOverride as { providerId?: unknown; modelId?: unknown };
      return typeof rec.providerId === 'string' && rec.providerId.trim() &&
        typeof rec.modelId === 'string' && rec.modelId.trim()
        ? { providerId: rec.providerId, modelId: rec.modelId }
        : null;
    })(),
    toolCapabilities: (() => {
      const rawCaps = (raw as { toolCapabilities?: unknown }).toolCapabilities;
      if (typeof rawCaps !== 'object' || rawCaps === null) return base.toolCapabilities ?? {};
      const out: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(rawCaps)) {
        if (typeof v === 'boolean') out[k] = v;
      }
      return out;
    })(),
    extraRoots: Array.isArray((raw as { extraRoots?: unknown }).extraRoots)
      ? ((raw as { extraRoots: unknown[] }).extraRoots).filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        )
      : (base.extraRoots ?? []),
    // 权限体系 V2：三项新增权限配置。渲染层只做形状清洗，禁授根判定在宿主。
    permanentExternalRoots: Array.isArray(
      (raw as { permanentExternalRoots?: unknown }).permanentExternalRoots,
    )
      ? ((raw as { permanentExternalRoots: unknown[] }).permanentExternalRoots)
          .map((entry) => {
            if (typeof entry !== 'object' || entry === null) return null;
            const rec = entry as { path?: unknown; access?: unknown };
            if (typeof rec.path !== 'string' || rec.path.trim().length === 0) return null;
            return { path: rec.path, access: rec.access === 'rw' ? ('rw' as const) : ('ro' as const) };
          })
          .filter((entry): entry is { path: string; access: 'ro' | 'rw' } => entry !== null)
      : sanitizePathList(raw.extraRoots, []).map((path) => ({ path, access: 'ro' })),
    sensitivePaths: sanitizePathList((raw as { sensitivePaths?: unknown }).sensitivePaths, base.sensitivePaths),
    deniedPaths: sanitizePathList((raw as { deniedPaths?: unknown }).deniedPaths, base.deniedPaths),
    strictExternalReadApproval:
      typeof (raw as { strictExternalReadApproval?: unknown }).strictExternalReadApproval ===
      'boolean'
        ? (raw as { strictExternalReadApproval: boolean }).strictExternalReadApproval
        : (base.strictExternalReadApproval ?? false),
    smartApprovalTuning: (() => {
      const rawTuning = (raw as { smartApprovalTuning?: unknown }).smartApprovalTuning;
      const fallback = base.smartApprovalTuning ?? { maxFileMiB: 1, maxEditsPerTurn: 20 };
      if (typeof rawTuning !== 'object' || rawTuning === null) return fallback;
      const rec = rawTuning as { maxFileMiB?: unknown; maxEditsPerTurn?: unknown };
      return {
        maxFileMiB: clampNum(rec.maxFileMiB, 1, 64, fallback.maxFileMiB),
        maxEditsPerTurn: clampNum(rec.maxEditsPerTurn, 1, 200, fallback.maxEditsPerTurn),
      };
    })(),
    subagentDefaultRelation:
      raw.subagentDefaultRelation === 'team' || raw.subagentDefaultRelation === 'independent'
        ? raw.subagentDefaultRelation
        : base.subagentDefaultRelation,
    showTodoCardInTimeline:
      typeof raw.showTodoCardInTimeline === 'boolean'
        ? raw.showTodoCardInTimeline
        : (base.showTodoCardInTimeline ?? true),
    privacyMaskEnabled:
      typeof raw.privacyMaskEnabled === 'boolean'
        ? raw.privacyMaskEnabled
        : (base.privacyMaskEnabled ?? false),
    usageRetentionDays: (() => {
      const value = (raw as { usageRetentionDays?: unknown }).usageRetentionDays;
      return value === 30 || value === 90 || value === 365 || value === null
        ? value
        : (base.usageRetentionDays ?? null);
    })(),
    usageMonthlyBudget: (() => {
      const value = (raw as { usageMonthlyBudget?: unknown }).usageMonthlyBudget;
      const fallback = base.usageMonthlyBudget ?? { amount: null, currency: 'USD' as const };
      if (typeof value !== 'object' || value === null) return fallback;
      const record = value as { amount?: unknown; currency?: unknown };
      return {
        amount: typeof record.amount === 'number' && Number.isFinite(record.amount) && record.amount >= 0
          ? record.amount
          : null,
        currency: record.currency === 'CNY' ? ('CNY' as const) : ('USD' as const),
      };
    })(),
    localQuotaRules: (() => {
      const value = (raw as { localQuotaRules?: unknown }).localQuotaRules;
      if (!Array.isArray(value)) return base.localQuotaRules ?? [];
      const rules: AppSettings['localQuotaRules'] = [];
      for (const entry of value) {
        if (typeof entry !== 'object' || entry === null) continue;
        const record = entry as Record<string, unknown>;
        const windowType = record.windowType;
        const limitType = record.limitType;
        if (
          typeof record.id !== 'string' || !record.id.trim() ||
          typeof record.providerId !== 'string' || !record.providerId.trim() ||
          typeof record.label !== 'string' || !record.label.trim() ||
          (windowType !== '5h' && windowType !== 'daily' && windowType !== 'weekly' && windowType !== 'monthly') ||
          (limitType !== 'requests' && limitType !== 'tokens' && limitType !== 'USD') ||
          typeof record.limitValue !== 'number' || !Number.isFinite(record.limitValue) || record.limitValue <= 0
        ) {
          continue;
        }
        rules.push({
          id: record.id,
          providerId: record.providerId,
          modelId: typeof record.modelId === 'string' && record.modelId.trim() ? record.modelId : null,
          label: record.label,
          windowType,
          limitType,
          limitValue: record.limitValue,
        });
      }
      return rules.slice(0, 64);
    })(),
    showHardwareStatusBar:
      typeof raw.showHardwareStatusBar === 'boolean' ? raw.showHardwareStatusBar : base.showHardwareStatusBar,
    desktopNotifications:
      typeof raw.desktopNotifications === 'boolean'
        ? raw.desktopNotifications
        : (base.desktopNotifications ?? true),
    desktopNotificationSound:
      typeof raw.desktopNotificationSound === 'boolean'
        ? raw.desktopNotificationSound
        : (base.desktopNotificationSound ?? true),
    defaultWorkspaceDir:
      raw.defaultWorkspaceDir === null
        ? null
        : typeof raw.defaultWorkspaceDir === 'string' && raw.defaultWorkspaceDir.trim()
          ? raw.defaultWorkspaceDir.trim()
          : (base.defaultWorkspaceDir ?? null),
    closeToTray:
      typeof raw.closeToTray === 'boolean'
        ? raw.closeToTray
        : (base.closeToTray ?? true),
    autoDownloadUpdate:
      typeof raw.autoDownloadUpdate === 'boolean'
        ? raw.autoDownloadUpdate
        : (base.autoDownloadUpdate ?? false),
    ...(typeof raw.autoOpenWorkbenchOnPreview === 'boolean'
      ? { autoOpenWorkbenchOnPreview: raw.autoOpenWorkbenchOnPreview }
      : {}),
    updateFeedUrl:
      raw.updateFeedUrl === null
        ? null
        : typeof raw.updateFeedUrl === 'string' && raw.updateFeedUrl.trim()
          ? raw.updateFeedUrl.trim()
          : (base.updateFeedUrl ?? null),
    browser,
    desktopAutomation,
    externalCli,
    usdToCnyRate: (() => {
      const value = (raw as { usdToCnyRate?: unknown }).usdToCnyRate;
      return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? value
        : base.usdToCnyRate;
    })(),
    customTheme: {
      enabled: isLegacyCustom ? true : Boolean(rawCustom.enabled),
      packId,
      accentColor: accentColor ?? customThemeAccent,
      surfaceColor: normalizeHex(rawCustom.surfaceColor),
      foregroundColor: normalizeHex(rawCustom.foregroundColor),
      wallpaperAccentColor: optionalColor(rawCustom.wallpaperAccentColor),
      wallpaperSurfaceColor: optionalColor(rawCustom.wallpaperSurfaceColor),
      lightSurfaceColor: optionalColor(rawCustom.lightSurfaceColor),
      darkSurfaceColor: optionalColor(rawCustom.darkSurfaceColor),
      lightForegroundColor: optionalColor(rawCustom.lightForegroundColor),
      darkForegroundColor: optionalColor(rawCustom.darkForegroundColor),
      backgroundImageUrl: isAllowedBackgroundImageUrl(rawCustom.backgroundImageUrl)
        ? rawCustom.backgroundImageUrl
        : null,
      backgroundVideoToken:
        typeof rawCustom.backgroundVideoToken === 'string' &&
        /^[a-f0-9]{32}$/.test(rawCustom.backgroundVideoToken)
          ? rawCustom.backgroundVideoToken
          : null,
      wallpaperPositionX,
      wallpaperPositionY,
      wallpaperZoom,
      autoThemeFromWallpaper: Boolean(rawCustom.autoThemeFromWallpaper),
      wallpaperVariant,
      overlayOpacity,
      blurPx,
      saturation,
      surfaceOpacity,
      surfaceStyle:
        rawCustom.surfaceStyle === 'solid' || rawCustom.surfaceStyle === 'frosted'
          ? rawCustom.surfaceStyle
          : base.customTheme.surfaceStyle,
    },
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export async function loadInitialSettings(): Promise<{
  settings: AppSettings;
  source: 'host' | 'local';
}> {
  const bridge = getBridgeOrNull();
  if (bridge?.getSettings) {
    try {
      const hostSettings = await bridge.getSettings();
      return { settings: sanitizeSettings(hostSettings), source: 'host' };
    } catch {
      // 宿主返回错误时回退读取本地已存偏好
    }
  }

  try {
    const raw = window.localStorage.getItem(LOCAL_SETTINGS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppSettings>;
      return { settings: sanitizeSettings(parsed), source: 'local' };
    }
  } catch {
    // ignore invalid local storage
  }
  return { settings: DEFAULT_APP_SETTINGS, source: 'local' };
}

const PATH_SETTINGS_KEYS = [
  'permanentExternalRoots', 'sensitivePaths', 'deniedPaths', 'strictExternalReadApproval',
] as const;
const PROXY_EXTRA_KEYS = [
  'proxyBypassRules', 'directCnModels', 'syncToTerminal', 'allowTunFakeIp', 'providerOverrides',
] as const;

// 宿主的外观事件只覆盖部分设置。跨窗仅发失效通知，值始终向宿主重读。
const WORKBENCH_PINS_CHANNEL = 'jsll:workbench-pins';
const WORKBENCH_PINS_STORAGE_KEY = 'jsll:workbench-pins-invalidated';
let workbenchPinsNotifySeq = 0;
let workbenchPinsWriteChain: Promise<unknown> = Promise.resolve();

export function watchWorkbenchPins(refresh: () => void): () => void {
  const cleanups: Array<() => void> = [];
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(WORKBENCH_PINS_CHANNEL);
      channel.onmessage = () => refresh();
      cleanups.push(() => {
        channel.onmessage = null;
        channel.close();
      });
    }
  } catch {
    // BroadcastChannel 构造失败时退回同源 storage 事件（仅在非本窗触发）。
  }
  if (cleanups.length === 0 && typeof window !== 'undefined') {
    const onStorage = (event: StorageEvent) => {
      if (event.key === WORKBENCH_PINS_STORAGE_KEY) refresh();
    };
    window.addEventListener?.('storage', onStorage);
    cleanups.push(() => window.removeEventListener?.('storage', onStorage));
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

export function notifyWorkbenchPins(): void {
  let sent = false;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(WORKBENCH_PINS_CHANNEL);
      try {
        channel.postMessage(null);
        sent = true;
      } finally {
        channel.close();
      }
    }
  } catch {
    sent = false;
  }
  if (!sent && typeof window !== 'undefined') {
    try {
      workbenchPinsNotifySeq += 1;
      // 固定 key 写唯一值，确保每次只产生一次 storage 事件；不 removeItem 避免二次触发。
      window.localStorage?.setItem(WORKBENCH_PINS_STORAGE_KEY, `${Date.now()}:${workbenchPinsNotifySeq}`);
    } catch {
      // 存储被禁用时由窗口 focus 重读兜底。
    }
  }
}

/** 只写固定卡单字段并串行落盘，避免全量设置快照覆盖并发修改；写盘成功后才通知其他窗口重读。 */
export function updateWorkbenchPinnedCards(
  next: readonly WorkbenchStarterTabKind[],
): Promise<WorkbenchStarterTabKind[]> {
  const pins = normalizeWorkbenchPinnedCards(next);
  const run = workbenchPinsWriteChain.then(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.updateSettings) throw new Error(t('workbench.hostBridgeUnavailable'));
    const saved = await bridge.updateSettings({ workbenchPinnedCards: pins });
    notifyWorkbenchPins();
    return normalizeWorkbenchPinnedCards(saved.workbenchPinnedCards);
  });
  workbenchPinsWriteChain = run.catch(() => undefined);
  return run;
}

const SETTINGS_SAVED_CHANNEL = 'jsll:settings-saved';
const SETTINGS_SAVED_STORAGE_KEY = 'jsll:settings-saved-invalidated';
const settingsSavedInstanceToken = `${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
let settingsSavedNotifySeq = 0;

/** 监听任一窗口设置落盘完成后的失效信号；只触发重读，不传递字段快照，忽略本实例自发消息。 */
export function watchHostSettingsSaved(refresh: () => void): () => void {
  const cleanups: Array<() => void> = [];
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(SETTINGS_SAVED_CHANNEL);
      channel.onmessage = (event: MessageEvent) => {
        if ((event.data as { token?: string } | null)?.token === settingsSavedInstanceToken) return;
        refresh();
      };
      cleanups.push(() => {
        channel.onmessage = null;
        channel.close();
      });
    }
  } catch {
    // BroadcastChannel 构造失败时退回同源 storage 事件（仅在非本窗触发）。
  }
  if (cleanups.length === 0 && typeof window !== 'undefined') {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SETTINGS_SAVED_STORAGE_KEY) return;
      try {
        const data = JSON.parse(String(event.newValue ?? 'null')) as { token?: string } | null;
        if (data?.token === settingsSavedInstanceToken) return;
      } catch {
        // 非本模块写入的值不拦截，交由重读收敛。
      }
      refresh();
    };
    window.addEventListener?.('storage', onStorage);
    cleanups.push(() => window.removeEventListener?.('storage', onStorage));
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

export function notifyHostSettingsSaved(): void {
  let sent = false;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(SETTINGS_SAVED_CHANNEL);
      try {
        channel.postMessage({ token: settingsSavedInstanceToken });
        sent = true;
      } finally {
        channel.close();
      }
    }
  } catch {
    sent = false;
  }
  if (!sent && typeof window !== 'undefined') {
    try {
      settingsSavedNotifySeq += 1;
      window.localStorage?.setItem(
        SETTINGS_SAVED_STORAGE_KEY,
        JSON.stringify({ token: settingsSavedInstanceToken, seq: `${Date.now()}:${settingsSavedNotifySeq}` }),
      );
    } catch {
      // 存储被禁用时由窗口 focus 重读兜底。
    }
  }
}

export async function persistSettingsOrThrow(next: AppSettings, previous?: AppSettings): Promise<AppSettings> {
  let saved = sanitizeSettings(next);
  const bridge = getBridgeOrNull();
  if (bridge?.updateSettings) {
    const { updatedAt: _updatedAt, extraRoots: _legacyRoots, ...patch } = saved;
    const update: AppSettingsPatch = patch;
    if (previous) {
      if (JSON.stringify(previous.workbenchPinnedCards) === JSON.stringify(saved.workbenchPinnedCards)) {
        delete update.workbenchPinnedCards;
      }
      if (previous.sessionOpenMode === saved.sessionOpenMode) delete update.sessionOpenMode;
      const previousLevel = resolveStepDisplayLevel(previous.stepDisplayLevel);
      if (previousLevel === saved.stepDisplayLevel) delete update.stepDisplayLevel;
      if (next.stepAutoCollapse === undefined ||
          resolveStepAutoCollapse(previousLevel, previous.stepAutoCollapse) === saved.stepAutoCollapse) {
        delete update.stepAutoCollapse;
      }
      if (resolveCollapsedReplyRetention(previous.collapsedReplyRetention) === saved.collapsedReplyRetention) delete update.collapsedReplyRetention;
      if (outputMotionEqual(previous.outputMotion, saved.outputMotion)) delete update.outputMotion;
      if (previous.locale === saved.locale) delete update.locale;
      if (previous.commandSandboxMode === saved.commandSandboxMode) delete update.commandSandboxMode;
      if (JSON.stringify(previous.proxy) === JSON.stringify(saved.proxy)) {
        delete update.proxy;
      } else {
        // 切换模式时只带本次编辑的附加项，宿主合并期间可能已经保存了更新的值。
        update.proxy = { ...saved.proxy };
        for (const key of PROXY_EXTRA_KEYS) {
          if (JSON.stringify(previous.proxy[key]) === JSON.stringify(saved.proxy[key])) delete update.proxy[key];
        }
      }
      // 其他设置保存期间，审批可能已在宿主追加永久目录。
      for (const key of PATH_SETTINGS_KEYS) {
        if (JSON.stringify(previous[key]) === JSON.stringify(saved[key])) delete update[key];
      }
    }
    saved = sanitizeSettings(await bridge.updateSettings(update));
    if (update.workbenchPinnedCards !== undefined) notifyWorkbenchPins();
    // 宿主主题广播只覆盖部分外观字段；outputMotion / workingStatusStyle 等变更靠失效信号让所有副窗重读。
    notifyHostSettingsSaved();
  }
  try {
    window.localStorage.setItem(LOCAL_SETTINGS_STORAGE_KEY, JSON.stringify(saved));
  } catch {
    // 本地界面偏好写入失败不改变宿主回执。
  }
  return saved;
}

export async function persistSettings(
  next: AppSettings,
): Promise<{ settings: AppSettings; savedToHost: boolean; warning: string | null }> {
  const sanitized = sanitizeSettings(next);
  const bridge = getBridgeOrNull();
  if (bridge?.updateSettings) {
    try {
      const saved = await persistSettingsOrThrow(sanitized);
      return { settings: saved, savedToHost: true, warning: null };
    } catch (err) {
      const formatted = formatErrorMessage(err);
      return {
        settings: sanitized,
        savedToHost: false,
        warning: t('workbench.hostBridgeSettingsSavedLocally', { detail: formatted.message }),
      };
    }
  }

  await persistSettingsOrThrow(sanitized);
  return { settings: sanitized, savedToHost: false, warning: null };
}

let pendingHostDraftSyncTimer: ReturnType<typeof setTimeout> | null = null;
let pendingHostDraftValue: string | null = null;
let liveNewSessionDraftSnapshot: string | null = null;
let newSessionDraftMutationEpoch = 0;

export function setLiveNewSessionDraftSnapshot(text: string): void {
  newSessionDraftMutationEpoch += 1;
  liveNewSessionDraftSnapshot =
    typeof text === 'string' && text.length > 0
      ? text.slice(0, MAX_NEW_SESSION_DRAFT_LENGTH)
      : '';
}

export function getLiveNewSessionDraftSnapshot(): string {
  if (liveNewSessionDraftSnapshot !== null) {
    return liveNewSessionDraftSnapshot;
  }
  return loadNewSessionDraft();
}

/** 仅在渲染层确认宿主回填仍有效后回填本地缓存，绝不反写宿主。 */
export function cacheHydratedNewSessionDraft(text: string): void {
  const normalized =
    typeof text === 'string' && text.length > 0
      ? text.slice(0, MAX_NEW_SESSION_DRAFT_LENGTH)
      : '';
  if (!normalized) return;
  setLiveNewSessionDraftSnapshot(normalized);
  try {
    window.localStorage.setItem(NEW_SESSION_DRAFT_STORAGE_KEY, normalized);
  } catch {
    // ignore storage quota failure
  }
}

function flushPendingNewSessionDraftToHost(): void {
  if (pendingHostDraftSyncTimer !== null) {
    clearTimeout(pendingHostDraftSyncTimer);
    pendingHostDraftSyncTimer = null;
  }
  if (pendingHostDraftValue === null) return;
  const text = pendingHostDraftValue;
  pendingHostDraftValue = null;
  const bridge = getBridgeOrNull();
  if (!bridge?.saveNewSessionDraft) return;
  void bridge.saveNewSessionDraft(text).catch(() => {
    // 宿主离线、不可用或迁移只读冻结时静默降级，不中断本地输入体验
  });
}

function scheduleHostNewSessionDraftSync(text: string): void {
  const bridge = getBridgeOrNull();
  if (!bridge?.saveNewSessionDraft) return;
  pendingHostDraftValue = text;
  if (pendingHostDraftSyncTimer !== null) {
    clearTimeout(pendingHostDraftSyncTimer);
  }
  if (text.length === 0) {
    flushPendingNewSessionDraftToHost();
    return;
  }
  pendingHostDraftSyncTimer = setTimeout(() => {
    flushPendingNewSessionDraftToHost();
  }, 250);
}

export function loadNewSessionDraft(): string {
  try {
    const raw = window.localStorage.getItem(NEW_SESSION_DRAFT_STORAGE_KEY);
    if (typeof raw === 'string' && raw.length > 0) {
      return raw.slice(0, MAX_NEW_SESSION_DRAFT_LENGTH);
    }
  } catch {
    // ignore unreadable local storage
  }
  return '';
}

export function saveNewSessionDraft(text: string): void {
  const normalized =
    typeof text === 'string' && text.length > 0
      ? text.slice(0, MAX_NEW_SESSION_DRAFT_LENGTH)
      : '';
  setLiveNewSessionDraftSnapshot(normalized);
  try {
    if (!normalized) {
      window.localStorage.removeItem(NEW_SESSION_DRAFT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(NEW_SESSION_DRAFT_STORAGE_KEY, normalized);
    }
  } catch {
    // ignore storage quota failure
  }
  scheduleHostNewSessionDraftSync(normalized);
}

export async function hydrateNewSessionDraftFromHost(): Promise<string> {
  const startEpoch = newSessionDraftMutationEpoch;
  const localDraft = loadNewSessionDraft();
  if (localDraft.length > 0) {
    return localDraft;
  }
  const bridge = getBridgeOrNull();
  if (!bridge?.getNewSessionDraft) {
    return liveNewSessionDraftSnapshot ?? localDraft;
  }
  try {
    const hostDraft = await bridge.getNewSessionDraft();
    if (newSessionDraftMutationEpoch !== startEpoch) {
      return liveNewSessionDraftSnapshot ?? loadNewSessionDraft();
    }
    if (typeof hostDraft === 'string' && hostDraft.length > 0) {
      const normalized = hostDraft.slice(0, MAX_NEW_SESSION_DRAFT_LENGTH);
      // 再次核对本地热缓存，避免异步期间用户已开始键入的新内容被覆盖；且不在此直接写 localStorage
      const latestLocal = loadNewSessionDraft();
      if (latestLocal.length > 0) {
        return latestLocal;
      }
      return normalized;
    }
  } catch {
    // 宿主暂不可读时回退本地热缓存
  }
  return liveNewSessionDraftSnapshot ?? loadNewSessionDraft();
}

export async function migrateDataDir(
  targetDir: string,
  overrideDraft?: string,
): Promise<DataDirMigrationResult> {
  const trimmed = targetDir.trim();
  if (!trimmed) {
    throw new Error(t('workbench.hostBridgeDataDirectoryRequired'));
  }
  const bridge = getBridgeOrNull();
  if (!bridge?.migrateDataDir) {
    throw new Error(t('workbench.hostBridgeDataMigrationUnavailable'));
  }
  const hasExplicitDraft =
    typeof overrideDraft === 'string' || liveNewSessionDraftSnapshot !== null;
  const draftToPersist =
    typeof overrideDraft === 'string'
      ? overrideDraft.slice(0, MAX_NEW_SESSION_DRAFT_LENGTH)
      : getLiveNewSessionDraftSnapshot();
  const shouldIncludeDraft = hasExplicitDraft || draftToPersist.length > 0;
  return bridge.migrateDataDir(
    shouldIncludeDraft
      ? { targetDir: trimmed, newSessionDraft: draftToPersist }
      : { targetDir: trimmed },
  );
}

export async function pickProjectDirectory(): Promise<PickDirectoryResult> {
  const bridge = getBridgeOrNull();
  if (!bridge) {
    return {
      canceled: false,
      path: null,
      error: t('workbench.hostBridgeFolderPickerNoDesktop'),
    };
  }
  if (!bridge.pickDirectory) {
    return {
      canceled: false,
      path: null,
      error: t('workbench.hostBridgeFolderPickerUnavailable'),
    };
  }
  return bridge.pickDirectory({ title: t('workbench.hostBridgeChooseProjectFolder') });
}

export async function retryCommandDirect(input: RetryCommandDirectInput): Promise<RetryCommandDirectResult> {
  const bridge = getBridgeOrNull();
  if (!bridge?.retryCommandDirect) throw new HostUnavailableError(t('chat.sandbox.retryUnavailable'));
  return bridge.retryCommandDirect(input);
}

export async function fetchModelMetadata(providerId?: string): Promise<{
  supported: boolean;
  models: ModelMetadata[];
  note: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.listModelMetadata) {
    return {
      supported: false,
      models: [],
      note: t('workbench.hostBridgeModelMetadataUnavailable'),
    };
  }
  try {
    const models = await bridge.listModelMetadata(providerId);
    return { supported: true, models, note: null };
  } catch (err) {
    const formatted = formatErrorMessage(err);
    return { supported: false, models: [], note: t('workbench.hostBridgeModelMetadataFailed', { detail: formatted.message }) };
  }
}

export const listProviderAccounts: DesktopBridge['listProviderAccounts'] = (providerId) =>
  requireBridge().listProviderAccounts(providerId);
export const saveProviderAccount: DesktopBridge['saveProviderAccount'] = (input) =>
  requireBridge().saveProviderAccount(input);
export const setProviderAccountKey: DesktopBridge['setProviderAccountKey'] = (input) =>
  requireBridge().setProviderAccountKey(input);
export const deleteProviderAccountKey: DesktopBridge['deleteProviderAccountKey'] = (input) =>
  requireBridge().deleteProviderAccountKey(input);
export const deleteProviderAccount: DesktopBridge['deleteProviderAccount'] = (input) =>
  requireBridge().deleteProviderAccount(input);
export const resetProviderAccountCooldown: DesktopBridge['resetProviderAccountCooldown'] = (input) =>
  requireBridge().resetProviderAccountCooldown(input);

export async function refreshProviderModels(providerId: string): Promise<{
  ok: boolean;
  models: ModelMetadata[];
  message: string;
  supported: boolean;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.refreshProviderModels) {
    return {
      ok: false,
      models: [],
      message: t('workbench.hostBridgeRefreshModelsUnavailable'),
      supported: false,
    };
  }
  try {
    const result = await bridge.refreshProviderModels(providerId);
    return { ...result, supported: true };
  } catch (err) {
    const formatted = formatErrorMessage(err);
    return {
      ok: false,
      models: [],
      message: t('workbench.hostBridgeRefreshModelsFailed', { detail: formatted.message }),
      supported: true,
    };
  }
}

export async function runConnectionTest(
  input: TestProviderConnectionInput,
): Promise<TestProviderConnectionResult> {
  const bridge = getBridgeOrNull();
  const checkedAt = new Date().toISOString();
  if (!bridge) {
    return {
      ok: false,
      status: 'unsupported',
      providerId: input.providerId,
      modelId: input.modelId ?? null,
      message: t('workbench.hostBridgeConnectionTestNoDesktop'),
      latencyMs: null,
      checkedAt,
    };
  }
  if (!bridge.testProviderConnection) {
    return {
      ok: false,
      status: 'unsupported',
      providerId: input.providerId,
      modelId: input.modelId ?? null,
      message: t('workbench.hostBridgeConnectionTestUnavailable'),
      latencyMs: null,
      checkedAt,
    };
  }
  return bridge.testProviderConnection(input);
}

export async function probeProviderProtocols(
  input: ProbeProviderProtocolsInput,
): Promise<ProbeProviderProtocolsResult> {
  const bridge = getBridgeOrNull();
  if (!bridge?.probeProviderProtocols) {
    return {
      ok: false,
      message: t('workbench.hostBridgeProtocolDetectionUnavailable'),
      faces: [],
    };
  }
  return bridge.probeProviderProtocols(input);
}

export async function verifyProviderModels(input: VerifyProviderModelsInput): Promise<VerifyProviderModelsResult> {
  return requireBridge().verifyProviderModels(input);
}

export async function fetchProviderFavicon(input: FetchProviderFaviconInput): Promise<FetchProviderFaviconResult> {
  return requireBridge().fetchProviderFavicon(input);
}

export async function getModelPricingCatalogStatus() {
  return getBridgeOrNull()?.getModelPricingCatalogStatus?.() ?? null;
}

export async function refreshModelPricingCatalog(input: { url: string }) {
  const bridge = getBridgeOrNull();
  if (!bridge?.refreshModelPricingCatalog) throw new HostUnavailableError(t('workbench.hostBridgeUnavailable'));
  return bridge.refreshModelPricingCatalog(input);
}

export async function resetModelPricingCatalog() {
  const bridge = getBridgeOrNull();
  if (!bridge?.resetModelPricingCatalog) throw new HostUnavailableError(t('workbench.hostBridgeUnavailable'));
  return bridge.resetModelPricingCatalog();
}

export async function listModelPricing(): Promise<ListModelPricingResult> {
  return requireBridge().listModelPricing();
}

export async function saveModelPricing(input: SaveModelPricingInput): Promise<null> {
  return requireBridge().saveModelPricing(input);
}

export async function fetchPendingApprovals(sessionId: string): Promise<{
  supported: boolean;
  requests: ApprovalRequest[];
  note: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.getPendingApprovals) {
    return {
      supported: false,
      requests: [],
      note: t('workbench.hostBridgePendingApprovalsUnavailable'),
    };
  }
  try {
    const requests = await bridge.getPendingApprovals(sessionId);
    return { supported: true, requests: Array.isArray(requests) ? requests : [], note: null };
  } catch (err) {
    const formatted = formatErrorMessage(err);
    return { supported: false, requests: [], note: t('workbench.hostBridgePendingApprovalsFailed', { detail: formatted.message }) };
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const bridge = getBridgeOrNull();
  if (!bridge?.copyText) {
    return false;
  }
  try {
    await bridge.copyText(text);
    return true;
  } catch {
    return false;
  }
}

export async function detectAvailableShells(): Promise<{
  shells: DesktopShellId[];
  probed: boolean;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.listAvailableShells) {
    return { shells: ['powershell'], probed: false };
  }
  try {
    const list = await bridge.listAvailableShells();
    const valid = list.filter(
      (s): s is DesktopShellId => s === 'powershell' || s === 'git-bash',
    );
    return {
      shells: valid.length > 0 ? valid : ['powershell'],
      probed: true,
    };
  } catch {
    return { shells: ['powershell'], probed: false };
  }
}

export async function fetchHostAppInfo(): Promise<DesktopAppInfo | null> {
  const bridge = getBridgeOrNull();
  if (!bridge?.getAppInfo) {
    return null;
  }
  try {
    return await bridge.getAppInfo();
  } catch {
    return null;
  }
}

// ================================================================ 模型用量与订阅余量桥接封装
// 宿主未接这些通道时返回 null（视图按空态渲染），不抛出异常打断设置页。

export async function queryUsageOverview(input?: UsageQueryInput): Promise<UsageOverviewResult | null> {
  const bridge = getBridgeOrNull();
  return bridge?.queryUsageOverview ? bridge.queryUsageOverview(input) : null;
}

export async function queryUsageRequests(input?: UsagePageQueryInput): Promise<UsageRequestsResult | null> {
  const bridge = getBridgeOrNull();
  return bridge?.queryUsageRequests ? bridge.queryUsageRequests(input) : null;
}

export async function queryUsageSessions(input?: UsagePageQueryInput): Promise<UsageSessionsResult | null> {
  const bridge = getBridgeOrNull();
  return bridge?.queryUsageSessions ? bridge.queryUsageSessions(input) : null;
}

export async function queryContextHealth(input?: UsageContextHealthInput): Promise<ContextHealthItem[] | null> {
  const bridge = getBridgeOrNull();
  return bridge?.queryContextHealth ? bridge.queryContextHealth(input) : null;
}

export async function exportUsageCsv(input?: UsageQueryInput): Promise<UsageCsvExportResult | null> {
  const bridge = getBridgeOrNull();
  return bridge?.exportUsageCsv ? bridge.exportUsageCsv(input) : null;
}

export async function clearUsageData(): Promise<UsageRetentionResult | null> {
  const bridge = getBridgeOrNull();
  return bridge?.clearUsageData ? bridge.clearUsageData() : null;
}

export async function pruneUsageRetention(
  input?: { retentionDays?: 30 | 90 | 365 },
): Promise<UsageRetentionResult | null> {
  const bridge = getBridgeOrNull();
  return bridge?.pruneUsageRetention ? bridge.pruneUsageRetention(input) : null;
}

export async function quotaGetSnapshot(input?: QuotaWindowQuery): Promise<QuotaWindowsResult | null> {
  const bridge = getBridgeOrNull();
  return bridge?.quotaGetSnapshot ? bridge.quotaGetSnapshot(input) : null;
}

export async function quotaRefresh(input?: QuotaWindowQuery): Promise<QuotaWindowsResult | null> {
  const bridge = getBridgeOrNull();
  return bridge?.quotaRefresh ? bridge.quotaRefresh(input) : null;
}

export async function quotaSaveLocalRules(input: LocalQuotaRulesInput): Promise<QuotaWindowsResult | null> {
  const bridge = getBridgeOrNull();
  return bridge?.quotaSaveLocalRules ? bridge.quotaSaveLocalRules(input) : null;
}

// ================================================================ M5 记忆与画像安全桥接封装

function emptyPagedResult<T>(page = 1, pageSize = 10): PagedResult<T> {
  return { items: [], total: 0, page, pageSize };
}

export function hasMemoryHost(): boolean {
  const bridge = getBridgeOrNull();
  return Boolean(bridge && typeof bridge.memoryListProfiles === 'function' && typeof bridge.memoryListEntries === 'function');
}

export async function memoryGetStatus(input?: {
  projectId?: string | null;
}): Promise<{ ok: boolean; data: MemorySystemStatusSnapshot | null; message: string | null }> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryGetStatus) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryGetStatus(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryGetConfig(): Promise<{
  ok: boolean;
  data: MemorySystemConfig | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryGetConfig) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryGetConfig();
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryUpdateConfig(patch: UpdateMemoryConfigInput): Promise<{
  ok: boolean;
  data: MemorySystemConfig | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryUpdateConfig) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryUpdateConfig(patch);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryListProfiles(input?: ListUserProfilesInput): Promise<{
  ok: boolean;
  data: PagedResult<UserProfileItem>;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  const page = input?.page ?? 1;
  const pageSize = input?.pageSize ?? 10;
  if (!bridge?.memoryListProfiles) {
    return { ok: false, data: emptyPagedResult(page, pageSize), message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryListProfiles(input);
    return {
      ok: true,
      data: {
        items: Array.isArray(data?.items) ? data.items : [],
        total: typeof data?.total === 'number' ? data.total : 0,
        page: typeof data?.page === 'number' ? data.page : page,
        pageSize: typeof data?.pageSize === 'number' ? data.pageSize : pageSize,
      },
      message: null,
    };
  } catch (err) {
    return {
      ok: false,
      data: emptyPagedResult(page, pageSize),
      message: formatErrorMessage(err).message,
    };
  }
}

export async function memorySaveProfile(input: SaveUserProfileInput): Promise<{
  ok: boolean;
  data: UserProfileItem | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memorySaveProfile) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memorySaveProfile(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryClassifyImport(input: {
  items: ReadonlyArray<{ key: string; title: string; summary: string }>;
}): Promise<{
  ok: boolean;
  data: {
    items: Array<{ key: string; category: ImportTargetCategory }>;
    usedModel: boolean;
    modelLabel: string | null;
  } | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryClassifyImport) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryClassifyImport(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryToggleProfile(input: ToggleUserProfileInput): Promise<{
  ok: boolean;
  data: UserProfileItem | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryToggleProfile) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryToggleProfile(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryRollbackProfile(input: RollbackUserProfileInput): Promise<{
  ok: boolean;
  data: UserProfileItem | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryRollbackProfile) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryRollbackProfile(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryDeleteProfile(input: { id: string }): Promise<{
  ok: boolean;
  deleted: boolean;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryDeleteProfile) {
    return { ok: false, deleted: false, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const res = await bridge.memoryDeleteProfile(input);
    return { ok: Boolean(res?.deleted), deleted: Boolean(res?.deleted), message: null };
  } catch (err) {
    return { ok: false, deleted: false, message: formatErrorMessage(err).message };
  }
}

export async function memoryListEntries(input?: ListMemoryEntriesInput): Promise<{
  ok: boolean;
  data: PagedResult<MemoryEntry>;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  const page = input?.page ?? 1;
  const pageSize = input?.pageSize ?? 10;
  if (!bridge?.memoryListEntries) {
    return { ok: false, data: emptyPagedResult(page, pageSize), message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryListEntries(input);
    return {
      ok: true,
      data: {
        items: Array.isArray(data?.items) ? data.items : [],
        total: typeof data?.total === 'number' ? data.total : 0,
        page: typeof data?.page === 'number' ? data.page : page,
        pageSize: typeof data?.pageSize === 'number' ? data.pageSize : pageSize,
      },
      message: null,
    };
  } catch (err) {
    return {
      ok: false,
      data: emptyPagedResult(page, pageSize),
      message: formatErrorMessage(err).message,
    };
  }
}

export async function memorySaveEntry(input: SaveMemoryEntryInput): Promise<{
  ok: boolean;
  data: MemoryEntry | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memorySaveEntry) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memorySaveEntry(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryGetTurnActivity(input: { sessionId: string }): Promise<TurnMemoryActivityRecord[]> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryGetTurnActivity) return [];
  return bridge.memoryGetTurnActivity(input);
}

export async function memoryMarkTurnActivityRead(input: { sessionId: string; turnId: string; seenSavedIds?: string[] }) {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryMarkTurnActivityRead) return { updated: false };
  return bridge.memoryMarkTurnActivityRead(input);
}

export async function memoryUpdateEntry(input: UpdateMemoryEntryInput): Promise<{
  ok: boolean;
  data: MemoryEntry | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryUpdateEntry) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryUpdateEntry(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export function memoryGovernance<K extends keyof GovernanceBridge |
  'memoryListPromotionCandidates' | 'memoryPromote' | 'memoryDismissPromotion'>(key: K) {
  const action = (getBridgeOrNull() as Partial<DesktopBridge> | null)?.[key];
  if (!action) throw new Error(t('errors.host.memoryUnavailable'));
  return action;
}

export async function memoryRevokeEntry(input: RevokeMemoryInput): Promise<{
  ok: boolean;
  data: RevokeMemoryResult;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  const empty: RevokeMemoryResult = { revokedIds: [], cascadedIds: [], skippedCount: 0 };
  if (!bridge?.memoryRevokeEntry) {
    return { ok: false, data: empty, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryRevokeEntry(input);
    return {
      ok: true,
      data: {
        revokedIds: Array.isArray(data?.revokedIds) ? data.revokedIds : [],
        cascadedIds: Array.isArray(data?.cascadedIds) ? data.cascadedIds : [],
        skippedCount: typeof data?.skippedCount === 'number' ? data.skippedCount : 0,
      },
      message: null,
    };
  } catch (err) {
    return { ok: false, data: empty, message: formatErrorMessage(err).message };
  }
}

export async function memoryRestoreEntry(input: RestoreMemoryInput): Promise<{
  ok: boolean;
  data: RestoreMemoryResult;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  const empty: RestoreMemoryResult = {
    restoredIds: [],
    blockedByUpstreamIds: [],
    message: t('workbench.hostBridgeMemoryUnavailable'),
  };
  if (!bridge?.memoryRestoreEntry) {
    return { ok: false, data: empty, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryRestoreEntry(input);
    return {
      ok: true,
      data: {
        restoredIds: Array.isArray(data?.restoredIds) ? data.restoredIds : [],
        blockedByUpstreamIds: Array.isArray(data?.blockedByUpstreamIds)
          ? data.blockedByUpstreamIds
          : [],
        message: typeof data?.message === 'string' ? data.message : '',
      },
      message: null,
    };
  } catch (err) {
    const msg = formatErrorMessage(err).message;
    return {
      ok: false,
      data: { restoredIds: [], blockedByUpstreamIds: [], message: msg },
      message: msg,
    };
  }
}

export async function memoryListJournal(input?: {
  projectId?: string | null;
  limit?: number;
}): Promise<{ ok: boolean; items: MemoryJournalEntry[]; message: string | null }> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryListJournal) {
    return { ok: false, items: [], message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const list = await bridge.memoryListJournal(input);
    return { ok: true, items: Array.isArray(list) ? list : [], message: null };
  } catch (err) {
    return { ok: false, items: [], message: formatErrorMessage(err).message };
  }
}

export async function memoryDistillTurn(input: {
  sessionId: string;
  turnId?: string | null;
}): Promise<{
  ok: boolean;
  status: ReflectRunStatus;
  createdIds: string[];
  reason: string;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryDistillTurn) {
    return { ok: false, status: 'failed', createdIds: [], reason: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const res = await bridge.memoryDistillTurn(input);
    return {
      ok: res.status !== 'failed',
      status: res.status,
      createdIds: Array.isArray(res.createdIds) ? res.createdIds : [],
      reason: res.reason ?? '',
    };
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      createdIds: [],
      reason: formatErrorMessage(err).message,
    };
  }
}

export async function memoryRunDream(input?: { projectId?: string | null }): Promise<{
  ok: boolean;
  data: DreamRunResult | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryRunDream) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryRunDream(input);
    return { ok: data.status !== 'failed', data, message: data.message ?? null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryCancelDream(): Promise<{
  ok: boolean;
  canceled: boolean;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryCancelDream) {
    return { ok: false, canceled: false, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const res = await bridge.memoryCancelDream();
    return { ok: true, canceled: Boolean(res?.canceled), message: null };
  } catch (err) {
    return { ok: false, canceled: false, message: formatErrorMessage(err).message };
  }
}

export async function memoryListHandoffs(input?: {
  projectId?: string | null;
  state?: HandoffState | 'all';
}): Promise<{ ok: boolean; items: SessionHandoff[]; message: string | null }> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryListHandoffs) {
    return { ok: false, items: [], message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const list = await bridge.memoryListHandoffs(input);
    return { ok: true, items: Array.isArray(list) ? list : [], message: null };
  } catch (err) {
    return { ok: false, items: [], message: formatErrorMessage(err).message };
  }
}

export async function memoryCreateHandoff(input: CreateHandoffInput): Promise<{
  ok: boolean;
  data: SessionHandoff | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryCreateHandoff) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryCreateHandoff(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryPeekHandoff(input: { id: string }): Promise<{
  ok: boolean;
  data: SessionHandoff | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryPeekHandoff) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryPeekHandoff(input);
    return { ok: true, data: data ?? null, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function memoryClaimHandoff(input: ClaimHandoffInput): Promise<ClaimHandoffResult> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryClaimHandoff) {
    return { claimed: false, handoff: null, reason: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const res = await bridge.memoryClaimHandoff(input);
    return {
      claimed: Boolean(res?.claimed),
      handoff: res?.handoff ?? null,
      reason: res?.reason ?? null,
    };
  } catch (err) {
    return {
      claimed: false,
      handoff: null,
      reason: formatErrorMessage(err).message,
    };
  }
}

export async function memoryDismissHandoff(input: { id: string }): Promise<{
  ok: boolean;
  data: SessionHandoff | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.memoryDismissHandoff) {
    return { ok: false, data: null, message: t('workbench.hostBridgeMemoryUnavailable') };
  }
  try {
    const data = await bridge.memoryDismissHandoff(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export function memorySubscribe(listener: (event: MemoryEvent) => void): () => void {
  const bridge = getBridgeOrNull();
  if (!bridge?.memorySubscribe) {
    return () => undefined;
  }
  try {
    return bridge.memorySubscribe(listener);
  } catch {
    return () => undefined;
  }
}

export const listBackgroundTasks = (sessionId: string) =>
  getBridgeOrNull()?.listBackgroundTasks?.(sessionId) ?? Promise.resolve([]);
export const subscribeBackgroundTasks = (listener: Parameters<NonNullable<DesktopBridge['subscribeBackgroundTasks']>>[0]) =>
  getBridgeOrNull()?.subscribeBackgroundTasks?.(listener);
export async function getBackgroundTaskTail(sessionId: string, taskId: string) {
  const read = requireBridge().getBackgroundTaskTail;
  if (!read) throw new Error('UNSUPPORTED');
  return read({ sessionId, taskId });
}
