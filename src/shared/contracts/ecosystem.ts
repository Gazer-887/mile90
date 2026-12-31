/**
 * M6 生态域契约：技能与条件规则、斜杠命令体系与会话压缩、生命周期钩子、上下文透视镜。
 */

// ================================================================ Skills / M6-1 技能与条件规则

export type SkillSourceKind =
  | 'project'
  | 'project-external'
  | 'global'
  | 'global-external'
  | 'mounted'
  | 'builtin';

export type SkillCategory = 'thinking' | 'engineering' | 'meta' | 'custom';

export type SkillMountIndexMode = 'on-demand' | 'exposed';

export interface ExternalSkillMount {
  id: string;
  dirPath: string;
  label?: string;
  enabled: boolean;
  indexMode: SkillMountIndexMode;
  addedAt: string;
}

export interface SkillEntry {
  id: string;
  slug: string;
  name: string;
  description: string;
  category: SkillCategory;
  source: SkillSourceKind;
  sourceLabel: string;
  filePath: string | null;
  enabled: boolean;
  exposedInPrompt: boolean;
  readonly: boolean;
  hasExecutableScripts: boolean;
  overridesSource: SkillSourceKind | null;
  shadowedBy: SkillSourceKind | null;
  tags: string[];
}

export interface SkillDetail {
  entry: SkillEntry;
  body: string;
  resourceFiles: string[];
}

export type RuleSourceKind = 'project' | 'project-external' | 'global' | 'agents-md';

export interface RuleEntry {
  id: string;
  name: string;
  source: RuleSourceKind;
  filePath: string;
  alwaysApply: boolean;
  globs: string[];
  enabled: boolean;
  readonly: boolean;
  preview: string;
}

export interface SkillsAutoDiscoverConfig {
  projectAgents: boolean;
  projectClaude: boolean;
  projectCursorRules: boolean;
  globalAgents: boolean;
}

export interface SkillsConfig {
  disabledSkillIds: string[];
  enabledMountedSkillIds: string[];
  disabledRuleIds: string[];
  autoDiscoverExternal: SkillsAutoDiscoverConfig;
  mounts: ExternalSkillMount[];
}

export interface SkillsOverviewSnapshot {
  skills: SkillEntry[];
  rules: RuleEntry[];
  config: SkillsConfig;
  workspaceRoot: string | null;
  effectiveSkillCount: number;
  effectiveRuleCount: number;
}

export interface SaveSkillInput {
  slug?: string;
  /** 编辑既有的自定义技能并改写英文标识时传入原 slug，用于安全重命名与清理旧目录。 */
  originalSlug?: string;
  name: string;
  description: string;
  body: string;
  scope: 'project' | 'global';
  workspaceRoot?: string | null;
  tags?: string[];
}

export interface DeleteSkillInput {
  slug: string;
  scope: 'project' | 'global';
  workspaceRoot?: string | null;
}

export type UpdateSkillsConfigInput = Partial<SkillsConfig>;

// ================================================================ Commands / M6-2 斜杠命令体系与会话压缩

export type CommandSourceKind =
  | 'builtin'
  | 'project'
  | 'project-external'
  | 'global'
  | 'skill'
  /** 已连接外部服务器声明的提示词（M6-5），命令名 `mcp:<服务器>:<提示词>`，只读。 */
  | 'mcp';

export type CommandExecutionKind = 'action' | 'prompt' | 'skill';

export type BuiltinCommandActionId =
  | 'toggle_plan'
  | 'set_goal'
  | 'compact_session'
  | 'open_team'
  | 'open_model_picker'
  | 'new_session'
  | 'open_skills'
  | 'open_mcp'
  | 'open_commands'
  | 'open_review'
  | 'open_help'
  | 'open_guide'
  | 'open_btw'
  | 'open_external_cli';

export interface SlashCommandEntry {
  id: string;
  command: string;
  title: string;
  description: string;
  argumentHint: string | null;
  source: CommandSourceKind;
  sourceLabel: string;
  executionKind: CommandExecutionKind;
  actionId: BuiltinCommandActionId | null;
  skillSlug: string | null;
  filePath: string | null;
  enabled: boolean;
  readonly: boolean;
  overridesSource: CommandSourceKind | null;
  shadowedBy: CommandSourceKind | null;
}

export interface SlashCommandDetail {
  entry: SlashCommandEntry;
  body: string;
}

export interface CommandsAutoDiscoverConfig {
  projectClaudeCommands: boolean;
}

export interface CommandsConfig {
  disabledCommandIds: string[];
  autoDiscoverExternal: CommandsAutoDiscoverConfig;
}

export interface CommandsOverviewSnapshot {
  commands: SlashCommandEntry[];
  config: CommandsConfig;
  workspaceRoot: string | null;
  effectiveCommandCount: number;
  customCommandCount: number;
  skillCommandCount: number;
}

export interface SaveCommandInput {
  command: string;
  previousCommand?: string;
  title?: string;
  description: string;
  argumentHint?: string | null;
  body: string;
  scope: 'project' | 'global';
  workspaceRoot?: string | null;
}

export interface DeleteCommandInput {
  command: string;
  scope: 'project' | 'global';
  workspaceRoot?: string | null;
}

export type UpdateCommandsConfigInput = Partial<CommandsConfig>;

export interface ResolveSlashCommandInput {
  text: string;
  workspaceRoot?: string | null;
}

export type ResolveSlashCommandResult =
  | { matched: false }
  | {
      matched: true;
      kind: 'action';
      command: string;
      title: string;
      actionId: BuiltinCommandActionId;
      args: string;
    }
  | {
      matched: true;
      kind: 'prompt';
      command: string;
      title: string;
      args: string;
      expandedPrompt: string;
      source: CommandSourceKind;
    }
  | {
      matched: true;
      kind: 'skill';
      command: string;
      title: string;
      skillSlug: string;
      skillName: string;
      args: string;
      userText: string;
    };

export interface CompactSessionInput {
  sessionId: string;
  focus?: string | null;
}

export interface CompactSessionResult {
  compacted: boolean;
  droppedCount: number;
  keptCount: number;
  summaryPreview: string;
  message: string;
}

// ================================================================ Hooks / M6-3 生命周期钩子

export const HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PermissionRequest',
  'UserPromptSubmit',
  'TurnStart',
  'TurnEnd',
  'PreCompact',
  'SubagentStart',
  'SubagentStop',
  'SessionEnd',
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];
export type HookKind = 'command' | 'prompt';
export type HookErrorPolicy = 'fail-closed' | 'fail-open';
export type HookSourceKind = 'global' | 'project' | 'project-external';
export type HookTrustStatus = 'trusted' | 'untrusted' | 'changed';
export type HookDecision = 'allow' | 'deny' | 'block' | 'ask';
export type HookExecutionStatus =
  | 'ok'
  | 'blocked'
  | 'timeout'
  | 'error'
  | 'skipped_untrusted'
  | 'invalid_json_ignored';

export interface HookEntry {
  id: string;
  name: string;
  description: string;
  event: HookEventName;
  kind: HookKind;
  matcher: string | null;
  command: string | null;
  prompt: string | null;
  timeoutMs: number;
  onError?: HookErrorPolicy;
  source: HookSourceKind;
  sourceLabel: string;
  filePath: string | null;
  enabled: boolean;
  readonly: boolean;
  trustStatus: HookTrustStatus;
  fileHash: string | null;
  templateId?: string | null;
}

export interface HookTemplate {
  id: string;
  name: string;
  description: string;
  event: HookEventName;
  kind: HookKind;
  matcher: string | null;
  command: string | null;
  prompt: string | null;
  timeoutMs: number;
}

export interface HookProjectFileTrustInfo {
  filePath: string;
  displayPath: string;
  source: 'project' | 'project-external';
  sha256: string;
  trustStatus: HookTrustStatus;
  hookCount: number;
  trustedAt: string | null;
}

export interface HookRunLogEntry {
  id: string;
  hookId: string;
  hookName: string;
  event: HookEventName;
  kind: HookKind;
  status: HookExecutionStatus;
  decision: HookDecision | null;
  durationMs: number;
  dryRun: boolean;
  summary: string;
  stdoutPreview: string | null;
  stderrPreview: string | null;
  createdAt: string;
}

export interface HooksAutoDiscoverConfig {
  projectClaudeHooks: boolean;
}

export interface HooksTrustedFileRecord {
  sha256: string;
  trustedAt: string;
}

export interface HooksConfig {
  disabledHookIds: string[];
  autoDiscoverExternal: HooksAutoDiscoverConfig;
  trustedProjectFiles: Record<string, HooksTrustedFileRecord>;
}

export interface HooksOverviewSnapshot {
  hooks: HookEntry[];
  templates: HookTemplate[];
  projectTrustFiles: HookProjectFileTrustInfo[];
  recentLogs: HookRunLogEntry[];
  config: HooksConfig;
  workspaceRoot: string | null;
  enabledHookCount: number;
  untrustedHookCount: number;
}

export interface SaveHookInput {
  id?: string;
  name: string;
  description?: string;
  event: HookEventName;
  kind: HookKind;
  matcher?: string | null;
  command?: string | null;
  prompt?: string | null;
  timeoutMs?: number;
  onError?: HookErrorPolicy;
  enabled?: boolean;
  scope: 'global' | 'project';
  workspaceRoot?: string | null;
  templateId?: string | null;
}

export interface DeleteHookInput {
  id: string;
  scope: 'global' | 'project';
  workspaceRoot?: string | null;
}

export interface UpdateHooksConfigInput {
  disabledHookIds?: string[];
  autoDiscoverExternal?: Partial<HooksAutoDiscoverConfig>;
  workspaceRoot?: string | null;
}

export interface SetHookProjectTrustInput {
  filePath: string;
  sha256: string;
  trusted: boolean;
  workspaceRoot?: string | null;
}

export interface TestHookInput {
  hookId?: string;
  draft?: {
    name: string;
    event: HookEventName;
    kind: HookKind;
    matcher?: string | null;
    command?: string | null;
    prompt?: string | null;
    timeoutMs?: number;
    onError?: HookErrorPolicy;
  };
  sampleToolName?: string | null;
  sampleArgs?: Record<string, unknown> | null;
  workspaceRoot?: string | null;
}

export interface TestHookResult {
  status: HookExecutionStatus;
  blocked: boolean;
  decision: HookDecision | null;
  reason: string | null;
  updatedInput: Record<string, unknown> | null;
  additionalContext: string | null;
  durationMs: number;
  stdoutPreview: string | null;
  stderrPreview: string | null;
}

/**
 * 上下文透视镜（M6-5）：上一轮实际注入给模型的各层负载。层类型可扩展（E-08 / E-03 复用）。
 * Token 为估算值，与自动压缩同一估算口径。
 */
export type ContextXrayLayer =
  | 'system'
  | 'environment'
  | 'instructions'
  | 'skills'
  | 'rules'
  | 'memory'
  | 'team'
  | 'subagents'
  | 'plan'
  | 'history'
  | 'hooks'
  | 'tools'
  | 'mcp'
  | 'input';

/** 「去设置」能跳到的页面（与设置页分区 id 一致）。 */
export type ContextXraySettingsSection =
  | 'tools'
  | 'agents-subagents'
  | 'agents-memory'
  | 'agents-skills'
  | 'agents-hooks'
  | 'agents-mcp';

export interface ContextXrayItem {
  /** 稳定键：屏蔽名单按它匹配，如 `memory.static`、`rule.dynamic:<规则 id>`。 */
  key: string;
  layer: ContextXrayLayer;
  label: string;
  detail: string | null;
  tokens: number;
  blockable: boolean;
  /** 当前是否在本会话屏蔽名单里（改动从下一轮起生效）。 */
  blocked: boolean;
  /** 上一轮是否真的注入了；被屏蔽而跳过的条目为 false。 */
  injected: boolean;
  lockedReason: string | null;
  settingsSection: ContextXraySettingsSection | null;
  /** 与本轮另一条目正文相同（重复注入）时给出那一条的键。 */
  duplicateOf: string | null;
  /** 屏蔽它会让下一轮静态前缀缓存失效。 */
  affectsPrefixCache: boolean;
}

export interface ContextXraySnapshot {
  sessionId: string;
  turnId: string | null;
  recordedAt: string | null;
  estimated: true;
  /** 当前已推进的 Tier 1 剪枝水位对应的工具输出数；不是预测值。 */
  prunedToolCount?: number;
  totalTokens: number;
  items: ContextXrayItem[];
  /** 被关注但上一轮什么也没注入的层（如没有召回任何记忆）。 */
  emptyLayers: ContextXrayLayer[];
  blockedKeys: string[];
}

export interface SetContextBlockInput {
  sessionId: string;
  key: string;
  blocked: boolean;
}
