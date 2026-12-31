import { PERMISSION_MODES, type PermissionMode } from '../../shared/contracts.js';
import {
  resolveOutputMotion, resolveStepAutoCollapse, resolveStepDisplayLevel,
  type AppSettings, type EcosystemDoctorCheck, type EcosystemDoctorReport, type OutputMotionPreset,
} from '../../shared/desktop.js';
import { SETTINGS_SECTIONS } from '../../shared/settings-sections.js';
import { SHORTCUTS, type ShortcutDefinition } from '../../shared/shortcuts.js';
import { TOOL_CAPABILITIES, type ToolCapability } from '../../shared/tool-capabilities.js';
import {
  normalizeWorkbenchPinnedCards, WORKBENCH_TAB_KINDS, type WorkbenchStarterTabKind, type WorkbenchTabKind,
} from '../../shared/workbench-window.js';
import { BUILTIN_COMMANDS, type BuiltinCommandDefinition } from '../commands/builtin-commands.js';
import type { AceReliabilityMode } from '../memory/ace-effectiveness.js';
import { BUILTIN_SKILLS, type BuiltinSkillDefinition } from '../skills/builtin-skills.js';

type ManifestSettings = Pick<AppSettings,
  'locale' | 'theme' | 'persistentShell' | 'showHardwareStatusBar' | 'networkAutoApprove'
> & {
  orchestratorEnabled: boolean;
  sessionOpenMode?: AppSettings['sessionOpenMode'];
  stepDisplayLevel?: AppSettings['stepDisplayLevel'];
  stepAutoCollapse?: AppSettings['stepAutoCollapse'];
  outputMotionPreset?: OutputMotionPreset;
  workbenchPinnedCardCount?: number;
  workbenchPinnedCards?: readonly WorkbenchStarterTabKind[];
  desktopAutomationEnabled?: boolean;
  aceReliabilityMode?: AceReliabilityMode;
  autoCompact: Pick<AppSettings['autoCompact'], 'enabled' | 'prune' | 'background'>;
};

type DoctorStatus = EcosystemDoctorCheck['status'];

const PERMISSION_BOUNDARIES: Record<PermissionMode, string> = {
  ask: '普通读取按路径策略放行。编辑、删除、命令和跨边界操作按规则确认。',
  autoEdit: '工作区内符合规则的编辑自动通过。命令和跨边界操作仍按规则确认。',
  smart: '低风险编辑和白名单内的只读命令可自动通过。其余操作按风险确认。',
  full: '工作区内普通文件与命令自动通过。需要跨工作区或访问受保护路径时按规则确认。',
  readOnly: '只允许读取与分析。编辑、删除和运行命令被禁止。读取仍受路径策略约束。',
};

// 随安装包分发、由用户按需安装的官方插件。打包配置与插件清单由测试对照。
const OFFICIAL_PLUGINS = [
  { id: 'disk-cleanup', name: '透明磁盘体检与清理' },
  { id: 'hardware-diagnostics', name: '硬件体检' },
  { id: 'sticker-pack', name: '表情包' },
  { id: 'voice-input', name: '语音输入' },
] as const;

export interface ProductCapabilitiesManifest {
  commands: Array<Pick<BuiltinCommandDefinition, 'command' | 'actionId' | 'argumentHint'>>;
  shortcuts: Array<{
    id: ShortcutDefinition['id'];
    defaultBinding: ShortcutDefinition['defaultKey'];
    category: ShortcutDefinition['group'];
  }>;
  toolCapabilities: Array<Pick<ToolCapability, 'id' | 'tools'>>;
  workbenchTabs: readonly WorkbenchTabKind[];
  settingsSections: typeof SETTINGS_SECTIONS;
  skills: Array<Pick<BuiltinSkillDefinition, 'slug' | 'category'>>;
  desktopFeatures: Record<
    | 'scratchpadWall'
    | 'topbarQuickNote'
    | 'scheduledTasks'
    | 'pluginMarket'
    | 'builtinBrowser'
    | 'desktopAutomation'
    | 'externalCli'
    | 'credentialVault'
    | 'interaction'
    | 'ace',
    string
  >;
  officialPlugins: typeof OFFICIAL_PLUGINS;
  permissionModes: Array<{ id: PermissionMode; boundary: string }>;
  windowsNativeSandbox: {
    platform: 'win32';
    boundary: string;
    activeSetting?: AppSettings['commandSandboxMode'];
  };
  commandLine: { entrypoint: 'm90'; interfaces: ['CLI', 'TUI'] };
  inspection: { readOnly: true; requiresApproval: false; includesPlaintextCredentials: false };
  settings?: Partial<ManifestSettings>;
  accountPools?: { configuredProviderCount: number; totalAccountCount: number };
  vault?: { available: boolean };
  doctor?: {
    status: DoctorStatus;
    domains: Array<{ id: EcosystemDoctorCheck['category']; status: DoctorStatus; issueCount: number }>;
  };
}

export function buildProductCapabilitiesManifest(overlay?: {
  settings?: ManifestSettings & Pick<AppSettings, 'outputMotion' | 'desktopAutomation'>;
  aceReliabilityMode?: AceReliabilityMode;
  accountPools?: ProductCapabilitiesManifest['accountPools'];
  vault?: ProductCapabilitiesManifest['vault'];
  doctor?: EcosystemDoctorReport;
  commandSandboxMode?: AppSettings['commandSandboxMode'];
}): ProductCapabilitiesManifest {
  const manifest: ProductCapabilitiesManifest = {
    commands: BUILTIN_COMMANDS.map(({ command, actionId, argumentHint }) => ({ command, actionId, argumentHint })),
    shortcuts: SHORTCUTS.map(({ id, defaultKey, group }) => ({ id, defaultBinding: defaultKey, category: group })),
    toolCapabilities: TOOL_CAPABILITIES.map(({ id, tools }) => ({ id, tools })),
    workbenchTabs: WORKBENCH_TAB_KINDS,
    settingsSections: SETTINGS_SECTIONS,
    skills: BUILTIN_SKILLS.map(({ slug, category }) => ({ slug, category })),
    desktopFeatures: {
      interaction:
        '第五代交互：settings.sessionOpenMode 控制多标签或单会话，stepDisplayLevel 与 stepAutoCollapse 控制工作步骤详略与收起，outputMotionPreset 为输出动效预设，workbenchPinnedCards 为工作台固定卡片。',
      ace:
        'ACE 记忆可靠性模式见 settings.aceReliabilityMode：enhanced（增强模式）启用因果归因、效果账本与升格门禁，legacy（旧模式）恢复 ACE 可靠性专项前策略；召回次数不等于实际有效，线上长期收益尚未证明。',
      scratchpadWall: '在便签墙查看、新建、置顶和归档便签（支持模型通过 scratchpad_manage 协作维护，仅软归档禁硬删）。',
      topbarQuickNote: '从桌面顶栏快速记下内容并保存到便签墙。',
      scheduledTasks: '在桌面端创建、管理并查看定时任务执行结果。',
      pluginMarket: '浏览和按需安装随包分发的官方插件，管理本地插件源与信任。',
      builtinBrowser:
        '设置 → 智能体 → 内置浏览器：总开关、外部链接打开方式、默认搜索引擎、下载目录、站点登录态、清理浏览数据、域名允许/禁止规则、仅本机回环自签名证书，以及预览自动展开右工作台（workbench_show / browser_navigate）。',
      desktopAutomation:
        '设置 → 智能体 → 电脑操作：MIT cua-driver 单引擎，默认关闭，启用后严格后台执行。background_unavailable 时暂停接管或经单次审批前台执行。支持窗口白名单、高敏应用黑名单、密码框像素涂黑、小窗直播与运行期急停。',
      externalCli:
        '设置 → 智能体 → 外部 CLI 与右工作台外援侧边对话：官方白名单扫描、出口脱敏与环境变量剥离、结构化/PTY 双视图及独立副本差异应用。',
      credentialVault:
        '设置 → 数据 → 安全凭证：仅本机系统加密存储、Windows 原生录入窗、对话请求卡、内置浏览器快捷代填与隔离临时页签、桌面应用零接触代填（仅 fill，交还人工提交），不向模型暴露原始密码。',
    },
    officialPlugins: OFFICIAL_PLUGINS,
    permissionModes: PERMISSION_MODES.map((id) => ({ id, boundary: PERMISSION_BOUNDARIES[id] })),
    windowsNativeSandbox: {
      platform: 'win32',
      boundary: 'Windows 原生辅助程序可约束普通命令写入工作区和临时目录。直接运行与兼容回退的隔离状态以命令结果为准。',
      ...(overlay?.commandSandboxMode ? { activeSetting: overlay.commandSandboxMode } : {}),
    },
    commandLine: { entrypoint: 'm90', interfaces: ['CLI', 'TUI'] },
    inspection: { readOnly: true, requiresApproval: false, includesPlaintextCredentials: false },
  };
  if (overlay?.settings) {
    const settings = overlay.settings;
    const level = resolveStepDisplayLevel(settings.stepDisplayLevel);
    const cards = normalizeWorkbenchPinnedCards(settings.workbenchPinnedCards);
    const { locale, theme, persistentShell, showHardwareStatusBar, networkAutoApprove, orchestratorEnabled, autoCompact } = settings;
    manifest.settings = {
      locale, theme, persistentShell, showHardwareStatusBar, networkAutoApprove, orchestratorEnabled,
      sessionOpenMode: settings.sessionOpenMode === 'single' ? 'single' : 'tabs',
      stepDisplayLevel: level,
      stepAutoCollapse: resolveStepAutoCollapse(level, settings.stepAutoCollapse),
      outputMotionPreset: resolveOutputMotion(settings.outputMotion ?? { preset: settings.outputMotionPreset }).preset,
      workbenchPinnedCards: cards,
      workbenchPinnedCardCount: cards.length,
      desktopAutomationEnabled: Boolean(settings.desktopAutomation?.enabled ?? settings.desktopAutomationEnabled),
      autoCompact: { enabled: autoCompact.enabled, prune: autoCompact.prune, background: autoCompact.background },
    };
  }
  const mode = overlay?.aceReliabilityMode ?? overlay?.settings?.aceReliabilityMode;
  if (mode === 'enhanced' || mode === 'legacy') {
    (manifest.settings ??= {}).aceReliabilityMode = mode;
  }
  if (overlay?.accountPools) {
    const { configuredProviderCount, totalAccountCount } = overlay.accountPools;
    if ([configuredProviderCount, totalAccountCount].every(n => Number.isSafeInteger(n) && n >= 0)) {
      manifest.accountPools = { configuredProviderCount, totalAccountCount };
    }
  }
  if (typeof overlay?.vault?.available === 'boolean') manifest.vault = { available: overlay.vault.available };
  if (overlay?.doctor) {
    // 每域目前只有一项检查，只保留结构化结果。
    const domains = overlay.doctor.checks.map(({ category, status }) => ({
      id: category, status, issueCount: status === 'ok' ? 0 : 1,
    }));
    const status = domains.some((domain) => domain.status === 'error') ? 'error'
      : domains.some((domain) => domain.status === 'warn') ? 'warn' : 'ok';
    manifest.doctor = { status, domains };
  }
  return manifest;
}
