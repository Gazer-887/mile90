import { WORKBENCH_STARTER_TAB_KINDS, DEFAULT_WORKBENCH_PINNED_CARDS } from '../shared/workbench-window.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { validationError } from '../core/errors.js';
import { t } from '../shared/i18n/index.js';
import {
  DEFAULT_BROWSER_SETTINGS,
  DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
  DEFAULT_EXTERNAL_CLI_SETTINGS,
  DEFAULT_HOST_APP_SETTINGS,
  resolveOutputMotion,
  resolveStepDisplayLevel, resolveStepAutoCollapse, resolveCollapsedReplyRetention,
  appProxyProviderOverridesSchema,
  appProxyUrlSchema,
  mergeAppProxySettings,
  type AppSettings,
  type AppSettingsPatch,
} from '../shared/desktop.js';
import {
  SHORTCUTS,
  detectShortcutConflicts,
  getEffectiveShortcuts,
  normalizeShortcut,
  type ShortcutOverrides,
} from '../shared/shortcuts.js';
import { PERMISSION_MODES, SUBAGENT_DEFAULT_RELATIONS } from '../shared/contracts.js';

const MAX_DATA_IMAGE_URL_LENGTH = 16 * 1024 * 1024;
const SAFE_DATA_IMAGE_REGEX = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;
const SHORT_HEX_COLOR_REGEX = /^#[0-9a-fA-F]{3}$/;
const hexColorSchema = z
  .string()
  .trim()
  .regex(HEX_COLOR_REGEX, { error: () => t('settings.validationHex') });

// ---------------------------------------------------------------- M4-7 设置三字段
//
// 校验口径与界面归一化（`src/shared/tool-capabilities.ts` / SettingsOverlay 的
// `clampSmartApprovalTuning`）**同源**：界面负责让人点得顺手，宿主负责让任何来路
// （手改 config.json、旧存档、脚本调用）都落在同一组边界内。两处边界必须一致，
// 否则「界面显示 64、实际按 32 生效」这类偏差又会出现。
//
// 能力 id 的白名单不写在这里：能力表是 `src/shared/tool-capabilities.ts`（单一真源），
// 这里只校验「string → boolean」的形状。理由：能力会随功能增减，把它抄进 zod 就是第二套清单。

/** 工具能力开关：键=能力 id，值=是否启用。空对象=全启用。 */
const toolCapabilitiesSchema = z.record(
  z.string().trim().min(1).max(64),
  z.boolean(),
);

/**
 * 额外可访问目录：字符串数组（绝对路径）。
 *
 * 为什么这里不做「必须含盘符/斜杠」的强校验：Windows 与 POSIX 的绝对路径形状不同，
 * 判据在 `evaluatePath`（path-guard）里、且它比这里更懂归一化。这里只挡
 * 「明显不是路径」的输入（空串、超长、含空字节），把语义判断留给唯一真源。
 */
const extraRootsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, { error: () => t('settings.validationPathEmpty') })
      .max(4096, { error: () => t('settings.validationPathLong') })
      .refine((v) => !v.includes('\0'), { error: () => t('settings.validationPathNull') }),
  )
  .max(32, { error: () => t('settings.validationExtraLimit') });

/**
 * 权限体系 V2 · 永久放行目录（`#87` 节点 2）。
 *
 * 形状校验只管「像不像一条目录记录」；**禁授根判定（盘符根 / 用户主目录根 / L0 / L1）
 * 不在这里做**——那需要 `realpath` 与策略上下文，唯一真源是 `isProhibitedGrantRoot`，
 * 由宿主 `updateSettings` 在落盘前逐条复验。在 zod 里复制一份判据必然漂移。
 */
const permanentExternalRootsSchema = z
  .array(
    z
      .object({
        path: z
          .string()
          .trim()
          .min(1, { error: () => t('settings.validationPathEmpty') })
          .max(4096, { error: () => t('settings.validationPathLong') })
          .refine((v) => !v.includes('\0'), { error: () => t('settings.validationPathNull') }),
        access: z.enum(['ro', 'rw']),
      })
      .strict(),
  )
  .max(32, { error: () => t('settings.validationPermanentLimit') });

const customPathListSchema = (max: number, label: 'settings.validationProtectedLabel' | 'settings.validationDeniedLabel') =>
  z
    .array(
      z
        .string()
        .trim()
        .min(1, { error: () => t('settings.validationCustomEmpty', { label: t(label) }) })
        .max(4096, { error: () => t('settings.validationCustomLong', { label: t(label) }) })
        .refine((v) => !v.includes('\0'), { error: () => t('settings.validationCustomNull', { label: t(label) }) }),
    )
    .max(max, { error: () => t('settings.validationCustomLimit', { label: t(label), max }) });

/** 智能审批尺度：1~64 MiB / 1~200 次（与 ExecutionGate 构造口径一致）。 */
const smartApprovalTuningSchema = z
  .object({
    maxFileMiB: z.number().finite().min(1).max(64),
    maxEditsPerTurn: z.number().int().min(1).max(200),
  })
  .strict();

const shortcutKeySchema = z.string().transform((value, ctx) => {
  const shortcut = normalizeShortcut(value);
  if (shortcut === null) {
    ctx.addIssue({ code: 'custom', message: t('settings.validationShortcutInvalid') });
    return z.NEVER;
  }
  return shortcut;
}).nullable().optional();

const shortcutOverridesSchema = z
  .object(Object.fromEntries(SHORTCUTS.map(({ id }) => [id, shortcutKeySchema])))
  .strict()
  .transform((overrides, ctx): ShortcutOverrides => {
    const normalized: ShortcutOverrides = {};
    for (const [id, key] of Object.entries(overrides)) {
      if (key === undefined) {
        ctx.addIssue({ code: 'custom', path: [id], message: t('settings.validationShortcutType') });
        continue;
      }
      normalized[id] = key;
    }
    return normalized;
  })
  .superRefine((overrides, ctx) => {
    for (const { key, first, second } of detectShortcutConflicts(
      getEffectiveShortcuts(overrides, process.platform === 'darwin'),
    )) {
      ctx.addIssue({ code: 'custom', path: [first], message: t('settings.validationShortcutConflict', { key, second }) });
    }
  });

export function validateSafeBackgroundImageUrl(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file://')
  ) {
    throw validationError(
      t('settings.validationImageScheme'),
    );
  }
  if (!lower.startsWith('data:')) {
    throw validationError(
      t('settings.validationImageEncoding'),
    );
  }
  if (trimmed.length > MAX_DATA_IMAGE_URL_LENGTH) {
    throw validationError(t('settings.validationImageSize'));
  }
  if (!SAFE_DATA_IMAGE_REGEX.test(trimmed)) {
    throw validationError(t('settings.validationImageFormat'));
  }
  return trimmed;
}

const optionalThemeColor = z.string().regex(HEX_COLOR_REGEX, { error: () => t('settings.validationHex') }).nullable().optional();
const themeColorFields = {
  wallpaperAccentColor: optionalThemeColor,
  wallpaperSurfaceColor: optionalThemeColor,
  lightSurfaceColor: optionalThemeColor,
  darkSurfaceColor: optionalThemeColor,
  lightForegroundColor: optionalThemeColor,
  darkForegroundColor: optionalThemeColor,
};

const customThemePatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    packId: z.enum(['neutral', 'graphite', 'warm-clay']).optional(),
    accentColor: hexColorSchema.optional(),
    surfaceColor: hexColorSchema.nullable().optional(),
    foregroundColor: hexColorSchema.nullable().optional(),
    ...themeColorFields,
    backgroundImageUrl: z.string().max(MAX_DATA_IMAGE_URL_LENGTH).nullable().optional(),
    backgroundVideoToken: z
      .string()
      .trim()
      .regex(/^[a-f0-9]{32}$/, { error: () => t('settings.validationVideoToken') })
      .nullable()
      .optional(),
    wallpaperPositionX: z.number().finite().min(0).max(100).optional(),
    wallpaperPositionY: z.number().finite().min(0).max(100).optional(),
    wallpaperZoom: z.number().finite().min(1).max(10).optional(),
    autoThemeFromWallpaper: z.boolean().optional(),
    wallpaperVariant: z.enum(['neutral', 'balanced', 'vibrant']).optional(),
    overlayOpacity: z.number().finite().min(0).max(0.95).optional(),
    blurPx: z.number().finite().min(0).max(30).optional(),
    saturation: z.number().finite().min(40).max(140).optional(),
    surfaceOpacity: z.number().finite().min(0.45).max(1).optional(),
    surfaceStyle: z.enum(['solid', 'frosted']).optional(),
  })
  .strict();

const proxyOptions = {
  proxyBypassRules: z.string().trim().max(2048).optional(),
  directCnModels: z.boolean().optional(),
  syncToTerminal: z.boolean().optional(),
  allowTunFakeIp: z.boolean().optional(),
  providerOverrides: appProxyProviderOverridesSchema.optional(),
};
const proxySettingsSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.enum(['system', 'direct']), ...proxyOptions }).strict(),
  z.object({ mode: z.literal('custom'), url: appProxyUrlSchema, ...proxyOptions }).strict(),
]);
const developmentEnvironmentSchema = z.object({
  enabled: z.boolean(), conda: z.boolean(), nvm: z.boolean(), pyenv: z.boolean(), uv: z.boolean(),
}).strict();
const browserDomainListSchema = z.array(z.string().trim().min(1).max(255)).max(100);
const browserSettingsSchema = z.object({
  externalLinkBehavior: z.enum(['builtin', 'system']),
  htmlFileClickPreview: z.boolean(),
  searchEngine: z.enum(['bing', 'google', 'baidu', 'duckduckgo', 'custom']),
  customSearchUrl: z.string().trim().max(2048),
  downloadDir: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .refine((v) => !v.includes('\0'))
    .nullable(),
  sessionPersistence: z.enum(['persist', 'ephemeral']),
  allowlistDomains: browserDomainListSchema,
  blocklistDomains: browserDomainListSchema,
  allowLocalhostSelfSigned: z.boolean(),
}).strict();
const browserSettingsPatchSchema = browserSettingsSchema.partial().strict();
const desktopAutomationAllowedWindowSchema = z.object({
  id: z.string().trim().min(1).max(128),
  processName: z.string().trim().min(1).max(255),
  title: z.string().trim().max(500),
  className: z.string().trim().min(1).max(256).optional(),
  scope: z.enum(['session', 'persistent']),
  grantedAt: z.string().trim().min(1).max(64),
}).strict();
const desktopAutomationSettingsSchema = z.object({
  enabled: z.boolean(),
  allowedWindows: z.array(desktopAutomationAllowedWindowSchema).max(200),
  customBlockedApps: z.array(z.string().trim().min(1).max(255)).max(200),
  pipAutoOpen: z.boolean(),
  pipHighlightControls: z.boolean(),
  pipFps: z.union([z.literal(5), z.literal(10), z.literal(15)]),
  emergencyHotkey: z.string().trim().min(1).max(64),
  nonUiaFallback: z.enum(['pause', 'prompt']),
}).strict();
const desktopAutomationSettingsPatchSchema = desktopAutomationSettingsSchema.partial().strict();
const externalCliAgentProfileSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(128),
  executable: z.string().trim().min(1).max(1024),
  presetId: z.string().trim().max(64).nullable().optional(),
  rolePreset: z.enum(['reviewer', 'builder', 'researcher', 'custom']).optional(),
  notes: z.string().max(1000).optional(),
  extraArgs: z.array(z.string().max(512)).max(32),
  supportsResume: z.boolean(),
  envAllowlist: z.array(z.string().trim().min(1).max(128)).max(32),
  enabled: z.boolean(),
  detected: z.boolean().optional(),
}).strict();
const externalCliSettingsSchema = z.object({
  enabled: z.boolean(),
  defaultMode: z.enum(['read_only', 'worktree']),
  maxConcurrentTasks: z.number().int().min(1).max(6),
  outboundRedaction: z.boolean(),
  stripHostCredentials: z.boolean(),
  profiles: z.array(externalCliAgentProfileSchema).max(64),
}).strict();
const externalCliSettingsPatchSchema = externalCliSettingsSchema.partial().strict();
const automaticCompactSettings = {
  autoCompact: z.object({
    enabled: z.boolean(),
    thresholdRatio: z.number().finite().transform(value => Math.min(0.95, Math.max(0.5, value))),
    softTokenCap: z.number().int().min(4000).nullable(),
    prune: z.boolean().optional(),
    background: z.boolean().optional(),
  }).strict().optional(),
  compressionModelOverride: z.object({
    providerId: z.string().trim().min(1).max(64),
    modelId: z.string().trim().min(1).max(128),
  }).strict().nullable().optional(),
};
const automaticCompactPatchSettings = {
  ...automaticCompactSettings,
  autoCompact: z.object({
    enabled: z.boolean().optional(),
    thresholdRatio: z.number().finite().transform(value => Math.min(0.95, Math.max(0.5, value))).optional(),
    softTokenCap: z.number().int().min(4000).nullable().optional(),
    prune: z.boolean().optional(),
    background: z.boolean().optional(),
  }).strict().optional(),
};
const routeMemberSchema = z.object({
  providerId: z.string().trim().min(1).max(64),
  modelId: z.string().trim().min(1).max(128),
  reasoningEffort: z.string().trim().min(1).max(64).nullable().optional(),
}).strict();
const routeGroupsSchema = z.array(z.object({
  id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(80),
  members: z.array(routeMemberSchema).min(1).max(8).transform(members =>
    members.filter((member, index) => members.findIndex(other =>
      other.providerId === member.providerId && other.modelId === member.modelId) === index)),
  strategy: z.literal('priority-fallback'),
  cooldownSec: z.number().int().default(180).transform(value => Math.min(3600, Math.max(15, value))),
}).strict()).refine(groups => new Set(groups.map(group => group.id)).size === groups.length, { error: () => t('settings.validationRoutesDuplicate') });
const orchestrationTargetSchema = z.union([
  routeMemberSchema,
  z.object({ routeGroupId: z.string().trim().min(1).max(128) }).strict(),
]);
export const usageMonthlyBudgetSchema = z
  .object({
    amount: z.number().finite().min(0).max(1e12).nullable(),
    currency: z.enum(['USD', 'CNY']),
  })
  .strict();
export const usageRetentionDaysSchema = z
  .union([z.literal(30), z.literal(90), z.literal(365)])
  .nullable();
export const localQuotaRuleSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    providerId: z.string().trim().min(1).max(64),
    modelId: z.string().trim().min(1).max(128).nullable().optional(),
    label: z.string().trim().min(1).max(120),
    windowType: z.enum(['5h', 'daily', 'weekly', 'monthly']),
    limitType: z.enum(['requests', 'tokens', 'USD']),
    limitValue: z.number().finite().positive().max(1e12),
  })
  .strict();
export const localQuotaRulesSchema = z.array(localQuotaRuleSchema).max(64);
const desktopSystemSettings = {
  workbenchPinnedCards: z.array(z.enum(WORKBENCH_STARTER_TAB_KINDS))
    .max(WORKBENCH_STARTER_TAB_KINDS.length)
    .transform((items) => Array.from(new Set(items))).optional(),
  orchestrator: z.object({
    enabled: z.boolean(),
    planner: orchestrationTargetSchema.nullable(),
    executor: orchestrationTargetSchema.nullable(),
    maxConsecutiveExecutorFailures: z.number().int().min(1).max(10).default(2),
  }).strict().optional(),
  modelRouteGroups: routeGroupsSchema.optional(),
  ...automaticCompactPatchSettings,
  persistentShell: z.boolean().optional(),
  commandSandboxMode: z.enum(['workspace', 'direct']).optional(),
  developmentEnvironment: developmentEnvironmentSchema.optional(),
  proxy: proxySettingsSchema.optional(),
  openAtLogin: z.boolean().optional(),
  scheduleKeepAwake: z.boolean().optional(),
  onboardingCompleted: z.boolean().optional(),
  onboardingReopened: z.boolean().optional(),
  showHardwareStatusBar: z.boolean().optional(),
  sessionOpenMode: z.enum(['tabs', 'single']).optional(),
  locale: z.enum(['auto', 'zh-CN', 'en-US']).optional(),
  shortcutOverrides: shortcutOverridesSchema.optional(),
  privacyMaskEnabled: z.boolean().optional(),
  usageRetentionDays: usageRetentionDaysSchema.optional(),
  usageMonthlyBudget: usageMonthlyBudgetSchema.optional(),
  usdToCnyRate: z.number().positive().finite().optional(),
  localQuotaRules: localQuotaRulesSchema.optional(),
};

const approvalTimeoutSchema = z.literal([120_000, 300_000, 900_000, 1_800_000]).nullable();

const outputMotionSchema = z.object({
  preset: z.enum(['balanced', 'status-only', 'minimal', 'custom']).optional(),
  bubbleEnter: z.enum(['grow', 'none']).optional(),
  waitingIndicator: z.enum(['shimmer', 'dot', 'none']).optional(),
  streamTextFade: z.enum(['soft', 'none']).optional(),
  artifactReady: z.enum(['glow', 'none']).optional(),
}).strict().optional();

export const appSettingsPatchSchema = z
  .object({
    ...desktopSystemSettings,
    theme: z.enum(['light', 'dark', 'system']).optional(),
    fontSize: z.number().finite().min(12).max(20).optional(),
    fontFamily: z.string().trim().min(1).max(256).nullable().optional(),
    monoFontFamily: z.string().trim().min(1).max(256).nullable().optional(),
    reducedMotion: z.boolean().optional(),
    reasoningSliderEffect: z.enum(['huaxin', 'stars', 'petals', 'aurora', 'minimal']).optional(),
    workingStatusStyle: z.enum(['lively', 'minimal']).optional(),
    outputMotion: outputMotionSchema,
    stepDisplayLevel: z.enum(['concise', 'standard', 'detailed', 'expanded']).optional(),
    stepAutoCollapse: z.enum(['on-complete', 'manual']).optional(),
    collapsedReplyRetention: z.enum(['conclusions', 'final-only']).optional(),
    accentColor: hexColorSchema.nullable().optional(),
    defaultPermissionMode: z.enum(PERMISSION_MODES).optional(),
    rememberPermissionMode: z.boolean().optional(),
    lastPermissionMode: z.enum(PERMISSION_MODES).nullable().optional(),
    defaultProviderId: z.string().trim().min(1).max(64).nullable().optional(),
    defaultModelId: z.string().trim().min(1).max(128).nullable().optional(),
    defaultReasoningEffort: z.string().trim().min(1).max(64).nullable().optional(),
    defaultShell: z.enum(['powershell', 'git-bash']).optional(),
    approvalTimeoutMs: approvalTimeoutSchema.optional(),
    networkAutoApprove: z.boolean().optional(),
    networkAllowedProviders: z
      .array(z.string().trim().min(1).max(256))
      .max(100)
      .optional(),
    approvalModelOverride: z
      .object({
        providerId: z.string().trim().min(1).max(64),
        modelId: z.string().trim().min(1).max(128),
      })
      .nullable()
      .optional(),
    customTheme: customThemePatchSchema.optional(),
    // ---- M4-7：设置页「行为与工具」三项（工具白名单 / 额外目录 / 审批尺度） ----
    // 为什么必须出现在 patch schema 里：`.strict()` 会把未声明的键直接 strip 掉，
    // 于是界面「保存成功」但值根本没落库——这正是要消灭的假生效。
    toolCapabilities: toolCapabilitiesSchema.optional(),
    extraRoots: extraRootsSchema.optional(),
    permanentExternalRoots: permanentExternalRootsSchema.optional(),
    sensitivePaths: customPathListSchema(64, 'settings.validationProtectedLabel').optional(),
    deniedPaths: customPathListSchema(64, 'settings.validationDeniedLabel').optional(),
    strictExternalReadApproval: z.boolean().optional(),
    smartApprovalTuning: smartApprovalTuningSchema.optional(),
    subagentDefaultRelation: z.enum(SUBAGENT_DEFAULT_RELATIONS).optional(),
    showTodoCardInTimeline: z.boolean().optional(),
    desktopNotifications: z.boolean().optional(),
    desktopNotificationSound: z.boolean().optional(),
    defaultWorkspaceDir: z
      .string()
      .trim()
      .min(1, { error: () => t('settings.validationWorkspaceEmpty') })
      .max(4096, { error: () => t('settings.validationWorkspaceLong') })
      .refine((v) => !v.includes('\0'), { error: () => t('settings.validationWorkspaceNull') })
      .nullable()
      .optional(),
    closeToTray: z.boolean().optional(),
    autoDownloadUpdate: z.boolean().optional(),
    browser: browserSettingsPatchSchema.optional(),
    desktopAutomation: desktopAutomationSettingsPatchSchema.optional(),
    externalCli: externalCliSettingsPatchSchema.optional(),
    updateFeedUrl: z
      .string()
      .trim()
      .max(2048, { error: () => t('settings.validationFeedLong') })
      .refine((v) => {
        if (!v) return true;
        try {
          const parsed = new URL(v);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      }, { error: () => t('settings.validationFeedUrl') })
      .nullable()
      .optional(),
    maxToolSteps: z.number().int().nonnegative().optional(),
    goalMaxRounds: z.number().int().positive().optional(),
    autoOpenWorkbenchOnPreview: z.boolean().optional(),
  })
  .strict();

const storedAppSettingsSchema = z
  .object({
    ...desktopSystemSettings,
    ...automaticCompactSettings,
    theme: z.enum(['light', 'dark', 'system']),
    fontSize: z.number().finite().min(12).max(20),
    fontFamily: z.string().trim().min(1).max(256).nullable(),
    monoFontFamily: z.string().trim().min(1).max(256).nullable(),
    reducedMotion: z.boolean(),
    reasoningSliderEffect: z.enum(['huaxin', 'stars', 'petals', 'aurora', 'minimal']).optional(),
    workingStatusStyle: z.enum(['lively', 'minimal']).optional(),
    // 读取宽容：磁盘里的脏子字段交给 resolveOutputMotion 逐项收敛，不能拖垮整份设置。
    outputMotion: z.unknown().optional(),
    stepDisplayLevel: z.unknown().optional(),
    stepAutoCollapse: z.unknown().optional(),
    collapsedReplyRetention: z.unknown().optional(),
    accentColor: hexColorSchema.nullable().optional(),
    defaultPermissionMode: z.enum(PERMISSION_MODES).optional(),
    rememberPermissionMode: z.boolean().optional(),
    lastPermissionMode: z.enum(PERMISSION_MODES).nullable().optional(),
    defaultProviderId: z.string().trim().min(1).max(64).nullable(),
    defaultModelId: z.string().trim().min(1).max(128).nullable(),
    defaultReasoningEffort: z.string().trim().min(1).max(64).nullable(),
    defaultShell: z.enum(['powershell', 'git-bash']),
    approvalTimeoutMs: approvalTimeoutSchema.default(300_000),
    networkAutoApprove: z.boolean(),
    networkAllowedProviders: z.array(z.string().trim().min(1).max(256)).max(100),
    approvalModelOverride: z
      .object({
        providerId: z.string().trim().min(1).max(64),
        modelId: z.string().trim().min(1).max(128),
      })
      .nullable(),
    customTheme: z
      .object({
        enabled: z.boolean(),
        packId: z.enum(['neutral', 'graphite', 'warm-clay']),
        accentColor: hexColorSchema,
        surfaceColor: hexColorSchema.nullable(),
        foregroundColor: hexColorSchema.nullable(),
        ...themeColorFields,
        backgroundImageUrl: z.string().max(MAX_DATA_IMAGE_URL_LENGTH).nullable(),
        backgroundVideoToken: z
          .string()
          .trim()
          .regex(/^[a-f0-9]{32}$/, { error: () => t('settings.validationVideoToken') })
          .nullable(),
        wallpaperPositionX: z.number().finite().min(0).max(100),
        wallpaperPositionY: z.number().finite().min(0).max(100),
        wallpaperZoom: z.number().finite().min(1).max(10),
        autoThemeFromWallpaper: z.boolean(),
        wallpaperVariant: z.enum(['neutral', 'balanced', 'vibrant']),
        overlayOpacity: z.number().finite().min(0).max(0.95),
        blurPx: z.number().finite().min(0).max(30),
        saturation: z.number().finite().min(40).max(140),
        surfaceOpacity: z.number().finite().min(0.45).max(1),
        surfaceStyle: z.enum(['solid', 'frosted']),
      })
      .strict(),
    updatedAt: z.string().nullable(),
    toolCapabilities: toolCapabilitiesSchema.optional(),
    extraRoots: extraRootsSchema.optional(),
    permanentExternalRoots: permanentExternalRootsSchema.optional(),
    sensitivePaths: customPathListSchema(64, 'settings.validationProtectedLabel').optional(),
    deniedPaths: customPathListSchema(64, 'settings.validationDeniedLabel').optional(),
    strictExternalReadApproval: z.boolean().optional(),
    smartApprovalTuning: smartApprovalTuningSchema.optional(),
    subagentDefaultRelation: z.enum(SUBAGENT_DEFAULT_RELATIONS).optional(),
    showTodoCardInTimeline: z.boolean().optional(),
    desktopNotifications: z.boolean().optional(),
    desktopNotificationSound: z.boolean().optional(),
    defaultWorkspaceDir: z
      .string()
      .trim()
      .min(1, { error: () => t('settings.validationWorkspaceEmpty') })
      .max(4096, { error: () => t('settings.validationWorkspaceLong') })
      .refine((v) => !v.includes('\0'), { error: () => t('settings.validationWorkspaceNull') })
      .nullable()
      .optional(),
    closeToTray: z.boolean().optional(),
    autoDownloadUpdate: z.boolean().optional(),
    browser: browserSettingsSchema.optional(),
    desktopAutomation: desktopAutomationSettingsSchema.optional(),
    externalCli: externalCliSettingsSchema.optional(),
    updateFeedUrl: z
      .string()
      .trim()
      .max(2048, { error: () => t('settings.validationFeedLong') })
      .refine((v) => {
        if (!v) return true;
        try {
          const parsed = new URL(v);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      }, { error: () => t('settings.validationFeedUrl') })
      .nullable()
      .optional(),
    maxToolSteps: z.number().int().nonnegative().optional(),
    goalMaxRounds: z.number().int().positive().optional(),
    autoOpenWorkbenchOnPreview: z.boolean().optional(),
  })
  .strict();

/**
 * `extraRoots` 自动按 `'ro'` 归并进 `permanentExternalRoots`（`#87` 节点 2）。
 *
 * **绝不静默升 `'rw'`**：用户当年在「可访问目录」里加的条目语义就是只读范围，
 * 升级会让历史配置一夜之间变成可写外部目录。已存在的同路径条目保留用户显式设置的
 * `access`（点过「读写」就不该被归并回退成只读）。
 */
function mergeExtraRootsAsReadonly(
  extraRoots: readonly string[],
  permanent: readonly { path: string; access: 'ro' | 'rw' }[],
): { path: string; access: 'ro' | 'rw' }[] {
  const key = (value: string): string =>
    process.platform === 'win32' ? value.toLowerCase() : value;
  const out = permanent.map((entry) => ({ path: entry.path, access: entry.access }));
  const seen = new Set(out.map((entry) => key(entry.path)));
  for (const root of extraRoots) {
    const k = key(root);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ path: root, access: 'ro' as const });
  }
  if (out.length > 32) throw validationError(t('settings.validationPermanentLimit'));
  return out;
}

function normalizeLegacyHexColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  const trimmed = value.trim();
  if (HEX_COLOR_REGEX.test(trimmed)) {
    return trimmed;
  }
  if (SHORT_HEX_COLOR_REGEX.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return fallback;
}

function migrateLegacySettingsJson(rawJson: unknown): unknown {
  if (typeof rawJson !== 'object' || rawJson === null || Array.isArray(rawJson)) {
    return rawJson;
  }
  const obj = rawJson as Record<string, unknown>;
  const migrated: Record<string, unknown> = { ...obj };
  const wasLegacyCustomTheme = migrated.theme === 'custom';
  if (wasLegacyCustomTheme) {
    migrated.theme = 'light';
  }
  if (migrated.networkAutoApprove === undefined) {
    migrated.networkAutoApprove = true;
  }
  if (migrated.networkAllowedProviders === undefined) {
    migrated.networkAllowedProviders = [];
  }
  if (migrated.approvalModelOverride === undefined) {
    migrated.approvalModelOverride = null;
  }
  const defaults = DEFAULT_HOST_APP_SETTINGS.customTheme;
  if (migrated.customTheme === undefined) {
    migrated.customTheme = {
      ...defaults,
      enabled: wasLegacyCustomTheme,
    };
  } else if (
    typeof migrated.customTheme === 'object' &&
    migrated.customTheme !== null &&
    !Array.isArray(migrated.customTheme)
  ) {
    const rawCt = migrated.customTheme as Record<string, unknown>;
    const ct: Record<string, unknown> = { ...rawCt };
    for (const [key, defaultValue] of Object.entries(defaults)) {
      if (ct[key] === undefined) {
        ct[key] = defaultValue;
      }
    }
    if (typeof rawCt.enabled !== 'boolean') {
      ct.enabled = wasLegacyCustomTheme;
    }
    if (rawCt.surfaceStyle === 'solid' && rawCt.surfaceOpacity === undefined) {
      ct.surfaceOpacity = 1;
    }
    ct.accentColor = normalizeLegacyHexColor(rawCt.accentColor, defaults.accentColor);
    if (ct.packId === 'graphite' || ct.packId === 'warm-clay') {
      ct.packId = 'neutral';
    }
    migrated.customTheme = ct;
    // 强调色从旧 customTheme 迁移到顶层独立字段：仅当旧自定义外观开启时继承，避免默认值污染基底主题。
    if (migrated.accentColor === undefined && ct.enabled === true) {
      migrated.accentColor = ct.accentColor;
    }
  }
  return migrated;
}

export class AppSettingsStore {
  private readonly configPath: string;

  constructor(configPath: string) {
    if (!configPath || !configPath.trim()) {
      throw validationError(t('settings.validationConfigPath'));
    }
    this.configPath = path.resolve(configPath);
  }

  load(): AppSettings {
    return this.readSettings(false);
  }

  // 更新时保留“未选择时机”，避免保存无关偏好后把按档推导的默认值固化。
  private readSettings(forUpdate: boolean): AppSettings {
    const readPath = !fs.existsSync(this.configPath) && path.basename(this.configPath) === 'settings.json'
      ? path.join(path.dirname(this.configPath), 'config.json') : this.configPath;
    if (!fs.existsSync(readPath)) {
      const defaults: AppSettings = structuredClone(DEFAULT_HOST_APP_SETTINGS);
      if (forUpdate) delete defaults.stepAutoCollapse;
      return defaults;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(readPath, 'utf8');
    } catch (err) {
      throw validationError(
        t('settings.validationConfigRead', { path: this.configPath }),
        err instanceof Error ? err.message : String(err),
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw validationError(
        t('settings.validationConfigJson', { path: this.configPath }),
        err instanceof Error ? err.message : String(err),
      );
    }

    const migratedJson = migrateLegacySettingsJson(parsedJson);
    const parsed = storedAppSettingsSchema.safeParse(migratedJson);
    if (!parsed.success) {
      throw validationError(
        t('settings.validationConfigSchema'),
        parsed.error.issues.map((i) => i.message).join('; '),
      );
    }

    const roots = mergeExtraRootsAsReadonly(parsed.data.extraRoots ?? [], parsed.data.permanentExternalRoots ?? []);
    const stepDisplayLevel = resolveStepDisplayLevel(parsed.data.stepDisplayLevel);
    const timing = parsed.data.stepAutoCollapse;
    return {
      ...parsed.data,
      modelRouteGroups: parsed.data.modelRouteGroups ?? [],
      orchestrator: parsed.data.orchestrator ?? DEFAULT_HOST_APP_SETTINGS.orchestrator,
      autoCompact: {
        enabled: parsed.data.autoCompact?.enabled ?? DEFAULT_HOST_APP_SETTINGS.autoCompact.enabled,
        thresholdRatio: parsed.data.autoCompact?.thresholdRatio ?? DEFAULT_HOST_APP_SETTINGS.autoCompact.thresholdRatio,
        softTokenCap: parsed.data.autoCompact?.softTokenCap ?? DEFAULT_HOST_APP_SETTINGS.autoCompact.softTokenCap,
        prune: parsed.data.autoCompact?.prune ?? DEFAULT_HOST_APP_SETTINGS.autoCompact.prune,
        background: parsed.data.autoCompact?.background ?? DEFAULT_HOST_APP_SETTINGS.autoCompact.background,
      },
      compressionModelOverride: parsed.data.compressionModelOverride ?? null,
      persistentShell: parsed.data.persistentShell ?? DEFAULT_HOST_APP_SETTINGS.persistentShell,
      commandSandboxMode: parsed.data.commandSandboxMode ?? DEFAULT_HOST_APP_SETTINGS.commandSandboxMode,
      developmentEnvironment: parsed.data.developmentEnvironment ?? DEFAULT_HOST_APP_SETTINGS.developmentEnvironment,
      proxy: parsed.data.proxy ?? DEFAULT_HOST_APP_SETTINGS.proxy,
      openAtLogin: parsed.data.openAtLogin ?? DEFAULT_HOST_APP_SETTINGS.openAtLogin,
      scheduleKeepAwake: parsed.data.scheduleKeepAwake ?? DEFAULT_HOST_APP_SETTINGS.scheduleKeepAwake,
      onboardingCompleted: parsed.data.onboardingCompleted ?? false,
      showHardwareStatusBar: parsed.data.showHardwareStatusBar ?? DEFAULT_HOST_APP_SETTINGS.showHardwareStatusBar,
      workbenchPinnedCards: parsed.data.workbenchPinnedCards ?? [...DEFAULT_WORKBENCH_PINNED_CARDS],
      sessionOpenMode: parsed.data.sessionOpenMode ?? DEFAULT_HOST_APP_SETTINGS.sessionOpenMode,
      stepDisplayLevel,
      stepAutoCollapse: forUpdate && timing !== 'manual' && timing !== 'on-complete'
        ? undefined : resolveStepAutoCollapse(stepDisplayLevel, timing),
      collapsedReplyRetention: resolveCollapsedReplyRetention(parsed.data.collapsedReplyRetention),
      locale: parsed.data.locale ?? DEFAULT_HOST_APP_SETTINGS.locale,
      shortcutOverrides: parsed.data.shortcutOverrides ?? {},
      defaultPermissionMode:
        parsed.data.defaultPermissionMode ?? DEFAULT_HOST_APP_SETTINGS.defaultPermissionMode,
      rememberPermissionMode:
        parsed.data.rememberPermissionMode ?? DEFAULT_HOST_APP_SETTINGS.rememberPermissionMode,
      lastPermissionMode:
        parsed.data.lastPermissionMode ?? DEFAULT_HOST_APP_SETTINGS.lastPermissionMode,
      reasoningSliderEffect: parsed.data.reasoningSliderEffect ?? 'stars',
      outputMotion: resolveOutputMotion(parsed.data.outputMotion),
      workingStatusStyle: parsed.data.workingStatusStyle ?? 'lively',
      accentColor: parsed.data.accentColor ?? null,
      // M4-7：旧配置文件没有这三项 → 补成默认值（而不是 undefined）。
      // 为什么必须在这里补：`update()` 的 `?? current.xxx` 依赖 current 一定有值；
      // 留 undefined 会让「用户从没动过设置页」变成「每项设置都是 undefined」，
      // 下游读设置的地方就得多写一层兜底，迟早漏一处。
      toolCapabilities: parsed.data.toolCapabilities ?? {},
      extraRoots: roots.map((root) => root.path),
      permanentExternalRoots: roots,
      sensitivePaths: parsed.data.sensitivePaths ?? [],
      deniedPaths: parsed.data.deniedPaths ?? [],
      strictExternalReadApproval: parsed.data.strictExternalReadApproval ?? false,
      smartApprovalTuning:
        parsed.data.smartApprovalTuning ?? DEFAULT_HOST_APP_SETTINGS.smartApprovalTuning,
      subagentDefaultRelation:
        parsed.data.subagentDefaultRelation ?? DEFAULT_HOST_APP_SETTINGS.subagentDefaultRelation,
      showTodoCardInTimeline:
        parsed.data.showTodoCardInTimeline ?? DEFAULT_HOST_APP_SETTINGS.showTodoCardInTimeline,
      privacyMaskEnabled:
        parsed.data.privacyMaskEnabled ?? DEFAULT_HOST_APP_SETTINGS.privacyMaskEnabled,
      usageRetentionDays:
        parsed.data.usageRetentionDays ?? DEFAULT_HOST_APP_SETTINGS.usageRetentionDays,
      usageMonthlyBudget:
        parsed.data.usageMonthlyBudget ?? DEFAULT_HOST_APP_SETTINGS.usageMonthlyBudget,
      usdToCnyRate: parsed.data.usdToCnyRate ?? DEFAULT_HOST_APP_SETTINGS.usdToCnyRate,
      localQuotaRules:
        parsed.data.localQuotaRules ?? DEFAULT_HOST_APP_SETTINGS.localQuotaRules,
      desktopNotifications:
        parsed.data.desktopNotifications ?? DEFAULT_HOST_APP_SETTINGS.desktopNotifications,
      desktopNotificationSound:
        parsed.data.desktopNotificationSound ?? DEFAULT_HOST_APP_SETTINGS.desktopNotificationSound,
      defaultWorkspaceDir:
        parsed.data.defaultWorkspaceDir ?? DEFAULT_HOST_APP_SETTINGS.defaultWorkspaceDir ?? null,
      closeToTray:
        parsed.data.closeToTray ?? DEFAULT_HOST_APP_SETTINGS.closeToTray ?? true,
      autoDownloadUpdate:
        parsed.data.autoDownloadUpdate ?? DEFAULT_HOST_APP_SETTINGS.autoDownloadUpdate ?? false,
      browser: parsed.data.browser ?? DEFAULT_BROWSER_SETTINGS,
      ...(parsed.data.maxToolSteps === undefined ? {} : { maxToolSteps: parsed.data.maxToolSteps }),
      ...(parsed.data.goalMaxRounds === undefined ? {} : { goalMaxRounds: parsed.data.goalMaxRounds }),
      ...(parsed.data.autoOpenWorkbenchOnPreview === undefined
        ? {}
        : { autoOpenWorkbenchOnPreview: parsed.data.autoOpenWorkbenchOnPreview }),
      desktopAutomation: parsed.data.desktopAutomation ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
      externalCli: parsed.data.externalCli ?? DEFAULT_EXTERNAL_CLI_SETTINGS,
      updateFeedUrl:
        parsed.data.updateFeedUrl && parsed.data.updateFeedUrl.trim()
          ? parsed.data.updateFeedUrl.trim()
          : null,
      customTheme: {
        ...parsed.data.customTheme,
        backgroundImageUrl: validateSafeBackgroundImageUrl(
          parsed.data.customTheme.backgroundImageUrl,
        ),
      },
    };
  }

  update(
    patch: AppSettingsPatch,
    validateNext?: (next: AppSettings) => void,
  ): AppSettings {
    const validatedPatch = appSettingsPatchSchema.safeParse(patch);
    if (!validatedPatch.success) {
      throw validationError(
        t('settings.validationPatch'),
        validatedPatch.error.issues.map((i) => i.message).join('; '),
      );
    }

    const current = this.readSettings(true);
    const p = validatedPatch.data;
    const motion = p.outputMotion;
    const stepDisplayLevel = p.stepDisplayLevel ?? resolveStepDisplayLevel(current.stepDisplayLevel);
    const timing = p.stepAutoCollapse ?? current.stepAutoCollapse;

    const nextBackgroundUrl =
      p.customTheme?.backgroundImageUrl !== undefined
        ? validateSafeBackgroundImageUrl(p.customTheme.backgroundImageUrl)
        : current.customTheme.backgroundImageUrl;

    const roots = p.permanentExternalRoots !== undefined
      ? mergeExtraRootsAsReadonly(p.extraRoots ?? [], p.permanentExternalRoots)
      : p.extraRoots !== undefined
        ? mergeExtraRootsAsReadonly(p.extraRoots, current.permanentExternalRoots.filter((root) => p.extraRoots!.includes(root.path)))
        : current.permanentExternalRoots;
    const onboardingReopened = p.onboardingReopened ?? current.onboardingReopened;
    const next: AppSettings = {
      modelRouteGroups: p.modelRouteGroups ?? current.modelRouteGroups,
      orchestrator: p.orchestrator ?? current.orchestrator,
      autoCompact: {
        enabled: p.autoCompact?.enabled ?? current.autoCompact.enabled,
        thresholdRatio: p.autoCompact?.thresholdRatio ?? current.autoCompact.thresholdRatio,
        softTokenCap: p.autoCompact?.softTokenCap === undefined ? current.autoCompact.softTokenCap : p.autoCompact.softTokenCap,
        prune: p.autoCompact?.prune ?? current.autoCompact.prune,
        background: p.autoCompact?.background ?? current.autoCompact.background,
      },
      compressionModelOverride: p.compressionModelOverride === undefined ? current.compressionModelOverride : p.compressionModelOverride,
      persistentShell: p.persistentShell ?? current.persistentShell,
      commandSandboxMode: p.commandSandboxMode ?? current.commandSandboxMode,
      developmentEnvironment: p.developmentEnvironment ?? current.developmentEnvironment,
      proxy: p.proxy ? mergeAppProxySettings(current.proxy, p.proxy) : current.proxy,
      openAtLogin: p.openAtLogin ?? current.openAtLogin,
      scheduleKeepAwake: p.scheduleKeepAwake ?? current.scheduleKeepAwake,
      onboardingCompleted: p.onboardingCompleted ?? current.onboardingCompleted,
      ...(onboardingReopened !== undefined ? { onboardingReopened } : {}),
      showHardwareStatusBar: p.showHardwareStatusBar ?? current.showHardwareStatusBar,
      workbenchPinnedCards: p.workbenchPinnedCards ?? current.workbenchPinnedCards,
      sessionOpenMode: p.sessionOpenMode ?? current.sessionOpenMode,
      stepDisplayLevel,
      stepAutoCollapse: resolveStepAutoCollapse(stepDisplayLevel, timing),
      collapsedReplyRetention: p.collapsedReplyRetention ?? current.collapsedReplyRetention,
      locale: p.locale ?? current.locale,
      shortcutOverrides: p.shortcutOverrides ?? current.shortcutOverrides,
      theme: p.theme ?? current.theme,
      fontSize: p.fontSize ?? current.fontSize,
      fontFamily: p.fontFamily !== undefined ? p.fontFamily : current.fontFamily,
      monoFontFamily:
        p.monoFontFamily !== undefined ? p.monoFontFamily : current.monoFontFamily,
      reducedMotion: p.reducedMotion ?? current.reducedMotion,
      reasoningSliderEffect:
        p.reasoningSliderEffect ?? current.reasoningSliderEffect,
      outputMotion: resolveOutputMotion(motion?.preset && motion.preset !== 'custom'
        ? motion : { ...current.outputMotion, ...motion }),
      workingStatusStyle: p.workingStatusStyle ?? current.workingStatusStyle ?? 'lively',
      accentColor: p.accentColor !== undefined ? p.accentColor : current.accentColor,
      defaultPermissionMode:
        p.defaultPermissionMode ?? current.defaultPermissionMode,
      rememberPermissionMode:
        p.rememberPermissionMode ?? current.rememberPermissionMode,
      lastPermissionMode:
        p.lastPermissionMode !== undefined
          ? p.lastPermissionMode
          : current.lastPermissionMode,
      defaultProviderId:
        p.defaultProviderId !== undefined
          ? p.defaultProviderId
          : current.defaultProviderId,
      defaultModelId:
        p.defaultModelId !== undefined ? p.defaultModelId : current.defaultModelId,
      defaultReasoningEffort:
        p.defaultReasoningEffort !== undefined
          ? p.defaultReasoningEffort
          : current.defaultReasoningEffort,
      defaultShell: p.defaultShell ?? current.defaultShell,
      approvalTimeoutMs: p.approvalTimeoutMs === undefined ? current.approvalTimeoutMs : p.approvalTimeoutMs,
      networkAutoApprove: p.networkAutoApprove ?? current.networkAutoApprove,
      networkAllowedProviders:
        p.networkAllowedProviders ?? current.networkAllowedProviders,
      approvalModelOverride:
        p.approvalModelOverride !== undefined
          ? p.approvalModelOverride
          : current.approvalModelOverride,
      // M4-7：三项都有明确默认值，patch 未给时沿用当前值（含旧配置补出来的默认）。
      toolCapabilities: p.toolCapabilities ?? current.toolCapabilities,
      extraRoots: roots.map((root) => root.path),
      permanentExternalRoots: roots,
      sensitivePaths: p.sensitivePaths ?? current.sensitivePaths,
      deniedPaths: p.deniedPaths ?? current.deniedPaths,
      strictExternalReadApproval:
        p.strictExternalReadApproval ?? current.strictExternalReadApproval,
      smartApprovalTuning: p.smartApprovalTuning ?? current.smartApprovalTuning,
      subagentDefaultRelation: p.subagentDefaultRelation ?? current.subagentDefaultRelation,
      showTodoCardInTimeline: p.showTodoCardInTimeline ?? current.showTodoCardInTimeline,
      privacyMaskEnabled: p.privacyMaskEnabled ?? current.privacyMaskEnabled,
      usageRetentionDays:
        p.usageRetentionDays !== undefined ? p.usageRetentionDays : current.usageRetentionDays,
      usageMonthlyBudget: p.usageMonthlyBudget ?? current.usageMonthlyBudget,
      usdToCnyRate: p.usdToCnyRate ?? current.usdToCnyRate,
      localQuotaRules: p.localQuotaRules ?? current.localQuotaRules,
      desktopNotifications: p.desktopNotifications ?? current.desktopNotifications,
      desktopNotificationSound: p.desktopNotificationSound ?? current.desktopNotificationSound,
      defaultWorkspaceDir:
        p.defaultWorkspaceDir !== undefined
          ? p.defaultWorkspaceDir
          : (current.defaultWorkspaceDir ?? null),
      closeToTray: p.closeToTray ?? current.closeToTray ?? true,
      autoDownloadUpdate: p.autoDownloadUpdate ?? current.autoDownloadUpdate ?? false,
      browser: p.browser
        ? { ...(current.browser ?? DEFAULT_BROWSER_SETTINGS), ...p.browser }
        : (current.browser ?? DEFAULT_BROWSER_SETTINGS),
      ...((p.maxToolSteps ?? current.maxToolSteps) === undefined ? {} : { maxToolSteps: p.maxToolSteps ?? current.maxToolSteps }),
      ...((p.goalMaxRounds ?? current.goalMaxRounds) === undefined ? {} : { goalMaxRounds: p.goalMaxRounds ?? current.goalMaxRounds }),
      ...((p.autoOpenWorkbenchOnPreview ?? current.autoOpenWorkbenchOnPreview) === undefined
        ? {}
        : { autoOpenWorkbenchOnPreview: p.autoOpenWorkbenchOnPreview ?? current.autoOpenWorkbenchOnPreview }),
      desktopAutomation: p.desktopAutomation
        ? { ...(current.desktopAutomation ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS), ...p.desktopAutomation }
        : (current.desktopAutomation ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS),
      externalCli: p.externalCli
        ? { ...(current.externalCli ?? DEFAULT_EXTERNAL_CLI_SETTINGS), ...p.externalCli }
        : (current.externalCli ?? DEFAULT_EXTERNAL_CLI_SETTINGS),
      updateFeedUrl:
        p.updateFeedUrl !== undefined
          ? (p.updateFeedUrl && p.updateFeedUrl.trim() ? p.updateFeedUrl.trim() : null)
          : (current.updateFeedUrl ?? null),
      customTheme: {
        enabled: p.customTheme?.enabled ?? current.customTheme.enabled,
        packId:
          p.customTheme?.packId === 'graphite' || p.customTheme?.packId === 'warm-clay'
            ? 'neutral'
            : (p.customTheme?.packId ?? current.customTheme.packId),
        accentColor: p.customTheme?.accentColor ?? current.customTheme.accentColor,
        wallpaperAccentColor: p.customTheme?.wallpaperAccentColor === undefined
          ? current.customTheme.wallpaperAccentColor ?? null : p.customTheme.wallpaperAccentColor,
        wallpaperSurfaceColor: p.customTheme?.wallpaperSurfaceColor === undefined
          ? current.customTheme.wallpaperSurfaceColor ?? null : p.customTheme.wallpaperSurfaceColor,
        lightSurfaceColor: p.customTheme?.lightSurfaceColor === undefined
          ? current.customTheme.lightSurfaceColor ?? null : p.customTheme.lightSurfaceColor,
        darkSurfaceColor: p.customTheme?.darkSurfaceColor === undefined
          ? current.customTheme.darkSurfaceColor ?? null : p.customTheme.darkSurfaceColor,
        lightForegroundColor: p.customTheme?.lightForegroundColor === undefined
          ? current.customTheme.lightForegroundColor ?? null : p.customTheme.lightForegroundColor,
        darkForegroundColor: p.customTheme?.darkForegroundColor === undefined
          ? current.customTheme.darkForegroundColor ?? null : p.customTheme.darkForegroundColor,
        surfaceColor:
          p.customTheme?.surfaceColor !== undefined
            ? p.customTheme.surfaceColor
            : current.customTheme.surfaceColor,
        foregroundColor:
          p.customTheme?.foregroundColor !== undefined
            ? p.customTheme.foregroundColor
            : current.customTheme.foregroundColor,
        backgroundImageUrl: nextBackgroundUrl,
        backgroundVideoToken:
          p.customTheme?.backgroundVideoToken !== undefined
            ? p.customTheme.backgroundVideoToken
            : current.customTheme.backgroundVideoToken,
        wallpaperPositionX:
          p.customTheme?.wallpaperPositionX ?? current.customTheme.wallpaperPositionX,
        wallpaperPositionY:
          p.customTheme?.wallpaperPositionY ?? current.customTheme.wallpaperPositionY,
        wallpaperZoom:
          p.customTheme?.wallpaperZoom ?? current.customTheme.wallpaperZoom,
        autoThemeFromWallpaper:
          p.customTheme?.autoThemeFromWallpaper ??
          current.customTheme.autoThemeFromWallpaper,
        wallpaperVariant:
          p.customTheme?.wallpaperVariant ?? current.customTheme.wallpaperVariant,
        overlayOpacity:
          p.customTheme?.overlayOpacity ?? current.customTheme.overlayOpacity,
        blurPx: p.customTheme?.blurPx ?? current.customTheme.blurPx,
        saturation: p.customTheme?.saturation ?? current.customTheme.saturation,
        surfaceOpacity:
          p.customTheme?.surfaceOpacity ?? current.customTheme.surfaceOpacity,
        surfaceStyle: p.customTheme?.surfaceStyle ?? current.customTheme.surfaceStyle,
      },
      updatedAt: new Date().toISOString(),
    };

    validateNext?.(next);
    const dir = path.dirname(this.configPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.config.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    try {
      fs.writeFileSync(tmpPath, JSON.stringify({ ...next, stepAutoCollapse: timing, extraRoots: undefined }, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.configPath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }

    return next;
  }
}
