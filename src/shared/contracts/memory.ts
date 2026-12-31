/**
 * M5 记忆、画像、ACE 剧本、情感经历、梦境与跨会话交接契约。
 */
import type { HookTrustStatus } from './ecosystem.js';

// ================================================================ M5 记忆、画像、ACE 剧本、情感经历、梦境与跨会话交接

export const USER_PROFILE_CATEGORIES = [
  'identity',
  'tone',
  'workflow',
  'taboo',
  'companion',
] as const;

export type UserProfileCategory = (typeof USER_PROFILE_CATEGORIES)[number];

export type UserProfileScope = 'global' | 'project';

export interface UserProfileVersionEntry {
  version: number;
  value: string;
  changedBy: 'user' | 'agent';
  reason: string | null;
  createdAt: string;
}

export interface UserProfileItem {
  id: string;
  category: UserProfileCategory;
  scope: UserProfileScope;
  projectId: string | null;
  key: string;
  label: string;
  value: string;
  enabled: boolean;
  protectedPersona: boolean;
  version: number;
  previousValue: string | null;
  versionHistory: UserProfileVersionEntry[];
  sourceSessionId: string | null;
  sourceTurnId: string | null;
  sourceSnippet: string | null;
  sourceMissing: boolean;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface SaveUserProfileInput {
  id?: string;
  category: UserProfileCategory;
  scope?: UserProfileScope;
  projectId?: string | null;
  key?: string;
  label: string;
  value: string;
  enabled?: boolean;
  sourceSessionId?: string | null;
  sourceTurnId?: string | null;
  sourceSnippet?: string | null;
  changedBy?: 'user' | 'agent';
  reason?: string | null;
}

export interface ToggleUserProfileInput {
  id: string;
  enabled: boolean;
}

export interface RollbackUserProfileInput {
  id: string;
  targetVersion?: number;
  changedBy?: 'user' | 'agent';
}

export interface ListUserProfilesInput {
  category?: UserProfileCategory | 'all';
  scope?: UserProfileScope | 'all';
  projectId?: string | null;
  query?: string;
  includeRevoked?: boolean;
  page?: number;
  pageSize?: number;
}

export const MEMORY_LAYERS = ['fact', 'playbook', 'negative', 'episodic', 'episode'] as const;

export type MemoryLayer = (typeof MEMORY_LAYERS)[number];

export const MEMORY_STATUSES = ['active', 'superseded', 'revoked'] as const;

export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export type MemoryScope = 'global' | 'project';

export type MemoryEffectivenessOutcome =
  | 'recalled' | 'adopted' | 'effective' | 'harmful' | 'unobserved' | 'unattributable';

export interface MemoryEffectivenessRecord extends Record<MemoryEffectivenessOutcome, number> {
  entryId: string;
  userConfirmed: boolean;
  userCorrected: boolean;
  lastVerifiedAt: string | null;
  lastRecalledAt: string | null;
  environmentFingerprint: string | null;
  sourceSessionId: string | null;
  sourceTurnId: string | null;
  learningCostTokens: number;
  updatedAt: string;
}

export interface RecordMemoryEffectivenessInput {
  entryId: string;
  outcome: MemoryEffectivenessOutcome;
  userConfirmed?: boolean;
  userCorrected?: boolean;
  environmentFingerprint?: string;
  sourceSessionId?: string;
  sourceTurnId?: string;
  learningCostTokens?: number;
}

export interface MemoryEntry {
  id: string;
  projectId: string | null;
  scope: MemoryScope;
  layer: MemoryLayer;
  title: string;
  summary: string;
  body: string;
  triggerCondition: string | null;
  tags: string[];
  touchedFiles: string[];
  emotion: string | null;
  intensity: number | null;
  quoteAnchor: string | null;
  occurredOn: string | null;
  sourceSessionId: string | null;
  sourceTurnId: string | null;
  sourceSnippet: string | null;
  sourceMissing: boolean;
  extractorVersion: string;
  status: MemoryStatus;
  supersededById: string | null;
  mergedFromIds: string[];
  hitCount: number;
  lastInjectedAt: string | null;
  decayScore: number;
  revokedAt: string | null;
  revokedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 复盘自生长（M6-5）：把反复用到的经验升格为技能 / 条件规则 / 防复发钩子。 */
export type MemoryPromotionKind = 'skill' | 'rule' | 'hook';

export interface MemoryPromotionDraft {
  kind: MemoryPromotionKind;
  name: string;
  description: string;
  body: string;
  /** 条件规则的匹配范围；其它类型为空。 */
  globs: string[];
  /** 钩子挂载的事件；只生成调用工具前的语义检查。 */
  hookEvent: 'PreToolUse' | null;
  /** 钩子匹配的工具范围；非钩子类型省略或为 null。 */
  hookMatcher?: string | null;
}

export interface MaintenanceCluster extends Pick<MemoryEntry, 'scope' | 'projectId' | 'layer'> {
  id: string;
  kind: 'duplicate' | 'conflict';
  entries: MemoryEntry[];
  recommendedTitle: string;
  recommendedSummary: string;
}

export interface MaintenanceReceipt {
  id: string;
  /** 旧版回执缺少发起项目，只能从原始条目的归属推断。 */
  projectId?: string | null;
  createdAt: string;
  undone: boolean;
  mergedIds: string[];
  supersededIds: string[];
  priorSnapshots: MemoryEntry[];
}

export interface ProjectOverride {
  revision?: string;
  projectId: string;
  entryId: string;
  mode: 'disabled' | 'override';
  summary?: string;
  body?: string;
  updatedAt: string;
}

export interface LinkedArtifact {
  artifactId: string;
  kind: MemoryPromotionKind;
  name: string;
  memoryId: string;
  scope: MemoryScope;
  workspaceRoot: string | null;
  filePath: string;
  enabled: boolean;
  status: 'unmodified' | 'userModified' | 'missing';
}

export interface MemoryImpact {
  revokedIds: string[];
  cascadedIds: string[];
  linkedArtifacts: LinkedArtifact[];
}

export interface GovernanceActions {
  previewMaintenance(input: { projectId?: string | null }): {
    clusters: MaintenanceCluster[];
    undoable: Pick<MaintenanceReceipt, 'id' | 'createdAt'>[];
  };
  applyMaintenanceBatch(input: { clusterIds: string[]; projectId?: string | null }): { receipt: MaintenanceReceipt };
  undoMaintenanceBatch(input: { receiptId: string; projectId?: string | null }): { receipt: MaintenanceReceipt };
  listProjectOverrides(input: { projectId: string }): ProjectOverride[];
  setProjectOverride(input: Omit<ProjectOverride, 'updatedAt' | 'revision'> & { expectedVersion: string | null }): ProjectOverride;
  clearProjectOverride(input: Pick<ProjectOverride, 'projectId' | 'entryId'> & { expectedVersion: string }): void;
  previewRevokeMemory(input: RevokeMemoryInput): MemoryImpact;
  listRestoreLinkedArtifacts(input: { id: string }): LinkedArtifact[];
}

export type GovernanceBridge = {
  [K in keyof GovernanceActions as `memory${Capitalize<K>}`]?: (
    input: Parameters<GovernanceActions[K]>[0],
  ) => Promise<ReturnType<GovernanceActions[K]>>;
};

export interface MemoryPromotionCandidate {
  effectiveness?: Pick<MemoryEffectivenessRecord, 'effective' | 'harmful' | 'recalled' | 'userConfirmed'>;
  memoryId: string;
  layer: 'playbook' | 'negative';
  scope: MemoryScope;
  projectId: string | null;
  title: string;
  summary: string;
  hitCount: number;
  mergedCount: number;
  drafts: MemoryPromotionDraft[];
}

export interface PromoteMemoryInput {
  memoryId: string;
  kind: MemoryPromotionKind;
  /** 缺省时按记忆所属项目找工作区。 */
  workspaceRoot?: string | null;
}

export interface MemoryPromotionResult {
  kind: MemoryPromotionKind;
  name: string;
  filePath: string | null;
  id: string;
  /** 升格为钩子时透传当前文件的信任状态，便于前端提醒未信任文件需去钩子设置页确认。 */
  trustStatus?: HookTrustStatus | null;
}

export interface ListMemoryEntriesInput {
  layer?: MemoryLayer | 'all' | 'facts_and_experience';
  status?: MemoryStatus | 'all';
  scope?: MemoryScope | 'all';
  projectId?: string | null;
  query?: string;
  sourceSessionId?: string | null;
  page?: number;
  pageSize?: number;
}

export interface PagedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface SaveMemoryEntryInput {
  id?: string;
  projectId?: string | null;
  scope?: MemoryScope;
  layer: MemoryLayer;
  title: string;
  summary: string;
  body?: string;
  triggerCondition?: string | null;
  tags?: string[];
  touchedFiles?: string[];
  emotion?: string | null;
  intensity?: number | null;
  quoteAnchor?: string | null;
  occurredOn?: string | null;
  sourceSessionId?: string | null;
  sourceTurnId?: string | null;
  sourceSnippet?: string | null;
  extractorVersion?: string;
}

export interface UpdateMemoryEntryInput {
  id: string;
  title?: string;
  summary?: string;
  body?: string;
  triggerCondition?: string | null;
  tags?: string[];
  emotion?: string | null;
  intensity?: number | null;
  quoteAnchor?: string | null;
  occurredOn?: string | null;
}

export interface RevokeMemoryInput {
  disableArtifactIds?: string[];
  id?: string;
  keyword?: string;
  turnId?: string;
  sessionId?: string;
  reason?: string;
  actor?: 'user' | 'agent';
}

export interface RevokeMemoryResult {
  revokedIds: string[];
  cascadedIds: string[];
  skippedCount: number;
}

export interface RestoreMemoryInput {
  enableArtifactIds?: string[];
  id: string;
  force?: boolean;
  actor?: 'user' | 'agent';
}

export interface RestoreMemoryResult {
  restoredIds: string[];
  blockedByUpstreamIds: string[];
  message: string;
}

export type ReflectRunStatus = 'succeeded' | 'skipped' | 'failed';

export interface MemorySystemConfig {
  dreamEnabled: boolean;
  dreamIdleMinutes: number;
  autoExtractProfileEnabled: boolean;
  autoReflectEnabled: boolean;
  lastReflectAt: string | null;
  lastReflectStatus: ReflectRunStatus | null;
  lastReflectReason: string | null;
  lastDreamAt: string | null;
  lastDreamStatus: 'succeeded' | 'skipped' | 'aborted' | 'failed' | null;
  lastDreamSummary: string | null;
  updatedAt: string;
}

export interface UpdateMemoryConfigInput {
  dreamEnabled?: boolean;
  dreamIdleMinutes?: number;
  autoExtractProfileEnabled?: boolean;
  autoReflectEnabled?: boolean;
}

export type MemoryJournalAction =
  | 'save'
  | 'update'
  | 'revoke'
  | 'cascade_revoke'
  | 'restore'
  | 'dream_merge'
  | 'dream_restore'
  | 'profile_save'
  | 'profile_rollback'
  | 'config_change'
  | 'handoff_create'
  | 'handoff_claim'
  | 'handoff_dismiss'
  | 'reflect_run';

export interface MemoryJournalEntry {
  id: string;
  action: MemoryJournalAction;
  actor: 'user' | 'agent' | 'system';
  sessionId: string | null;
  turnId: string | null;
  targetIds: string[];
  relatedIds: string[];
  summary: string;
  createdAt: string;
}

export interface DreamRunResult {
  runId: string;
  status: 'succeeded' | 'skipped' | 'aborted' | 'failed';
  mergedGroups: number;
  createdIds: string[];
  supersededIds: string[];
  tokensUsed: number;
  message: string;
}

export const HANDOFF_STATES = ['open', 'accepted', 'dismissed'] as const;

export type HandoffState = (typeof HANDOFF_STATES)[number];

export interface SessionHandoff {
  id: string;
  projectId: string | null;
  title: string;
  completedSummary: string;
  commitBaseline: string | null;
  nextSteps: string[];
  verifiedPitfalls: string[];
  touchedFiles: string[];
  blockers: string[];
  sourceSessionId: string | null;
  sourceTurnId: string | null;
  acceptedSessionId: string | null;
  state: HandoffState;
  createdAt: string;
  updatedAt: string;
}

export interface CreateHandoffInput {
  projectId?: string | null;
  title: string;
  completedSummary: string;
  commitBaseline?: string | null;
  nextSteps?: string[];
  verifiedPitfalls?: string[];
  touchedFiles?: string[];
  blockers?: string[];
  sourceSessionId?: string | null;
  sourceTurnId?: string | null;
}

export interface ClaimHandoffInput {
  id: string;
  targetSessionId: string;
}

export interface ClaimHandoffResult {
  claimed: boolean;
  handoff: SessionHandoff | null;
  reason: string | null;
}

export interface MemoryMoodProjection {
  label: string | null;
  intensity: number | null;
  note: string | null;
  expiresAt: string | null;
  updatedAt: string | null;
}

export interface MemorySystemStatusSnapshot {
  /** 保护记录无法核实，已暂停记忆条目注入与整理。 */
  memoryProtectionUnavailable?: boolean;
  config: MemorySystemConfig;
  profileCounts: {
    total: number;
    enabled: number;
    byCategory: Record<UserProfileCategory, number>;
  };
  memoryCountsByLayer: Record<MemoryLayer, number>;
  revokedCount: number;
  supersededCount: number;
  openHandoffCount: number;
  dreamRunning: boolean;
  mood: MemoryMoodProjection;
}

export type TurnMemoryActivityOrigin = 'active' | 'auto-reflect';

export interface TurnMemoryActivityItem {
  id: string;
  title: string;
  summary: string;
  layer: MemoryLayer;
  scope: MemoryScope;
  status: MemoryStatus;
  origin?: TurnMemoryActivityOrigin;
  triggerCondition?: string | null;
  updatedAt: string;
}

export interface TurnMemoryActivityRecord {
  sessionId: string;
  turnId: string;
  recalled: TurnMemoryActivityItem[];
  saved: TurnMemoryActivityItem[];
  unread: boolean;
  updatedAt: string;
}

/** 记忆系统只读事件：仅携带 ID、计数值与状态，绝不携带原始宿主路径或正文内容。 */
export type MemoryEvent =
  | { type: 'turnActivity.changed'; sessionId: string; turnId: string }
  | { type: 'profile.changed'; profileId: string; action: 'save' | 'toggle' | 'rollback' | 'delete' }
  | { type: 'entry.changed'; entryIds: string[]; action: 'save' | 'update' | 'revoke' | 'restore' }
  | { type: 'dream.progress'; runId: string; status: DreamRunResult['status']; mergedGroups: number }
  | { type: 'handoff.changed'; handoffId: string; state: HandoffState }
  | { type: 'config.changed'; dreamEnabled: boolean; autoExtractProfileEnabled: boolean; autoReflectEnabled: boolean }
  | { type: 'mood.changed'; mood: MemoryMoodProjection };
