import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import {
  MIGRATION_V22_TABLES_SQL,
  buildFtsMatchQuery,
  tokenizeForFts,
  type MessageSearchHit,
  type MessageSearchOptions,
  type SessionTitleHit,
} from './storage/v22-schema.js';
import {
  DEFAULT_SCRATCHPAD_COLOR,
  SCRATCHPAD_COLORS,
} from '../shared/contracts.js';
import type {
  ApprovalAuditRecord,
  ApprovalDecisionValue,
  CreateProjectInput,
  CreateSessionInput,
  CollaborationScope,
  CollaborationModelChoice,
  ErrorInfo,
  FileChange,
  FileChangeOperation,
  Message,
  MessageAttachment,
  MessageRole,
  ModelProtocolAssignment,
  PermissionMode,
  Project,
  ProviderAuthMode,
  ProviderConfigPublic,
  ProviderFacePublic,
  ProviderProtocol,
  ProviderRequestIdentity,
  RunEvent,
  RunEventType,
  SessionSection,
  SaveProviderConfigInput,
  Session,
  SessionDraft,
  SessionGoal,
  SessionStatus,
  SessionTimer,
  SessionTimerStatus,
  SaveScratchpadNoteInput,
  ScratchpadColor,
  ScratchpadNote,
  Team,
  TeamChannel,
  TeamMember,
  TeamMemberRole,
  TeamMemberState,
  TeamMessageKind,
  TeamTemplate,
  TeamTemplateMember,
  TeamTimer,
  TeamTimerKind,
  TeamView,
  TeamWorkspaceMode,
  BoardMessage,
  SubagentRunRecord,
  SubagentRunStatus,
  SubagentTier,
  SubagentUsageItem,
  TodoItem,
  Turn,
  QueuedMessageRecord,
  TurnStatus,
  UsageRecord,
  UsageTotals,
  WorkMode,
  ClaimHandoffResult,
  CreateHandoffInput,
  HandoffState,
  ListMemoryEntriesInput,
  MaintenanceReceipt,
  ListUserProfilesInput,
  MemoryEntry,
  MemoryJournalAction,
  MemoryJournalEntry,
  MemoryLayer,
  MemoryScope,
  MemoryStatus,
  MemorySystemConfig,
  PagedResult,
  ReflectRunStatus,
  SessionHandoff,
  UserProfileCategory,
  UserProfileItem,
  UserProfileScope,
  UserProfileVersionEntry,
} from '../shared/contracts.js';
import { parseCollaborationScope, type CollaborationProfileRecord } from './collaboration-scope.js';
import {
  classifyApprovalAuditOrigin,
  HANDOFF_STATES,
  MEMORY_LAYERS,
  MEMORY_STATUSES,
  SUBAGENT_RUN_STATUSES,
  SUBAGENT_TIERS,
  TEAM_DEFAULT_CHANNEL,
  TEAM_MEMBER_ROLES,
  TEAM_MEMBER_STATES,
  TEAM_MESSAGE_KINDS,
  TEAM_MESSAGE_TEXT_MAX,
  TEAM_TIMER_KINDS,
  TEAM_VIEW_MAX_BYTES,
  TEAM_WORKSPACE_MODES,
  USER_PROFILE_CATEGORIES,
} from '../shared/contracts.js';
import { normalizeModelOptions } from '../shared/model-config/options.js';
import type { ModelOptionConfig } from '../shared/model-config/types.js';
import type {
  ProjectSessionCounts,
  UsageStatsOverview,
} from '../shared/desktop.js';
import {
  buildUsageStatsOverviewFromAggregates,
  type UsageStatsDailyModelAggregateRow,
} from './analytics/usage-stats.js';
import type { ClockPort } from './clock.js';
import { systemClock } from './clock.js';
import { leaseConflict, notFound, unsupported, validationError } from './errors.js';
import {
  assertStorageWorkspaceSeparation,
  assertTestDataDir,
} from './paths.js';
import type {
  AcquireLeaseInput,
  AppendRunEventInput,
  CreateTurnRecordInput,
  HeartbeatLeaseInput,
  LeaseAcquireResult,
  ReleaseLeaseInput,
  SessionLeaseRecord,
  StorageMeta,
  StoragePort,
  UpdateApprovalAuditInput,
  UpdateTurnRecordInput,
  UpsertMessageRecordInput,
} from './ports.js';

export interface SqliteStorageOptions {
  dataDir: string;
  dbPath?: string;
  workspaceRoots?: readonly string[];
  requireTestMarker?: boolean;
  busyTimeoutMs?: number;
  clock?: ClockPort;
  defaultPermissionMode?: PermissionMode | (() => PermissionMode);
}

const sqliteRequire = createRequire(import.meta.url);

function loadDatabaseSyncConstructor(): typeof NodeDatabaseSync {
  try {
    const mod = sqliteRequire('node:sqlite') as { DatabaseSync?: typeof NodeDatabaseSync };
    if (typeof mod.DatabaseSync !== 'function') {
      throw new Error('DatabaseSync export missing');
    }
    return mod.DatabaseSync;
  } catch (err) {
    throw unsupported(
      'node:sqlite 原生存储（目标运行时不支持 node:sqlite，且核心不自行引入第三方 SQLite 依赖）',
      err instanceof Error ? err.message : String(err),
    );
  }
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

type SqlRow = Record<string, unknown>;

function str(val: unknown): string {
  return String(val);
}

function nullableStr(val: unknown): string | null {
  return val === null || val === undefined ? null : String(val);
}

function num(val: unknown): number {
  return Number(val);
}

/**
 * 附件数量：队列行只把「几个附件」给界面，内部结构（路径/哈希/模型参数）留在核心。
 * 兼容两种存储形态：`{ attachments: [...] }`（当前）与裸数组（早期）。
 */
function countAttachments(raw: unknown): number {
  if (!raw) return 0;
  if (Array.isArray(raw)) return raw.length;
  if (typeof raw === 'object' && raw !== null) {
    const inner = (raw as { attachments?: unknown }).attachments;
    return Array.isArray(inner) ? inner.length : 0;
  }
  return 0;
}

function nullableNum(val: unknown): number | null {
  return val === null || val === undefined ? null : Number(val);
}

function boolInt(val: unknown): boolean {
  return Number(val) !== 0;
}

/**
 * 会话模型引用的归一：空串/'default'/' Default ' 一律视为「未选」→ null。
 * 与 SessionService 里 `!providerId || providerId === 'default'` 的既有判据同义，
 * 集中一处避免上层与存储层对「什么算没选模型」各写一套。
 */
function normalizeModelRef(val: string | null | undefined): string | null {
  const trimmed = (val ?? '').trim();
  if (!trimmed) return null;
  return trimmed.toLowerCase() === 'default' ? null : trimmed;
}

/**
 * sessions 表的唯一 DDL 真源：v1 建库与 v6/v8/v9/v14 补列兜底共用，v16 重建 sessions_new 也用它。
 * v6 里再执行一次 IF NOT EXISTS 是为了兜住「schema_migrations 记了 v1、但库里没有 sessions 表」的历史库，
 * 否则 ALTER TABLE 会直接报 no such table。
 *
 * v16（2026-11-20）起本常量必须是**全列 DDL**：含 v9 goal_json、v14 组织/软删 5 列，
 * kind CHECK 扩 ('main','side','member')。历史迁移块只补缺列，不会给新库补出旧缺的列，
 * 所以任何新列都必须同步进这里，否则新库与升级库形态分叉。
 */
const SESSIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    status TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    active_turn_id TEXT,
    draft_text TEXT NOT NULL DEFAULT '',
    draft_updated_at TEXT,
    kind TEXT NOT NULL DEFAULT 'main' CHECK (kind IN ('main', 'side', 'member', 'subagent')),
    parent_session_id TEXT,
    provider_id TEXT,
    model_id TEXT,
    work_mode TEXT NOT NULL DEFAULT 'chat',
    goal_json TEXT,
    archived_at TEXT,
    pinned_at TEXT,
    starred_at TEXT,
    section_id TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

/** sessions 的 5 个索引（v1/v6/v14 建立；v16 DROP 旧表会连带删掉，必须照此重建）。 */
const SESSIONS_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, updated_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id, updated_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_archived ON sessions(archived_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_section ON sessions(section_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_deleted ON sessions(deleted_at);
`;

const MIGRATION_V1_SQL = `
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    root_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  ${SESSIONS_TABLE_SQL}
  CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, updated_at);

  CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    status TEXT NOT NULL,
    provider_id TEXT,
    model_id TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    error_json TEXT,
    UNIQUE(session_id, seq),
    UNIQUE(session_id, id)
  );
  CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id, seq);

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    reasoning TEXT,
    reasoning_visible INTEGER NOT NULL DEFAULT 1,
    tool_call_id TEXT,
    tool_name TEXT,
    status TEXT NOT NULL,
    attachments_json TEXT,
    -- visible = 用户可见；internal = 界面动作合成的内部输入（模型看得到，界面不显示气泡）。
    visibility TEXT NOT NULL DEFAULT 'visible',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id, turn_id) REFERENCES turns(session_id, id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_messages_session_turn ON messages(session_id, turn_id, seq);

  CREATE TABLE IF NOT EXISTS run_events (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    turn_id TEXT,
    call_id TEXT,
    owner_kind TEXT NOT NULL,
    owner_id TEXT,
    owner_label TEXT,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(session_id, seq),
    FOREIGN KEY (session_id, turn_id) REFERENCES turns(session_id, id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS usage_records (
    id TEXT PRIMARY KEY,
    call_id TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    role TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    status TEXT NOT NULL,
    input_tokens INTEGER,
    uncached_input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    reasoning_tokens INTEGER,
    total_tokens INTEGER,
    cache_inclusion TEXT,
    output_duration_ms REAL,
    total_duration_ms REAL,
    context_input_tokens INTEGER,
    context_window_tokens INTEGER,
    created_at TEXT NOT NULL,
    UNIQUE(session_id, call_id),
    FOREIGN KEY (session_id, turn_id) REFERENCES turns(session_id, id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_records(session_id, created_at);

  CREATE TABLE IF NOT EXISTS approval_audits (
    id TEXT PRIMARY KEY,
    approval_id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    action_digest TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    action_type TEXT NOT NULL,
    normalized_path TEXT,
    summary TEXT NOT NULL,
    decision TEXT NOT NULL,
    decided_by_process_id TEXT,
    reason TEXT,
    audit_only INTEGER NOT NULL DEFAULT 1 CHECK (audit_only = 1),
    requested_at TEXT NOT NULL,
    decided_at TEXT,
    FOREIGN KEY (session_id, turn_id) REFERENCES turns(session_id, id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_approval_audits_session ON approval_audits(session_id, requested_at);

  CREATE TABLE IF NOT EXISTS file_changes (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    call_id TEXT,
    path TEXT NOT NULL,
    previous_path TEXT,
    operation TEXT NOT NULL,
    added_lines INTEGER,
    removed_lines INTEGER,
    patch TEXT,
    before_hash TEXT,
    after_hash TEXT,
    is_binary INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id, turn_id) REFERENCES turns(session_id, id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_file_changes_session_turn ON file_changes(session_id, turn_id, created_at);

  CREATE TABLE IF NOT EXISTS session_leases (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    holder_process_id TEXT NOT NULL,
    lease_token TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    heartbeat_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS provider_configs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    protocol TEXT NOT NULL,
    base_url TEXT NOT NULL,
    default_model_id TEXT NOT NULL,
    faces_json TEXT,
    model_protocols_json TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

/**
 * v16 · Team 团队 7 张新表（统一 team_* 前缀）。新库随建库执行，存量库由 v16 独立迁移入口执行。
 * 外键口径：team_messages.sender 存成员名（不是 id），不设外键——系统行/用户行的发送者不在花名册；
 * team_timers.target_member_id 存成员名，kill 成员不级联删定时器（由服务层巡检收敛）。
 */
const MIGRATION_V16_TEAM_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY,
    coordinator_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    team_readonly INTEGER NOT NULL DEFAULT 0 CHECK (team_readonly IN (0, 1)),
    created_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_teams_coordinator ON teams(coordinator_session_id);

  CREATE TABLE IF NOT EXISTS team_members (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('coordinator', 'executor', 'verifier', 'narrator', 'monitor')),
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    model_id TEXT,
    enable_write INTEGER NOT NULL DEFAULT 1 CHECK (enable_write IN (0, 1)),
    enable_mcp INTEGER NOT NULL DEFAULT 0 CHECK (enable_mcp IN (0, 1)),
    enable_subagent INTEGER NOT NULL DEFAULT 0 CHECK (enable_subagent IN (0, 1)),
    workspace_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (workspace_mode IN ('inherit', 'share', 'branch')),
    workspace_path TEXT NOT NULL,
    spawned_by_member_id TEXT,
    state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'working', 'stopped', 'killed')),
    created_at TEXT NOT NULL,
    UNIQUE (team_id, name)
  );
  CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_team_members_session ON team_members(session_id);

  CREATE TABLE IF NOT EXISTS team_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    sender TEXT NOT NULL,
    text TEXT NOT NULL,
    mentions_json TEXT NOT NULL DEFAULT '[]',
    channel TEXT NOT NULL DEFAULT 'main',
    kind TEXT NOT NULL DEFAULT 'post' CHECK (kind IN ('post', 'system', 'dm')),
    dm_to TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_team_messages_team_channel ON team_messages(team_id, channel, seq);

  CREATE TABLE IF NOT EXISTS team_channels (
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    members_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (team_id, name)
  );

  CREATE TABLE IF NOT EXISTS team_views (
    team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
    view_json TEXT,
    view_html TEXT,
    prefs_md TEXT,
    as_of_seq INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS team_timers (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    target_member_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('once', 'cron')),
    duration_seconds INTEGER,
    cron_expr TEXT,
    max_iterations INTEGER,
    is_daemon INTEGER NOT NULL DEFAULT 0 CHECK (is_daemon IN (0, 1)),
    exact_timing INTEGER NOT NULL DEFAULT 0 CHECK (exact_timing IN (0, 1)),
    timer_condition TEXT,
    next_fire_at TEXT,
    fired_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_team_timers_fire ON team_timers(next_fire_at);

  CREATE TABLE IF NOT EXISTS team_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    members_json TEXT NOT NULL DEFAULT '[]',
    default_readonly INTEGER NOT NULL DEFAULT 0 CHECK (default_readonly IN (0, 1)),
    created_at TEXT NOT NULL,
    archived_at TEXT
  );
`;

/**
 * v17 · 独立子代理运行记录表（subagent_runs）。
 * 挂靠主会话 parent_session_id 与独立子会话 child_session_id（均随会话级联删）。
 * 不设 child_session_id 唯一约束：同一主会话内相同 Tier 2 画像多次唤醒复用同一个 child_session_id 续聊。
 */
const MIGRATION_V17_SUBAGENT_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS subagent_runs (
    id TEXT PRIMARY KEY,
    parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    child_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    tier TEXT NOT NULL CHECK (tier IN ('ephemeral', 'persistent')),
    agent_slug TEXT,
    agent_name TEXT NOT NULL,
    task_summary TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'done', 'stopped', 'failed')),
    suggest_promote INTEGER NOT NULL DEFAULT 0 CHECK (suggest_promote IN (0, 1)),
    promoted_slug TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent ON subagent_runs(parent_session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_subagent_runs_child ON subagent_runs(child_session_id);
`;

/**
 * v18 · 记忆系统 5 张新表（用户画像、记忆条目、跨会话交接、记忆日志、记忆配置）。
 * 不重建 sessions / messages / turns；source_session_id 不设外键以保留来源缺失探测语义（sourceMissing）。
 */
const MIGRATION_V18_MEMORY_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS user_profile_items (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL CHECK (category IN ('identity', 'tone', 'workflow', 'taboo', 'companion')),
    scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'project')),
    project_id TEXT,
    key TEXT NOT NULL,
    label TEXT NOT NULL,
    value TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    protected_persona INTEGER NOT NULL DEFAULT 0 CHECK (protected_persona IN (0, 1)),
    version INTEGER NOT NULL DEFAULT 1,
    previous_value TEXT,
    version_history_json TEXT NOT NULL DEFAULT '[]',
    source_session_id TEXT,
    source_turn_id TEXT,
    source_snippet TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_user_profile_scope_cat
    ON user_profile_items(scope, project_id, category, revoked_at);
  CREATE INDEX IF NOT EXISTS idx_user_profile_key
    ON user_profile_items(category, scope, project_id, key);

  CREATE TABLE IF NOT EXISTS memory_entries (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    scope TEXT NOT NULL DEFAULT 'project' CHECK (scope IN ('global', 'project')),
    layer TEXT NOT NULL CHECK (layer IN ('fact', 'playbook', 'negative', 'episodic', 'episode')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    trigger_condition TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    touched_files_json TEXT NOT NULL DEFAULT '[]',
    emotion TEXT,
    intensity INTEGER,
    quote_anchor TEXT,
    occurred_on TEXT,
    source_session_id TEXT,
    source_turn_id TEXT,
    source_snippet TEXT,
    extractor_version TEXT NOT NULL DEFAULT 'm5-v1',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'revoked')),
    superseded_by_id TEXT,
    merged_from_ids_json TEXT NOT NULL DEFAULT '[]',
    hit_count INTEGER NOT NULL DEFAULT 0,
    last_injected_at TEXT,
    decay_score REAL NOT NULL DEFAULT 1.0,
    revoked_at TEXT,
    revoked_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_entries_status_layer
    ON memory_entries(status, layer, scope, project_id, updated_at);
  CREATE INDEX IF NOT EXISTS idx_memory_entries_source
    ON memory_entries(source_session_id, source_turn_id);

  CREATE TABLE IF NOT EXISTS session_handoffs (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    title TEXT NOT NULL,
    completed_summary TEXT NOT NULL,
    commit_baseline TEXT,
    next_steps_json TEXT NOT NULL DEFAULT '[]',
    verified_pitfalls_json TEXT NOT NULL DEFAULT '[]',
    touched_files_json TEXT NOT NULL DEFAULT '[]',
    blockers_json TEXT NOT NULL DEFAULT '[]',
    source_session_id TEXT,
    source_turn_id TEXT,
    accepted_session_id TEXT,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'accepted', 'dismissed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_session_handoffs_state_project
    ON session_handoffs(state, project_id, updated_at);

  CREATE TABLE IF NOT EXISTS memory_journal (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
    project_id TEXT,
    session_id TEXT,
    turn_id TEXT,
    target_ids_json TEXT NOT NULL DEFAULT '[]',
    related_ids_json TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_journal_created
    ON memory_journal(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_memory_journal_project
    ON memory_journal(project_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS memory_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    dream_enabled INTEGER NOT NULL DEFAULT 0 CHECK (dream_enabled IN (0, 1)),
    dream_idle_minutes INTEGER NOT NULL DEFAULT 15,
    auto_extract_profile_enabled INTEGER NOT NULL DEFAULT 1 CHECK (auto_extract_profile_enabled IN (0, 1)),
    auto_reflect_enabled INTEGER NOT NULL DEFAULT 1 CHECK (auto_reflect_enabled IN (0, 1)),
    last_reflect_at TEXT,
    last_reflect_status TEXT CHECK (last_reflect_status IN ('succeeded', 'skipped', 'failed')),
    last_reflect_reason TEXT,
    last_dream_at TEXT,
    last_dream_status TEXT CHECK (last_dream_status IN ('succeeded', 'skipped', 'aborted', 'failed')),
    last_dream_summary TEXT,
    updated_at TEXT NOT NULL
  );
`;

export class SqliteStorage implements StoragePort {
  private readonly db: NodeDatabaseSync;
  private readonly dataDir: string;
  private readonly dbPath: string;
  private readonly busyTimeoutMs: number;
  private readonly clock: ClockPort;
  private readonly journalMode: string;
  private defaultPermissionModeResolver: PermissionMode | (() => PermissionMode);
  private schemaVersion = 0;
  private txDepth = 0;
  private savepointSeq = 0;

  constructor(options: SqliteStorageOptions) {
    if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw validationError('SqliteStorage 需要明确传入 dataDir');
    }

    this.dataDir = path.resolve(options.dataDir);
    this.dbPath = options.dbPath
      ? path.resolve(options.dbPath)
      : path.join(this.dataDir, 'jiushililu.db');
    this.busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    this.clock = options.clock ?? systemClock;
    this.defaultPermissionModeResolver = options.defaultPermissionMode ?? 'ask';

    if (options.requireTestMarker) {
      assertTestDataDir(this.dataDir, this.dbPath);
    }
    if (options.workspaceRoots && options.workspaceRoots.length > 0) {
      assertStorageWorkspaceSeparation(this.dataDir, this.dbPath, options.workspaceRoots);
    }

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });

    const DatabaseSync = loadDatabaseSyncConstructor();
    this.db = new DatabaseSync(this.dbPath);

    const jmRow = this.db.prepare('PRAGMA journal_mode = WAL').get() as SqlRow | undefined;
    this.journalMode = jmRow && typeof jmRow.journal_mode === 'string' ? jmRow.journal_mode : 'unknown';
    this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(this.busyTimeoutMs))};`);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');

    try {
      this.migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  /** P0-04：迁移提交后切换 SQLite 连接至只读模式，阻止任何延迟写继续落入旧库。 */
  setQueryOnly(enabled: boolean): void {
    this.db.exec(enabled ? 'PRAGMA query_only = ON;' : 'PRAGMA query_only = OFF;');
  }

  setDefaultPermissionMode(modeOrResolver: PermissionMode | (() => PermissionMode)): void {
    this.defaultPermissionModeResolver = modeOrResolver;
  }

  getStorageMeta(): StorageMeta {
    return {
      dataDir: this.dataDir,
      dbPath: this.dbPath,
      schemaVersion: this.schemaVersion,
      journalMode: this.journalMode,
      busyTimeoutMs: this.busyTimeoutMs,
    };
  }

  /** 仅供批量整理及撤销同步写入记忆与回执。通知由调用方在事务成功后发送。 */
  runMemoryMaintenanceTransaction(write: () => MaintenanceReceipt): MaintenanceReceipt {
    return this.runInTransaction(write);
  }

  private runInTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.savepointSeq += 1;
      const spName = `sp_${this.savepointSeq}`;
      this.db.exec(`SAVEPOINT ${spName}`);
      this.txDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${spName}`);
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
          this.db.exec(`RELEASE SAVEPOINT ${spName}`);
        } catch {
          // ignore savepoint rollback error
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure if already rolled back
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  private assertTurnBelongsToSession(sessionId: string, turnId: string): Turn {
    const row = this.db
      .prepare('SELECT * FROM turns WHERE id = ?')
      .get(turnId) as SqlRow | undefined;
    if (!row) {
      throw notFound('Turn', turnId);
    }
    const turn = mapTurnRow(row);
    if (turn.sessionId !== sessionId) {
      throw validationError(
        `轮次 ${turnId} 归属于会话 ${turn.sessionId}，禁止写入会话 ${sessionId}`,
      );
    }
    return turn;
  }

  private backupDatabaseBeforeMigration(nextVersion: number, stamp: string): void {
    if (this.dbPath === ':memory:' || !fs.existsSync(this.dbPath)) {
      return;
    }
    const backupPath = `${this.dbPath}.bak-pre-v${nextVersion}-${stamp}`;
    if (fs.existsSync(backupPath)) {
      return;
    }
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    if (nextVersion >= 19) {
      this.db.prepare('VACUUM INTO ?').run(backupPath);
    } else {
      fs.copyFileSync(this.dbPath, backupPath);
    }
  }

  private migrate(): void {
    // 先探测是否需要执行存量库迁移：若为存量磁盘库，事务外先做 WAL 检查点并按目标版本生成时间戳备份。
    let initialVersion = 0;
    const hasMigrationsTable = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get() as SqlRow | undefined;
    if (hasMigrationsTable) {
      const verRow = this.db
        .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
        .get() as SqlRow;
      initialVersion = Number(verRow.version ?? 0);
    }

    const targetSchemaVersion = 22;
    const upgradingExistingToV15 = initialVersion >= 1 && initialVersion < 15;
    if (initialVersion >= 1 && initialVersion < targetSchemaVersion) {
      const stamp = this.clock.nowIso().replace(/[:.]/g, '-');
      this.backupDatabaseBeforeMigration(targetSchemaVersion, stamp);
    }

    this.runInTransaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      const row = this.db
        .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
        .get() as SqlRow;
      let current = Number(row.version ?? 0);

      if (current < 1) {
        this.db.exec(MIGRATION_V1_SQL);
        // 新库直接带上 v16/v17/v18 表：存量迁移入口只服务已有数据的老库，
        // 新库跳过重建，但所有新表必须同样存在。
        this.db.exec(MIGRATION_V16_TEAM_TABLES_SQL);
        this.db.exec(MIGRATION_V17_SUBAGENT_TABLES_SQL);
        this.db.exec(MIGRATION_V18_MEMORY_TABLES_SQL);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(1, '001_initial', this.clock.nowIso());
        current = 1;
      }

      if (current < 2) {
        const columns = this.db
          .prepare('PRAGMA table_info(provider_configs)')
          .all() as SqlRow[];
        const existingCols = new Set(columns.map((c) => str(c.name)));
        const additions: Array<[string, string]> = [
          ['auth_mode', 'TEXT'],
          ['request_identity', 'TEXT'],
          ['preset_id', 'TEXT'],
          ['models_json', 'TEXT'],
        ];
        for (const [colName, colType] of additions) {
          if (!existingCols.has(colName)) {
            this.db.exec(`ALTER TABLE provider_configs ADD COLUMN ${colName} ${colType};`);
          }
        }
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(2, '002_provider_configs_ext', this.clock.nowIso());
        current = 2;
      }

      if (current < 3) {
        const columns = this.db
          .prepare('PRAGMA table_info(provider_configs)')
          .all() as SqlRow[];
        const existingCols = new Set(columns.map((c) => str(c.name)));
        if (!existingCols.has('model_options_json')) {
          this.db.exec('ALTER TABLE provider_configs ADD COLUMN model_options_json TEXT;');
        }
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(3, '003_provider_model_options', this.clock.nowIso());
        current = 3;
      }

      if (current < 4) {
        const columns = this.db
          .prepare('PRAGMA table_info(provider_configs)')
          .all() as SqlRow[];
        const existingCols = new Set(columns.map((c) => str(c.name)));
        for (const colName of ['faces_json', 'model_protocols_json']) {
          if (!existingCols.has(colName)) {
            this.db.exec(`ALTER TABLE provider_configs ADD COLUMN ${colName} TEXT;`);
          }
        }
        // DeepSeek 协议收敛：官方不是独立协议，旧 'deepseek' 行迁成原生三面（默认 Anthropic 面）。
        // 单用户测试数据可直接改造，不留旧格式兼容层。
        const deepseekFaces = [
          {
            protocol: 'anthropic',
            baseUrl: 'https://api.deepseek.com/anthropic',
            modelsUrl: 'https://api.deepseek.com/models',
            authMode: 'bearer',
            pathMode: 'versioned',
          },
          {
            protocol: 'openai-compatible',
            baseUrl: 'https://api.deepseek.com',
            modelsUrl: 'https://api.deepseek.com/models',
            authMode: 'bearer',
            pathMode: 'versioned',
          },
          {
            protocol: 'openai-responses',
            baseUrl: 'https://api.deepseek.com',
            modelsUrl: 'https://api.deepseek.com/models',
            authMode: 'bearer',
            pathMode: 'versioned',
          },
        ];
        const staleRows = this.db
          .prepare("SELECT id FROM provider_configs WHERE protocol = 'deepseek'")
          .all() as SqlRow[];
        for (const stale of staleRows) {
          this.db
            .prepare(
              `UPDATE provider_configs
                 SET protocol = ?, base_url = ?, auth_mode = ?, preset_id = ?, faces_json = ?
               WHERE id = ?`,
            )
            .run(
              'anthropic',
              'https://api.deepseek.com/anthropic',
              'bearer',
              'deepseek',
              JSON.stringify(deepseekFaces),
              str(stale.id),
            );
        }
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(4, '004_provider_faces_and_deepseek_convergence', this.clock.nowIso());
        current = 4;
      }

      if (current < 5) {
        // 文件内容快照：回滚所需的原字节备份（全类型，含二进制与删除）。
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS file_snapshots (
            change_id TEXT PRIMARY KEY,
            rel_path TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
        `);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(5, '005_file_snapshots', this.clock.nowIso());
        current = 5;
      }

      if (current < 6) {
        // 侧边对话：会话区分主/侧，侧边会话指向其主会话。
        // 存量行由 DEFAULT 'main' 承接，无需回填；parent_session_id 对主会话为 NULL。
        // 先确保表存在（历史库可能只记了版本、没有实际表），再按列探测补列。
        this.db.exec(SESSIONS_TABLE_SQL);
        const columns = this.db.prepare('PRAGMA table_info(sessions)').all() as SqlRow[];
        const existingCols = new Set(columns.map((c) => str(c.name)));
        if (!existingCols.has('kind')) {
          // CHECK 把「只允许 main/side」钉在存储边界；SQLite 的 ALTER TABLE 支持带 CHECK 的加列。
          this.db.exec(
            "ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'main' CHECK (kind IN ('main', 'side'));",
          );
        }
        if (!existingCols.has('parent_session_id')) {
          this.db.exec('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT;');
        }
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id, updated_at);',
        );
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(6, '006_session_kind_and_parent', this.clock.nowIso());
        current = 6;
      }

      if (current < 7) {
        // 消息附件：用户消息可携带图片/文本附件（只引用原路径，不复制文件）。
        // 旧库/测试库可能尚未建 messages 表：表不存在时跳过（新库由建表语句自带该列）。
        const columns = this.db.prepare('PRAGMA table_info(messages)').all() as SqlRow[];
        if (columns.length > 0) {
          const existingCols = new Set(columns.map((c) => str(c.name)));
          if (!existingCols.has('attachments_json')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN attachments_json TEXT;');
          }
        }
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(7, '007_message_attachments', this.clock.nowIso());
        current = 7;
      }

      if (current < 8) {
        // 会话级模型选择：侧边对话创建时继承父会话的 provider/model，之后可单独切换。
        // 存量行保持 NULL（表示跟随应用默认），无需回填。
        this.db.exec(SESSIONS_TABLE_SQL);
        const columns = this.db.prepare('PRAGMA table_info(sessions)').all() as SqlRow[];
        const existingCols = new Set(columns.map((c) => str(c.name)));
        for (const colName of ['provider_id', 'model_id']) {
          if (!existingCols.has(colName)) {
            this.db.exec(`ALTER TABLE sessions ADD COLUMN ${colName} TEXT;`);
          }
        }
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(8, '008_session_model_selection', this.clock.nowIso());
        current = 8;
      }

      if (current < 9) {
        // 输入台增强：会话工作模式、会话目标、结构化待办。
        // 待办单独成表（顺序即 seq），目标挂在会话行上（单目标，无需多表）。
        this.db.exec(SESSIONS_TABLE_SQL);
        const columns = this.db.prepare('PRAGMA table_info(sessions)').all() as SqlRow[];
        const existingCols = new Set(columns.map((c) => str(c.name)));
        if (!existingCols.has('work_mode')) {
          this.db.exec(
            "ALTER TABLE sessions ADD COLUMN work_mode TEXT NOT NULL DEFAULT 'chat';",
          );
        }
        if (!existingCols.has('goal_json')) {
          this.db.exec('ALTER TABLE sessions ADD COLUMN goal_json TEXT;');
        }
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS session_todos (
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            seq INTEGER NOT NULL,
            id TEXT NOT NULL,
            content TEXT NOT NULL,
            status TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (session_id, seq)
          );
        `);
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS idx_session_todos ON session_todos(session_id, seq);',
        );
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(9, '009_composer_work_mode_goal_todos', this.clock.nowIso());
        current = 9;
      }

      if (current < 10) {
        // GenUI 面板状态：只存开/关与交互态，内容靠消息重放重建（避免双份真源）。
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS session_genui_panels (
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            panel_id TEXT NOT NULL,
            state_json TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (session_id, panel_id)
          );
        `);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(10, '010_genui_panels', this.clock.nowIso());
        current = 10;
      }

      if (current < 11) {
        // 消息队列：运行中发送的消息排队，本轮结束后依次发出。
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS message_queue (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            seq INTEGER NOT NULL,
            text TEXT NOT NULL,
            attachments_json TEXT,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_message_queue_session
            ON message_queue(session_id, seq ASC);
        `);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(11, '011_message_queue', this.clock.nowIso());
        current = 11;
      }

      if (current < 12) {
        // 队列消息的投递方式：queue = 本轮结束后发出；inject = 在工具步之间插进当前轮。
        // 没有这一列时两者无法区分，插话钩子会把用户排队的消息也当插话吃掉。
        this.db.exec(`
          ALTER TABLE message_queue ADD COLUMN mode TEXT NOT NULL DEFAULT 'queue';
        `);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(12, '012_message_queue_mode', this.clock.nowIso());
        current = 12;
      }

      if (current < 13) {
        // 消息可见性：internal = 由界面动作合成的内部输入（如 GenUI 按钮回传），
        // 模型必须看到它，但用户不该在会话里看到一条「自己发过」的源码气泡。
        // 旧库/测试库可能尚未建 messages 表：表不存在时跳过（新库建表语句自带该列）。
        const messageColumns = this.db.prepare('PRAGMA table_info(messages)').all() as SqlRow[];
        if (messageColumns.length > 0) {
          const existingMessageCols = new Set(messageColumns.map((c) => str(c.name)));
          if (!existingMessageCols.has('visibility')) {
            this.db.exec(
              "ALTER TABLE messages ADD COLUMN visibility TEXT NOT NULL DEFAULT 'visible';",
            );
          }
        }
        // 助手消息反馈：可空（null 表示撤销），一条消息至多一个状态。
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS message_feedback (
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            message_id TEXT NOT NULL,
            feedback TEXT NOT NULL CHECK (feedback IN ('like', 'dislike')),
            updated_at TEXT NOT NULL,
            PRIMARY KEY (session_id, message_id)
          );
        `);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(13, '013_message_visibility_and_feedback', this.clock.nowIso());
        current = 13;
      }

      if (current < 14) {
        /**
         * v14 · 会话组织与软删（2026-11-19）。
         *
         * 为什么必须软删：sessions 的子表全是 `ON DELETE CASCADE`（turns / messages /
         * run_events / usage_records / approval_audits / file_changes / session_leases /
         * session_todos / session_genui_panels / message_queue / message_feedback），
         * 硬删会把审批审计与用量计费一起抹掉；file_snapshots 无 session 外键，
         * 硬删还会留孤儿。所以删除只置 `deleted_at`，列表查询过滤。
         *
         * 照 v9/v13 的模板：先兜底建表 → PRAGMA 探测列 → 缺列才 ALTER → 记版本。
         */
        this.db.exec(SESSIONS_TABLE_SQL);
        const sessionColumns = this.db.prepare('PRAGMA table_info(sessions)').all() as SqlRow[];
        const existingSessionCols = new Set(sessionColumns.map((c) => str(c.name)));
        const addColumn = (name: string, ddl: string): void => {
          if (!existingSessionCols.has(name)) {
            this.db.exec(`ALTER TABLE sessions ADD COLUMN ${ddl};`);
          }
        };
        // 归档时间：非空即已归档（可取消归档，清空即可）
        addColumn('archived_at', 'archived_at TEXT');
        // 置顶时间：非空即置顶，列表按它降序排在最前
        addColumn('pinned_at', 'pinned_at TEXT');
        // 星标时间：非空即星标
        addColumn('starred_at', 'starred_at TEXT');
        // 自建分组归属：指向 session_sections，删组时置空（不级联删会话）
        addColumn('section_id', 'section_id TEXT');
        // 软删标记：非空即已删，所有列表查询必须过滤
        addColumn('deleted_at', 'deleted_at TEXT');

        // 自建分组：project_id 为空表示全局分组（跨项目共用）
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS session_sections (
            id TEXT PRIMARY KEY,
            project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
            name TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `);
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS idx_sessions_archived ON sessions(archived_at);',
        );
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS idx_sessions_section ON sessions(section_id);',
        );
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS idx_sessions_deleted ON sessions(deleted_at);',
        );

        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(14, '014_session_org_and_soft_delete', this.clock.nowIso());
        current = 14;
      }

      if (current < 15) {
        /**
         * v15 · 流式事件瘦身与辅助用量兼容（2026-11-20，UX-15 / UX-16）。
         *
         * 1. 清理历史逐词 `message.delta` 事件（此前占正式库 97%+ 体积，后续改纯内存广播 + 节流快照）；
         * 2. 移除与 `UNIQUE(session_id, seq)` 完全重复的 `idx_run_events_session_seq` 索引；
         * 3. 重建 `usage_records` 允许 `session_id` / `turn_id` 为空，使会话内与新建会话页的润色等
         *    辅助调用（`role='auxiliary'`）可真实入账，同时保留会话删除级联清理。
         * 先按 `sqlite_master` 探测表是否存在，兼容只含部分表的极简历史迁移测试库。
         */
        const hasRunEventsTable = Boolean(
          this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_events'")
            .get(),
        );
        if (hasRunEventsTable) {
          this.db.prepare("DELETE FROM run_events WHERE type = 'message.delta'").run();
        }
        this.db.exec('DROP INDEX IF EXISTS idx_run_events_session_seq;');

        const hasUsageRecordsTable = Boolean(
          this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_records'")
            .get(),
        );
        if (hasUsageRecordsTable) {
          this.db.exec(`
            CREATE TABLE IF NOT EXISTS usage_records_v15 (
              id TEXT PRIMARY KEY,
              call_id TEXT NOT NULL,
              session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
              turn_id TEXT,
              role TEXT NOT NULL,
              provider_id TEXT NOT NULL,
              model_id TEXT NOT NULL,
              status TEXT NOT NULL,
              input_tokens INTEGER,
              uncached_input_tokens INTEGER,
              output_tokens INTEGER,
              cache_read_tokens INTEGER,
              cache_write_tokens INTEGER,
              reasoning_tokens INTEGER,
              total_tokens INTEGER,
              cache_inclusion TEXT,
              output_duration_ms REAL,
              total_duration_ms REAL,
              context_input_tokens INTEGER,
              context_window_tokens INTEGER,
              created_at TEXT NOT NULL,
              UNIQUE(session_id, call_id),
              FOREIGN KEY (session_id, turn_id) REFERENCES turns(session_id, id) ON DELETE CASCADE
            );
            INSERT INTO usage_records_v15 (
              id, call_id, session_id, turn_id, role, provider_id, model_id, status,
              input_tokens, uncached_input_tokens, output_tokens, cache_read_tokens,
              cache_write_tokens, reasoning_tokens, total_tokens, cache_inclusion,
              output_duration_ms, total_duration_ms, context_input_tokens,
              context_window_tokens, created_at
            )
            SELECT
              id, call_id, session_id, turn_id, role, provider_id, model_id, status,
              input_tokens, uncached_input_tokens, output_tokens, cache_read_tokens,
              cache_write_tokens, reasoning_tokens, total_tokens, cache_inclusion,
              output_duration_ms, total_duration_ms, context_input_tokens,
              context_window_tokens, created_at
            FROM usage_records;
            DROP TABLE usage_records;
            ALTER TABLE usage_records_v15 RENAME TO usage_records;
            CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_records(session_id, created_at);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_global_call_id ON usage_records(call_id) WHERE session_id IS NULL;
          `);
        }
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(15, '015_prune_delta_events_and_aux_usage', this.clock.nowIso());
        current = 15;
      }

      this.schemaVersion = current;
    });

    /**
     * v16 · Team 团队 + sessions.kind 扩 'member'（2026-11-20，复核 P0-1 重大修订）。
     * 必须走独立迁移入口：sessions 被 11 张子表 ON DELETE CASCADE 引用，
     * 在外键开启的事务内直接 DROP 会级联清空全部聊天/轮次/用量/审计——绝对禁止照 v15 子表先例做。
     */
    if (this.schemaVersion < 16) {
      this.migrateV16Team();
    }

    if (this.schemaVersion < 17) {
      this.migrateV17Subagents();
    }

    if (this.schemaVersion < 18) {
      this.migrateV18Memory();
    }
    if (this.schemaVersion < 19) {
      this.migrateV19Collaboration();
    }
    if (this.schemaVersion < 20) {
      this.migrateV20TeamRevisions();
    }
    if (this.schemaVersion < 21) {
      this.migrateV21MessageRequests();
    }
    if (this.schemaVersion < 22) {
      this.migrateV22TimersNotesAndSearch();
    }

    // VACUUM 必须在事务外执行，用于回收删除历史 message.delta 后释放的磁盘空页。
    if (upgradingExistingToV15) {
      this.db.exec('VACUUM;');
      if (this.dbPath !== ':memory:') {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    }
  }

  /**
   * v16 独立迁移入口（12 步法，事务边界钉死）：
   * ① 事务外 PRAGMA foreign_keys=OFF（事务内改此开关是 no-op，必须在 BEGIN 之前）
   * ② BEGIN → ③ 按全列 DDL 建 sessions_new（SESSIONS_TABLE_SQL 真源，含 v9 goal_json 与 v14 5 列）
   * ④ 拷数据（按新旧表实际列交集，历史极简库缺的列由新表默认值承接）
   * ⑤ DROP 旧表（FK OFF 下不触发任何级联）→ ⑥ RENAME → ⑦ 重建 5 个索引
   * ⑧ 建 7 张 team_* 新表 → ⑨ PRAGMA foreign_key_check 必须零违规（违规即 ROLLBACK 保住原库）
   * ⑩ 记版本 → ⑪ COMMIT → ⑫ 事务外 FK ON（finally 保证失败路径也恢复）。
   */
  private migrateV16Team(): void {
    const hasSessions = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        .get(),
    );

    this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.runInTransaction(() => {
        if (hasSessions) {
          // sessions_new 与真源常量逐字同源，只换表名（防止两份 DDL 漂移）。
          const sessionsNewSql = SESSIONS_TABLE_SQL.replace(
            'CREATE TABLE IF NOT EXISTS sessions (',
            'CREATE TABLE sessions_new (',
          );
          this.db.exec(sessionsNewSql);
          const oldCols = (
            this.db.prepare('PRAGMA table_info(sessions)').all() as SqlRow[]
          ).map((c) => str(c.name));
          const newCols = (
            this.db.prepare('PRAGMA table_info(sessions_new)').all() as SqlRow[]
          ).map((c) => str(c.name));
          const cols = newCols.filter((c) => oldCols.includes(c));
          if (!cols.includes('id')) {
            throw validationError('v16 迁移前置失败：sessions 表缺少 id 列');
          }
          const colList = cols.join(', ');
          this.db.exec(
            `INSERT INTO sessions_new (${colList}) SELECT ${colList} FROM sessions;`,
          );
          this.db.exec('DROP TABLE sessions;');
          this.db.exec('ALTER TABLE sessions_new RENAME TO sessions;');
          this.db.exec(SESSIONS_INDEX_SQL);
        }
        // 7 张 team_* 表与校验必须在分支外：极简历史库（有 schema_migrations 但无 sessions）
        // 也不能出现「记了 v16 却没有 team 表」的半形态，两条路径形态必须统一。
        this.db.exec(MIGRATION_V16_TEAM_TABLES_SQL);

        const violations = this.db.prepare('PRAGMA foreign_key_check').all() as SqlRow[];
        if (violations.length > 0) {
          throw validationError(
            `v16 迁移外键校验失败（${violations.length} 条违规），已回滚保留原库：${JSON.stringify(violations.slice(0, 5))}`,
          );
        }
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(16, '016_team_tables_and_member_kind', this.clock.nowIso());
        this.schemaVersion = 16;
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  /**
   * v17 独立迁移入口（沿用 v16 12 步规范）：
   * ① 事务外 PRAGMA foreign_keys=OFF
   * ② BEGIN → ③ 按全列 DDL 建 sessions_new（含 kind IN ('main','side','member','subagent')）
   * ④ 拷数据 → ⑤ DROP 旧表 → ⑥ RENAME → ⑦ 重建 5 个索引
   * ⑧ 建 subagent_runs 表及索引 → ⑨ PRAGMA foreign_key_check 零违规（违规即 ROLLBACK）
   * ⑩ 记版本 17 → ⑪ COMMIT → ⑫ 事务外 FK ON。
   */
  private migrateV17Subagents(): void {
    const hasSessions = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        .get(),
    );

    this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.runInTransaction(() => {
        if (hasSessions) {
          const sessionsNewSql = SESSIONS_TABLE_SQL.replace(
            'CREATE TABLE IF NOT EXISTS sessions (',
            'CREATE TABLE sessions_new (',
          );
          this.db.exec(sessionsNewSql);
          const oldCols = (
            this.db.prepare('PRAGMA table_info(sessions)').all() as SqlRow[]
          ).map((c) => str(c.name));
          const newCols = (
            this.db.prepare('PRAGMA table_info(sessions_new)').all() as SqlRow[]
          ).map((c) => str(c.name));
          const cols = newCols.filter((c) => oldCols.includes(c));
          if (!cols.includes('id')) {
            throw validationError('v17 迁移前置失败：sessions 表缺少 id 列');
          }
          const colList = cols.join(', ');
          this.db.exec(
            `INSERT INTO sessions_new (${colList}) SELECT ${colList} FROM sessions;`,
          );
          this.db.exec('DROP TABLE sessions;');
          this.db.exec('ALTER TABLE sessions_new RENAME TO sessions;');
          this.db.exec(SESSIONS_INDEX_SQL);
        }

        this.db.exec(MIGRATION_V17_SUBAGENT_TABLES_SQL);

        const violations = this.db.prepare('PRAGMA foreign_key_check').all() as SqlRow[];
        if (violations.length > 0) {
          throw validationError(
            `v17 迁移外键校验失败（${violations.length} 条违规），已回滚保留原库：${JSON.stringify(violations.slice(0, 5))}`,
          );
        }
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(17, '017_subagent_runs_and_kind', this.clock.nowIso());
        this.schemaVersion = 17;
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  /**
   * v18 独立迁移入口：只建记忆系统 5 张表、索引与默认配置单行，不重建或改动 sessions / messages / turns。
   */
  private migrateV18Memory(): void {
    this.runInTransaction(() => {
      this.db.exec(MIGRATION_V18_MEMORY_TABLES_SQL);
      const now = this.clock.nowIso();
      this.db
        .prepare(
          `INSERT OR IGNORE INTO memory_config (
            id, dream_enabled, dream_idle_minutes,
            auto_extract_profile_enabled, auto_reflect_enabled, updated_at
          ) VALUES (1, 0, 15, 1, 1, ?)`,
        )
        .run(now);
      this.db
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(18, '018_memory_system', now);
      this.schemaVersion = 18;
    });
  }
  private migrateV19Collaboration(): void {
    this.runInTransaction(() => {
      const columns = (table: string): Set<string> => new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as SqlRow[]).map((row) => str(row.name)),
      );
      if (!columns('team_templates').has('scope_json')) {
        this.db.exec(`ALTER TABLE team_templates ADD COLUMN scope_json TEXT NOT NULL DEFAULT '{"kind":"global"}';`);
      }
      if (!columns('team_members').has('collaboration_json')) {
        this.db.exec('ALTER TABLE team_members ADD COLUMN collaboration_json TEXT;');
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS collaboration_profiles (
          id TEXT PRIMARY KEY,
          source_scope TEXT NOT NULL CHECK (source_scope IN ('project', 'global')),
          workspace_root TEXT NOT NULL,
          slug TEXT NOT NULL,
          scope_json TEXT NOT NULL,
          tags_json TEXT NOT NULL,
          provider_id TEXT,
          UNIQUE (source_scope, workspace_root, slug)
        );
        CREATE TABLE IF NOT EXISTS collaboration_starts (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          team_id TEXT REFERENCES teams(id) ON DELETE CASCADE,
          intent_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('preparing', 'ready', 'failed')),
          error TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_collaboration_starts_team ON collaboration_starts(team_id);
      `);
      this.db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(19, '019_collaboration_scopes', this.clock.nowIso());
      this.schemaVersion = 19;
    });
  }

  /**
   * v20 · 持久队伍修订号。
   *
   * 为什么需要：持久队伍是两个窗口都可能编辑的共享定义，原来保存是无条件 UPDATE，
   * 后写者会静默覆盖先写者。加整数修订号后，保存必须带「我看到的版本」，
   * 版本不符就拒绝并让界面重新加载最新名单——宁可让用户重看一眼，也不静默吃掉别人的改动。
   *
   * 老行统一置 1（它们本来就没有版本概念），之后每次保存 +1。
   */
  private migrateV20TeamRevisions(): void {
    this.runInTransaction(() => {
      // 与 v21 同一条约束：缺表说明这个库没被完整初始化过，不许把版本盖上去
      // （盖了之后表建好也不会再补 revision，队伍保存从此只能无条件覆盖）。
      const hasTeamTemplates = Boolean(
        this.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_templates'")
          .get(),
      );
      if (!hasTeamTemplates) return;
      const columns = new Set(
        (this.db.prepare('PRAGMA table_info(team_templates)').all() as SqlRow[]).map((row) => str(row.name)),
      );
      if (!columns.has('revision')) {
        this.db.exec('ALTER TABLE team_templates ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;');
      }
      this.db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(20, '020_team_template_revisions', this.clock.nowIso());
      this.schemaVersion = 20;
    });
  }

  /**
   * v21 · 首发请求标识。
   *
   * 为什么需要：组队成功后紧接着要发首条消息，两件事各带各的请求标识时，
   * 「组队已成功、发送也受理了、但回执没回来」这一格会让人重试，于是同一条需求发出两遍。
   * 把调用方的请求标识落在用户消息行上（唯一索引兜底），重试时直接认回那一条。
   *
   * 只加列不加表：标识本来就属于这一次消息，跟着消息行走完生命周期最省事。
   * 索引是 PARTIAL 的——绝大多数消息没有标识，不该为此付出唯一索引的写入代价。
   */
  private migrateV21MessageRequests(): void {
    this.runInTransaction(() => {
      /**
       * 缺表就**不记版本**地跳过。
       *
       * 这类库（只建了 schema_migrations 与 providers 的极简 fixture、或被手工裁过的库）
       * 从没完整初始化过。若在这里把版本盖成 21，之后表建好了也不会再补 request_id，
       * 而所有写消息的路径会撞 no such table——一个静默的、不可自愈的半形态。
       * 宁可留在 20，等表就绪后重跑。
       */
      const hasMessages = Boolean(
        this.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages'")
          .get(),
      );
      if (!hasMessages) return;
      const columns = new Set(
        (this.db.prepare('PRAGMA table_info(messages)').all() as SqlRow[]).map((row) => str(row.name)),
      );
      if (!columns.has('request_id')) {
        this.db.exec('ALTER TABLE messages ADD COLUMN request_id TEXT;');
      }
      this.db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_request ON messages(request_id) WHERE request_id IS NOT NULL;',
      );
      this.db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(21, '021_message_requests', this.clock.nowIso());
      this.schemaVersion = 21;
    });
  }

  /**
   * v22 · 主会话定时器、便签纸条墙与跨会话全文检索。
   *
   * 三张表都是**新表**，不改动任何既有列，因此对老库天然向后兼容：
   * 升级后旧代码路径一行都不用改，新功能不启用就等于不存在。
   *
   * 缺 `sessions` / `messages` 就**不记版本**地跳过（与 v20/v21 同一条约束）：
   * 极简 fixture 库（只建了 schema_migrations 与 providers）从没完整初始化过，
   * 在这里把版本盖成 22，等表就绪后三张表就再也不会补建——那是一个静默的、
   * 不可自愈的半形态。宁可留在 21，等表就绪后重跑。
   */
  private migrateV22TimersNotesAndSearch(): void {
    this.runInTransaction(() => {
      const hasSessions = Boolean(
        this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get(),
      );
      const hasMessages = Boolean(
        this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get(),
      );
      if (!hasSessions || !hasMessages) return;

      this.db.exec(MIGRATION_V22_TABLES_SQL);

      // 回填历史消息：只索引用户可见且已写完的消息，
      // 与写入路径同一条口径（见 syncMessageFts），避免升级后搜不到旧对话。
      const rows = this.db
        .prepare(
          `SELECT id, session_id, role, content FROM messages
           WHERE status != 'running' AND visibility = 'visible'`,
        )
        .all() as SqlRow[];
      const insert = this.db.prepare(
        'INSERT INTO messages_fts (message_id, session_id, role, tokenized_content) VALUES (?, ?, ?, ?)',
      );
      for (const row of rows) {
        const tokenized = tokenizeForFts(str(row.content));
        if (tokenized.length > 0) insert.run(str(row.id), str(row.session_id), str(row.role), tokenized);
      }

      this.db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(22, '022_timers_notes_and_search', this.clock.nowIso());
      this.schemaVersion = 22;
    });
  }

  /**
   * 把一条消息同步进全文索引（幂等：先删后插）。
   *
   * **流式写放大防线**：只索引 `status !== 'running'` 且 `visibility === 'visible'` 的消息。
   * 流式期间每 1.2s 落一次盘，若每次都重建索引行，一次长回答会写出上百条索引行——
   * 那是纯粹的写放大，而中间态本来就没人搜。
   */
  private syncMessageFts(message: {
    id: string;
    sessionId: string;
    role: string;
    content: string;
    status: string;
    visibility?: string | null;
  }): void {
    if (message.status === 'running' || message.visibility === 'internal') return;
    this.db.prepare('DELETE FROM messages_fts WHERE message_id = ?').run(message.id);
    const tokenized = tokenizeForFts(message.content);
    // 空内容（纯标点/空白）不建索引行：搜不出来也不该占一行。
    if (tokenized.length === 0) return;
    this.db
      .prepare('INSERT INTO messages_fts (message_id, session_id, role, tokenized_content) VALUES (?, ?, ?, ?)')
      .run(message.id, message.sessionId, message.role, tokenized);
  }

  /**
   * 跨会话全文检索（B3-6 的存储侧）。
   *
   * `raw` 切不出任何词时返回空数组——FTS5 对空 MATCH 是语法错误，不是「无结果」。
   * 项目与时间过滤走 `messages` 表 JOIN：过滤条件不进入 FTS 索引，
   * 避免为「按项目搜」再建一套索引。
   */
  searchMessages(raw: string, options: MessageSearchOptions = {}): MessageSearchHit[] {
    const match = buildFtsMatchQuery(raw);
    if (match === null) return [];
    /**
     * 三条过滤是硬契约（缺一条就是隐私泄漏）：
     * - `deleted_at IS NULL`：软删的会话用户随时能恢复，内容不该继续被搜出来；
     * - `archived_at IS NULL`：归档是「收起来」，不是「还要能找到」；
     * - `visibility = 'visible'`：内部消息（界面动作合成的输入）不该出现在搜索里。
     *
     * 前两条走 `sessions` 表，第三条走 `messages` 表——索引表本身不存这些列。
     */
    const clauses = [
      'f.tokenized_content MATCH ?',
      "s.kind = 'main'",
      's.deleted_at IS NULL',
      's.archived_at IS NULL',
      "m.visibility = 'visible'",
    ];
    const params: Array<string | number> = [match];
    if (options.projectId) {
      clauses.push('s.project_id = ?');
      params.push(options.projectId);
    }
    if (options.since) {
      clauses.push('m.created_at >= ?');
      params.push(options.since);
    }
    if (options.until) {
      clauses.push('m.created_at <= ?');
      params.push(options.until);
    }
    params.push(options.limit ?? 50);
    const rows = this.db
      .prepare(
        `SELECT f.message_id, f.session_id, f.role, m.content, m.created_at, s.title
         FROM messages_fts f
         JOIN messages m ON m.id = f.message_id
         JOIN sessions s ON s.id = f.session_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY m.created_at DESC
         LIMIT ?`,
      )
      .all(...params) as SqlRow[];
    return rows.map((row) => ({
      messageId: str(row.message_id),
      sessionId: str(row.session_id),
      sessionTitle: str(row.title),
      role: str(row.role),
      snippet: str(row.content),
      createdAt: str(row.created_at),
    }));
  }

  /**
   * 按标题搜会话（与消息正文搜索并列，供侧栏分两段展示）。
   *
   * 同样过滤软删与归档：标题命中一个已经删掉的会话，点进去是空。
   * 标题没有 FTS 索引（会话数远少于消息数，`LIKE` 足够），不为此再建一张虚表。
   */
  searchSessionTitles(raw: string, options: MessageSearchOptions = {}): SessionTitleHit[] {
    const keyword = raw.trim();
    if (keyword.length === 0) return [];
    const escaped = keyword.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const clauses = ["kind = 'main'", 'deleted_at IS NULL', 'archived_at IS NULL', "title LIKE ? ESCAPE '\\'"];
    const params: Array<string | number> = [`%${escaped}%`];
    if (options.projectId) {
      clauses.push('project_id = ?');
      params.push(options.projectId);
    }
    params.push(options.limit ?? 20);
    const rows = this.db
      .prepare(
        `SELECT id, title, project_id, updated_at FROM sessions
         WHERE ${clauses.join(' AND ')}
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(...params) as SqlRow[];
    return rows.map((row) => ({
      sessionId: str(row.id),
      title: str(row.title),
      projectId: nullableStr(row.project_id),
      updatedAt: str(row.updated_at),
    }));
  }

  // ---------------------------------------------------------------- 便签纸条墙（M12-2）

  /**
   * 置顶（图钉）的便签 id 列表，存在 `app_state` 的固定键里。
   *
   * 为什么不在 `scratchpad_notes` 加 `pinned` 列：v22 的 DDL 已在包 3 提交，
   * 而包 4–8 不得再升版本号——加列必须走新迁移，否则老库升级后这列永远不存在。
   * 置顶是一个**小集合**（用户钉住的少数几张），放 `app_state` 与
   * `session:worktree:` / `session:goalCheckpoint:` 是同一套零改表做法。
   */
  private static readonly SCRATCHPAD_PINNED_KEY = 'scratchpad:pinned';

  private readPinnedNoteIds(): Set<string> {
    const raw = this.getAppState(SqliteStorage.SCRATCHPAD_PINNED_KEY);
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((id): id is string => typeof id === 'string' && id.length > 0));
  }

  private writePinnedNoteIds(ids: Set<string>): void {
    this.setAppState(SqliteStorage.SCRATCHPAD_PINNED_KEY, [...ids]);
  }

  /**
   * 读便签。`archived` 决定看哪一侧：桌面（未归档）或归档箱。
   *
   * 排序是硬契约：**置顶在前**，同组按 `sort_order` 升序，再按创建时间兜底。
   * 用户拖动换序改的是 `sort_order`，不改 `created_at`——否则新建一张便签
   * 就会把刚排好的顺序冲掉。
   *
   * 置顶在 SQL 之外合并：它存在 `app_state` 里（见上），不在本表的列上。
   */
  listScratchpadNotes(archived: boolean): ScratchpadNote[] {
    const pinned = this.readPinnedNoteIds();
    const rows = this.db
      .prepare(
        `SELECT * FROM scratchpad_notes
         WHERE archived_at IS ${archived ? 'NOT NULL' : 'NULL'}
         ORDER BY sort_order ASC, created_at ASC`,
      )
      .all() as SqlRow[];
    const notes = rows.map((row) => {
      const note = mapScratchpadNoteRow(row);
      return { ...note, pinned: pinned.has(note.id) };
    });
    // 稳定分组：置顶在前，两组内部各自保持 sort_order 顺序。
    return [...notes.filter((note) => note.pinned), ...notes.filter((note) => !note.pinned)];
  }

  getScratchpadNote(noteId: string): ScratchpadNote | null {
    const row = this.db.prepare('SELECT * FROM scratchpad_notes WHERE id = ?').get(noteId) as SqlRow | undefined;
    if (!row) return null;
    const note = mapScratchpadNoteRow(row);
    return { ...note, pinned: this.readPinnedNoteIds().has(note.id) };
  }

  /** 新建或更新便签；返回落库后的真实行。 */
  saveScratchpadNote(input: SaveScratchpadNoteInput): ScratchpadNote {
    return this.runInTransaction(() => {
      const now = this.clock.nowIso();
      const content = input.content;
      const pinnedIds = this.readPinnedNoteIds();
      if (input.id) {
        const existing = this.getScratchpadNote(input.id);
        if (!existing) throw notFound('ScratchpadNote', input.id);
        this.db
          .prepare(
            `UPDATE scratchpad_notes
             SET content = ?, color = ?, archived_at = ?, sort_order = ?,
                 project_id = ?, session_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            content,
            input.color ?? existing.color,
            input.archived === undefined
              ? existing.archivedAt
              : input.archived ? (existing.archivedAt ?? now) : null,
            input.sortOrder ?? existing.sortOrder,
            input.projectId === undefined ? existing.projectId : input.projectId,
            input.sessionId === undefined ? existing.sessionId : input.sessionId,
            now,
            input.id,
          );
        if (input.pinned !== undefined) {
          if (input.pinned) pinnedIds.add(input.id);
          else pinnedIds.delete(input.id);
          this.writePinnedNoteIds(pinnedIds);
        }
        return this.getScratchpadNote(input.id)!;
      }
      const id = newId('note');
      this.db
        .prepare(
          `INSERT INTO scratchpad_notes (
            id, content, color, archived_at, sort_order,
            project_id, session_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          content,
          input.color ?? DEFAULT_SCRATCHPAD_COLOR,
          input.archived ? now : null,
          input.sortOrder ?? 0,
          input.projectId ?? null,
          input.sessionId ?? null,
          now,
          now,
        );
      if (input.pinned === true) {
        pinnedIds.add(id);
        this.writePinnedNoteIds(pinnedIds);
      }
      return this.getScratchpadNote(id)!;
    });
  }

  /**
   * 永久删除一张便签（界面已用 ModalDialog 确认过）。
   *
   * 顺手把置顶集合里的 id 清掉：否则集合会攒一堆指向已删便签的死 id，
   * 下次读便签时白做一轮匹配。
   */
  deleteScratchpadNote(noteId: string): boolean {
    return this.runInTransaction(() => {
      const info = this.db.prepare('DELETE FROM scratchpad_notes WHERE id = ?').run(noteId);
      const pinnedIds = this.readPinnedNoteIds();
      if (pinnedIds.delete(noteId)) this.writePinnedNoteIds(pinnedIds);
      return Number(info.changes) > 0;
    });
  }

  // ---------------------------------------------------------------- 主会话定时器（M12-1）

  /**
   * 登记一个主会话定时器。
   *
   * 一个会话同一时刻只允许一个 `pending` 定时器：模型连定两个闹钟时，第二个会顶掉第一个，
   * 而用户看到的倒计时条只能显示一个——两个并存必然有一个是「看不见也撤不掉」的隐形闹钟。
   */
  createSessionTimer(input: {
    sessionId: string;
    prompt: string;
    reason?: string | null;
    fireAt: string;
    timerCondition?: string;
    cancelToken?: string | null;
  }): SessionTimer {
    return this.runInTransaction(() => {
      const now = this.clock.nowIso();
      const id = newId('st');
      // 旧 pending 标 cancelled 而不是删除：留痕才能解释「为什么到点没响」。
      this.db
        .prepare("UPDATE session_timers SET status = 'cancelled', updated_at = ? WHERE session_id = ? AND status = 'pending'")
        .run(now, input.sessionId);
      this.db
        .prepare(
          `INSERT INTO session_timers (
            id, session_id, kind, status, prompt, reason, fire_at,
            cron_expr, max_iterations, exact_timing, cancel_token,
            created_at, updated_at
          ) VALUES (?, ?, 'once', 'pending', ?, ?, ?, NULL, NULL, 0, ?, ?, ?)`,
        )
        .run(
          id,
          input.sessionId,
          input.prompt,
          input.reason ?? null,
          input.fireAt,
          // 取消条件与来源 id 合并存一列（见 v22-schema 注释）。
          input.timerCondition ?? 'never',
          now,
          now,
        );
      return this.requireSessionTimer(id);
    });
  }

  private requireSessionTimer(timerId: string): SessionTimer {
    const timer = this.getSessionTimer(timerId);
    if (!timer) throw notFound('SessionTimer', timerId);
    return timer;
  }

  getSessionTimer(timerId: string): SessionTimer | null {
    const row = this.db.prepare('SELECT * FROM session_timers WHERE id = ?').get(timerId) as SqlRow | undefined;
    return row ? mapSessionTimerRow(row) : null;
  }

  /** 某会话的定时器（新的在前）；界面倒计时条与 `manage_task` 都用它。 */
  listSessionTimers(sessionId: string): SessionTimer[] {
    const rows = this.db
      .prepare('SELECT * FROM session_timers WHERE session_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(sessionId) as SqlRow[];
    return rows.map(mapSessionTimerRow);
  }

  /** 会话当前待触发的定时器（最多一个）；没有则 null。 */
  getPendingSessionTimer(sessionId: string): SessionTimer | null {
    const row = this.db
      .prepare("SELECT * FROM session_timers WHERE session_id = ? AND status = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(sessionId) as SqlRow | undefined;
    return row ? mapSessionTimerRow(row) : null;
  }

  /** 到点扫描：跨会话取所有 `pending` 且 `fire_at <= now` 的定时器。 */
  listDueSessionTimers(nowIso: string): SessionTimer[] {
    const rows = this.db
      .prepare("SELECT * FROM session_timers WHERE status = 'pending' AND fire_at <= ? ORDER BY fire_at ASC")
      .all(nowIso) as SqlRow[];
    return rows.map(mapSessionTimerRow);
  }

  /** 重启巡检：跨会话取所有仍是 `pending` 的定时器（用来判是否过期）。 */
  listPendingSessionTimers(): SessionTimer[] {
    const rows = this.db
      .prepare("SELECT * FROM session_timers WHERE status = 'pending' ORDER BY fire_at ASC")
      .all() as SqlRow[];
    return rows.map(mapSessionTimerRow);
  }

  /**
   * 改状态。
   *
   * 只允许从 `pending` 转出：已 `fired` / `cancelled` / `expired` 的定时器再被改一次，
   * 等于让「已响过的闹钟」复活或让「已取消的闹钟」被记成响过。
   */
  updateSessionTimerStatus(timerId: string, status: SessionTimerStatus): SessionTimer {
    return this.runInTransaction(() => {
      const existing = this.requireSessionTimer(timerId);
      if (existing.status !== 'pending') return existing;
      this.db
        .prepare('UPDATE session_timers SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, this.clock.nowIso(), timerId);
      return this.requireSessionTimer(timerId);
    });
  }

  /**
   * 按取消条件收敛会话的 pending 定时器。
   *
   * `senderId` 非空时只取消 `cancel_token` 精确等于它的定时器；为空表示用户主动介入，
   * 取消 `any` 与 `never`（用户自己发话了，模型定的闹钟就失去意义）。
   * 返回被取消的定时器，调用方据此清理内存句柄。
   */
  cancelSessionTimersByCondition(sessionId: string, senderId: string | null): SessionTimer[] {
    return this.runInTransaction(() => {
      const now = this.clock.nowIso();
      const pending = this.db
        .prepare("SELECT * FROM session_timers WHERE session_id = ? AND status = 'pending'")
        .all(sessionId) as SqlRow[];
      const cancelled: SessionTimer[] = [];
      for (const row of pending) {
        const timer = mapSessionTimerRow(row);
        /**
         * 分流（与 `never` 语义强相关，判错就是「用户一发话所有闹钟全没了」）：
         * - `senderId` 非空 = 某个来源回调到了 → 只取消 `any` 条件里**就是它**的那个；
         * - `senderId` 为 null = 用户主动发话 → 只取消 `any`，**绝不取消 `never`**。
         *
         * `never` 的字面意思是「只有到点才醒」：用户发条消息不代表模型当初等的
         * 那件事已经不需要再复查了。把它一起取消，等于把 `never` 降级成 `any`。
         */
        const matched = senderId === null
          ? timer.timerCondition === 'any'
          : timer.timerCondition === senderId;
        if (!matched) continue;
        this.db.prepare("UPDATE session_timers SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now, timer.id);
        cancelled.push({ ...timer, status: 'cancelled', updatedAt: now });
      }
      return cancelled;
    });
  }

  /** 按调用方请求标识认回已受理的那条用户消息；没有就返回 null。 */
  findMessageByRequestId(requestId: string): Message | null {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE request_id = ? AND role = 'user'")
      .get(requestId) as SqlRow | undefined;
    return row ? mapMessageRow(row) : null;
  }

  listProjects(): Project[] {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY updated_at DESC, created_at DESC')
      .all() as SqlRow[];
    return rows.map(mapProjectRow);
  }

  createProject(input: CreateProjectInput): Project {
    const name = input.name.trim();
    const rootPath = input.rootPath.trim();
    if (!name || !rootPath) {
      throw validationError('项目名称与根目录不能为空');
    }
    const resolvedRoot = path.resolve(rootPath);
    assertStorageWorkspaceSeparation(this.dataDir, this.dbPath, [resolvedRoot]);

    const now = this.clock.nowIso();
    const project: Project = {
      id: newId('proj'),
      name,
      rootPath: resolvedRoot,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        'INSERT INTO projects (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(project.id, project.name, project.rootPath, project.createdAt, project.updatedAt);
    return project;
  }

  getProject(projectId: string): Project | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as SqlRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  getActiveProjectId(): string | null {
    const row = this.db
      .prepare('SELECT value_json FROM app_state WHERE key = ?')
      .get('active_project_id') as SqlRow | undefined;
    if (!row) {
      return null;
    }
    const parsed = JSON.parse(String(row.value_json)) as unknown;
    return typeof parsed === 'string' ? parsed : null;
  }

  setActiveProjectId(projectId: string | null): void {
    if (projectId !== null && !this.getProject(projectId)) {
      throw notFound('Project', projectId);
    }
    const now = this.clock.nowIso();
    this.db
      .prepare(
        `INSERT INTO app_state (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run('active_project_id', JSON.stringify(projectId), now);
  }

  /** 通用 app_state 读（插件启停等轻量状态用；结构性数据仍走专表）。 */
  getAppState(key: string): unknown {
    const row = this.db
      .prepare('SELECT value_json FROM app_state WHERE key = ?')
      .get(key) as SqlRow | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(String(row.value_json)) as unknown;
    } catch {
      // 两个保护键只接受数组。undefined 表示从未写入，null 交给既有损坏检查，禁止按空记录重建。
      if (key === 'memory.projectOverrides.v1' || key === 'memory.effectiveness.v1') return null;
      return undefined;
    }
  }

  setAppState(key: string, value: unknown): void {
    const json = JSON.stringify(value);
    if (json === undefined) throw validationError('应用状态必须能序列化为 JSON');
    if (Buffer.byteLength(json, 'utf8') > 1_048_576) {
      throw validationError('单键应用状态不能超过 1 MB');
    }
    const now = this.clock.nowIso();
    this.db
      .prepare(
        `INSERT INTO app_state (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, json, now);
  }

  listSessions(projectId?: string | null): Session[] {
    // 主会话列表默认口径：侧边对话与团队成员会话（v16 kind='member'）不混进左栏与 CLI 会话列表，
    // 侧边只经 listSideSessions 取，成员由团队花名册（team_members）取。
    // v14：软删的会话一律不出现在列表里；置顶排最前（pinned_at 非空在前，再按时间）。
    // 归档的不在这个列表里——归档区走 listArchivedSessions。
    const baseWhere = "kind = 'main' AND deleted_at IS NULL AND archived_at IS NULL";
    const order = 'ORDER BY pinned_at IS NULL, pinned_at DESC, updated_at DESC';
    if (projectId !== undefined && projectId !== null) {
      const rows = this.db
        .prepare(`SELECT * FROM sessions WHERE ${baseWhere} AND project_id = ? ${order}`)
        .all(projectId) as SqlRow[];
      return rows.map(mapSessionRow);
    }
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE ${baseWhere} ${order}`)
      .all() as SqlRow[];
    return rows.map(mapSessionRow);
  }

  /** 已归档会话（v14）：与主列表同口径（软删的也不出现），支持按项目过滤。 */
  listArchivedSessions(projectId?: string | null): Session[] {
    const baseWhere = "kind = 'main' AND deleted_at IS NULL AND archived_at IS NOT NULL";
    const order = 'ORDER BY archived_at DESC, updated_at DESC';
    if (projectId !== undefined && projectId !== null) {
      const rows = this.db
        .prepare(`SELECT * FROM sessions WHERE ${baseWhere} AND project_id = ? ${order}`)
        .all(projectId) as SqlRow[];
      return rows.map(mapSessionRow);
    }
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE ${baseWhere} ${order}`)
      .all() as SqlRow[];
    return rows.map(mapSessionRow);
  }

  /**
   * 已软删会话（v14）：删除是软删，所以必须有一个能看见并找回的入口；
   * 否则 deleted_at 一置，会话在界面上就永久消失（只能改库找回）。
   */
  listDeletedSessions(projectId?: string | null): Session[] {
    const baseWhere = "kind = 'main' AND deleted_at IS NOT NULL";
    const order = 'ORDER BY deleted_at DESC';
    if (projectId !== undefined && projectId !== null) {
      const rows = this.db
        .prepare(`SELECT * FROM sessions WHERE ${baseWhere} AND project_id = ? ${order}`)
        .all(projectId) as SqlRow[];
      return rows.map(mapSessionRow);
    }
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE ${baseWhere} ${order}`)
      .all() as SqlRow[];
    return rows.map(mapSessionRow);
  }

  listAllSessions(): Session[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions ORDER BY updated_at DESC')
      .all() as SqlRow[];
    return rows.map(mapSessionRow);
  }

  listSideSessions(parentSessionId: string): Session[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM sessions WHERE kind = 'side' AND parent_session_id = ? ORDER BY updated_at ASC",
      )
      .all(parentSessionId) as SqlRow[];
    return rows.map(mapSessionRow);
  }

  /**
   * 从某条消息分叉：复制父会话到该消息为止的内容，生成一个新的独立会话。
   *
   * 为什么 kind 用 'main'：分叉会话应当像普通会话一样出现在左栏、可独立续聊；
   * 血缘关系用 parent_session_id 记录（用于「从哪分出来」的说明），
   * 而不把它做成 'side'（侧边会话是同一会话的旁支，语义不同）。
   *
   * 复制范围：turns、messages（含附件引用与可见性）、file_changes 归属。
   * 不复制：用量计费行（计费归原会话）、队列、草稿、GenUI 面板状态。
   */
  forkSession(input: { sessionId: string; atMessageId: string }): Session {
    return this.runInTransaction(() => {
      const parent = this.getSession(input.sessionId);
      if (!parent) throw notFound('Session', input.sessionId);
      const parentMessages = this.listMessages(input.sessionId);
      const anchor = parentMessages.find((m) => m.id === input.atMessageId);
      if (!anchor) throw notFound('Message', input.atMessageId);

      const now = this.clock.nowIso();
      const forked: Session = {
        id: newId('sess'),
        projectId: parent.projectId,
        title: `${parent.title}（分叉）`.slice(0, 80),
        workspaceRoot: parent.workspaceRoot,
        status: 'idle',
        permissionMode: parent.permissionMode,
        activeTurnId: null,
        draftText: '',
        draftUpdatedAt: null,
        kind: 'main',
        parentSessionId: parent.id,
        providerId: parent.providerId,
        modelId: parent.modelId,
        workMode: 'chat',
        // v14：分叉出的会话不继承父级的组织状态（归档/置顶/星标/分组/软删）
        archivedAt: null,
        pinnedAt: null,
        starredAt: null,
        sectionId: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      this.db
        .prepare(
          `INSERT INTO sessions (
            id, project_id, title, workspace_root, status, permission_mode,
            active_turn_id, draft_text, draft_updated_at, kind, parent_session_id,
            provider_id, model_id, work_mode, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          forked.id,
          forked.projectId,
          forked.title,
          forked.workspaceRoot,
          forked.status,
          forked.permissionMode,
          forked.activeTurnId,
          forked.draftText,
          forked.draftUpdatedAt,
          forked.kind,
          forked.parentSessionId,
          forked.providerId,
          forked.modelId,
          forked.workMode,
          forked.createdAt,
          forked.updatedAt,
        );

      // 只复制到锚点消息为止（含锚点），之后的对话属于原会话的后续分支。
      const keepIds = new Set<string>();
      for (const message of parentMessages) {
        keepIds.add(message.id);
        if (message.id === input.atMessageId) break;
      }
      const keptMessages = parentMessages.filter((m) => keepIds.has(m.id));
      const keptTurnIds = new Set(keptMessages.map((m) => m.turnId));

      // 轮次：按原顺序复制。主键全局唯一，必须换新 id；旧→新映射供消息改写 turn_id。
      const parentTurns = this.listTurns(input.sessionId).filter((t) => keptTurnIds.has(t.id));
      const turnIdMap = new Map<string, string>();
      for (const turn of parentTurns) {
        const nextTurnId = newId('turn');
        turnIdMap.set(turn.id, nextTurnId);
        this.db
          .prepare(
            `INSERT INTO turns (
              id, session_id, seq, status, provider_id, model_id,
              started_at, ended_at, error_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            nextTurnId,
            forked.id,
            turn.seq,
            turn.status,
            turn.providerId,
            turn.modelId,
            turn.startedAt,
            turn.endedAt,
            turn.error ? JSON.stringify(turn.error) : null,
          );
      }

      for (const message of keptMessages) {
        const nextTurnId = turnIdMap.get(message.turnId);
        if (!nextTurnId) continue;
        const nextMessageId = newId('msg');
        this.db
          .prepare(
            `INSERT INTO messages (
              id, session_id, turn_id, seq, role, content, reasoning,
              reasoning_visible, tool_call_id, tool_name, status,
              attachments_json, visibility, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            nextMessageId,
            forked.id,
            nextTurnId,
            message.seq,
            message.role,
            message.content,
            message.reasoning,
            message.reasoningVisible ? 1 : 0,
            message.toolCallId,
            message.toolName,
            message.status,
            message.attachments && message.attachments.length > 0
              ? JSON.stringify(message.attachments)
              : null,
            message.visibility === 'internal' ? 'internal' : 'visible',
            message.createdAt,
            message.updatedAt,
          );
        // 分叉出的消息必须同步进索引：否则子会话里的历史在跨会话搜索中凭空消失。
        this.syncMessageFts({
          id: nextMessageId,
          sessionId: forked.id,
          role: message.role,
          content: message.content,
          status: message.status,
          visibility: message.visibility,
        });
      }

      // 文件改动归属随分叉复制：子会话要能看到「到这里为止改过什么」。
      const parentChanges = this.listFileChanges(input.sessionId).filter((c) =>
        keptTurnIds.has(c.turnId),
      );
      for (const change of parentChanges) {
        const nextTurnId = turnIdMap.get(change.turnId);
        if (!nextTurnId) continue;
        this.db
          .prepare(
            `INSERT INTO file_changes (
              id, session_id, turn_id, call_id, path, previous_path, operation,
              added_lines, removed_lines, patch, before_hash, after_hash,
              is_binary, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            newId('fc'),
            forked.id,
            nextTurnId,
            change.callId,
            change.path,
            change.previousPath,
            change.operation,
            change.addedLines,
            change.removedLines,
            change.patch,
            change.beforeHash,
            change.afterHash,
            change.isBinary ? 1 : 0,
            change.createdAt,
          );
      }

      return this.getSession(forked.id)!;
    });
  }

  createSession(input: CreateSessionInput): Session {
    const workspaceRootRaw = input.workspaceRoot.trim();
    if (!workspaceRootRaw) {
      throw validationError('会话 workspaceRoot 不能为空');
    }
    const requestedWorkspaceRoot = path.resolve(workspaceRootRaw);

    if (input.projectId !== undefined && input.projectId !== null) {
      if (!this.getProject(input.projectId)) {
        throw notFound('Project', input.projectId);
      }
    }

    const kind = input.kind ?? 'main';
    const parentSessionId = input.parentSessionId ?? null;
    let workspaceRoot = requestedWorkspaceRoot;
    let projectId = input.projectId ?? null;
    const defaultPermissionMode =
      typeof this.defaultPermissionModeResolver === 'function'
        ? this.defaultPermissionModeResolver()
        : this.defaultPermissionModeResolver;
    let permissionMode: PermissionMode =
      input.permissionMode ?? (kind === 'main' ? defaultPermissionMode : 'ask');
    // 会话级模型选择：侧边会话默认继承父会话（未显式指定时），主会话跟随应用默认（NULL）。
    let providerId: string | null = input.providerId ?? null;
    let modelId: string | null = input.modelId ?? null;
    if (kind === 'side') {
      // 侧边会话与父会话同工作区、同项目、同权限模式：在存储边界强制，任何调用方都绕不过。
      if (!parentSessionId) {
        throw validationError('侧边会话必须指定 parentSessionId');
      }
      const parent = this.getSession(parentSessionId);
      if (!parent) {
        throw notFound('Session', parentSessionId);
      }
      if (parent.kind === 'side') {
        throw validationError('侧边会话不能以另一个侧边会话为父会话');
      }
      if (requestedWorkspaceRoot !== path.resolve(parent.workspaceRoot)) {
        throw validationError('侧边会话必须与父会话共享同一 workspaceRoot');
      }
      if (projectId !== null && projectId !== parent.projectId) {
        throw validationError('侧边会话必须与父会话同属一个项目');
      }
      if (input.permissionMode !== undefined && input.permissionMode !== parent.permissionMode) {
        throw validationError('侧边会话创建时沿用父会话权限模式，不单独指定');
      }
      workspaceRoot = path.resolve(parent.workspaceRoot);
      projectId = parent.projectId;
      permissionMode = parent.permissionMode;
      // 继承父会话当前模型；父会话未选过时保持 NULL（跟随应用默认）。
      if (input.providerId === undefined) {
        providerId = parent.providerId ?? null;
      }
      if (input.modelId === undefined) {
        modelId = parent.modelId ?? null;
      }
    } else if (kind === 'member') {
      /**
       * 团队成员会话（v16，复核 P1-2）：
       * - 必须挂在团队的协调会话（主会话）下；
       * - 项目与权限模式在存储边界强制继承（同档审批闸，任何调用方绕不过）；
       * - workspaceRoot 允许是协调会话工作区（inherit），也允许是 dataDir 之外的
       *   share/branch 副本路径（副本落盘位置见计划书 P0-2：数据目录之外平级目录）。
       *   无论哪种，下方的存储隔离断言照常执行——副本在 dataDir 外天然成立，落在里面照样拒绝。
       */
      if (!parentSessionId) {
        throw validationError('团队成员会话必须指定 parentSessionId（协调会话）');
      }
      const parent = this.getSession(parentSessionId);
      if (!parent) {
        throw notFound('Session', parentSessionId);
      }
      if (parent.kind !== 'main') {
        throw validationError('团队成员会话必须以主会话（协调会话）为父会话');
      }
      if (projectId !== null && projectId !== parent.projectId) {
        throw validationError('团队成员会话必须与协调会话同属一个项目');
      }
      if (input.permissionMode !== undefined && input.permissionMode !== parent.permissionMode) {
        throw validationError('团队成员会话创建时沿用协调会话权限模式，不单独指定');
      }
      projectId = parent.projectId;
      permissionMode = parent.permissionMode;
      ({ providerId, modelId } = this.resolveInheritedChildModel(parent, input));
    } else if (kind === 'subagent') {
      if (!parentSessionId) {
        throw validationError('子代理会话必须指定 parentSessionId（主会话）');
      }
      const parent = this.getSession(parentSessionId);
      if (!parent) {
        throw notFound('Session', parentSessionId);
      }
      if (parent.kind !== 'main') {
        throw validationError('子代理会话必须以主会话为父会话');
      }
      if (projectId !== null && projectId !== parent.projectId) {
        throw validationError('子代理会话必须与主会话同属一个项目');
      }
      if (input.permissionMode !== undefined && input.permissionMode !== parent.permissionMode) {
        throw validationError('子代理会话创建时沿用主会话权限模式，不单独指定');
      }
      workspaceRoot = path.resolve(parent.workspaceRoot);
      projectId = parent.projectId;
      permissionMode = parent.permissionMode;
      ({ providerId, modelId } = this.resolveInheritedChildModel(parent, input));
    } else if (parentSessionId !== null) {
      throw validationError('主会话不得指定 parentSessionId');
    }

    assertStorageWorkspaceSeparation(this.dataDir, this.dbPath, [workspaceRoot]);

    const now = this.clock.nowIso();
    const session: Session = {
      id: newId('sess'),
      projectId,
      title: (input.title ?? '新会话').trim() || '新会话',
      workspaceRoot,
      status: 'idle',
      permissionMode,
      activeTurnId: null,
      draftText: '',
      draftUpdatedAt: null,
      kind,
      parentSessionId,
      providerId,
      modelId,
      workMode: input.workMode ?? 'chat',
      archivedAt: null,
      pinnedAt: null,
      starredAt: null,
      sectionId: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.db
      .prepare(
        `INSERT INTO sessions (
          id, project_id, title, workspace_root, status, permission_mode,
          active_turn_id, draft_text, draft_updated_at, kind, parent_session_id,
          provider_id, model_id, work_mode, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.projectId,
        session.title,
        session.workspaceRoot,
        session.status,
        session.permissionMode,
        session.activeTurnId,
        session.draftText,
        session.draftUpdatedAt,
        session.kind,
        session.parentSessionId,
        session.providerId,
        session.modelId,
        session.workMode,
        session.createdAt,
        session.updatedAt,
      );
    return session;
  }

  private findLatestSessionTurnModel(
    sessionId: string,
  ): { providerId: string; modelId: string | null } | null {
    const row = this.db
      .prepare(
        `SELECT provider_id, model_id
           FROM turns
          WHERE session_id = ?
            AND provider_id IS NOT NULL
            AND TRIM(provider_id) != ''
            AND LOWER(TRIM(provider_id)) != 'default'
          ORDER BY seq DESC
          LIMIT 1`,
      )
      .get(sessionId) as SqlRow | undefined;
    if (!row) return null;
    const providerId = normalizeModelRef(nullableStr(row.provider_id));
    if (!providerId) return null;
    const modelId = normalizeModelRef(nullableStr(row.model_id));
    return { providerId, modelId };
  }

  private resolveInheritedChildModel(
    parent: Session,
    input: CreateSessionInput,
  ): { providerId: string | null; modelId: string | null } {
    let providerId =
      input.providerId === undefined ? (parent.providerId ?? null) : (input.providerId ?? null);
    let modelId =
      input.modelId === undefined ? (parent.modelId ?? null) : (input.modelId ?? null);
    providerId = normalizeModelRef(providerId);
    modelId = normalizeModelRef(modelId);
    // 父会话未落 sessions.provider_id 时优先承接其最近有效轮次，避免落入较新保存的无 Key 供应商。
    if (!providerId && input.providerId === undefined) {
      const parentTurn = this.findLatestSessionTurnModel(parent.id);
      if (parentTurn) {
        providerId = parentTurn.providerId;
        if (!modelId && input.modelId === undefined) {
          modelId = parentTurn.modelId;
        }
      }
    }
    if (!providerId) {
      const firstConfigured = this.listProviderConfigs().find((p) => p.id.trim().length > 0);
      if (firstConfigured) {
        providerId = firstConfigured.id.trim();
        if (!modelId) {
          modelId = firstConfigured.defaultModelId.trim() || null;
        }
      }
    }
    if (providerId && !modelId) {
      const matched = this.getProviderConfig(providerId);
      modelId = matched?.defaultModelId?.trim() || null;
    }
    return { providerId, modelId };
  }

  getSession(sessionId: string): Session | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as SqlRow | undefined;
    return row ? mapSessionRow(row) : null;
  }

  updateSessionStatus(
    sessionId: string,
    status: SessionStatus,
    activeTurnId: string | null,
  ): Session {
    return this.runInTransaction(() => {
      const existing = this.getSession(sessionId);
      if (!existing) {
        throw notFound('Session', sessionId);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare(
          'UPDATE sessions SET status = ?, active_turn_id = ?, updated_at = ? WHERE id = ?',
        )
        .run(status, activeTurnId, now, sessionId);
      return this.getSession(sessionId)!;
    });
  }

  setPermissionMode(sessionId: string, mode: PermissionMode): Session {
    return this.runInTransaction(() => {
      const existing = this.getSession(sessionId);
      if (!existing) {
        throw notFound('Session', sessionId);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ?')
        .run(mode, now, sessionId);
      // 协调会话切换权限档位时，同步覆盖所属未归档团队下所有非 killed 成员会话（保持同一权限边界）。
      const activeTeams = this.db
        .prepare('SELECT id FROM teams WHERE coordinator_session_id = ? AND archived_at IS NULL')
        .all(sessionId) as Array<{ id: string }>;
      if (activeTeams.length > 0) {
        const updateMemberStmt = this.db.prepare(
          `UPDATE sessions
           SET permission_mode = ?, updated_at = ?
           WHERE id IN (
             SELECT session_id FROM team_members
             WHERE team_id = ? AND state != 'killed' AND session_id != ?
           )`,
        );
        for (const team of activeTeams) {
          updateMemberStmt.run(mode, now, team.id, sessionId);
        }
      }
      // 主会话切换权限档位时，同事务同步该 main 会话下所有未关闭 subagent 子会话权限。
      if (existing.kind === 'main') {
        this.db
          .prepare(
            `UPDATE sessions
             SET permission_mode = ?, updated_at = ?
             WHERE kind = 'subagent' AND parent_session_id = ? AND deleted_at IS NULL AND archived_at IS NULL`,
          )
          .run(mode, now, sessionId);
      }
      return this.getSession(sessionId)!;
    });
  }

  /** 切换会话工作模式：与权限档位正交，两者各自独立持久化。 */
  setWorkMode(sessionId: string, mode: WorkMode): Session {
    return this.runInTransaction(() => {
      const existing = this.getSession(sessionId);
      if (!existing) {
        throw notFound('Session', sessionId);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare('UPDATE sessions SET work_mode = ?, updated_at = ? WHERE id = ?')
        .run(mode, now, sessionId);
      return this.getSession(sessionId)!;
    });
  }

  // ---------------------------------------------------- 会话组织（v14，2026-11-19）

  /**
   * 重命名会话标题。
   * 只改 title，不动 updated_at 的排序语义之外的任何状态——重命名不该把会话
   * 顶到列表最前（updated_at 参与排序，这里故意不更新它，避免"改个名就跳到顶上"）。
   */
  renameSession(sessionId: string, title: string): Session {
    return this.runInTransaction(() => {
      if (!this.getSession(sessionId)) {
        throw notFound('Session', sessionId);
      }
      this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, sessionId);
      return this.getSession(sessionId)!;
    });
  }

  /** 归档 / 取消归档：置/清 archived_at。 */
  setSessionArchived(sessionId: string, archived: boolean): Session {
    return this.runInTransaction(() => {
      if (!this.getSession(sessionId)) {
        throw notFound('Session', sessionId);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare('UPDATE sessions SET archived_at = ? WHERE id = ?')
        .run(archived ? now : null, sessionId);
      return this.getSession(sessionId)!;
    });
  }

  /** 置顶 / 取消置顶：置/清 pinned_at。 */
  setSessionPinned(sessionId: string, pinned: boolean): Session {
    return this.runInTransaction(() => {
      if (!this.getSession(sessionId)) {
        throw notFound('Session', sessionId);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare('UPDATE sessions SET pinned_at = ? WHERE id = ?')
        .run(pinned ? now : null, sessionId);
      return this.getSession(sessionId)!;
    });
  }

  /** 星标 / 取消星标。 */
  setSessionStarred(sessionId: string, starred: boolean): Session {
    return this.runInTransaction(() => {
      if (!this.getSession(sessionId)) {
        throw notFound('Session', sessionId);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare('UPDATE sessions SET starred_at = ? WHERE id = ?')
        .run(starred ? now : null, sessionId);
      return this.getSession(sessionId)!;
    });
  }

  /**
   * 移入自建分组。sectionId 必须指向存在的分组（null 表示移出）。
   * 校验放在事务内：分组可能刚被另一处删掉，事务外校验会留下竞态窗口。
   */
  moveSessionToSection(sessionId: string, sectionId: string | null): Session {
    return this.runInTransaction(() => {
      if (!this.getSession(sessionId)) {
        throw notFound('Session', sessionId);
      }
      if (sectionId !== null) {
        const section = this.db
          .prepare('SELECT id FROM session_sections WHERE id = ?')
          .get(sectionId);
        if (!section) {
          throw notFound('SessionSection', sectionId);
        }
      }
      this.db
        .prepare('UPDATE sessions SET section_id = ? WHERE id = ?')
        .run(sectionId, sessionId);
      return this.getSession(sessionId)!;
    });
  }

  /**
   * 删除会话。
   *
   * 默认**软删**（置 deleted_at）：sessions 的 11 张子表全是 ON DELETE CASCADE，
   * 硬删会把审批审计与用量计费一起抹掉；file_snapshots 无 session 外键，硬删还留孤儿。
   * permanent=true 只在用户明确要求「完全删除」时使用——那会级联删掉全部子表数据。
   */
  deleteSession(sessionId: string, permanent = false): { deleted: boolean; permanent: boolean } {
    return this.runInTransaction(() => {
      if (!this.getSession(sessionId)) {
        throw notFound('Session', sessionId);
      }
      if (permanent) {
        this.db.prepare('DELETE FROM file_snapshots WHERE change_id IN (SELECT id FROM file_changes WHERE session_id = ?)').run(sessionId);
        // 全文索引是独立内容表，没有 session 外键，级联删不到它——必须显式清。
        // 留着的后果：会话没了，搜索还能命中它的内容，点进去是空。
        this.db.prepare('DELETE FROM messages_fts WHERE session_id = ?').run(sessionId);
        const keys = [
          'session.contextXray.v1:', 'session.contextBlocks.v1:', 'session.compact.v1:',
          'session:routeGroup:', 'session:orchestrator:', 'session:pending-plan-team:',
          'session:btwPrefixTurn:', 'session_draft_attachments:', 'subagent-profile:', 'subagent-next-model:',
          'session:worktree:', 'session:goalCheckpoint:',
        ].map((prefix) => `${prefix}${sessionId}`);
        this.db.prepare(`DELETE FROM app_state WHERE key IN (${keys.map(() => '?').join(', ')})`).run(...keys);
        this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
        return { deleted: true, permanent: true };
      }
      this.db
        .prepare('UPDATE sessions SET deleted_at = ? WHERE id = ?')
        .run(this.clock.nowIso(), sessionId);
      return { deleted: true, permanent: false };
    });
  }

  /** 恢复软删的会话。 */
  restoreSession(sessionId: string): Session {
    return this.runInTransaction(() => {
      if (!this.getSession(sessionId)) {
        throw notFound('Session', sessionId);
      }
      this.db.prepare('UPDATE sessions SET deleted_at = NULL WHERE id = ?').run(sessionId);
      return this.getSession(sessionId)!;
    });
  }

  // ---------------------------------------------------- 自建分组（v14）

  listSessionSections(projectId?: string | null): SessionSection[] {
    if (projectId !== undefined && projectId !== null) {
      const rows = this.db
        .prepare(
          'SELECT * FROM session_sections WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC',
        )
        .all(projectId) as SqlRow[];
      return rows.map(mapSectionRow);
    }
    // 不传 projectId：返回全部分组（含全局分组 project_id IS NULL）
    const rows = this.db
      .prepare('SELECT * FROM session_sections ORDER BY sort_order ASC, created_at ASC')
      .all() as SqlRow[];
    return rows.map(mapSectionRow);
  }

  /** 新建分组。同名分组（同项目下）拒绝——避免界面上两个一模一样的组。 */
  createSessionSection(name: string, projectId: string | null): SessionSection {
    return this.runInTransaction(() => {
      const existing = this.db
        .prepare(
          'SELECT id FROM session_sections WHERE name = ? AND ((project_id IS NULL AND ? IS NULL) OR project_id = ?)',
        )
        .get(name, projectId, projectId);
      if (existing) {
        throw validationError(`已存在同名分组：${name}`);
      }
      const now = this.clock.nowIso();
      const id = `sect_${crypto.randomUUID().replace(/-/g, '')}`;
      this.db
        .prepare(
          'INSERT INTO session_sections (id, project_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(id, projectId, name, 0, now, now);
      return mapSectionRow(
        this.db.prepare('SELECT * FROM session_sections WHERE id = ?').get(id) as SqlRow,
      );
    });
  }

  renameSessionSection(sectionId: string, name: string): SessionSection {
    return this.runInTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM session_sections WHERE id = ?')
        .get(sectionId) as SqlRow | undefined;
      if (!row) {
        throw notFound('SessionSection', sectionId);
      }
      const projectId = nullableStr(row.project_id);
      const duplicate = this.db
        .prepare(
          'SELECT id FROM session_sections WHERE name = ? AND id <> ? AND ((project_id IS NULL AND ? IS NULL) OR project_id = ?)',
        )
        .get(name, sectionId, projectId, projectId);
      if (duplicate) {
        throw validationError(`已存在同名分组：${name}`);
      }
      this.db
        .prepare('UPDATE session_sections SET name = ?, updated_at = ? WHERE id = ?')
        .run(name, this.clock.nowIso(), sectionId);
      return mapSectionRow(
        this.db.prepare('SELECT * FROM session_sections WHERE id = ?').get(sectionId) as SqlRow,
      );
    });
  }

  /**
   * 删除分组：组内会话 section_id 置空（回到未分组），**不删会话**。
   * 这一点与「删项目」同理：组织单元消失，内容保留。
   */
  deleteSessionSection(sectionId: string): { deleted: boolean } {
    return this.runInTransaction(() => {
      const row = this.db
        .prepare('SELECT id FROM session_sections WHERE id = ?')
        .get(sectionId);
      if (!row) {
        throw notFound('SessionSection', sectionId);
      }
      this.db.prepare('UPDATE sessions SET section_id = NULL WHERE section_id = ?').run(sectionId);
      this.db.prepare('DELETE FROM session_sections WHERE id = ?').run(sectionId);
      return { deleted: true };
    });
  }

  // ---------------------------------------------------- 项目组织（v14）

  /** 重命名项目（只改名称；路径修改不在本批范围）。 */
  renameProject(projectId: string, name: string): Project {
    return this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT id FROM projects WHERE id = ?')
        .get(projectId);
      if (!existing) {
        throw notFound('Project', projectId);
      }
      this.db
        .prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?')
        .run(name, this.clock.nowIso(), projectId);
      return mapProjectRow(
        this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as SqlRow,
      );
    });
  }

  /**
   * 移除项目：只删 projects 行。
   * sessions.project_id 是 ON DELETE SET NULL —— 会话与磁盘文件全部保留，
   * 只是不再归属该项目。这正是产品要求的「文件与会话保留在电脑上」。
   */
  removeProject(projectId: string): { removed: boolean } {
    return this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT id FROM projects WHERE id = ?')
        .get(projectId);
      if (!existing) {
        throw notFound('Project', projectId);
      }
      for (const table of ['team_templates', 'collaboration_profiles']) {
        const records = this.db.prepare(`SELECT id, scope_json FROM ${table}`).all() as SqlRow[];
        for (const row of records) {
          const scope = parseCollaborationScope(row.scope_json);
          if (scope.kind === 'projects' && scope.projectIds.includes(projectId)) {
            this.db.prepare(`UPDATE ${table} SET scope_json = ? WHERE id = ?`).run(
              JSON.stringify({ kind: 'projects', projectIds: scope.projectIds.filter((id) => id !== projectId) }),
              str(row.id),
            );
          }
        }
      }
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
      return { removed: true };
    });
  }

  /** 整表替换待办：先清后写，顺序即 seq；同一事务内完成，不会出现半张表。 */
  replaceTodos(sessionId: string, todos: readonly TodoItem[]): TodoItem[] {
    return this.runInTransaction(() => {
      if (!this.getSession(sessionId)) {
        throw notFound('Session', sessionId);
      }
      const now = this.clock.nowIso();
      this.db.prepare('DELETE FROM session_todos WHERE session_id = ?').run(sessionId);
      const insert = this.db.prepare(
        `INSERT INTO session_todos (session_id, seq, id, content, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      todos.forEach((item, index) => {
        insert.run(sessionId, index + 1, item.id, item.content, item.status, now);
      });
      return this.listTodos(sessionId);
    });
  }

  listTodos(sessionId: string): TodoItem[] {
    const rows = this.db
      .prepare(
        'SELECT id, content, status FROM session_todos WHERE session_id = ? ORDER BY seq ASC',
      )
      .all(sessionId) as SqlRow[];
    return rows.map((row) => ({
      id: str(row.id),
      content: str(row.content),
      status: str(row.status) as TodoItem['status'],
    }));
  }

  /** 设置/清除会话目标；objective=null 清空整条目标。 */
  setSessionGoal(
    sessionId: string,
    goal: {
      objective: string | null;
      status?: SessionGoal['status'];
      continuation?: boolean;
      rounds?: number;
      maxRounds?: number;
      blockedReason?: string | null;
      verification?: SessionGoal['verification'];
    },
  ): SessionGoal | null {
    return this.runInTransaction(() => {
      const existing = this.getSession(sessionId);
      if (!existing) {
        throw notFound('Session', sessionId);
      }
      const now = this.clock.nowIso();
      const objective = goal.objective === null ? null : goal.objective.trim();
      if (!objective) {
        this.db
          .prepare('UPDATE sessions SET goal_json = NULL, updated_at = ? WHERE id = ?')
          .run(now, sessionId);
        return null;
      }
      const previous = this.getSessionGoal(sessionId);
      // 目标正文变了就是「重新立目标」：必须回到 active、轮次归零、清掉旧验证结论。
      // 否则沿用上一个目标的 done/rounds/verification，新目标永远不会被续跑（实测 D9）。
      const objectiveChanged = previous !== null && previous.objective !== objective;
      const next: SessionGoal = {
        objective,
        status: goal.status ?? (objectiveChanged ? 'active' : previous?.status) ?? 'active',
        // 续行默认关闭：它会持续消耗模型调用，必须由用户显式开启。
        continuation: goal.continuation ?? previous?.continuation ?? false,
        rounds: goal.rounds ?? (objectiveChanged ? 0 : previous?.rounds) ?? 0,
        maxRounds: goal.maxRounds ?? previous?.maxRounds ?? 10,
        blockedReason:
          goal.blockedReason !== undefined
            ? goal.blockedReason
            : (objectiveChanged ? null : (previous?.blockedReason ?? null)),
        verification:
          goal.verification !== undefined
            ? goal.verification
            : (objectiveChanged ? null : (previous?.verification ?? null)),
        createdAt: objectiveChanged ? now : (previous?.createdAt ?? now),
        updatedAt: now,
      };
      this.db
        .prepare('UPDATE sessions SET goal_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(next), now, sessionId);
      return next;
    });
  }

  /**
   * 读取某会话的 GenUI 面板状态（开/关 + 交互态）。
   * 只存这两项：面板内容由消息重放重建，避免与消息正文形成双份真源。
   */
  getGenuiPanels(sessionId: string): Array<{
    panelId: string;
    open: boolean;
    interaction: unknown;
  }> {
    const rows = this.db
      .prepare(
        'SELECT panel_id, state_json FROM session_genui_panels WHERE session_id = ? ORDER BY panel_id ASC',
      )
      .all(sessionId) as SqlRow[];
    const out: Array<{ panelId: string; open: boolean; interaction: unknown }> = [];
    for (const row of rows) {
      const raw = nullableStr(row.state_json);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed !== 'object' || parsed === null) continue;
        const obj = parsed as Record<string, unknown>;
        out.push({
          panelId: str(row.panel_id),
          open: obj.open === true,
          interaction: obj.interaction ?? null,
        });
      } catch {
        // 单条坏数据跳过，不影响其他面板
      }
    }
    return out;
  }

  saveGenuiPanel(input: {
    sessionId: string;
    panelId: string;
    open: boolean;
    interaction: unknown;
  }): void {
    if (!this.getSession(input.sessionId)) {
      throw notFound('Session', input.sessionId);
    }
    const now = this.clock.nowIso();
    this.db
      .prepare(
        `INSERT INTO session_genui_panels (session_id, panel_id, state_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, panel_id) DO UPDATE SET
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.sessionId,
        input.panelId,
        JSON.stringify({ open: input.open, interaction: input.interaction ?? null }),
        now,
      );
  }

  /**
   * 消息队列：运行中发送的消息先入队，本轮结束后由调度器取出依次发送。
   * 队列落库而不是放内存，重启后待发消息不丢。
   */
  enqueueMessage(input: {
    sessionId: string;
    text: string;
    attachments?: unknown;
    /** 投递方式：queue（默认，本轮结束后发出）/ inject（工具步之间插进当前轮）。 */
    mode?: 'queue' | 'inject';
    /** 置顶：失败自动恢复时使用，避免排到队尾改变用户意图的顺序。 */
    front?: boolean;
  }): QueuedMessageRecord {
    return this.runInTransaction(() => {
      if (!this.getSession(input.sessionId)) {
        throw notFound('Session', input.sessionId);
      }
      const seq = input.front
        ? Number(
            (
              this.db
                .prepare(
                  'SELECT COALESCE(MIN(seq), 1) - 1 AS min_seq FROM message_queue WHERE session_id = ?',
                )
                .get(input.sessionId) as SqlRow
            ).min_seq ?? 0,
          )
        : Number(
            (
              this.db
                .prepare(
                  'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM message_queue WHERE session_id = ?',
                )
                .get(input.sessionId) as SqlRow
            ).max_seq ?? 0,
          ) + 1;
      const id = newId('mq');
      const now = this.clock.nowIso();
      const mode = input.mode ?? 'queue';
      this.db
        .prepare(
          `INSERT INTO message_queue (id, session_id, seq, text, attachments_json, created_at, mode)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.sessionId,
          seq,
          input.text,
          input.attachments === undefined ? null : JSON.stringify(input.attachments),
          now,
          mode,
        );
      return {
        id,
        sessionId: input.sessionId,
        seq,
        text: input.text,
        attachments: input.attachments ?? null,
        createdAt: now,
        mode,
        attachmentCount: countAttachments(input.attachments),
      };
    });
  }

  listQueuedMessages(sessionId: string): QueuedMessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM message_queue WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as SqlRow[];
    return rows.map((row) => {
      const rawAttachments = nullableStr(row.attachments_json);
      let attachments: unknown = null;
      if (rawAttachments !== null) {
        try {
          attachments = JSON.parse(rawAttachments) as unknown;
        } catch {
          attachments = null;
        }
      }
      const attachmentCount = countAttachments(attachments);
      return {
        id: str(row.id),
        sessionId: str(row.session_id),
        seq: num(row.seq),
        text: str(row.text),
        attachments,
        createdAt: str(row.created_at),
        mode: str(row.mode) === 'inject' ? 'inject' : 'queue',
        attachmentCount,
      };
    });
  }

  /** 取出并删除队首（原子）：调度器取一条发一条，避免重复发送。 */
  dequeueMessage(sessionId: string): QueuedMessageRecord | null {
    return this.runInTransaction(() => {
      const first = this.listQueuedMessages(sessionId)[0];
      if (!first) return null;
      this.db.prepare('DELETE FROM message_queue WHERE id = ?').run(first.id);
      return first;
    });
  }

  /** 撤销一条待发消息。 */
  removeQueuedMessage(sessionId: string, messageId: string): boolean {
    const info = this.db
      .prepare('DELETE FROM message_queue WHERE session_id = ? AND id = ?')
      .run(sessionId, messageId);
    return Number(info.changes) > 0;
  }

  getSessionGoal(sessionId: string): SessionGoal | null {
    const row = this.db
      .prepare('SELECT goal_json FROM sessions WHERE id = ?')
      .get(sessionId) as SqlRow | undefined;
    const raw = row ? nullableStr(row.goal_json) : null;
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'object' || parsed === null) {
        return null;
      }
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.objective !== 'string' || !obj.objective.trim()) {
        return null;
      }
      const status =
        obj.status === 'paused' || obj.status === 'done' ? obj.status : 'active';
      return {
        objective: obj.objective,
        status,
        continuation: obj.continuation === true,
        rounds: typeof obj.rounds === 'number' && obj.rounds >= 0 ? obj.rounds : 0,
        maxRounds:
          typeof obj.maxRounds === 'number' && obj.maxRounds > 0 ? obj.maxRounds : 10,
        blockedReason: typeof obj.blockedReason === 'string' ? obj.blockedReason : null,
        verification: parseGoalVerification(obj.verification),
        createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : '',
        updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
      };
    } catch {
      return null;
    }
  }

  /** 助手消息反馈：null 表示撤销。一条消息至多一个状态。 */
  setMessageFeedback(input: {
    sessionId: string;
    messageId: string;
    feedback: 'like' | 'dislike' | null;
  }): void {
    if (!this.getSession(input.sessionId)) {
      throw notFound('Session', input.sessionId);
    }
    if (input.feedback === null) {
      this.db
        .prepare('DELETE FROM message_feedback WHERE session_id = ? AND message_id = ?')
        .run(input.sessionId, input.messageId);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO message_feedback (session_id, message_id, feedback, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, message_id)
         DO UPDATE SET feedback = excluded.feedback, updated_at = excluded.updated_at`,
      )
      .run(input.sessionId, input.messageId, input.feedback, this.clock.nowIso());
  }

  /** 读出某会话的全部反馈（消息 id → like/dislike）。 */
  listMessageFeedback(sessionId: string): Record<string, 'like' | 'dislike'> {
    const rows = this.db
      .prepare('SELECT message_id, feedback FROM message_feedback WHERE session_id = ?')
      .all(sessionId) as SqlRow[];
    const out: Record<string, 'like' | 'dislike'> = {};
    for (const row of rows) {
      const value = str(row.feedback);
      if (value === 'like' || value === 'dislike') out[str(row.message_id)] = value;
    }
    return out;
  }

  /** 记住会话当前选中的模型（侧边对话可单独切换，不影响父会话）。 */
  setSessionModel(
    sessionId: string,
    input: { providerId: string | null; modelId: string | null },
  ): Session {
    return this.runInTransaction(() => {
      const existing = this.getSession(sessionId);
      if (!existing) {
        throw notFound('Session', sessionId);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare(
          'UPDATE sessions SET provider_id = ?, model_id = ?, updated_at = ? WHERE id = ?',
        )
        .run(
          input.providerId?.trim() || null,
          input.modelId?.trim() || null,
          now,
          sessionId,
        );
      return this.getSession(sessionId)!;
    });
  }

  saveDraft(sessionId: string, text: string): SessionDraft {
    return this.runInTransaction(() => {
      const existing = this.getSession(sessionId);
      if (!existing) {
        throw notFound('Session', sessionId);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare(
          'UPDATE sessions SET draft_text = ?, draft_updated_at = ?, updated_at = ? WHERE id = ?',
        )
        .run(text, now, now, sessionId);
      return {
        sessionId,
        text,
        updatedAt: now,
      };
    });
  }

  createTurn(input: CreateTurnRecordInput): Turn {
    return this.runInTransaction(() => {
      if (!this.getSession(input.sessionId)) {
        throw notFound('Session', input.sessionId);
      }
      const seqRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM turns WHERE session_id = ?')
        .get(input.sessionId) as SqlRow;
      const seq = Number(seqRow.max_seq ?? 0) + 1;
      const now = this.clock.nowIso();

      const turn: Turn = {
        id: input.id,
        sessionId: input.sessionId,
        seq,
        status: 'running',
        providerId: input.providerId,
        modelId: input.modelId,
        startedAt: now,
        endedAt: null,
        error: null,
      };

      this.db
        .prepare(
          `INSERT INTO turns (id, session_id, seq, status, provider_id, model_id, started_at, ended_at, error_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          turn.id,
          turn.sessionId,
          turn.seq,
          turn.status,
          turn.providerId,
          turn.modelId,
          turn.startedAt,
          turn.endedAt,
          null,
        );
      return turn;
    });
  }

  updateTurn(turnId: string, patch: UpdateTurnRecordInput): Turn {
    return this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM turns WHERE id = ?')
        .get(turnId) as SqlRow | undefined;
      if (!existing) {
        throw notFound('Turn', turnId);
      }
      const endedAt = patch.endedAt !== undefined ? patch.endedAt : nullableStr(existing.ended_at);
      const errorJson =
        patch.error !== undefined
          ? patch.error === null
            ? null
            : JSON.stringify(patch.error)
          : nullableStr(existing.error_json);

      this.db
        .prepare('UPDATE turns SET status = ?, ended_at = ?, error_json = ? WHERE id = ?')
        .run(patch.status, endedAt, errorJson, turnId);

      const updated = this.db
        .prepare('SELECT * FROM turns WHERE id = ?')
        .get(turnId) as SqlRow;
      return mapTurnRow(updated);
    });
  }

  getTurn(turnId: string): Turn | null {
    const row = this.db
      .prepare('SELECT * FROM turns WHERE id = ?')
      .get(turnId) as SqlRow | undefined;
    return row ? mapTurnRow(row) : null;
  }

  listTurns(sessionId: string): Turn[] {
    const rows = this.db
      .prepare('SELECT * FROM turns WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as SqlRow[];
    return rows.map(mapTurnRow);
  }

  upsertMessage(input: UpsertMessageRecordInput): Message {
    return this.runInTransaction(() => {
      this.assertTurnBelongsToSession(input.sessionId, input.turnId);
      const existing = this.db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(input.id) as SqlRow | undefined;
      const now = this.clock.nowIso();

      if (existing) {
        if (
          str(existing.session_id) !== input.sessionId ||
          str(existing.turn_id) !== input.turnId
        ) {
          throw validationError(
            `消息 ${input.id} 归属于 (${str(existing.session_id)}, ${str(existing.turn_id)})，禁止跨会话或跨轮次修改`,
          );
        }
        this.db
          .prepare(
            `UPDATE messages
             SET content = ?, reasoning = ?, reasoning_visible = ?, status = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.content,
            input.reasoning !== undefined ? input.reasoning : nullableStr(existing.reasoning),
            input.reasoningVisible !== undefined
              ? input.reasoningVisible
                ? 1
                : 0
              : num(existing.reasoning_visible),
            input.status,
            now,
            input.id,
          );
      } else {
        const seq =
          input.seq ??
          Number(
            (
              this.db
                .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE session_id = ?')
                .get(input.sessionId) as SqlRow
            ).max_seq ?? 0,
          ) + 1;

        this.db
          .prepare(
            `INSERT INTO messages (
              id, session_id, turn_id, seq, role, content, reasoning,
              reasoning_visible, tool_call_id, tool_name, status,
              attachments_json, visibility, request_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.id,
            input.sessionId,
            input.turnId,
            seq,
            input.role,
            input.content,
            input.reasoning ?? null,
            input.reasoningVisible === false ? 0 : 1,
            input.toolCallId ?? null,
            input.toolName ?? null,
            input.status,
            input.attachments && input.attachments.length > 0
              ? JSON.stringify(input.attachments)
              : null,
            input.visibility === 'internal' ? 'internal' : 'visible',
            input.requestId ?? null,
            now,
            now,
          );
      }

      const row = this.db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(input.id) as SqlRow;
      const saved = mapMessageRow(row);
      // 索引跟着落库后的真实行走：status/visibility 以库里为准，
      // 流式中间态（running）与内部消息都不会进索引。
      this.syncMessageFts({
        id: saved.id,
        sessionId: saved.sessionId,
        role: saved.role,
        content: saved.content,
        status: saved.status,
        visibility: saved.visibility,
      });
      return saved;
    });
  }

  listMessages(sessionId: string, turnId?: string): Message[] {
    if (turnId !== undefined) {
      const rows = this.db
        .prepare('SELECT * FROM messages WHERE session_id = ? AND turn_id = ? ORDER BY seq ASC')
        .all(sessionId, turnId) as SqlRow[];
      return rows.map(mapMessageRow);
    }
    const rows = this.db
      .prepare(
        `SELECT m.* FROM messages m
         LEFT JOIN turns t ON t.id = m.turn_id
         WHERE m.session_id = ?
         ORDER BY COALESCE(t.seq, 0) ASC, m.seq ASC`,
      )
      .all(sessionId) as SqlRow[];
    return rows.map(mapMessageRow);
  }

  appendRunEvent<K extends RunEventType>(input: AppendRunEventInput<K>): RunEvent<K> {
    return this.runInTransaction(() => {
      if (input.turnId !== null) {
        this.assertTurnBelongsToSession(input.sessionId, input.turnId);
      }
      return this.appendRunEventUnchecked(input);
    });
  }

  private appendRunEventUnchecked<K extends RunEventType>(
    input: AppendRunEventInput<K>,
  ): RunEvent<K> {
    const seqRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM run_events WHERE session_id = ?')
      .get(input.sessionId) as SqlRow;
    const seq = Number(seqRow.max_seq ?? 0) + 1;
    const createdAt = input.createdAt ?? this.clock.nowIso();

    this.db
      .prepare(
        `INSERT INTO run_events (
          id, session_id, seq, turn_id, call_id, owner_kind, owner_id, owner_label, type, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.sessionId,
        seq,
        input.turnId,
        input.callId,
        input.owner.kind,
        input.owner.id,
        input.owner.label,
        input.type,
        JSON.stringify(input.payload),
        createdAt,
      );

    return {
      id: input.id,
      seq,
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      owner: input.owner,
      type: input.type,
      payload: input.payload,
      createdAt,
    } as RunEvent<K>;
  }

  listRunEvents(sessionId: string, afterSeq = 0): RunEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM run_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC')
      .all(sessionId, afterSeq) as SqlRow[];
    return rows.map(mapRunEventRow);
  }

  upsertUsageRecord(record: UsageRecord): UsageRecord {
    return this.runInTransaction(() => {
      if (record.sessionId === null && record.turnId !== null) {
        throw validationError('无会话归属的用量记录不能绑定轮次');
      }
      if (record.sessionId !== null && record.turnId !== null) {
        this.assertTurnBelongsToSession(record.sessionId, record.turnId);
      } else if (record.sessionId !== null) {
        if (!this.getSession(record.sessionId)) {
          throw notFound('Session', record.sessionId);
        }
      }

      const existingById = this.db
        .prepare('SELECT session_id, turn_id FROM usage_records WHERE id = ?')
        .get(record.id) as SqlRow | undefined;
      if (
        existingById &&
        (nullableStr(existingById.session_id) !== record.sessionId ||
          nullableStr(existingById.turn_id) !== record.turnId)
      ) {
        throw validationError(
          `用量记录 ${record.id} 归属冲突，禁止跨会话或跨轮次覆写`,
        );
      }

      if (record.sessionId !== null) {
        const existingByCall = this.db
          .prepare('SELECT turn_id FROM usage_records WHERE session_id = ? AND call_id = ?')
          .get(record.sessionId, record.callId) as SqlRow | undefined;
        if (existingByCall && nullableStr(existingByCall.turn_id) !== record.turnId) {
          throw validationError(
            `用量 callId ${record.callId} 已归属于轮次 ${nullableStr(existingByCall.turn_id) ?? '(无轮次)'}，禁止跨轮次篡改`,
          );
        }

        this.db
          .prepare(
            `INSERT INTO usage_records (
              id, call_id, session_id, turn_id, role, provider_id, model_id, status,
              input_tokens, uncached_input_tokens, output_tokens, cache_read_tokens,
              cache_write_tokens, reasoning_tokens, total_tokens, cache_inclusion,
              output_duration_ms, total_duration_ms, context_input_tokens,
              context_window_tokens, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id, call_id) DO UPDATE SET
              status = excluded.status,
              input_tokens = excluded.input_tokens,
              uncached_input_tokens = excluded.uncached_input_tokens,
              output_tokens = excluded.output_tokens,
              cache_read_tokens = excluded.cache_read_tokens,
              cache_write_tokens = excluded.cache_write_tokens,
              reasoning_tokens = excluded.reasoning_tokens,
              total_tokens = excluded.total_tokens,
              cache_inclusion = excluded.cache_inclusion,
              output_duration_ms = excluded.output_duration_ms,
              total_duration_ms = excluded.total_duration_ms,
              context_input_tokens = excluded.context_input_tokens,
              context_window_tokens = excluded.context_window_tokens`,
          )
          .run(
            record.id,
            record.callId,
            record.sessionId,
            record.turnId,
            record.role,
            record.providerId,
            record.modelId,
            record.status,
            record.inputTokens,
            record.uncachedInputTokens,
            record.outputTokens,
            record.cacheReadTokens,
            record.cacheWriteTokens,
            record.reasoningTokens,
            record.totalTokens,
            record.cacheInclusion,
            record.outputDurationMs,
            record.totalDurationMs,
            record.contextInputTokens,
            record.contextWindowTokens,
            record.createdAt,
          );

        const row = this.db
          .prepare('SELECT * FROM usage_records WHERE session_id = ? AND call_id = ?')
          .get(record.sessionId, record.callId) as SqlRow;
        return mapUsageRow(row);
      }

      // 全局无会话辅助用量（如新建会话页润色）：按 session_id IS NULL AND call_id 幂等更新。
      const existingGlobal = this.db
        .prepare('SELECT id FROM usage_records WHERE session_id IS NULL AND call_id = ?')
        .get(record.callId) as SqlRow | undefined;
      if (existingGlobal) {
        this.db
          .prepare(
            `UPDATE usage_records SET
              status = ?,
              input_tokens = ?,
              uncached_input_tokens = ?,
              output_tokens = ?,
              cache_read_tokens = ?,
              cache_write_tokens = ?,
              reasoning_tokens = ?,
              total_tokens = ?,
              cache_inclusion = ?,
              output_duration_ms = ?,
              total_duration_ms = ?,
              context_input_tokens = ?,
              context_window_tokens = ?
             WHERE id = ?`,
          )
          .run(
            record.status,
            record.inputTokens,
            record.uncachedInputTokens,
            record.outputTokens,
            record.cacheReadTokens,
            record.cacheWriteTokens,
            record.reasoningTokens,
            record.totalTokens,
            record.cacheInclusion,
            record.outputDurationMs,
            record.totalDurationMs,
            record.contextInputTokens,
            record.contextWindowTokens,
            str(existingGlobal.id),
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO usage_records (
              id, call_id, session_id, turn_id, role, provider_id, model_id, status,
              input_tokens, uncached_input_tokens, output_tokens, cache_read_tokens,
              cache_write_tokens, reasoning_tokens, total_tokens, cache_inclusion,
              output_duration_ms, total_duration_ms, context_input_tokens,
              context_window_tokens, created_at
            ) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            record.id,
            record.callId,
            record.role,
            record.providerId,
            record.modelId,
            record.status,
            record.inputTokens,
            record.uncachedInputTokens,
            record.outputTokens,
            record.cacheReadTokens,
            record.cacheWriteTokens,
            record.reasoningTokens,
            record.totalTokens,
            record.cacheInclusion,
            record.outputDurationMs,
            record.totalDurationMs,
            record.contextInputTokens,
            record.contextWindowTokens,
            record.createdAt,
          );
      }

      const row = this.db
        .prepare('SELECT * FROM usage_records WHERE session_id IS NULL AND call_id = ?')
        .get(record.callId) as SqlRow;
      return mapUsageRow(row);
    });
  }

  listUsageRecords(sessionId: string): UsageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM usage_records WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sessionId) as SqlRow[];
    return rows.map(mapUsageRow);
  }

  listGlobalUsageRecords(): UsageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM usage_records WHERE session_id IS NULL ORDER BY created_at ASC, rowid ASC')
      .all() as SqlRow[];
    return rows.map(mapUsageRow);
  }

  recordApprovalAudit(record: ApprovalAuditRecord): ApprovalAuditRecord {
    return this.runInTransaction(() => {
      this.assertTurnBelongsToSession(record.sessionId, record.turnId);
      this.db
        .prepare(
          `INSERT INTO approval_audits (
            id, approval_id, session_id, turn_id, call_id, action_digest, tool_name,
            action_type, normalized_path, summary, decision, decided_by_process_id,
            reason, audit_only, requested_at, decided_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          record.id,
          record.approvalId,
          record.sessionId,
          record.turnId,
          record.callId,
          record.actionDigest,
          record.toolName,
          record.actionType,
          record.normalizedPath,
          record.summary,
          record.decision,
          record.decidedByProcessId,
          record.reason,
          record.requestedAt,
          record.decidedAt,
        );
      const row = this.db
        .prepare('SELECT * FROM approval_audits WHERE approval_id = ?')
        .get(record.approvalId) as SqlRow;
      return mapApprovalAuditRow(row);
    });
  }

  updateApprovalAuditDecision(input: UpdateApprovalAuditInput): ApprovalAuditRecord {
    return this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM approval_audits WHERE approval_id = ?')
        .get(input.approvalId) as SqlRow | undefined;
      if (!existing) {
        throw notFound('ApprovalAudit', input.approvalId);
      }
      this.db
        .prepare(
          `UPDATE approval_audits
           SET decision = ?, decided_by_process_id = ?, reason = ?, decided_at = ?
           WHERE approval_id = ?`,
        )
        .run(
          input.decision,
          input.decidedByProcessId,
          input.reason,
          input.decidedAt,
          input.approvalId,
        );
      const updated = this.db
        .prepare('SELECT * FROM approval_audits WHERE approval_id = ?')
        .get(input.approvalId) as SqlRow;
      return mapApprovalAuditRow(updated);
    });
  }

  listApprovalAudits(sessionId: string): ApprovalAuditRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM approval_audits WHERE session_id = ? ORDER BY requested_at ASC')
      .all(sessionId) as SqlRow[];
    return rows.map(mapApprovalAuditRow);
  }

  /**
   * 只取某会话的待决审批（board #298 P2①）：宿主聚合成员待决审批时用它，
   * 避免每 10s 把全历史审计行拉回内存再滤。不动表结构（#213 约束），
   * 仅在既有 approval_audits 上加 decision='pending' 过滤。
   */
  listPendingApprovalAudits(sessionId: string): ApprovalAuditRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM approval_audits WHERE session_id = ? AND decision = 'pending' ORDER BY requested_at ASC",
      )
      .all(sessionId) as SqlRow[];
    return rows.map(mapApprovalAuditRow);
  }

  recordFileChange(change: FileChange): FileChange {
    return this.runInTransaction(() => {
      this.assertTurnBelongsToSession(change.sessionId, change.turnId);
      this.db
        .prepare(
          `INSERT INTO file_changes (
            id, session_id, turn_id, call_id, path, previous_path, operation,
            added_lines, removed_lines, patch, before_hash, after_hash, is_binary, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          change.id,
          change.sessionId,
          change.turnId,
          change.callId,
          change.path,
          change.previousPath,
          change.operation,
          change.addedLines,
          change.removedLines,
          change.patch,
          change.beforeHash,
          change.afterHash,
          change.isBinary ? 1 : 0,
          change.createdAt,
        );
      const row = this.db
        .prepare('SELECT * FROM file_changes WHERE id = ?')
        .get(change.id) as SqlRow;
      return mapFileChangeRow(row);
    });
  }

  listFileChanges(sessionId: string, turnId?: string): FileChange[] {
    if (turnId !== undefined) {
      const rows = this.db
        .prepare(
          'SELECT * FROM file_changes WHERE session_id = ? AND turn_id = ? ORDER BY created_at ASC',
        )
        .all(sessionId, turnId) as SqlRow[];
      return rows.map(mapFileChangeRow);
    }
    const rows = this.db
      .prepare('SELECT * FROM file_changes WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as SqlRow[];
    return rows.map(mapFileChangeRow);
  }

  /** 记录某次文件改动的内容快照引用（回滚用）。 */
  recordFileSnapshot(input: {
    changeId: string;
    relPath: string;
    sizeBytes: number;
    sha256: string;
    createdAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO file_snapshots (change_id, rel_path, size_bytes, sha256, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(change_id) DO UPDATE SET
           rel_path = excluded.rel_path,
           size_bytes = excluded.size_bytes,
           sha256 = excluded.sha256,
           created_at = excluded.created_at`,
      )
      .run(input.changeId, input.relPath, input.sizeBytes, input.sha256, input.createdAt);
  }

  getFileSnapshot(changeId: string): {
    relPath: string;
    sizeBytes: number;
    sha256: string;
    createdAt: string;
  } | null {
    const row = this.db
      .prepare('SELECT * FROM file_snapshots WHERE change_id = ?')
      .get(changeId) as SqlRow | undefined;
    if (!row) return null;
    return {
      relPath: str(row.rel_path),
      sizeBytes: Number(row.size_bytes),
      sha256: str(row.sha256),
      createdAt: str(row.created_at),
    };
  }

  acquireSessionLease(input: AcquireLeaseInput): LeaseAcquireResult {
    return this.runInTransaction(() => {
      if (!this.getSession(input.sessionId)) {
        throw notFound('Session', input.sessionId);
      }

      const nowMs = this.clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + Math.max(1, input.ttlMs)).toISOString();

      const existingRow = this.db
        .prepare('SELECT * FROM session_leases WHERE session_id = ?')
        .get(input.sessionId) as SqlRow | undefined;

      if (existingRow) {
        const existing = mapLeaseRow(existingRow);
        if (
          existing.expiresAt > nowIso &&
          existing.leaseToken !== input.leaseToken &&
          !isHolderProcessDead(existing.holderProcessId)
        ) {
          return {
            acquired: false,
            conflict: existing,
          };
        }
      }

      const recoveredStaleRun = this.recoverStaleSessionRunsInTx(input.sessionId, nowIso);

      this.db
        .prepare(
          `INSERT INTO session_leases (session_id, holder_process_id, lease_token, acquired_at, heartbeat_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             holder_process_id = excluded.holder_process_id,
             lease_token = excluded.lease_token,
             acquired_at = excluded.acquired_at,
             heartbeat_at = excluded.heartbeat_at,
             expires_at = excluded.expires_at`,
        )
        .run(
          input.sessionId,
          input.holderProcessId,
          input.leaseToken,
          nowIso,
          nowIso,
          expiresAt,
        );

      return {
        acquired: true,
        lease: {
          sessionId: input.sessionId,
          holderProcessId: input.holderProcessId,
          leaseToken: input.leaseToken,
          acquiredAt: nowIso,
          heartbeatAt: nowIso,
          expiresAt,
        },
        recoveredStaleRun,
      };
    });
  }

  heartbeatSessionLease(input: HeartbeatLeaseInput): boolean {
    return this.runInTransaction(() => {
      const nowMs = this.clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + Math.max(1, input.ttlMs)).toISOString();

      const existingRow = this.db
        .prepare('SELECT * FROM session_leases WHERE session_id = ?')
        .get(input.sessionId) as SqlRow | undefined;
      if (!existingRow) {
        return false;
      }
      const existing = mapLeaseRow(existingRow);
      if (existing.leaseToken !== input.leaseToken || existing.expiresAt <= nowIso) {
        return false;
      }

      const info = this.db
        .prepare(
          `UPDATE session_leases
           SET heartbeat_at = ?, expires_at = ?
           WHERE session_id = ? AND lease_token = ?`,
        )
        .run(nowIso, expiresAt, input.sessionId, input.leaseToken);
      return Number(info.changes) > 0;
    });
  }

  releaseSessionLease(input: ReleaseLeaseInput): boolean {
    const info = this.db
      .prepare('DELETE FROM session_leases WHERE session_id = ? AND lease_token = ?')
      .run(input.sessionId, input.leaseToken);
    return Number(info.changes) > 0;
  }

  getSessionLease(sessionId: string): SessionLeaseRecord | null {
    const row = this.db
      .prepare('SELECT * FROM session_leases WHERE session_id = ?')
      .get(sessionId) as SqlRow | undefined;
    return row ? mapLeaseRow(row) : null;
  }

  withSessionLease<T>(sessionId: string, leaseToken: string, fn: () => T): T {
    return this.runInTransaction(() => {
      const nowIso = this.clock.nowIso();
      const existingRow = this.db
        .prepare('SELECT * FROM session_leases WHERE session_id = ?')
        .get(sessionId) as SqlRow | undefined;
      if (!existingRow) {
        throw leaseConflict(sessionId, 'expired', nowIso);
      }
      const existing = mapLeaseRow(existingRow);
      if (existing.leaseToken !== leaseToken || existing.expiresAt <= nowIso) {
        throw leaseConflict(sessionId, existing.holderProcessId, existing.expiresAt);
      }
      return fn();
    });
  }

  withUncontestedTurnWrite<T>(sessionId: string, turnId: string | null, fn: () => T): T {
    return this.runInTransaction(() => {
      const nowIso = this.clock.nowIso();
      const existingRow = this.db
        .prepare('SELECT * FROM session_leases WHERE session_id = ?')
        .get(sessionId) as SqlRow | undefined;
      if (existingRow) {
        const existing = mapLeaseRow(existingRow);
        if (existing.expiresAt > nowIso) {
          throw leaseConflict(sessionId, existing.holderProcessId, existing.expiresAt);
        }
      }
      if (turnId !== null) {
        const turn = this.assertTurnBelongsToSession(sessionId, turnId);
        if (turn.status !== 'running' && turn.status !== 'waitingApproval') {
          throw validationError(
            `拒绝迟到写入：轮次 ${turnId} 已处于终态 ${turn.status}`,
          );
        }
      }
      return fn();
    });
  }

  /**
   * 启动巡检：把没有活租约却仍停在 running/waitingApproval 的轮次收敛为终态。
   *
   * 为什么需要独立巡检：既有恢复只在「获取租约」（即下一次发消息）时触发，
   * 一个中途崩溃或异常退出的轮次可能长期停在 running——界面显示「已工作 N 分钟」
   * 而实际没有任何进程在跑，停止键也按不到（内存里没有对应 run）。
   * 这里在应用启动时主动扫一遍，把陈旧轮次如实标成 interrupted，避免幽灵运行态。
   *
   * 判定口径：租约存在且未过期 → 真的有进程在跑，跳过；
   * 否则视为陈旧，标为 failed 并记录可恢复原因（与崩溃恢复同语义）。
   */
  reconcileOrphanRunsOnStartup(): { sessions: number; turns: number } {
    const nowIso = this.clock.nowIso();
    let sessions = 0;
    let turns = 0;
    for (const session of this.listAllSessions()) {
      const lease = this.getSessionLease(session.id);
      if (lease && lease.expiresAt > nowIso && !isHolderProcessDead(lease.holderProcessId)) continue;
      // 手工编辑的载体轮次不是执行轮次：直接收口为 completed，不套用「崩溃恢复」语义。
      const manualRows = this.db
        .prepare(
          `SELECT id FROM turns WHERE session_id = ? AND id LIKE 'manual/_%' ESCAPE '/' AND status IN ('running', 'waitingApproval')`,
        )
        .all(session.id) as SqlRow[];
      for (const row of manualRows) {
        this.db
          .prepare('UPDATE turns SET status = ?, ended_at = ?, error_json = NULL WHERE id = ?')
          .run('completed', nowIso, String(row.id));
      }
      const staleCount = (
        this.db
          .prepare(
            `SELECT COUNT(*) AS c FROM turns WHERE session_id = ? AND status IN ('running', 'waitingApproval')`,
          )
          .get(session.id) as SqlRow
      );
      const count = Number(staleCount?.c ?? 0);
      if (count === 0 && session.status !== 'running' && session.status !== 'waitingApproval') {
        continue;
      }
      if (this.recoverStaleSessionRuns(session.id)) {
        sessions += 1;
        turns += count;
      }
    }
    return { sessions, turns };
  }

  recoverStaleSessionRuns(sessionId: string): boolean {
    return this.runInTransaction(() => {
      const nowIso = this.clock.nowIso();
      const existingRow = this.db
        .prepare('SELECT * FROM session_leases WHERE session_id = ?')
        .get(sessionId) as SqlRow | undefined;
      if (existingRow) {
        const existing = mapLeaseRow(existingRow);
        if (existing.expiresAt > nowIso && !isHolderProcessDead(existing.holderProcessId)) {
          return false;
        }
        this.db.prepare('DELETE FROM session_leases WHERE session_id = ?').run(sessionId);
      }
      return this.recoverStaleSessionRunsInTx(sessionId, nowIso);
    });
  }

  private recoverStaleSessionRunsInTx(sessionId: string, nowIso: string): boolean {
    const session = this.getSession(sessionId);
    if (!session) {
      return false;
    }

    const staleTurns = (
      this.db
        .prepare(
          `SELECT * FROM turns WHERE session_id = ? AND status IN ('running', 'waitingApproval') ORDER BY seq ASC`,
        )
        .all(sessionId) as SqlRow[]
    ).map(mapTurnRow);

    const sessionIsActive =
      session.status === 'running' || session.status === 'waitingApproval';

    let recovered = false;

    if (staleTurns.length > 0 || sessionIsActive) {
      recovered = true;
      const recoveryError: ErrorInfo = {
        code: 'INTERNAL_ERROR',
        message: '写入租约过期或持有进程异常退出，已从中断状态安全恢复',
        recoverable: true,
        detail: 'CRASH_RECOVERY',
      };

      for (const staleTurn of staleTurns) {
        this.db
          .prepare('UPDATE turns SET status = ?, ended_at = ?, error_json = ? WHERE id = ?')
          .run('failed', nowIso, JSON.stringify(recoveryError), staleTurn.id);

        const updatedTurn: Turn = {
          ...staleTurn,
          status: 'failed',
          endedAt: nowIso,
          error: recoveryError,
        };

        this.appendRunEventUnchecked({
          id: newId('evt'),
          sessionId,
          turnId: staleTurn.id,
          callId: null,
          owner: { kind: 'system', id: 'crash-recovery', label: '崩溃恢复' },
          type: 'turn.failed',
          payload: {
            turn: updatedTurn,
            error: recoveryError,
          },
          createdAt: nowIso,
        });
      }

      this.db
        .prepare(
          `UPDATE messages SET status = 'failed', updated_at = ?
           WHERE session_id = ? AND status IN ('running', 'waitingApproval')`,
        )
        .run(nowIso, sessionId);

      this.db
        .prepare(
          `UPDATE approval_audits
           SET decision = 'aborted', reason = '会话运行中断恢复', decided_at = ?
           WHERE session_id = ? AND decision = 'pending'`,
        )
        .run(nowIso, sessionId);

      this.db
        .prepare(
          `UPDATE sessions SET status = 'failed', active_turn_id = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(nowIso, sessionId);

      this.appendRunEventUnchecked({
        id: newId('evt'),
        sessionId,
        turnId: null,
        callId: null,
        owner: { kind: 'system', id: 'crash-recovery', label: '崩溃恢复' },
        type: 'session.status',
        payload: {
          status: 'failed',
          reason: recoveryError.message,
        },
        createdAt: nowIso,
      });
    }

    const reconstructed = this.reconstructPartialMessagesFromEventsInTx(sessionId);
    return recovered || reconstructed;
  }

  private reconstructPartialMessagesFromEventsInTx(sessionId: string): boolean {
    const turns = this.listTurns(sessionId);
    const turnsById = new Map(turns.map((t) => [t.id, t]));
    const existingMessages = this.listMessages(sessionId);
    const messagesById = new Map(existingMessages.map((m) => [m.id, m]));
    const events = this.listRunEvents(sessionId);

    interface DeltaAcc {
      turnId: string;
      role: MessageRole;
      content: string;
      reasoning: string;
      hasReasoning: boolean;
    }

    const deltasByMsgId = new Map<string, DeltaAcc>();
    const completedMsgIds = new Set<string>();

    for (const evt of events) {
      if (evt.type === 'message.delta' && evt.turnId !== null) {
        const msgId = evt.payload.messageId;
        let acc = deltasByMsgId.get(msgId);
        if (!acc) {
          acc = {
            turnId: evt.turnId,
            role: evt.payload.role,
            content: '',
            reasoning: '',
            hasReasoning: false,
          };
          deltasByMsgId.set(msgId, acc);
        }
        if (evt.payload.contentDelta !== null) {
          acc.content += evt.payload.contentDelta;
        }
        if (evt.payload.reasoningDelta !== null) {
          acc.hasReasoning = true;
          acc.reasoning += evt.payload.reasoningDelta;
        }
      } else if (evt.type === 'message.completed') {
        completedMsgIds.add(evt.payload.message.id);
      }
    }

    let reconstructed = false;
    for (const [msgId, acc] of deltasByMsgId.entries()) {
      if (completedMsgIds.has(msgId)) {
        continue;
      }
      const turn = turnsById.get(acc.turnId);
      if (
        !turn ||
        turn.status === 'running' ||
        turn.status === 'waitingApproval' ||
        turn.status === 'completed'
      ) {
        continue;
      }
      const targetStatus: TurnStatus = turn.status === 'stopped' ? 'stopped' : 'failed';
      const targetReasoning = acc.hasReasoning ? acc.reasoning : null;
      const existing = messagesById.get(msgId);
      if (
        !existing ||
        existing.content !== acc.content ||
        existing.reasoning !== targetReasoning ||
        existing.status !== targetStatus
      ) {
        const turnMaxSeqRow = this.db
          .prepare(
            'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE session_id = ? AND turn_id = ?',
          )
          .get(sessionId, acc.turnId) as SqlRow;
        const seq = existing ? existing.seq : Number(turnMaxSeqRow.max_seq ?? 0) + 1;
        this.upsertMessage({
          id: msgId,
          sessionId,
          turnId: acc.turnId,
          seq,
          role: acc.role,
          content: acc.content,
          reasoning: targetReasoning,
          status: targetStatus,
        });
        reconstructed = true;
      }
    }
    return reconstructed;
  }

  listProviderConfigs(): Array<Omit<ProviderConfigPublic, 'hasApiKey'>> {
    const rows = this.db
      .prepare('SELECT * FROM provider_configs ORDER BY updated_at DESC, id ASC')
      .all() as SqlRow[];
    return rows.map(mapProviderConfigRow);
  }

  saveProviderConfig(
    input: SaveProviderConfigInput,
  ): Omit<ProviderConfigPublic, 'hasApiKey'> {
    if (!input.id.trim() || !input.name.trim() || !input.baseUrl.trim() || !input.defaultModelId.trim()) {
      throw validationError('ProviderConfig 必填字段不能为空');
    }
    const now = this.clock.nowIso();
    const normalizeFace = (face: ProviderFacePublic) => ({
      protocol: face.protocol,
      baseUrl: face.baseUrl.trim().replace(/\/+$/, ''),
      ...(face.modelsUrl ? { modelsUrl: face.modelsUrl.trim() } : {}),
      ...(face.authMode ? { authMode: face.authMode } : {}),
      ...(face.pathMode ? { pathMode: face.pathMode } : {}),
    });

    // faces 是唯一真源，顶层 protocol/baseUrl/authMode 恒为 faces[0] 的投影。
    // 显式给 faces：整体替换；未给 faces：保留旧面，但把默认面同步成本次顶层值（维持不变量，
    // 否则用户改地址会被静默忽略——界面显示新地址、实际请求仍发往旧面）。
    let facesJson: string | null;
    if (input.faces !== undefined && input.faces.length > 0) {
      facesJson = JSON.stringify(input.faces.map(normalizeFace));
    } else {
      const existingFaces = this.getProviderConfig(input.id.trim())?.faces ?? [];
      if (existingFaces.length > 0) {
        const merged = [...existingFaces];
        merged[0] = {
          ...merged[0],
          protocol: input.protocol,
          baseUrl: input.baseUrl.trim().replace(/\/+$/, ''),
          ...(input.authMode ? { authMode: input.authMode } : {}),
        };
        facesJson = JSON.stringify(merged.map(normalizeFace));
      } else {
        facesJson = null;
      }
    }

    const primaryFace = input.faces?.[0];
    const effectiveProtocol = primaryFace?.protocol ?? input.protocol;
    const effectiveBaseUrl = (primaryFace?.baseUrl ?? input.baseUrl).trim();
    const authMode = (primaryFace?.authMode ?? input.authMode) ?? null;
    const requestIdentity = input.requestIdentity ?? null;
    const presetId =
      typeof input.presetId === 'string' && input.presetId.trim()
        ? input.presetId.trim()
        : null;
    const modelProtocolsJson =
      input.modelProtocols !== undefined ? JSON.stringify(input.modelProtocols) : null;
    const modelsJson =
      input.models !== undefined
        ? JSON.stringify(
            Array.from(
              new Set(
                input.models
                  .map((m) => m.trim())
                  .filter((m) => m.length > 0),
              ),
            ),
          )
        : null;
    const modelOptions = normalizeModelOptions(input.modelOptions);
    const modelOptionsJson = modelOptions !== undefined ? JSON.stringify(modelOptions) : null;

    this.db
      .prepare(
        `INSERT INTO provider_configs (
           id, name, protocol, base_url, default_model_id,
           auth_mode, request_identity, preset_id, models_json, model_options_json,
           faces_json, model_protocols_json, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           protocol = excluded.protocol,
           base_url = excluded.base_url,
           default_model_id = excluded.default_model_id,
           auth_mode = excluded.auth_mode,
           request_identity = excluded.request_identity,
           preset_id = excluded.preset_id,
           models_json = excluded.models_json,
           model_options_json = excluded.model_options_json,
           faces_json = excluded.faces_json,
           model_protocols_json = COALESCE(
             excluded.model_protocols_json,
             provider_configs.model_protocols_json
           ),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.id.trim(),
        input.name.trim(),
        effectiveProtocol,
        effectiveBaseUrl,
        input.defaultModelId.trim(),
        authMode,
        requestIdentity,
        presetId,
        modelsJson,
        modelOptionsJson,
        facesJson,
        modelProtocolsJson,
        now,
      );
    return this.getProviderConfig(input.id.trim())!;
  }

  getProviderConfig(
    providerId: string,
  ): Omit<ProviderConfigPublic, 'hasApiKey'> | null {
    const row = this.db
      .prepare('SELECT * FROM provider_configs WHERE id = ?')
      .get(providerId) as SqlRow | undefined;
    return row ? mapProviderConfigRow(row) : null;
  }

  deleteProviderConfig(providerId: string): boolean {
    const id = providerId.trim();
    if (!id) {
      throw validationError('providerId 不能为空');
    }
    const info = this.db
      .prepare('DELETE FROM provider_configs WHERE id = ?')
      .run(id);
    return Number(info.changes) > 0;
  }

  // ================================================================ Team / 团队（v16）
  // 存储边界只做行级 CRUD 与约束校验；生命周期/唤醒/角色工具裁剪在 team-service（切片 2）。

  private requireTeam(teamId: string): Team {
    const team = this.getTeam(teamId);
    if (!team) {
      throw notFound('Team', teamId);
    }
    return team;
  }

  createTeam(input: CreateTeamStorageInput): Team {
    return this.runInTransaction(() => {
      const title = input.title.trim();
      if (!title) {
        throw validationError('团队名称不能为空');
      }
      const coordinator = this.getSession(input.coordinatorSessionId);
      if (!coordinator) {
        throw notFound('Session', input.coordinatorSessionId);
      }
      if (coordinator.kind !== 'main') {
        throw validationError('团队只能挂在主会话（协调会话）下');
      }
      const now = this.clock.nowIso();
      const team: Team = {
        id: newId('team'),
        coordinatorSessionId: coordinator.id,
        title,
        teamReadonly: input.teamReadonly ?? false,
        createdAt: now,
        archivedAt: null,
      };
      this.db
        .prepare(
          `INSERT INTO teams (id, coordinator_session_id, title, team_readonly, created_at, archived_at)
           VALUES (?, ?, ?, ?, ?, NULL)`,
        )
        .run(team.id, team.coordinatorSessionId, team.title, team.teamReadonly ? 1 : 0, now);
      // 默认频道 main：全队可见（members_json 空数组=不限）。
      this.db
        .prepare(
          `INSERT INTO team_channels (team_id, name, members_json, created_by, created_at)
           VALUES (?, ?, '[]', 'coordinator', ?)`,
        )
        .run(team.id, TEAM_DEFAULT_CHANNEL, now);
      return team;
    });
  }

  getTeam(teamId: string): Team | null {
    const row = this.db.prepare('SELECT * FROM teams WHERE id = ?').get(teamId) as
      | SqlRow
      | undefined;
    return row ? mapTeamRow(row) : null;
  }

  /** 某协调会话当前活跃的团队（解散归档的不算）；没有则 null。 */
  getTeamByCoordinatorSession(sessionId: string): Team | null {
    const row = this.db
      .prepare(
        'SELECT * FROM teams WHERE coordinator_session_id = ? AND archived_at IS NULL ORDER BY created_at DESC LIMIT 1',
      )
      .get(sessionId) as SqlRow | undefined;
    return row ? mapTeamRow(row) : null;
  }

  listTeams(includeArchived = false): Team[] {
    const rows = (
      includeArchived
        ? this.db.prepare('SELECT * FROM teams ORDER BY created_at DESC').all()
        : this.db
            .prepare('SELECT * FROM teams WHERE archived_at IS NULL ORDER BY created_at DESC')
            .all()
    ) as SqlRow[];
    return rows.map(mapTeamRow);
  }

  setTeamTitle(teamId: string, title: string): Team {
    return this.runInTransaction(() => {
      this.requireTeam(teamId);
      const trimmed = title.trim();
      if (!trimmed) {
        throw validationError('团队名称不能为空');
      }
      this.db.prepare('UPDATE teams SET title = ? WHERE id = ?').run(trimmed, teamId);
      return this.requireTeam(teamId);
    });
  }

  setTeamReadonly(teamId: string, readonly: boolean): Team {
    return this.runInTransaction(() => {
      this.requireTeam(teamId);
      this.db
        .prepare('UPDATE teams SET team_readonly = ? WHERE id = ?')
        .run(readonly ? 1 : 0, teamId);
      return this.requireTeam(teamId);
    });
  }

  /** 解散归档（留痕不删）；archived=false 取消归档。 */
  archiveTeam(teamId: string, archived = true): Team {
    return this.runInTransaction(() => {
      this.requireTeam(teamId);
      this.db
        .prepare('UPDATE teams SET archived_at = ? WHERE id = ?')
        .run(archived ? this.clock.nowIso() : null, teamId);
      return this.requireTeam(teamId);
    });
  }

  createTeamMember(input: CreateTeamMemberStorageInput): TeamMember {
    return this.runInTransaction(() => {
      const team = this.requireTeam(input.teamId);
      if (team.archivedAt !== null) {
        throw validationError('团队已归档，不能添加成员');
      }
      const name = input.name.trim();
      if (!name) {
        throw validationError('成员名不能为空');
      }
      if (!TEAM_MEMBER_ROLES.includes(input.role)) {
        throw validationError(`非法成员角色：${input.role}`);
      }
      const workspaceMode = input.workspaceMode ?? 'inherit';
      if (!TEAM_WORKSPACE_MODES.includes(workspaceMode)) {
        throw validationError(`非法工作区模式：${workspaceMode}`);
      }
      const workspacePathRaw = input.workspacePath.trim();
      if (!workspacePathRaw) {
        throw validationError('成员 workspacePath 不能为空');
      }
      // 存储隔离第二道地板（对照 createSession / createProject 先例）：
      // 成员工作区永远不许落在 dataDir/dbDir 内或反向包含，任何上游误传都在入库前被拒。
      const memberWorkspacePath = path.resolve(workspacePathRaw);
      assertStorageWorkspaceSeparation(this.dataDir, this.dbPath, [memberWorkspacePath]);
      const session = this.getSession(input.sessionId);
      if (!session) {
        throw notFound('Session', input.sessionId);
      }
      if (input.role === 'coordinator') {
        if (session.id !== team.coordinatorSessionId) {
          throw validationError('协调员成员必须绑定协调会话本身');
        }
      } else if (session.kind !== 'member' || session.parentSessionId !== team.coordinatorSessionId) {
        throw validationError('成员会话必须是 kind=member 且挂在协调会话下的子会话');
      }
      // 队内名字唯一：先查给出友好错误，表上 UNIQUE(team_id, name) 兜底。
      const dupName = this.db
        .prepare('SELECT id FROM team_members WHERE team_id = ? AND name = ?')
        .get(input.teamId, name);
      if (dupName) {
        throw validationError(`成员名「${name}」在队内已存在`);
      }
      // 一个会话只能对应一个成员（用量按 session_id join 聚合的前提）；
      // 原团队已解散归档时，允许原协调主会话重新建队并担任新队协调员。
      const dupSession =
        input.role === 'coordinator'
          ? this.db
              .prepare(
                `SELECT m.id FROM team_members m
                 JOIN teams t ON t.id = m.team_id
                 WHERE m.session_id = ? AND t.archived_at IS NULL`,
              )
              .get(input.sessionId)
          : this.db
              .prepare('SELECT id FROM team_members WHERE session_id = ?')
              .get(input.sessionId);
      if (dupSession) {
        throw validationError(`会话 ${input.sessionId} 已是团队成员，不能重复入队`);
      }
      const spawnedByMemberId = input.spawnedByMemberId ?? null;
      if (spawnedByMemberId !== null) {
        const spawner = this.db
          .prepare('SELECT id FROM team_members WHERE id = ? AND team_id = ?')
          .get(spawnedByMemberId, input.teamId);
        if (!spawner) {
          throw validationError('spawnedByMemberId 必须是同队成员');
        }
      }
      const now = this.clock.nowIso();
      const id = newId('tm');
      this.db
        .prepare(
          `INSERT INTO team_members (
            id, team_id, name, role, session_id, model_id,
            enable_write, enable_mcp, enable_subagent,
            workspace_mode, workspace_path, spawned_by_member_id, state, created_at, collaboration_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
        )
        .run(
          id,
          input.teamId,
          name,
          input.role,
          input.sessionId,
          input.modelId ?? null,
          (input.enableWrite ?? true) ? 1 : 0,
          (input.enableMcp ?? false) ? 1 : 0,
          (input.enableSubagent ?? false) ? 1 : 0,
          workspaceMode,
          memberWorkspacePath,
          spawnedByMemberId,
          now,
          JSON.stringify({ providerId: input.providerId, profileId: input.profileId, duty: input.duty, model: input.model, prompt: input.profilePrompt }),
        );
      return this.requireTeamMember(id);
    });
  }

  private requireTeamMember(memberId: string): TeamMember {
    const member = this.getTeamMember(memberId);
    if (!member) {
      throw notFound('TeamMember', memberId);
    }
    return member;
  }

  getTeamMember(memberId: string): TeamMember | null {
    const row = this.db.prepare('SELECT * FROM team_members WHERE id = ?').get(memberId) as
      | SqlRow
      | undefined;
    return row ? mapTeamMemberRow(row) : null;
  }

  getTeamMemberByName(teamId: string, name: string): TeamMember | null {
    const row = this.db
      .prepare('SELECT * FROM team_members WHERE team_id = ? AND name = ?')
      .get(teamId, name) as SqlRow | undefined;
    return row ? mapTeamMemberRow(row) : null;
  }

  /** 全花名册（含 killed，UI 收进「已归档」折叠区）；按加入顺序。 */
  listTeamMembers(teamId: string): TeamMember[] {
    const rows = this.db
      .prepare('SELECT * FROM team_members WHERE team_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(teamId) as SqlRow[];
    return rows.map(mapTeamMemberRow);
  }

  setTeamMemberState(memberId: string, state: TeamMemberState): TeamMember {
    return this.runInTransaction(() => {
      this.requireTeamMember(memberId);
      if (!TEAM_MEMBER_STATES.includes(state)) {
        throw validationError(`非法成员状态：${state}`);
      }
      this.db.prepare('UPDATE team_members SET state = ? WHERE id = ?').run(state, memberId);
      return this.requireTeamMember(memberId);
    });
  }

  /** 成员配置补丁（热切模型/三开关/工作区）；未给的字段保持原值。 */
  updateTeamMember(memberId: string, patch: UpdateTeamMemberStorageInput): TeamMember {
    return this.runInTransaction(() => {
      const existing = this.requireTeamMember(memberId);
      const modelId = patch.modelId !== undefined ? patch.modelId : existing.modelId;
      const enableWrite = patch.enableWrite ?? existing.enableWrite;
      const enableMcp = patch.enableMcp ?? existing.enableMcp;
      const enableSubagent = patch.enableSubagent ?? existing.enableSubagent;
      const workspaceMode = patch.workspaceMode ?? existing.workspaceMode;
      if (!TEAM_WORKSPACE_MODES.includes(workspaceMode)) {
        throw validationError(`非法工作区模式：${workspaceMode}`);
      }
      const workspacePath =
        patch.workspacePath !== undefined ? path.resolve(patch.workspacePath) : existing.workspacePath;
      const row = this.db.prepare('SELECT collaboration_json FROM team_members WHERE id = ?').get(memberId) as SqlRow;
      const metadata = parseTeamMemberCollaboration(row.collaboration_json);
      if (patch.providerId !== undefined) metadata.providerId = patch.providerId;
      if (patch.model !== undefined) metadata.model = patch.model;
      if (patch.profileId !== undefined) {
        if (patch.profileId === null) delete metadata.profileId;
        else metadata.profileId = patch.profileId;
      }
      this.db
        .prepare(
          `UPDATE team_members
           SET model_id = ?, enable_write = ?, enable_mcp = ?, enable_subagent = ?,
               workspace_mode = ?, workspace_path = ?, collaboration_json = ?
           WHERE id = ?`,
        )
        .run(
          modelId,
          enableWrite ? 1 : 0,
          enableMcp ? 1 : 0,
          enableSubagent ? 1 : 0,
          workspaceMode,
          workspacePath,
          JSON.stringify(metadata),
          memberId,
        );
      return this.requireTeamMember(memberId);
    });
  }

  getTeamMemberProfilePrompt(memberId: string): string | null {
    const row = this.db.prepare('SELECT collaboration_json FROM team_members WHERE id = ?').get(memberId) as SqlRow | undefined;
    return parseTeamMemberCollaboration(row?.collaboration_json).prompt ?? null;
  }

  /** 发留言：seq 由 AUTOINCREMENT 分配，全队单调递增（删除不复用）。 */
  appendTeamMessage(input: AppendTeamMessageStorageInput): BoardMessage {
    return this.runInTransaction(() => {
      this.requireTeam(input.teamId);
      const sender = input.sender.trim();
      if (!sender) {
        throw validationError('留言 sender 不能为空');
      }
      if (!input.text.trim()) {
        throw validationError('留言正文不能为空');
      }
      if (input.text.length > TEAM_MESSAGE_TEXT_MAX) {
        throw validationError(`留言正文不能超过 ${TEAM_MESSAGE_TEXT_MAX} 字符`);
      }
      const kind = input.kind ?? 'post';
      if (!TEAM_MESSAGE_KINDS.includes(kind)) {
        throw validationError(`非法留言类别：${kind}`);
      }
      const dmTo = input.dmTo ?? null;
      if (kind === 'dm' && !dmTo) {
        throw validationError('私聊留言必须指定 dmTo');
      }
      if (kind !== 'dm' && dmTo !== null) {
        throw validationError('只有私聊留言可以指定 dmTo');
      }
      const channel = (input.channel ?? TEAM_DEFAULT_CHANNEL).trim() || TEAM_DEFAULT_CHANNEL;
      const mentions = input.mentions ?? [];
      const info = this.db
        .prepare(
          `INSERT INTO team_messages (team_id, sender, text, mentions_json, channel, kind, dm_to, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.teamId,
          sender,
          input.text,
          JSON.stringify(mentions),
          channel,
          kind,
          dmTo,
          this.clock.nowIso(),
        );
      const row = this.db
        .prepare('SELECT * FROM team_messages WHERE seq = ?')
        .get(Number(info.lastInsertRowid)) as SqlRow;
      return mapTeamMessageRow(row);
    });
  }

  /** 读留言板：seqs 精确取（忽略 since/limit/channel）；否则 since 游标增量 + 频道过滤。 */
  readTeamMessages(teamId: string, options: ReadTeamMessagesOptions = {}): BoardMessage[] {
    if (options.seqs !== undefined) {
      if (options.seqs.length === 0) return [];
      const placeholders = options.seqs.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT * FROM team_messages WHERE team_id = ? AND seq IN (${placeholders}) ORDER BY seq ASC`,
        )
        .all(teamId, ...options.seqs) as SqlRow[];
      return rows.map(mapTeamMessageRow);
    }
    const since = options.since ?? 0;
    const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 20)));
    const rows = (
      options.channel !== undefined
        ? this.db
            .prepare(
              'SELECT * FROM team_messages WHERE team_id = ? AND seq > ? AND channel = ? ORDER BY seq ASC LIMIT ?',
            )
            .all(teamId, since, options.channel, limit)
        : this.db
            .prepare(
              'SELECT * FROM team_messages WHERE team_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
            )
            .all(teamId, since, limit)
    ) as SqlRow[];
    return rows.map(mapTeamMessageRow);
  }

  /** 留言板最新 seq；空板为 0。 */
  getTeamBoardHeadSeq(teamId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS head FROM team_messages WHERE team_id = ?')
      .get(teamId) as SqlRow;
    return Number(row.head ?? 0);
  }

  createTeamChannel(input: CreateTeamChannelStorageInput): TeamChannel {
    return this.runInTransaction(() => {
      this.requireTeam(input.teamId);
      const name = input.name.trim();
      if (!name) {
        throw validationError('频道名不能为空');
      }
      const existing = this.db
        .prepare('SELECT name FROM team_channels WHERE team_id = ? AND name = ?')
        .get(input.teamId, name);
      if (existing) {
        throw validationError(`频道「${name}」已存在`);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare(
          `INSERT INTO team_channels (team_id, name, members_json, created_by, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(input.teamId, name, JSON.stringify(input.members ?? []), input.createdBy, now);
      return {
        teamId: input.teamId,
        name,
        members: input.members ?? [],
        createdBy: input.createdBy,
        createdAt: now,
      };
    });
  }

  listTeamChannels(teamId: string): TeamChannel[] {
    const rows = this.db
      .prepare('SELECT * FROM team_channels WHERE team_id = ? ORDER BY created_at ASC, name ASC')
      .all(teamId) as SqlRow[];
    return rows.map(mapTeamChannelRow);
  }

  /**
   * 改频道的可见成员集（切片 7 频道条编辑入口）。
   *
   * 口径：主键 (team_id, name) 与 created_by/created_at 一律不动——频道身份不因改可见集而变化，
   * 否则留言的 channel 归属会断。members 为空数组=全队可见（与建频道同义）。
   * 成员名逐个按花名册校验：写错一个名字就整笔拒绝，避免「静默少放一个人」这种看不见的越权。
   */
  updateTeamChannel(input: UpdateTeamChannelStorageInput): TeamChannel {
    return this.runInTransaction(() => {
      this.requireTeam(input.teamId);
      const name = input.name.trim();
      if (!name) {
        throw validationError('频道名不能为空');
      }
      const existing = this.db
        .prepare('SELECT * FROM team_channels WHERE team_id = ? AND name = ?')
        .get(input.teamId, name) as SqlRow | undefined;
      if (!existing) {
        throw notFound('TeamChannel', `${input.teamId}/${name}`);
      }
      const members = input.members ?? [];
      for (const memberName of members) {
        const trimmed = memberName.trim();
        if (!trimmed) {
          throw validationError('频道成员名不能为空');
        }
        const known = this.db
          .prepare('SELECT id FROM team_members WHERE team_id = ? AND name = ?')
          .get(input.teamId, trimmed);
        if (!known) {
          throw validationError(`频道成员「${trimmed}」不在本队花名册内`);
        }
      }
      const normalized = [...new Set(members.map((m) => m.trim()))];
      this.db
        .prepare('UPDATE team_channels SET members_json = ? WHERE team_id = ? AND name = ?')
        .run(JSON.stringify(normalized), input.teamId, name);
      return mapTeamChannelRow(
        this.db
          .prepare('SELECT * FROM team_channels WHERE team_id = ? AND name = ?')
          .get(input.teamId, name) as SqlRow,
      );
    });
  }

  /**
   * 叙述者总览：宿主代写（不走模型工具写盘）。
   * 校验先行：坏 JSON / 超 64KB 一律拒写，库里保留最后完好版；未给的字段保持原值。
   */
  saveTeamView(input: SaveTeamViewStorageInput): TeamView {
    return this.runInTransaction(() => {
      this.requireTeam(input.teamId);
      const existing = this.getTeamView(input.teamId);
      const viewJson = input.viewJson !== undefined ? input.viewJson : (existing?.viewJson ?? null);
      const viewHtml = input.viewHtml !== undefined ? input.viewHtml : (existing?.viewHtml ?? null);
      const prefsMd = input.prefsMd !== undefined ? input.prefsMd : (existing?.prefsMd ?? null);
      const asOfSeq = input.asOfSeq ?? existing?.asOfSeq ?? 0;
      if (viewJson !== null) {
        if (Buffer.byteLength(viewJson, 'utf8') > TEAM_VIEW_MAX_BYTES) {
          throw validationError(`叙述者总览 JSON 不能超过 ${TEAM_VIEW_MAX_BYTES} 字节`);
        }
        try {
          JSON.parse(viewJson);
        } catch {
          throw validationError('叙述者总览必须是合法 JSON（拒写，保留最后完好版）');
        }
      }
      if (viewHtml !== null && Buffer.byteLength(viewHtml, 'utf8') > TEAM_VIEW_MAX_BYTES) {
        throw validationError(`叙述者自定义页不能超过 ${TEAM_VIEW_MAX_BYTES} 字节`);
      }
      if (prefsMd !== null && Buffer.byteLength(prefsMd, 'utf8') > TEAM_VIEW_MAX_BYTES) {
        throw validationError(`叙述者偏好备忘不能超过 ${TEAM_VIEW_MAX_BYTES} 字节`);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare(
          `INSERT INTO team_views (team_id, view_json, view_html, prefs_md, as_of_seq, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(team_id) DO UPDATE SET
             view_json = excluded.view_json,
             view_html = excluded.view_html,
             prefs_md = excluded.prefs_md,
             as_of_seq = excluded.as_of_seq,
             updated_at = excluded.updated_at`,
        )
        .run(input.teamId, viewJson, viewHtml, prefsMd, asOfSeq, now);
      return this.getTeamView(input.teamId)!;
    });
  }

  getTeamView(teamId: string): TeamView | null {
    const row = this.db.prepare('SELECT * FROM team_views WHERE team_id = ?').get(teamId) as
      | SqlRow
      | undefined;
    return row ? mapTeamViewRow(row) : null;
  }

  createTeamTimer(input: CreateTeamTimerStorageInput): TeamTimer {
    return this.runInTransaction(() => {
      this.requireTeam(input.teamId);
      if (!TEAM_TIMER_KINDS.includes(input.kind)) {
        throw validationError(`非法定时器类别：${input.kind}`);
      }
      const durationSeconds = input.durationSeconds ?? null;
      const cronExpr = input.cronExpr ?? null;
      if (input.kind === 'once') {
        if (durationSeconds === null || !Number.isInteger(durationSeconds) || durationSeconds <= 0) {
          throw validationError('一次性定时器必须给正整数 durationSeconds');
        }
        if (cronExpr !== null) {
          throw validationError('一次性定时器不能带 cronExpr');
        }
      } else {
        if (!cronExpr || cronExpr.trim().split(/\s+/).length !== 5) {
          throw validationError('cron 定时器必须给标准 5 段 cronExpr');
        }
        if (durationSeconds !== null) {
          throw validationError('cron 定时器不能带 durationSeconds');
        }
      }
      const maxIterations = input.maxIterations ?? null;
      if (maxIterations !== null && (!Number.isInteger(maxIterations) || maxIterations <= 0)) {
        throw validationError('maxIterations 必须是正整数或 null');
      }
      const now = this.clock.nowIso();
      const id = newId('tt');
      this.db
        .prepare(
          `INSERT INTO team_timers (
            id, team_id, target_member_id, kind, duration_seconds, cron_expr,
            max_iterations, is_daemon, exact_timing, timer_condition,
            next_fire_at, fired_count, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          id,
          input.teamId,
          input.targetMemberId ?? null,
          input.kind,
          durationSeconds,
          cronExpr,
          maxIterations,
          (input.isDaemon ?? false) ? 1 : 0,
          (input.exactTiming ?? false) ? 1 : 0,
          input.timerCondition ?? null,
          input.nextFireAt,
          now,
        );
      return this.requireTeamTimer(id);
    });
  }

  private requireTeamTimer(timerId: string): TeamTimer {
    const timer = this.getTeamTimer(timerId);
    if (!timer) {
      throw notFound('TeamTimer', timerId);
    }
    return timer;
  }

  getTeamTimer(timerId: string): TeamTimer | null {
    const row = this.db.prepare('SELECT * FROM team_timers WHERE id = ?').get(timerId) as
      | SqlRow
      | undefined;
    return row ? mapTeamTimerRow(row) : null;
  }

  listTeamTimers(teamId: string): TeamTimer[] {
    const rows = this.db
      .prepare('SELECT * FROM team_timers WHERE team_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(teamId) as SqlRow[];
    return rows.map(mapTeamTimerRow);
  }

  /** 重启巡检 / 到点扫描：跨队取所有 next_fire_at <= now 的活跃定时器。 */
  listDueTeamTimers(nowIso: string): TeamTimer[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM team_timers WHERE next_fire_at IS NOT NULL AND next_fire_at <= ? ORDER BY next_fire_at ASC',
      )
      .all(nowIso) as SqlRow[];
    return rows.map(mapTeamTimerRow);
  }

  /** 触发后推进：更新 next_fire_at（null=终结）与 fired_count。 */
  updateTeamTimer(timerId: string, patch: UpdateTeamTimerStorageInput): TeamTimer {
    return this.runInTransaction(() => {
      const existing = this.requireTeamTimer(timerId);
      const nextFireAt = patch.nextFireAt !== undefined ? patch.nextFireAt : existing.nextFireAt;
      const firedCount = patch.firedCount ?? existing.firedCount;
      if (!Number.isInteger(firedCount) || firedCount < 0) {
        throw validationError('firedCount 必须是非负整数');
      }
      this.db
        .prepare('UPDATE team_timers SET next_fire_at = ?, fired_count = ? WHERE id = ?')
        .run(nextFireAt, firedCount, timerId);
      return this.requireTeamTimer(timerId);
    });
  }

  deleteTeamTimer(timerId: string): boolean {
    const info = this.db.prepare('DELETE FROM team_timers WHERE id = ?').run(timerId);
    return Number(info.changes) > 0;
  }

  /** 保存模板：带 id 更新既有（保留创建/归档时间），不带 id 新建。 */
  saveTeamTemplate(input: SaveTeamTemplateStorageInput): TeamTemplate {
    return this.runInTransaction(() => {
      const name = input.name.trim();
      if (!name) {
        throw validationError('模板名不能为空');
      }
      for (const member of input.members) {
        if (!member.name.trim()) {
          throw validationError('模板成员名不能为空');
        }
        if (!TEAM_MEMBER_ROLES.includes(member.role)) {
          throw validationError(`模板成员角色非法：${member.role}`);
        }
        if (!TEAM_WORKSPACE_MODES.includes(member.workspaceMode)) {
          throw validationError(`模板成员工作区模式非法：${member.workspaceMode}`);
        }
      }
      const memberNames = input.members.map((m) => m.name.trim());
      if (new Set(memberNames).size !== memberNames.length) {
        throw validationError('模板成员名不能重复');
      }
      const existingScope = input.id === undefined ? undefined : this.getTeamTemplate(input.id)?.scope;
      const scope = input.scope ? this.validateCollaborationScope(input.scope) : existingScope ?? { kind: 'global' };
      const now = this.clock.nowIso();
      if (input.id !== undefined) {
        const existing = this.db
          .prepare('SELECT id, revision FROM team_templates WHERE id = ?')
          .get(input.id) as SqlRow | undefined;
        if (!existing) {
          throw notFound('TeamTemplate', input.id);
        }
        const currentRevision = Number(existing.revision) > 0 ? Number(existing.revision) : 1;
        if (input.expectedRevision === undefined) {
          throw validationError(
            `保存持久队伍「${name}」必须带上你看到的修订号（当前第 ${currentRevision} 版）`,
            'team_revision_required',
          );
        }
        if (input.expectedRevision !== currentRevision) {
          throw validationError(
            `队伍「${name}」已被改动（你看到的是第 ${input.expectedRevision} 版，当前是第 ${currentRevision} 版）。草稿已保留，请重新加载最新名单后再保存。`,
            'team_revision_conflict',
          );
        }
        // CAS：条件里再带上修订号，堵住「读到版本 → 写回」之间被另一个窗口插入的窗口。
        const info = this.db
          .prepare(
            'UPDATE team_templates SET name = ?, members_json = ?, default_readonly = ?, scope_json = ?, revision = revision + 1 WHERE id = ? AND revision = ?',
          )
          .run(
            name,
            JSON.stringify(input.members),
            (input.defaultReadonly ?? false) ? 1 : 0,
            JSON.stringify(scope),
            input.id,
            currentRevision,
          );
        if (Number(info.changes) === 0) {
          throw validationError(
            `队伍「${name}」刚刚被其他窗口改动，这次保存已取消，草稿保留。请重新加载后再保存。`,
            'team_revision_conflict',
          );
        }
        return this.requireTeamTemplate(input.id);
      }
      const id = newId('tpl');
      this.db
        .prepare(
          `INSERT INTO team_templates (id, name, members_json, default_readonly, created_at, archived_at, scope_json)
           VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(id, name, JSON.stringify(input.members), (input.defaultReadonly ?? false) ? 1 : 0, now, JSON.stringify(scope));
      return this.requireTeamTemplate(id);
    });
  }

  private requireTeamTemplate(templateId: string): TeamTemplate {
    const template = this.getTeamTemplate(templateId);
    if (!template) {
      throw notFound('TeamTemplate', templateId);
    }
    return template;
  }

  getTeamTemplate(templateId: string): TeamTemplate | null {
    const row = this.db.prepare('SELECT * FROM team_templates WHERE id = ?').get(templateId) as
      | SqlRow
      | undefined;
    return row ? mapTeamTemplateRow(row) : null;
  }

  listTeamTemplates(includeArchived = false): TeamTemplate[] {
    const rows = (
      includeArchived
        ? this.db.prepare('SELECT * FROM team_templates ORDER BY created_at DESC').all()
        : this.db
            .prepare('SELECT * FROM team_templates WHERE archived_at IS NULL ORDER BY created_at DESC')
            .all()
    ) as SqlRow[];
    return rows.map(mapTeamTemplateRow);
  }

  archiveTeamTemplate(templateId: string, archived = true): TeamTemplate {
    return this.runInTransaction(() => {
      this.requireTeamTemplate(templateId);
      /**
       * 归档同样要占用一个修订号。
       *
       * 否则拦不住这条真实并发：A 窗口打开第 3 版 → B 窗口把队伍归档 → A 带着
       * `expectedRevision=3` 保存，CAS 仍然通过，内容被静默覆盖进一支已归档的队伍。
       * 归档是可见的状态变更，必须让所有在途编辑器看见它。
       */
      this.db
        .prepare('UPDATE team_templates SET archived_at = ?, revision = revision + 1 WHERE id = ?')
        .run(archived ? this.clock.nowIso() : null, templateId);
      return this.requireTeamTemplate(templateId);
    });
  }

  deleteTeamTemplate(templateId: string): { deleted: boolean } {
    const result = this.db.prepare('DELETE FROM team_templates WHERE id = ?').run(templateId);
    return { deleted: Number(result.changes) === 1 };
  }

  validateCollaborationScope(input: CollaborationScope): CollaborationScope {
    const scope = parseCollaborationScope(input);
    if (scope.kind === 'projects' && scope.projectIds.some((id) => !this.getProject(id))) {
      throw validationError('生效范围包含尚未登记或已经移除的项目');
    }
    return scope;
  }

  listCollaborationProfiles(): CollaborationProfileRecord[] {
    return (this.db.prepare('SELECT * FROM collaboration_profiles ORDER BY id').all() as SqlRow[])
      .map(mapCollaborationProfileRow);
  }

  saveCollaborationProfile(input: Omit<CollaborationProfileRecord, 'id' | 'tags' | 'providerId'> &
    { tags?: string[]; providerId?: string | null }): CollaborationProfileRecord {
    const root = input.sourceScope === 'global' ? '' : path.resolve(input.workspaceRoot ?? '');
    if (input.sourceScope === 'project' && !input.workspaceRoot) {
      throw validationError('项目专员来源需要工作目录');
    }
    const scope = this.validateCollaborationScope(input.scope);
    const tags = [...new Set((input.tags ?? []).map((tag) => tag.trim()).filter(Boolean))];
    const row = this.db.prepare(`
      INSERT INTO collaboration_profiles (id, source_scope, workspace_root, slug, scope_json, tags_json, provider_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_scope, workspace_root, slug) DO UPDATE SET
        scope_json = excluded.scope_json, tags_json = excluded.tags_json, provider_id = excluded.provider_id
      RETURNING *
    `).get(newId('agent'), input.sourceScope, root, input.slug, JSON.stringify(scope),
      JSON.stringify(tags), input.providerId ?? null) as SqlRow;
    return mapCollaborationProfileRow(row);
  }

  deleteCollaborationProfile(id: string): void {
    this.db.prepare('DELETE FROM collaboration_profiles WHERE id = ?').run(id);
  }

  renameCollaborationProfile(input: {
    id: string;
    slug: string;
    scope: CollaborationScope;
    tags?: string[];
    providerId?: string | null;
  }): CollaborationProfileRecord {
    const scope = this.validateCollaborationScope(input.scope);
    const tags = [...new Set((input.tags ?? []).map((tag) => tag.trim()).filter(Boolean))];
    const row = this.db
      .prepare(
        `UPDATE collaboration_profiles
         SET slug = ?, scope_json = ?, tags_json = ?, provider_id = ?
         WHERE id = ?
         RETURNING *`,
      )
      .get(input.slug, JSON.stringify(scope), JSON.stringify(tags), input.providerId ?? null, input.id) as
      | SqlRow
      | undefined;
    if (!row) {
      throw notFound('CollaborationProfile', input.id);
    }
    return mapCollaborationProfileRow(row);
  }

  relinkTeamTemplateProfileSlug(oldSlug: string, newSlug: string): number {
    const from = oldSlug.trim();
    const to = newSlug.trim();
    if (!from || !to || from === to) return 0;
    let updatedCount = 0;
    const rows = this.db.prepare('SELECT id, members_json FROM team_templates').all() as SqlRow[];
    const updateStmt = this.db.prepare(
      'UPDATE team_templates SET members_json = ?, revision = revision + 1 WHERE id = ?',
    );
    for (const row of rows) {
      const id = str(row.id);
      const rawMembers = JSON.parse(str(row.members_json)) as TeamTemplateMember[];
      let changed = false;
      const nextMembers = rawMembers.map((member) => {
        if (member.profileId === from) {
          changed = true;
          return { ...member, profileId: to };
        }
        return member;
      });
      if (changed) {
        updateStmt.run(JSON.stringify(nextMembers), id);
        updatedCount += 1;
      }
    }
    return updatedCount;
  }

  getCollaborationStart(id: string): CollaborationStartRecord | null {
    const row = this.db.prepare('SELECT * FROM collaboration_starts WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapCollaborationStartRow(row) : null;
  }

  getCollaborationStartForTeam(teamId: string): CollaborationStartRecord | null {
    const row = this.db.prepare('SELECT * FROM collaboration_starts WHERE team_id = ?').get(teamId) as SqlRow | undefined;
    return row ? mapCollaborationStartRow(row) : null;
  }

  reserveCollaborationStart(id: string, target: string | CreateSessionInput, intentJson: string): Session {
    return this.runInTransaction(() => {
      const session = typeof target === 'string' ? this.getSession(target) : this.createSession(target);
      if (!session || session.kind !== 'main' || session.deletedAt || session.archivedAt) {
        throw validationError('只能在有效的主会话中组队');
      }
      this.db.prepare(`
        INSERT INTO collaboration_starts (id, session_id, intent_json, status)
        VALUES (?, ?, ?, 'preparing')
      `).run(id, session.id, intentJson);
      return session;
    });
  }

  createCollaborationTeam(id: string, input: CreateTeamStorageInput): Team {
    return this.runInTransaction(() => {
      const team = this.createTeam(input);
      this.setCollaborationStart(id, team.id, 'preparing');
      return team;
    });
  }

  setCollaborationStart(
    id: string, teamId: string | null, status: CollaborationStartRecord['status'], error: string | null = null,
  ): void {
    this.db.prepare('UPDATE collaboration_starts SET team_id = ?, status = ?, error = ? WHERE id = ?')
      .run(teamId, status, error, id);
  }

  // ================================================================ Subagents / 独立子代理（v17）

  createSubagentRun(input: CreateSubagentRunStorageInput): SubagentRunRecord {
    return this.runInTransaction(() => {
      if (!SUBAGENT_TIERS.includes(input.tier)) {
        throw validationError(`非法子代理层级：${input.tier}`);
      }
      const status: SubagentRunStatus = input.status ?? 'running';
      if (!SUBAGENT_RUN_STATUSES.includes(status)) {
        throw validationError(`非法子代理运行状态：${status}`);
      }
      const parent = this.getSession(input.parentSessionId);
      if (!parent) {
        throw notFound('Session', input.parentSessionId);
      }
      if (parent.kind !== 'main') {
        throw validationError('子代理运行记录必须挂靠在主会话（kind=main）下');
      }
      const child = this.getSession(input.childSessionId);
      if (!child) {
        throw notFound('Session', input.childSessionId);
      }
      if (child.kind !== 'subagent' || child.parentSessionId !== parent.id) {
        throw validationError('子代理子会话必须是 kind=subagent 且归属于同一主会话');
      }
      const agentName = input.agentName.trim();
      if (!agentName) {
        throw validationError('子代理名称不能为空');
      }
      const now = this.clock.nowIso();
      const id = newId('subrun');
      this.db
        .prepare(
          `INSERT INTO subagent_runs (
            id, parent_session_id, child_session_id, tier, agent_slug, agent_name,
            task_summary, status, suggest_promote, promoted_slug, error_message,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          parent.id,
          child.id,
          input.tier,
          input.agentSlug ?? null,
          agentName,
          input.taskSummary,
          status,
          (input.suggestPromote ?? false) ? 1 : 0,
          input.promotedSlug ?? null,
          input.errorMessage ?? null,
          now,
          now,
        );
      return this.getSubagentRun(id)!;
    });
  }

  getSubagentRun(runId: string): SubagentRunRecord | null {
    const row = this.db.prepare('SELECT * FROM subagent_runs WHERE id = ?').get(runId) as
      | SqlRow
      | undefined;
    return row ? mapSubagentRunRow(row) : null;
  }

  getSubagentRunByChildSession(childSessionId: string): SubagentRunRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM subagent_runs WHERE child_session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      )
      .get(childSessionId) as SqlRow | undefined;
    return row ? mapSubagentRunRow(row) : null;
  }

  listSubagentRuns(parentSessionId: string): SubagentRunRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM subagent_runs WHERE parent_session_id = ? ORDER BY created_at ASC, rowid ASC',
      )
      .all(parentSessionId) as SqlRow[];
    return rows.map(mapSubagentRunRow);
  }

  listRunningSubagentRuns(): SubagentRunRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM subagent_runs WHERE status = 'running' ORDER BY created_at ASC, rowid ASC",
      )
      .all() as SqlRow[];
    return rows.map(mapSubagentRunRow);
  }

  updateSubagentRun(runId: string, patch: UpdateSubagentRunStorageInput): SubagentRunRecord {
    return this.runInTransaction(() => {
      const existing = this.getSubagentRun(runId);
      if (!existing) {
        throw notFound('SubagentRun', runId);
      }
      if (patch.tier !== undefined && !SUBAGENT_TIERS.includes(patch.tier)) {
        throw validationError(`非法子代理层级：${patch.tier}`);
      }
      if (patch.status !== undefined && !SUBAGENT_RUN_STATUSES.includes(patch.status)) {
        throw validationError(`非法子代理运行状态：${patch.status}`);
      }
      const nextTier = patch.tier ?? existing.tier;
      const nextAgentSlug = patch.agentSlug !== undefined ? patch.agentSlug : existing.agentSlug;
      const nextAgentName =
        patch.agentName !== undefined ? patch.agentName.trim() || existing.agentName : existing.agentName;
      const nextTaskSummary =
        patch.taskSummary !== undefined ? patch.taskSummary : existing.taskSummary;
      const nextStatus = patch.status ?? existing.status;
      const nextSuggestPromote =
        patch.suggestPromote !== undefined ? patch.suggestPromote : existing.suggestPromote;
      const nextPromotedSlug =
        patch.promotedSlug !== undefined ? patch.promotedSlug : existing.promotedSlug;
      const nextErrorMessage =
        patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage;
      const now = this.clock.nowIso();
      this.db
        .prepare(
          `UPDATE subagent_runs
           SET tier = ?, agent_slug = ?, agent_name = ?, task_summary = ?,
               status = ?, suggest_promote = ?, promoted_slug = ?, error_message = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTier,
          nextAgentSlug,
          nextAgentName,
          nextTaskSummary,
          nextStatus,
          nextSuggestPromote ? 1 : 0,
          nextPromotedSlug,
          nextErrorMessage,
          now,
          runId,
        );
      return this.getSubagentRun(runId)!;
    });
  }

  getSubagentUsage(parentSessionId: string): {
    items: SubagentUsageItem[];
    total: UsageTotals;
  } {
    const runs = this.listSubagentRuns(parentSessionId);
    if (runs.length === 0) {
      return {
        items: [],
        total: {
          callCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          cacheHitRate: null,
        },
      };
    }

    // 同一 child_session_id 可能对应同一 Tier 2 专员在同一主会话内的多次续聊；
    // 按 child_session_id 去重并取最新 run 元数据，避免重复统计 usage_records。
    const latestRunByChild = new Map<string, SubagentRunRecord>();
    const childOrder: string[] = [];
    for (const run of runs) {
      if (!latestRunByChild.has(run.childSessionId)) {
        childOrder.push(run.childSessionId);
      }
      latestRunByChild.set(run.childSessionId, run);
    }

    const aggRows = this.db
      .prepare(
        `SELECT
           sr.child_session_id AS child_session_id,
           COUNT(ur.id) AS call_count,
           COALESCE(SUM(ur.input_tokens), 0) AS input_tokens,
           COALESCE(SUM(ur.uncached_input_tokens), 0) AS uncached_input_tokens,
           COALESCE(SUM(ur.output_tokens), 0) AS output_tokens,
           COALESCE(SUM(ur.cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(ur.cache_write_tokens), 0) AS cache_write_tokens,
           COALESCE(SUM(ur.reasoning_tokens), 0) AS reasoning_tokens,
           COALESCE(SUM(ur.total_tokens), 0) AS total_tokens
         FROM (
           SELECT DISTINCT child_session_id
           FROM subagent_runs
           WHERE parent_session_id = ?
         ) sr
         LEFT JOIN usage_records ur ON ur.session_id = sr.child_session_id
         GROUP BY sr.child_session_id`,
      )
      .all(parentSessionId) as SqlRow[];

    const aggByChild = new Map<string, SqlRow>();
    for (const row of aggRows) {
      aggByChild.set(str(row.child_session_id), row);
    }

    let callCount = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let reasoningTokens = 0;
    let totalTokens = 0;

    const items: SubagentUsageItem[] = [];
    for (const childSessionId of childOrder) {
      const run = latestRunByChild.get(childSessionId)!;
      const agg = aggByChild.get(childSessionId);
      const itemCalls = agg ? num(agg.call_count) : 0;
      const itemInput = agg ? num(agg.input_tokens) : 0;
      const itemUncached = agg ? num(agg.uncached_input_tokens) : 0;
      const itemOutput = agg ? num(agg.output_tokens) : 0;
      const itemCacheRead = agg ? num(agg.cache_read_tokens) : 0;
      const itemCacheWrite = agg ? num(agg.cache_write_tokens) : 0;
      const itemReasoning = agg ? num(agg.reasoning_tokens) : 0;
      const itemTotal = agg ? num(agg.total_tokens) : 0;

      callCount += itemCalls;
      inputTokens += itemInput;
      outputTokens += itemOutput;
      cacheReadTokens += itemCacheRead;
      cacheWriteTokens += itemCacheWrite;
      reasoningTokens += itemReasoning;
      totalTokens += itemTotal;

      items.push({
        runId: run.id,
        childSessionId: run.childSessionId,
        agentName: run.agentName,
        tier: run.tier,
        agentSlug: run.agentSlug,
        status: run.status,
        inputTokens: itemInput,
        uncachedInputTokens: itemUncached,
        outputTokens: itemOutput,
        cacheReadTokens: itemCacheRead,
        totalTokens: itemTotal,
      });
    }

    return {
      items,
      total: {
        callCount,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        totalTokens,
        cacheHitRate: inputTokens > 0 && cacheReadTokens > 0 ? cacheReadTokens / inputTokens : null,
      },
    };
  }

  // ================================================================ Memory System（v18）

  sessionExists(sessionId: string): boolean {
    if (!sessionId || !sessionId.trim()) return false;
    const row = this.db
      .prepare('SELECT 1 FROM sessions WHERE id = ? AND deleted_at IS NULL')
      .get(sessionId) as SqlRow | undefined;
    return Boolean(row);
  }

  private resolveSourceMissingBatch(sourceSessionIds: Iterable<string | null>): Map<string, boolean> {
    const cache = new Map<string, boolean>();
    for (const sid of sourceSessionIds) {
      if (!sid || cache.has(sid)) continue;
      cache.set(sid, !this.sessionExists(sid));
    }
    return cache;
  }

  getUserProfile(id: string): UserProfileItem | null {
    const row = this.db
      .prepare('SELECT * FROM user_profile_items WHERE id = ?')
      .get(id) as SqlRow | undefined;
    if (!row) return null;
    const sourceSessionId = nullableStr(row.source_session_id);
    const sourceMissing = sourceSessionId ? !this.sessionExists(sourceSessionId) : false;
    return mapUserProfileRow(row, sourceMissing);
  }

  findActiveUserProfileByKey(input: {
    category: UserProfileCategory;
    scope: UserProfileScope;
    projectId: string | null;
    key: string;
  }): UserProfileItem | null {
    const row = (
      input.projectId === null
        ? this.db
            .prepare(
              `SELECT * FROM user_profile_items
               WHERE category = ? AND scope = ? AND project_id IS NULL AND key = ? AND revoked_at IS NULL
               LIMIT 1`,
            )
            .get(input.category, input.scope, input.key)
        : this.db
            .prepare(
              `SELECT * FROM user_profile_items
               WHERE category = ? AND scope = ? AND project_id = ? AND key = ? AND revoked_at IS NULL
               LIMIT 1`,
            )
            .get(input.category, input.scope, input.projectId, input.key)
    ) as SqlRow | undefined;
    if (!row) return null;
    const sourceSessionId = nullableStr(row.source_session_id);
    const sourceMissing = sourceSessionId ? !this.sessionExists(sourceSessionId) : false;
    return mapUserProfileRow(row, sourceMissing);
  }

  listUserProfiles(input?: ListUserProfilesInput): PagedResult<UserProfileItem> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (!input?.includeRevoked) {
      clauses.push('revoked_at IS NULL');
    }
    if (input?.category && input.category !== 'all') {
      clauses.push('category = ?');
      params.push(input.category);
    }
    if (input?.scope === 'global') {
      clauses.push("scope = 'global'");
    } else if (input?.scope === 'project') {
      clauses.push("scope = 'project'");
      if (input.projectId !== undefined) {
        if (input.projectId === null) {
          clauses.push('project_id IS NULL');
        } else {
          clauses.push('project_id = ?');
          params.push(input.projectId);
        }
      }
    } else if (input?.projectId !== undefined) {
      if (input.projectId === null) {
        clauses.push("scope = 'global'");
      } else {
        clauses.push("(scope = 'global' OR project_id = ?)");
        params.push(input.projectId);
      }
    }
    const q = input?.query?.trim().toLowerCase();
    if (q) {
      clauses.push('(LOWER(label) LIKE ? OR LOWER(value) LIKE ? OR LOWER(key) LIKE ?)');
      const pat = `%${q}%`;
      params.push(pat, pat, pat);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const page = Math.max(1, Math.trunc(input?.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Math.trunc(input?.pageSize ?? 20)));
    const offset = (page - 1) * pageSize;

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM user_profile_items ${whereSql}`)
      .get(...params) as SqlRow;
    const total = Number(countRow.total ?? 0);

    const rows = this.db
      .prepare(
        `SELECT * FROM user_profile_items ${whereSql}
         ORDER BY updated_at DESC, created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as SqlRow[];

    const missingMap = this.resolveSourceMissingBatch(
      rows.map((r) => nullableStr(r.source_session_id)),
    );
    const items = rows.map((r) => {
      const sid = nullableStr(r.source_session_id);
      return mapUserProfileRow(r, sid ? (missingMap.get(sid) ?? false) : false);
    });
    return { items, total, page, pageSize };
  }

  listAllActiveUserProfiles(): UserProfileItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM user_profile_items
         WHERE revoked_at IS NULL
         ORDER BY category ASC, updated_at DESC, rowid DESC`,
      )
      .all() as SqlRow[];
    const missingMap = this.resolveSourceMissingBatch(
      rows.map((r) => nullableStr(r.source_session_id)),
    );
    return rows.map((r) => {
      const sid = nullableStr(r.source_session_id);
      return mapUserProfileRow(r, sid ? (missingMap.get(sid) ?? false) : false);
    });
  }

  saveUserProfileRecord(input: SaveUserProfileStorageInput): UserProfileItem {
    return this.runInTransaction(() => {
      if (!USER_PROFILE_CATEGORIES.includes(input.category)) {
        throw validationError(`非法画像类别：${input.category}`);
      }
      const scope: UserProfileScope = input.scope ?? 'global';
      if (scope !== 'global' && scope !== 'project') {
        throw validationError(`非法画像作用域：${scope}`);
      }
      const projectId = scope === 'project' ? (input.projectId ?? null) : null;
      const label = input.label.trim();
      const value = input.value.trim();
      if (!label) {
        throw validationError('画像标签不能为空');
      }
      if (!value) {
        throw validationError('画像内容不能为空');
      }
      const key = (input.key?.trim() || normalizeProfileKey(label)).slice(0, 128);
      const now = this.clock.nowIso();
      const changedBy = input.changedBy ?? 'user';
      const reason = input.reason ?? null;
      const protectedPersona =
        input.protectedPersona ?? input.category === 'companion';

      const existing = input.id
        ? this.getUserProfile(input.id)
        : this.findActiveUserProfileByKey({
            category: input.category,
            scope,
            projectId,
            key,
          });

      if (existing) {
        const nextVersion = existing.version + 1;
        const history: UserProfileVersionEntry[] = [
          ...existing.versionHistory,
          {
            version: nextVersion,
            value,
            changedBy,
            reason,
            createdAt: now,
          },
        ];
        const nextEnabled = input.enabled !== undefined ? input.enabled : existing.enabled;
        const nextSourceSessionId =
          input.sourceSessionId !== undefined ? input.sourceSessionId : existing.sourceSessionId;
        const nextSourceTurnId =
          input.sourceTurnId !== undefined ? input.sourceTurnId : existing.sourceTurnId;
        const nextSourceSnippet =
          input.sourceSnippet !== undefined ? input.sourceSnippet : existing.sourceSnippet;

        this.db
          .prepare(
            `UPDATE user_profile_items
             SET category = ?, scope = ?, project_id = ?, key = ?, label = ?, value = ?,
                 enabled = ?, protected_persona = ?, version = ?, previous_value = ?,
                 version_history_json = ?, source_session_id = ?, source_turn_id = ?,
                 source_snippet = ?, updated_at = ?, revoked_at = NULL
             WHERE id = ?`,
          )
          .run(
            input.category,
            scope,
            projectId,
            key,
            label,
            value,
            nextEnabled ? 1 : 0,
            protectedPersona ? 1 : 0,
            nextVersion,
            existing.value,
            JSON.stringify(history),
            nextSourceSessionId ?? null,
            nextSourceTurnId ?? null,
            nextSourceSnippet ?? null,
            now,
            existing.id,
          );
        return this.getUserProfile(existing.id)!;
      }

      const id = input.id?.trim() || newId('prof');
      const history: UserProfileVersionEntry[] = [
        {
          version: 1,
          value,
          changedBy,
          reason,
          createdAt: now,
        },
      ];
      this.db
        .prepare(
          `INSERT INTO user_profile_items (
            id, category, scope, project_id, key, label, value, enabled,
            protected_persona, version, previous_value, version_history_json,
            source_session_id, source_turn_id, source_snippet,
            created_at, updated_at, revoked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          id,
          input.category,
          scope,
          projectId,
          key,
          label,
          value,
          (input.enabled ?? true) ? 1 : 0,
          protectedPersona ? 1 : 0,
          JSON.stringify(history),
          input.sourceSessionId ?? null,
          input.sourceTurnId ?? null,
          input.sourceSnippet ?? null,
          now,
          now,
        );
      return this.getUserProfile(id)!;
    });
  }

  toggleUserProfileRecord(id: string, enabled: boolean): UserProfileItem {
    return this.runInTransaction(() => {
      const existing = this.getUserProfile(id);
      if (!existing) {
        throw notFound('UserProfileItem', id);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare('UPDATE user_profile_items SET enabled = ?, updated_at = ? WHERE id = ?')
        .run(enabled ? 1 : 0, now, id);
      return this.getUserProfile(id)!;
    });
  }

  rollbackUserProfileRecord(input: {
    id: string;
    targetVersion?: number;
    changedBy?: 'user' | 'agent';
  }): UserProfileItem {
    return this.runInTransaction(() => {
      const existing = this.getUserProfile(input.id);
      if (!existing) {
        throw notFound('UserProfileItem', input.id);
      }
      let targetValue: string | null = null;
      if (input.targetVersion !== undefined) {
        const match = existing.versionHistory.find((v) => v.version === input.targetVersion);
        if (!match) {
          throw validationError(`未找到版本 v${input.targetVersion}`);
        }
        targetValue = match.value;
      } else if (existing.previousValue !== null) {
        targetValue = existing.previousValue;
      } else if (existing.versionHistory.length >= 2) {
        targetValue = existing.versionHistory[existing.versionHistory.length - 2]!.value;
      }
      if (targetValue === null) {
        throw validationError('当前画像暂无可回退的历史版本');
      }
      const now = this.clock.nowIso();
      const nextVersion = existing.version + 1;
      const history: UserProfileVersionEntry[] = [
        ...existing.versionHistory,
        {
          version: nextVersion,
          value: targetValue,
          changedBy: input.changedBy ?? 'user',
          reason:
            input.targetVersion !== undefined
              ? `rollback_to_v${input.targetVersion}`
              : 'rollback_previous',
          createdAt: now,
        },
      ];
      this.db
        .prepare(
          `UPDATE user_profile_items
           SET value = ?, version = ?, previous_value = ?, version_history_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(targetValue, nextVersion, existing.value, JSON.stringify(history), now, existing.id);
      return this.getUserProfile(existing.id)!;
    });
  }

  deleteUserProfileRecord(id: string): boolean {
    const res = this.db.prepare('DELETE FROM user_profile_items WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  revokeUserProfilesBySource(filter: {
    sessionId?: string;
    turnId?: string;
    nowIso: string;
  }): string[] {
    return this.runInTransaction(() => {
      // 受保护核心搭档人格（protected_persona / companion）禁止随普通按会话/按轮撤回静默停用，
      // 必须经显式人格编辑/删除并强制人工审批。
      const clauses = [
        'revoked_at IS NULL',
        'protected_persona = 0',
        "category != 'companion'",
      ];
      const params: string[] = [];
      if (filter.sessionId) {
        clauses.push('source_session_id = ?');
        params.push(filter.sessionId);
      }
      if (filter.turnId) {
        clauses.push('source_turn_id = ?');
        params.push(filter.turnId);
      }
      if (params.length === 0) return [];
      const rows = this.db
        .prepare(`SELECT id FROM user_profile_items WHERE ${clauses.join(' AND ')}`)
        .all(...params) as SqlRow[];
      const ids = rows.map((r) => str(r.id));
      if (ids.length > 0) {
        this.db
          .prepare(
            `UPDATE user_profile_items SET enabled = 0, revoked_at = ?, updated_at = ? WHERE ${clauses.join(' AND ')}`,
          )
          .run(filter.nowIso, filter.nowIso, ...params);
      }
      return ids;
    });
  }

  getMemoryEntry(id: string): MemoryEntry | null {
    const row = this.db
      .prepare('SELECT * FROM memory_entries WHERE id = ?')
      .get(id) as SqlRow | undefined;
    if (!row) return null;
    const sid = nullableStr(row.source_session_id);
    const missing = sid ? !this.sessionExists(sid) : false;
    return mapMemoryEntryRow(row, missing);
  }

  listMemoryEntries(input?: ListMemoryEntriesInput): PagedResult<MemoryEntry> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    const statusFilter = input?.status ?? 'active';
    if (statusFilter !== 'all') {
      clauses.push('status = ?');
      params.push(statusFilter);
    }

    if (input?.layer && input.layer !== 'all') {
      if (input.layer === 'facts_and_experience') {
        clauses.push("layer IN ('fact', 'playbook', 'negative')");
      } else if (input.layer === 'episode' || input.layer === 'episodic') {
        clauses.push("layer IN ('episode', 'episodic')");
      } else {
        clauses.push('layer = ?');
        params.push(input.layer);
      }
    }

    if (input?.scope === 'global') {
      clauses.push("scope = 'global'");
    } else if (input?.scope === 'project') {
      clauses.push("scope = 'project'");
      if (input.projectId !== undefined) {
        if (input.projectId === null) {
          clauses.push('project_id IS NULL');
        } else {
          clauses.push('project_id = ?');
          params.push(input.projectId);
        }
      }
    } else if (input?.projectId !== undefined) {
      if (input.projectId === null) {
        clauses.push("scope = 'global'");
      } else {
        clauses.push("(scope = 'global' OR project_id = ?)");
        params.push(input.projectId);
      }
    }

    if (input?.sourceSessionId) {
      clauses.push('source_session_id = ?');
      params.push(input.sourceSessionId);
    }

    const q = input?.query?.trim().toLowerCase();
    if (q) {
      clauses.push(
        '(LOWER(title) LIKE ? OR LOWER(summary) LIKE ? OR LOWER(body) LIKE ? OR LOWER(tags_json) LIKE ?)',
      );
      const pat = `%${q}%`;
      params.push(pat, pat, pat, pat);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const page = Math.max(1, Math.trunc(input?.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Math.trunc(input?.pageSize ?? 20)));
    const offset = (page - 1) * pageSize;

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM memory_entries ${whereSql}`)
      .get(...params) as SqlRow;
    const total = Number(countRow.total ?? 0);

    const rows = this.db
      .prepare(
        `SELECT * FROM memory_entries ${whereSql}
         ORDER BY updated_at DESC, created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as SqlRow[];

    const missingMap = this.resolveSourceMissingBatch(
      rows.map((r) => nullableStr(r.source_session_id)),
    );
    const items = rows.map((r) => {
      const sid = nullableStr(r.source_session_id);
      return mapMemoryEntryRow(r, sid ? (missingMap.get(sid) ?? false) : false);
    });
    return { items, total, page, pageSize };
  }

  listAllMemoryEntries(filter?: {
    status?: MemoryStatus | 'all';
    scope?: MemoryScope | 'all';
    projectId?: string | null;
    layer?: MemoryLayer | 'all' | 'facts_and_experience';
  }): MemoryEntry[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.status && filter.status !== 'all') {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.layer && filter.layer !== 'all') {
      if (filter.layer === 'facts_and_experience') {
        clauses.push("layer IN ('fact', 'playbook', 'negative')");
      } else if (filter.layer === 'episode' || filter.layer === 'episodic') {
        clauses.push("layer IN ('episode', 'episodic')");
      } else {
        clauses.push('layer = ?');
        params.push(filter.layer);
      }
    }
    if (filter?.scope === 'global') {
      clauses.push("scope = 'global'");
    } else if (filter?.scope === 'project') {
      clauses.push("scope = 'project'");
      if (filter.projectId !== undefined) {
        if (filter.projectId === null) {
          clauses.push('project_id IS NULL');
        } else {
          clauses.push('project_id = ?');
          params.push(filter.projectId);
        }
      }
    } else if (filter?.projectId !== undefined) {
      if (filter.projectId === null) {
        clauses.push("scope = 'global'");
      } else {
        clauses.push("(scope = 'global' OR project_id = ?)");
        params.push(filter.projectId);
      }
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM memory_entries ${whereSql} ORDER BY updated_at DESC, rowid DESC`)
      .all(...params) as SqlRow[];
    const missingMap = this.resolveSourceMissingBatch(
      rows.map((r) => nullableStr(r.source_session_id)),
    );
    return rows.map((r) => {
      const sid = nullableStr(r.source_session_id);
      return mapMemoryEntryRow(r, sid ? (missingMap.get(sid) ?? false) : false);
    });
  }

  saveMemoryEntryRecord(input: SaveMemoryEntryStorageInput): MemoryEntry {
    return this.runInTransaction(() => {
      if (!MEMORY_LAYERS.includes(input.layer)) {
        throw validationError(`非法记忆层级：${input.layer}`);
      }
      const scope: MemoryScope = input.scope ?? (input.projectId ? 'project' : 'global');
      if (scope !== 'global' && scope !== 'project') {
        throw validationError(`非法记忆作用域：${scope}`);
      }
      const projectId = scope === 'project' ? (input.projectId ?? null) : null;
      const title = input.title.trim();
      const summary = input.summary.trim();
      if (!title || !summary) {
        throw validationError('记忆标题与摘要不能为空');
      }
      const status: MemoryStatus = input.status ?? 'active';
      if (!MEMORY_STATUSES.includes(status)) {
        throw validationError(`非法记忆状态：${status}`);
      }
      const now = this.clock.nowIso();
      const id = input.id?.trim() || newId('mem');
      const existing = input.id ? this.getMemoryEntry(id) : null;
      if (existing) {
        this.db
          .prepare(
            `UPDATE memory_entries
             SET project_id = ?, scope = ?, layer = ?, title = ?, summary = ?, body = ?,
                 trigger_condition = ?, tags_json = ?, touched_files_json = ?,
                 emotion = ?, intensity = ?, quote_anchor = ?, occurred_on = ?,
                 source_session_id = ?, source_turn_id = ?, source_snippet = ?,
                 extractor_version = ?, status = ?, superseded_by_id = ?,
                 merged_from_ids_json = ?, decay_score = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            projectId,
            scope,
            input.layer,
            title,
            summary,
            input.body ?? existing.body,
            input.triggerCondition !== undefined ? input.triggerCondition : existing.triggerCondition,
            JSON.stringify(input.tags ?? existing.tags),
            JSON.stringify(input.touchedFiles ?? existing.touchedFiles),
            input.emotion !== undefined ? input.emotion : existing.emotion,
            input.intensity !== undefined ? input.intensity : existing.intensity,
            input.quoteAnchor !== undefined ? input.quoteAnchor : existing.quoteAnchor,
            input.occurredOn !== undefined ? input.occurredOn : existing.occurredOn,
            input.sourceSessionId !== undefined ? input.sourceSessionId : existing.sourceSessionId,
            input.sourceTurnId !== undefined ? input.sourceTurnId : existing.sourceTurnId,
            input.sourceSnippet !== undefined ? input.sourceSnippet : existing.sourceSnippet,
            input.extractorVersion ?? existing.extractorVersion,
            status,
            input.supersededById !== undefined ? input.supersededById : existing.supersededById,
            JSON.stringify(input.mergedFromIds ?? existing.mergedFromIds),
            input.decayScore ?? existing.decayScore,
            now,
            id,
          );
        return this.getMemoryEntry(id)!;
      }

      this.db
        .prepare(
          `INSERT INTO memory_entries (
            id, project_id, scope, layer, title, summary, body, trigger_condition,
            tags_json, touched_files_json, emotion, intensity, quote_anchor, occurred_on,
            source_session_id, source_turn_id, source_snippet, extractor_version,
            status, superseded_by_id, merged_from_ids_json, hit_count, last_injected_at,
            decay_score, revoked_at, revoked_reason, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          projectId,
          scope,
          input.layer,
          title,
          summary,
          input.body ?? summary,
          input.triggerCondition ?? null,
          JSON.stringify(input.tags ?? []),
          JSON.stringify(input.touchedFiles ?? []),
          input.emotion ?? null,
          input.intensity ?? null,
          input.quoteAnchor ?? null,
          input.occurredOn ?? null,
          input.sourceSessionId ?? null,
          input.sourceTurnId ?? null,
          input.sourceSnippet ?? null,
          input.extractorVersion ?? 'm5-v1',
          status,
          input.supersededById ?? null,
          JSON.stringify(input.mergedFromIds ?? []),
          input.decayScore ?? 1.0,
          now,
          now,
        );
      return this.getMemoryEntry(id)!;
    });
  }

  updateMemoryEntryFields(
    id: string,
    patch: {
      title?: string;
      summary?: string;
      body?: string;
      triggerCondition?: string | null;
      tags?: string[];
      emotion?: string | null;
      intensity?: number | null;
      quoteAnchor?: string | null;
      occurredOn?: string | null;
      status?: MemoryStatus;
      supersededById?: string | null;
      revokedAt?: string | null;
      revokedReason?: string | null;
    },
  ): MemoryEntry {
    return this.runInTransaction(() => {
      const existing = this.getMemoryEntry(id);
      if (!existing) {
        throw notFound('MemoryEntry', id);
      }
      if (patch.status !== undefined && !MEMORY_STATUSES.includes(patch.status)) {
        throw validationError(`非法记忆状态：${patch.status}`);
      }
      const now = this.clock.nowIso();
      this.db
        .prepare(
          `UPDATE memory_entries
           SET title = ?, summary = ?, body = ?, trigger_condition = ?, tags_json = ?,
               emotion = ?, intensity = ?, quote_anchor = ?, occurred_on = ?,
               status = ?, superseded_by_id = ?, revoked_at = ?, revoked_reason = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          patch.title !== undefined ? patch.title.trim() || existing.title : existing.title,
          patch.summary !== undefined ? patch.summary.trim() || existing.summary : existing.summary,
          patch.body !== undefined ? patch.body : existing.body,
          patch.triggerCondition !== undefined ? patch.triggerCondition : existing.triggerCondition,
          JSON.stringify(patch.tags !== undefined ? patch.tags : existing.tags),
          patch.emotion !== undefined ? patch.emotion : existing.emotion,
          patch.intensity !== undefined ? patch.intensity : existing.intensity,
          patch.quoteAnchor !== undefined ? patch.quoteAnchor : existing.quoteAnchor,
          patch.occurredOn !== undefined ? patch.occurredOn : existing.occurredOn,
          patch.status ?? existing.status,
          patch.supersededById !== undefined ? patch.supersededById : existing.supersededById,
          patch.revokedAt !== undefined ? patch.revokedAt : existing.revokedAt,
          patch.revokedReason !== undefined ? patch.revokedReason : existing.revokedReason,
          now,
          id,
        );
      return this.getMemoryEntry(id)!;
    });
  }

  incrementMemoryHits(ids: readonly string[], nowIso: string): void {
    if (ids.length === 0) return;
    this.runInTransaction(() => {
      const stmt = this.db.prepare(
        `UPDATE memory_entries
         SET hit_count = hit_count + 1, last_injected_at = ?
         WHERE id = ? AND status = 'active'`,
      );
      for (const id of ids) {
        stmt.run(nowIso, id);
      }
    });
  }

  createSessionHandoff(input: CreateHandoffInput): SessionHandoff {
    return this.runInTransaction(() => {
      const title = input.title.trim();
      const completedSummary = input.completedSummary.trim();
      if (!title) throw validationError('交接单标题不能为空');
      if (!completedSummary) throw validationError('交接单已完成摘要不能为空');
      const now = this.clock.nowIso();
      const id = newId('handoff');
      this.db
        .prepare(
          `INSERT INTO session_handoffs (
            id, project_id, title, completed_summary, commit_baseline,
            next_steps_json, verified_pitfalls_json, touched_files_json, blockers_json,
            source_session_id, source_turn_id, accepted_session_id, state,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', ?, ?)`,
        )
        .run(
          id,
          input.projectId ?? null,
          title,
          completedSummary,
          input.commitBaseline ?? null,
          JSON.stringify(input.nextSteps ?? []),
          JSON.stringify(input.verifiedPitfalls ?? []),
          JSON.stringify(input.touchedFiles ?? []),
          JSON.stringify(input.blockers ?? []),
          input.sourceSessionId ?? null,
          input.sourceTurnId ?? null,
          now,
          now,
        );
      return this.getSessionHandoff(id)!;
    });
  }

  getSessionHandoff(id: string): SessionHandoff | null {
    const row = this.db
      .prepare('SELECT * FROM session_handoffs WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? mapSessionHandoffRow(row) : null;
  }

  listSessionHandoffs(input?: {
    projectId?: string | null;
    state?: HandoffState | 'all';
  }): SessionHandoff[] {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (input?.state && input.state !== 'all') {
      clauses.push('state = ?');
      params.push(input.state);
    }
    if (input?.projectId !== undefined) {
      if (input.projectId === null) {
        clauses.push('project_id IS NULL');
      } else {
        clauses.push('(project_id IS NULL OR project_id = ?)');
        params.push(input.projectId);
      }
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM session_handoffs ${whereSql} ORDER BY updated_at DESC, rowid DESC`)
      .all(...params) as SqlRow[];
    return rows.map(mapSessionHandoffRow);
  }

  findAcceptedHandoffBySession(sessionId: string): SessionHandoff | null {
    const row = this.db
      .prepare(
        `SELECT * FROM session_handoffs
         WHERE state = 'accepted' AND accepted_session_id = ?
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(sessionId) as SqlRow | undefined;
    return row ? mapSessionHandoffRow(row) : null;
  }

  claimSessionHandoffAtomic(
    id: string,
    targetSessionId: string,
    nowIso: string,
  ): ClaimHandoffResult {
    return this.runInTransaction(() => {
      const res = this.db
        .prepare(
          `UPDATE session_handoffs
           SET state = 'accepted', accepted_session_id = ?, updated_at = ?
           WHERE id = ? AND state = 'open'`,
        )
        .run(targetSessionId, nowIso, id);
      if (Number(res.changes) === 1) {
        return {
          claimed: true,
          handoff: this.getSessionHandoff(id),
          reason: null,
        };
      }
      const existing = this.getSessionHandoff(id);
      if (!existing) {
        return { claimed: false, handoff: null, reason: '交接单不存在' };
      }
      if (existing.state === 'accepted') {
        return {
          claimed: false,
          handoff: existing,
          reason: `交接单已被会话 ${existing.acceptedSessionId ?? '其他会话'} 认领`,
        };
      }
      if (existing.state === 'dismissed') {
        return { claimed: false, handoff: existing, reason: '交接单已被忽略' };
      }
      return { claimed: false, handoff: existing, reason: '交接单当前不可认领' };
    });
  }

  dismissSessionHandoff(id: string, nowIso: string): SessionHandoff {
    return this.runInTransaction(() => {
      const existing = this.getSessionHandoff(id);
      if (!existing) {
        throw notFound('SessionHandoff', id);
      }
      this.db
        .prepare("UPDATE session_handoffs SET state = 'dismissed', updated_at = ? WHERE id = ?")
        .run(nowIso, id);
      return this.getSessionHandoff(id)!;
    });
  }

  appendMemoryJournal(input: {
    id?: string;
    action: MemoryJournalAction;
    actor: 'user' | 'agent' | 'system';
    projectId?: string | null;
    sessionId?: string | null;
    turnId?: string | null;
    targetIds?: readonly string[];
    relatedIds?: readonly string[];
    summary: string;
    createdAt?: string;
  }): MemoryJournalEntry {
    const id = input.id?.trim() || newId('mjr');
    const createdAt = input.createdAt ?? this.clock.nowIso();
    const targetIds = [...(input.targetIds ?? [])];
    const relatedIds = [...(input.relatedIds ?? [])];
    this.db
      .prepare(
        `INSERT INTO memory_journal (
          id, action, actor, project_id, session_id, turn_id,
          target_ids_json, related_ids_json, summary, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.action,
        input.actor,
        input.projectId ?? null,
        input.sessionId ?? null,
        input.turnId ?? null,
        JSON.stringify(targetIds),
        JSON.stringify(relatedIds),
        input.summary,
        createdAt,
      );
    return {
      id,
      action: input.action,
      actor: input.actor,
      sessionId: input.sessionId ?? null,
      turnId: input.turnId ?? null,
      targetIds,
      relatedIds,
      summary: input.summary,
      createdAt,
    };
  }

  listMemoryJournal(input?: { projectId?: string | null; limit?: number }): MemoryJournalEntry[] {
    const limit = Math.min(500, Math.max(1, Math.trunc(input?.limit ?? 100)));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (input?.projectId !== undefined && input.projectId !== null) {
      clauses.push('(project_id IS NULL OR project_id = ?)');
      params.push(input.projectId);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_journal ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit) as SqlRow[];
    return rows.map(mapMemoryJournalRow);
  }

  getMemoryConfig(): MemorySystemConfig {
    const row = this.db.prepare('SELECT * FROM memory_config WHERE id = 1').get() as
      | SqlRow
      | undefined;
    if (!row) {
      const now = this.clock.nowIso();
      this.db
        .prepare(
          `INSERT OR IGNORE INTO memory_config (
            id, dream_enabled, dream_idle_minutes,
            auto_extract_profile_enabled, auto_reflect_enabled, updated_at
          ) VALUES (1, 0, 15, 1, 1, ?)`,
        )
        .run(now);
      const inserted = this.db.prepare('SELECT * FROM memory_config WHERE id = 1').get() as SqlRow;
      return mapMemoryConfigRow(inserted);
    }
    return mapMemoryConfigRow(row);
  }

  updateMemoryConfig(patch: {
    dreamEnabled?: boolean;
    dreamIdleMinutes?: number;
    autoExtractProfileEnabled?: boolean;
    autoReflectEnabled?: boolean;
    lastReflectAt?: string | null;
    lastReflectStatus?: ReflectRunStatus | null;
    lastReflectReason?: string | null;
    lastDreamAt?: string | null;
    lastDreamStatus?: MemorySystemConfig['lastDreamStatus'];
    lastDreamSummary?: string | null;
  }): MemorySystemConfig {
    return this.runInTransaction(() => {
      const current = this.getMemoryConfig();
      const now = this.clock.nowIso();
      const nextDreamEnabled = patch.dreamEnabled ?? current.dreamEnabled;
      const nextDreamIdleMinutes =
        patch.dreamIdleMinutes !== undefined
          ? Math.min(240, Math.max(1, Math.trunc(patch.dreamIdleMinutes)))
          : current.dreamIdleMinutes;
      const nextAutoExtract =
        patch.autoExtractProfileEnabled ?? current.autoExtractProfileEnabled;
      const nextAutoReflect = patch.autoReflectEnabled ?? current.autoReflectEnabled;
      const nextLastReflectAt =
        patch.lastReflectAt !== undefined ? patch.lastReflectAt : current.lastReflectAt;
      const nextLastReflectStatus =
        patch.lastReflectStatus !== undefined ? patch.lastReflectStatus : current.lastReflectStatus;
      const nextLastReflectReason =
        patch.lastReflectReason !== undefined ? patch.lastReflectReason : current.lastReflectReason;
      const nextLastDreamAt =
        patch.lastDreamAt !== undefined ? patch.lastDreamAt : current.lastDreamAt;
      const nextLastDreamStatus =
        patch.lastDreamStatus !== undefined ? patch.lastDreamStatus : current.lastDreamStatus;
      const nextLastDreamSummary =
        patch.lastDreamSummary !== undefined ? patch.lastDreamSummary : current.lastDreamSummary;

      this.db
        .prepare(
          `UPDATE memory_config
           SET dream_enabled = ?, dream_idle_minutes = ?,
               auto_extract_profile_enabled = ?, auto_reflect_enabled = ?,
               last_reflect_at = ?, last_reflect_status = ?, last_reflect_reason = ?,
               last_dream_at = ?, last_dream_status = ?, last_dream_summary = ?,
               updated_at = ?
           WHERE id = 1`,
        )
        .run(
          nextDreamEnabled ? 1 : 0,
          nextDreamIdleMinutes,
          nextAutoExtract ? 1 : 0,
          nextAutoReflect ? 1 : 0,
          nextLastReflectAt,
          nextLastReflectStatus,
          nextLastReflectReason,
          nextLastDreamAt,
          nextLastDreamStatus,
          nextLastDreamSummary,
          now,
        );
      return this.getMemoryConfig();
    });
  }

  /**
   * 统计用全量用量读取：直接查 usage_records 主表，严禁 INNER JOIN sessions/turns，
   * 以免丢失润色、记忆提炼、梦境等 session_id IS NULL 的辅助调用记录。
   */
  listUsageRecordsForStats(): Array<{
    sessionId: string | null;
    providerId: string;
    modelId: string;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    reasoningTokens: number | null;
    totalTokens: number | null;
    createdAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT session_id, provider_id, model_id,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                reasoning_tokens, total_tokens, created_at
         FROM usage_records
         ORDER BY created_at ASC`,
      )
      .all() as SqlRow[];
    return rows.map((row) => ({
      sessionId: nullableStr(row.session_id),
      providerId: str(row.provider_id),
      modelId: str(row.model_id),
      inputTokens: nullableNum(row.input_tokens),
      outputTokens: nullableNum(row.output_tokens),
      cacheReadTokens: nullableNum(row.cache_read_tokens),
      cacheWriteTokens: nullableNum(row.cache_write_tokens),
      reasoningTokens: nullableNum(row.reasoning_tokens),
      totalTokens: nullableNum(row.total_tokens),
      createdAt: str(row.created_at),
    }));
  }

  /** 统计用已完结回合起止时间。 */
  listTurnDurationsForStats(): Array<{
    sessionId: string;
    startedAt: string;
    endedAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT session_id, started_at, ended_at
         FROM turns
         WHERE ended_at IS NOT NULL`,
      )
      .all() as SqlRow[];
    return rows.map((row) => ({
      sessionId: str(row.session_id),
      startedAt: str(row.started_at),
      endedAt: str(row.ended_at),
    }));
  }

  /**
   * P2-06：在 SQLite 层通过 GROUP BY 完成按（本地日期, provider, model）分组聚合，
   * 避免将全量 usage_records 明细搬进 JS 内存；遵循 normalizeProviderUsage 口径（total_tokens 缺失时取 input + output）。
   */
  listUsageDailyModelAggregates(): UsageStatsDailyModelAggregateRow[] {
    const rows = this.db
      .prepare(
        `SELECT
           COALESCE(date(created_at, 'localtime'), '') AS date_key,
           provider_id,
           model_id,
           COUNT(*) AS calls,
           SUM(CASE WHEN session_id IS NULL THEN 1 ELSE 0 END) AS unattached_calls,
           SUM(
             CASE WHEN session_id IS NULL THEN
               COALESCE(
                 CASE WHEN total_tokens >= 0 THEN total_tokens ELSE NULL END,
                 MAX(COALESCE(input_tokens, 0), 0) + MAX(COALESCE(output_tokens, 0), 0)
               )
             ELSE 0 END
           ) AS unattached_tokens,
           SUM(
             COALESCE(
               CASE WHEN total_tokens >= 0 THEN total_tokens ELSE NULL END,
               MAX(COALESCE(input_tokens, 0), 0) + MAX(COALESCE(output_tokens, 0), 0)
             )
           ) AS total_tokens,
           SUM(MAX(COALESCE(input_tokens, 0), 0)) AS input_tokens,
           SUM(MAX(COALESCE(output_tokens, 0), 0)) AS output_tokens,
           SUM(MAX(COALESCE(cache_read_tokens, 0), 0)) AS cache_read_tokens,
           SUM(MAX(COALESCE(cache_write_tokens, 0), 0)) AS cache_write_tokens,
           SUM(MAX(COALESCE(reasoning_tokens, 0), 0)) AS reasoning_tokens
         FROM usage_records
         GROUP BY date_key, provider_id, model_id
         ORDER BY date_key ASC`,
      )
      .all() as SqlRow[];
    return rows.map((row) => ({
      date: str(row.date_key),
      providerId: str(row.provider_id),
      modelId: str(row.model_id),
      calls: Math.round(Number(row.calls ?? 0)),
      unattachedSessionCalls: Math.round(Number(row.unattached_calls ?? 0)),
      unattachedSessionTokens: Math.round(Number(row.unattached_tokens ?? 0)),
      totalTokens: Math.round(Number(row.total_tokens ?? 0)),
      inputTokens: Math.round(Number(row.input_tokens ?? 0)),
      outputTokens: Math.round(Number(row.output_tokens ?? 0)),
      cacheReadTokens: Math.round(Number(row.cache_read_tokens ?? 0)),
      cacheWriteTokens: Math.round(Number(row.cache_write_tokens ?? 0)),
      reasoningTokens: Math.round(Number(row.reasoning_tokens ?? 0)),
    }));
  }

  /** P2-06：在 SQL 层按 session_id GROUP BY 计算最长单会话累计耗时（单回合上限 24h）。 */
  getLongestChatDurationMs(): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(session_ms), 0) AS max_ms
         FROM (
           SELECT SUM(
             MIN(
               MAX((julianday(ended_at) - julianday(started_at)) * 86400000.0, 0),
               86400000.0
             )
           ) AS session_ms
           FROM turns
           WHERE ended_at IS NOT NULL AND session_id IS NOT NULL AND session_id != ''
           GROUP BY session_id
         )`,
      )
      .get() as SqlRow | undefined;
    const val = Number(row?.max_ms ?? 0);
    return Number.isFinite(val) && val > 0 ? Math.round(val) : 0;
  }

  /** P2-06：基于 SQL GROUP BY 聚合结果直接构建统计总览（7 日/30 日趋势与模型榜共用同一时间窗）。 */
  getUsageStatsOverview(options?: { rangeDays?: 7 | 30; now?: Date }): UsageStatsOverview {
    return buildUsageStatsOverviewFromAggregates({
      aggregates: this.listUsageDailyModelAggregates(),
      longestChatDurationMs: this.getLongestChatDurationMs(),
      rangeDays: options?.rangeDays,
      now: options?.now,
    });
  }

  /** 按项目分组统计主会话的活跃 / 归档 / 回收站数量与最近活动时间。 */
  listProjectSessionCounts(): ProjectSessionCounts[] {
    const rows = this.db
      .prepare(
        `SELECT
           project_id,
           SUM(CASE WHEN deleted_at IS NULL AND archived_at IS NULL THEN 1 ELSE 0 END) AS active_count,
           SUM(CASE WHEN deleted_at IS NULL AND archived_at IS NOT NULL THEN 1 ELSE 0 END) AS archived_count,
           SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS deleted_count,
           MAX(updated_at) AS last_activity_at
         FROM sessions
         WHERE kind = 'main' AND project_id IS NOT NULL
         GROUP BY project_id`,
      )
      .all() as SqlRow[];
    return rows.map((row) => ({
      projectId: str(row.project_id),
      activeCount: num(row.active_count ?? 0),
      archivedCount: num(row.archived_count ?? 0),
      deletedCount: num(row.deleted_count ?? 0),
      lastActivityAt: nullableStr(row.last_activity_at),
    }));
  }

  /** 执行 WAL 截断检查点并返回状态三元组，用于数据目录迁移前落盘校验。 */
  walCheckpointTruncate(): { busy: number; log: number; checkpointed: number } {
    const row = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as SqlRow | undefined;
    return {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
  }
}

function mapProjectRow(row: SqlRow): Project {
  return {
    id: str(row.id),
    name: str(row.name),
    rootPath: str(row.root_path),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapSessionRow(row: SqlRow): Session {
  return {
    id: str(row.id),
    projectId: nullableStr(row.project_id),
    title: str(row.title),
    workspaceRoot: str(row.workspace_root),
    status: str(row.status) as SessionStatus,
    permissionMode: str(row.permission_mode) as PermissionMode,
    activeTurnId: nullableStr(row.active_turn_id),
    draftText: str(row.draft_text ?? ''),
    draftUpdatedAt: nullableStr(row.draft_updated_at),
    kind:
      row.kind === 'side' || row.kind === 'member' || row.kind === 'subagent'
        ? row.kind
        : 'main',
    parentSessionId: nullableStr(row.parent_session_id),
    providerId: nullableStr(row.provider_id),
    modelId: nullableStr(row.model_id),
    workMode: row.work_mode === 'plan' || row.work_mode === 'goal' ? row.work_mode : 'chat',
    // v14 组织与软删字段：null 表示状态不成立（未归档/未置顶/未星标/未分组/未删除）
    archivedAt: nullableStr(row.archived_at),
    pinnedAt: nullableStr(row.pinned_at),
    starredAt: nullableStr(row.starred_at),
    sectionId: nullableStr(row.section_id),
    deletedAt: nullableStr(row.deleted_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapSectionRow(row: SqlRow): SessionSection {
  return {
    id: str(row.id),
    projectId: nullableStr(row.project_id),
    name: str(row.name),
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapTurnRow(row: SqlRow): Turn {
  const errStr = nullableStr(row.error_json);
  return {
    id: str(row.id),
    sessionId: str(row.session_id),
    seq: num(row.seq),
    status: str(row.status) as TurnStatus,
    providerId: nullableStr(row.provider_id),
    modelId: nullableStr(row.model_id),
    startedAt: str(row.started_at),
    endedAt: nullableStr(row.ended_at),
    error: errStr ? (JSON.parse(errStr) as ErrorInfo) : null,
  };
}

function mapMessageRow(row: SqlRow): Message {
  let attachments: MessageAttachment[] | undefined;
  const rawAttachments = nullableStr(row.attachments_json);
  if (rawAttachments !== null) {
    try {
      const parsed = JSON.parse(rawAttachments) as unknown;
      if (Array.isArray(parsed)) {
        attachments = parsed.filter(
          (item): item is MessageAttachment =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as MessageAttachment).id === 'string' &&
            typeof (item as MessageAttachment).path === 'string',
        );
      }
    } catch {
      attachments = undefined;
    }
  }
  return {
    id: str(row.id),
    sessionId: str(row.session_id),
    turnId: str(row.turn_id),
    seq: num(row.seq),
    role: str(row.role) as MessageRole,
    content: str(row.content),
    reasoning: nullableStr(row.reasoning),
    reasoningVisible: boolInt(row.reasoning_visible),
    toolCallId: nullableStr(row.tool_call_id),
    toolName: nullableStr(row.tool_name),
    status: str(row.status) as TurnStatus,
    ...(attachments !== undefined ? { attachments } : {}),
    ...(str(row.visibility) === 'internal' ? { visibility: 'internal' as const } : {}),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapRunEventRow(row: SqlRow): RunEvent {
  return {
    id: str(row.id),
    seq: num(row.seq),
    sessionId: str(row.session_id),
    turnId: nullableStr(row.turn_id),
    callId: nullableStr(row.call_id),
    owner: {
      kind: str(row.owner_kind) as RunEvent['owner']['kind'],
      id: nullableStr(row.owner_id),
      label: nullableStr(row.owner_label),
    },
    type: str(row.type) as RunEventType,
    payload: JSON.parse(str(row.payload_json)),
    createdAt: str(row.created_at),
  } as RunEvent;
}

function mapUsageRow(row: SqlRow): UsageRecord {
  return {
    id: str(row.id),
    callId: str(row.call_id),
    sessionId: nullableStr(row.session_id),
    turnId: nullableStr(row.turn_id),
    role: str(row.role) as UsageRecord['role'],
    providerId: str(row.provider_id),
    modelId: str(row.model_id),
    status: str(row.status) as UsageRecord['status'],
    inputTokens: nullableNum(row.input_tokens),
    uncachedInputTokens: nullableNum(row.uncached_input_tokens),
    outputTokens: nullableNum(row.output_tokens),
    cacheReadTokens: nullableNum(row.cache_read_tokens),
    cacheWriteTokens: nullableNum(row.cache_write_tokens),
    reasoningTokens: nullableNum(row.reasoning_tokens),
    totalTokens: nullableNum(row.total_tokens),
    cacheInclusion: nullableStr(row.cache_inclusion) as UsageRecord['cacheInclusion'],
    outputDurationMs: nullableNum(row.output_duration_ms),
    totalDurationMs: nullableNum(row.total_duration_ms),
    contextInputTokens: nullableNum(row.context_input_tokens),
    contextWindowTokens: nullableNum(row.context_window_tokens),
    createdAt: str(row.created_at),
  };
}

function mapApprovalAuditRow(row: SqlRow): ApprovalAuditRecord {
  const record: ApprovalAuditRecord = {
    id: str(row.id),
    approvalId: str(row.approval_id),
    sessionId: str(row.session_id),
    turnId: str(row.turn_id),
    callId: str(row.call_id),
    actionDigest: str(row.action_digest),
    toolName: str(row.tool_name),
    actionType: str(row.action_type) as ApprovalAuditRecord['actionType'],
    normalizedPath: nullableStr(row.normalized_path),
    summary: str(row.summary),
    decision: str(row.decision) as ApprovalDecisionValue | 'pending',
    decidedByProcessId: nullableStr(row.decided_by_process_id),
    reason: nullableStr(row.reason),
    auditOnly: true,
    requestedAt: str(row.requested_at),
    decidedAt: nullableStr(row.decided_at),
  };
  return { ...record, origin: classifyApprovalAuditOrigin(record) };
}

function mapFileChangeRow(row: SqlRow): FileChange {
  return {
    id: str(row.id),
    sessionId: str(row.session_id),
    turnId: str(row.turn_id),
    callId: nullableStr(row.call_id),
    path: str(row.path),
    previousPath: nullableStr(row.previous_path),
    operation: str(row.operation) as FileChangeOperation,
    addedLines: nullableNum(row.added_lines),
    removedLines: nullableNum(row.removed_lines),
    patch: nullableStr(row.patch),
    beforeHash: nullableStr(row.before_hash),
    afterHash: nullableStr(row.after_hash),
    isBinary: boolInt(row.is_binary),
    createdAt: str(row.created_at),
  };
}

function mapLeaseRow(row: SqlRow): SessionLeaseRecord {
  return {
    sessionId: str(row.session_id),
    holderProcessId: str(row.holder_process_id),
    leaseToken: str(row.lease_token),
    acquiredAt: str(row.acquired_at),
    heartbeatAt: str(row.heartbeat_at),
    expiresAt: str(row.expires_at),
  };
}

function mapProviderConfigRow(
  row: SqlRow,
): Omit<ProviderConfigPublic, 'hasApiKey'> {
  let models: string[] | undefined;
  const rawModelsJson = nullableStr(row.models_json);
  if (rawModelsJson !== null) {
    try {
      const parsed = JSON.parse(rawModelsJson) as unknown;
      if (Array.isArray(parsed)) {
        models = parsed.filter(
          (item): item is string => typeof item === 'string' && item.trim().length > 0,
        );
      }
    } catch {
      models = undefined;
    }
  }
  let modelOptions: Record<string, ModelOptionConfig> | undefined;
  const rawModelOptionsJson = nullableStr(row.model_options_json);
  if (rawModelOptionsJson !== null) {
    try {
      modelOptions = normalizeModelOptions(JSON.parse(rawModelOptionsJson) as unknown);
    } catch {
      modelOptions = undefined;
    }
  }
  const authMode = nullableStr(row.auth_mode) as ProviderAuthMode | null;
  const requestIdentity = nullableStr(
    row.request_identity,
  ) as ProviderRequestIdentity | null;
  const presetId = nullableStr(row.preset_id);

  const protocol = str(row.protocol) as ProviderProtocol;
  const baseUrl = str(row.base_url);

  // faces 是唯一真源；旧行（无 faces_json）由默认面字段构造单面，保证任何行都可读。
  let faces: ProviderFacePublic[] | undefined;
  const rawFacesJson = nullableStr(row.faces_json);
  if (rawFacesJson !== null) {
    try {
      const parsed = JSON.parse(rawFacesJson) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        const list: ProviderFacePublic[] = [];
        for (const item of parsed) {
          if (typeof item !== 'object' || item === null) continue;
          const face = item as Record<string, unknown>;
          if (typeof face.protocol !== 'string' || typeof face.baseUrl !== 'string') continue;
          list.push({
            protocol: face.protocol as ProviderProtocol,
            baseUrl: face.baseUrl,
            ...(typeof face.modelsUrl === 'string' ? { modelsUrl: face.modelsUrl } : {}),
            ...(typeof face.authMode === 'string'
              ? { authMode: face.authMode as ProviderAuthMode }
              : {}),
            ...(face.pathMode === 'versioned' || face.pathMode === 'as-is'
              ? { pathMode: face.pathMode }
              : {}),
          });
        }
        if (list.length > 0) {
          faces = list;
        }
      }
    } catch {
      faces = undefined;
    }
  }
  if (faces === undefined) {
    faces = [
      {
        protocol,
        baseUrl,
        ...(authMode ? { authMode } : {}),
      },
    ];
  }

  let modelProtocols: Record<string, ModelProtocolAssignment> | undefined;
  const rawModelProtocolsJson = nullableStr(row.model_protocols_json);
  if (rawModelProtocolsJson !== null) {
    try {
      const parsed = JSON.parse(rawModelProtocolsJson) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        modelProtocols = parsed as Record<string, ModelProtocolAssignment>;
      }
    } catch {
      modelProtocols = undefined;
    }
  }

  return {
    id: str(row.id),
    name: str(row.name),
    protocol,
    baseUrl,
    faces,
    defaultModelId: str(row.default_model_id),
    authMode,
    requestIdentity,
    presetId,
    ...(models !== undefined ? { models } : {}),
    ...(modelProtocols !== undefined ? { modelProtocols } : {}),
    ...(modelOptions !== undefined ? { modelOptions } : {}),
    updatedAt: str(row.updated_at),
  };
}

/** 从本地运行时 holderProcessId 提取正整数 OS PID（不匹配合成测试 ID，防止误杀非本地或虚拟标识）。 */
function parseLocalRuntimePid(holderProcessId: string): number | null {
  const match = /^(?:proc|desktop|cli)_(\d+)(?:_|$)/.exec(holderProcessId.trim());
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}

/** 仅当持有者属于本地运行时 PID、非当前进程且操作系统确认已退出（ESRCH）时才判定为已死亡。 */
function isHolderProcessDead(holderProcessId: string): boolean {
  const pid = parseLocalRuntimePid(holderProcessId);
  if (pid === null || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'ESRCH';
  }
}

/** 目标验证结论：从 goal_json 里还原，形状不对就当作没有验证记录。 */
function parseGoalVerification(raw: unknown): SessionGoal['verification'] {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.passed !== 'boolean') return null;
  return {
    passed: obj.passed,
    reason: typeof obj.reason === 'string' ? obj.reason : '',
    nextAction: typeof obj.nextAction === 'string' ? obj.nextAction : null,
    at: typeof obj.at === 'string' ? obj.at : '',
  };
}
// ---------------------------------------------------------------- Team 存储层输入与行映射（v16）

export interface CreateTeamStorageInput {
  coordinatorSessionId: string;
  title: string;
  teamReadonly?: boolean;
}

export interface CreateTeamMemberStorageInput {
  teamId: string;
  name: string;
  role: TeamMemberRole;
  /** 已建好的成员子会话（kind='member'）；协调员传协调会话本身。 */
  sessionId: string;
  modelId?: string | null;
  providerId?: string | null;
  profileId?: string | null;
  duty?: string | null;
  model?: CollaborationModelChoice | null;
  profilePrompt?: string | null;
  enableWrite?: boolean;
  enableMcp?: boolean;
  enableSubagent?: boolean;
  workspaceMode?: TeamWorkspaceMode;
  workspacePath: string;
  spawnedByMemberId?: string | null;
}

export interface UpdateTeamMemberStorageInput {
  modelId?: string | null;
  providerId?: string | null;
  model?: CollaborationModelChoice | null;
  enableWrite?: boolean;
  enableMcp?: boolean;
  enableSubagent?: boolean;
  workspaceMode?: TeamWorkspaceMode;
  workspacePath?: string;
  /** 升格后回填：让这个席位从此引用刚建好的专员档案。 */
  profileId?: string | null;
}

export interface AppendTeamMessageStorageInput {
  teamId: string;
  sender: string;
  text: string;
  mentions?: string[];
  channel?: string;
  kind?: TeamMessageKind;
  dmTo?: string | null;
}

export interface ReadTeamMessagesOptions {
  since?: number;
  seqs?: number[];
  limit?: number;
  channel?: string;
}

export interface CreateTeamChannelStorageInput {
  teamId: string;
  name: string;
  members?: string[];
  createdBy: string;
}

export interface UpdateTeamChannelStorageInput {
  teamId: string;
  name: string;
  /** 新可见成员集（成员名）；空数组=全队可见。 */
  members?: string[];
}

export interface SaveTeamViewStorageInput {
  teamId: string;
  viewJson?: string | null;
  viewHtml?: string | null;
  prefsMd?: string | null;
  asOfSeq?: number;
}

export interface CreateTeamTimerStorageInput {
  teamId: string;
  targetMemberId?: string | null;
  kind: TeamTimerKind;
  durationSeconds?: number | null;
  cronExpr?: string | null;
  maxIterations?: number | null;
  isDaemon?: boolean;
  exactTiming?: boolean;
  timerCondition?: string | null;
  nextFireAt: string;
}

export interface UpdateTeamTimerStorageInput {
  nextFireAt?: string | null;
  firedCount?: number;
}

export interface SaveTeamTemplateStorageInput {
  id?: string;
  name: string;
  members: TeamTemplateMember[];
  defaultReadonly?: boolean;
  scope?: CollaborationScope;
  expectedRevision?: number;
}

export interface CollaborationStartRecord {
  id: string;
  sessionId: string;
  teamId: string | null;
  intentJson: string;
  status: 'preparing' | 'ready' | 'failed';
  error: string | null;
}

function mapCollaborationStartRow(row: SqlRow): CollaborationStartRecord {
  return {
    id: str(row.id), sessionId: str(row.session_id), teamId: nullableStr(row.team_id),
    intentJson: str(row.intent_json), status: str(row.status) as CollaborationStartRecord['status'],
    error: nullableStr(row.error),
  };
}

function mapCollaborationProfileRow(row: SqlRow): CollaborationProfileRecord {
  return {
    id: str(row.id), slug: str(row.slug),
    sourceScope: str(row.source_scope) as CollaborationProfileRecord['sourceScope'],
    workspaceRoot: nullableStr(row.workspace_root) || null, scope: parseCollaborationScope(row.scope_json),
    tags: parseStringArrayJson(row.tags_json), providerId: nullableStr(row.provider_id),
  };
}

function mapTeamRow(row: SqlRow): Team {
  return {
    id: str(row.id),
    coordinatorSessionId: str(row.coordinator_session_id),
    title: str(row.title),
    teamReadonly: boolInt(row.team_readonly),
    createdAt: str(row.created_at),
    archivedAt: nullableStr(row.archived_at),
  };
}

function parseTeamMemberCollaboration(raw: unknown): Pick<TeamMember, 'providerId' | 'profileId' | 'duty' | 'model'> & { prompt?: string } {
  if (typeof raw !== 'string') return {};
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const model = value.model;
    return {
      ...(typeof value.providerId === 'string' ? { providerId: value.providerId } : {}),
      ...(typeof value.profileId === 'string' ? { profileId: value.profileId } : {}),
      ...(typeof value.duty === 'string' ? { duty: value.duty } : {}),
      ...(typeof value.prompt === 'string' ? { prompt: value.prompt } : {}),
      ...(model === null ? { model: null } : {}),
      ...(typeof model === 'object' && model !== null && 'preference' in model && model.preference === 'fast-affordable'
        ? { model: { preference: model.preference } } : {}),
      ...(typeof model === 'object' && model !== null && 'providerId' in model && 'modelId' in model &&
        typeof model.providerId === 'string' && typeof model.modelId === 'string'
        ? { model: { providerId: model.providerId, modelId: model.modelId } } : {}),
    };
  } catch {
    return {};
  }
}

function mapTeamMemberRow(row: SqlRow): TeamMember {
  const { prompt: _prompt, ...metadata } = parseTeamMemberCollaboration(row.collaboration_json);
  return {
    ...metadata,
    id: str(row.id),
    teamId: str(row.team_id),
    name: str(row.name),
    role: str(row.role) as TeamMemberRole,
    sessionId: str(row.session_id),
    modelId: nullableStr(row.model_id),
    enableWrite: boolInt(row.enable_write),
    enableMcp: boolInt(row.enable_mcp),
    enableSubagent: boolInt(row.enable_subagent),
    workspaceMode: str(row.workspace_mode) as TeamWorkspaceMode,
    workspacePath: str(row.workspace_path),
    spawnedByMemberId: nullableStr(row.spawned_by_member_id),
    state: str(row.state) as TeamMemberState,
    createdAt: str(row.created_at),
  };
}

/** mentions_json / members_json：坏 JSON 按空数组处理（读侧不抛，写侧已由校验拦住）。 */
function parseStringArrayJson(raw: unknown): string[] {
  const text = nullableStr(raw);
  if (text === null) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function mapTeamMessageRow(row: SqlRow): BoardMessage {
  return {
    seq: num(row.seq),
    teamId: str(row.team_id),
    sender: str(row.sender),
    text: str(row.text),
    mentions: parseStringArrayJson(row.mentions_json),
    channel: str(row.channel),
    kind: str(row.kind) as TeamMessageKind,
    dmTo: nullableStr(row.dm_to),
    createdAt: str(row.created_at),
  };
}

function mapTeamChannelRow(row: SqlRow): TeamChannel {
  return {
    teamId: str(row.team_id),
    name: str(row.name),
    members: parseStringArrayJson(row.members_json),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
  };
}

function mapTeamViewRow(row: SqlRow): TeamView {
  return {
    teamId: str(row.team_id),
    viewJson: nullableStr(row.view_json),
    viewHtml: nullableStr(row.view_html),
    prefsMd: nullableStr(row.prefs_md),
    asOfSeq: num(row.as_of_seq),
    updatedAt: str(row.updated_at),
  };
}

function mapScratchpadNoteRow(row: SqlRow): ScratchpadNote {
  const color = str(row.color);
  return {
    id: str(row.id),
    content: str(row.content),
    // 库里出现未知色名（被手工改过）时回落到默认色，而不是把整张便签丢掉。
    color: (SCRATCHPAD_COLORS as readonly string[]).includes(color)
      ? (color as ScratchpadColor)
      : DEFAULT_SCRATCHPAD_COLOR,
    // pinned 不在本表列上（见 listScratchpadNotes 的说明），由调用方按 app_state 覆盖。
    pinned: false,
    archivedAt: nullableStr(row.archived_at),
    sortOrder: num(row.sort_order),
    projectId: nullableStr(row.project_id),
    sessionId: nullableStr(row.session_id),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapSessionTimerRow(row: SqlRow): SessionTimer {
  return {
    id: str(row.id),
    sessionId: str(row.session_id),
    kind: str(row.kind) as SessionTimer['kind'],
    status: str(row.status) as SessionTimer['status'],
    prompt: str(row.prompt),
    reason: nullableStr(row.reason),
    fireAt: str(row.fire_at),
    cronExpr: nullableStr(row.cron_expr),
    maxIterations: nullableNum(row.max_iterations),
    exactTiming: boolInt(row.exact_timing),
    // 条件与来源 id 同列：`never` / `any` 时 cancelToken 为 null（没有具体唤醒方）。
    timerCondition: str(row.cancel_token ?? 'never'),
    cancelToken: nullableStr(row.cancel_token),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapTeamTimerRow(row: SqlRow): TeamTimer {
  return {
    id: str(row.id),
    teamId: str(row.team_id),
    targetMemberId: nullableStr(row.target_member_id),
    kind: str(row.kind) as TeamTimerKind,
    durationSeconds: nullableNum(row.duration_seconds),
    cronExpr: nullableStr(row.cron_expr),
    maxIterations: nullableNum(row.max_iterations),
    isDaemon: boolInt(row.is_daemon),
    exactTiming: boolInt(row.exact_timing),
    timerCondition: nullableStr(row.timer_condition),
    nextFireAt: nullableStr(row.next_fire_at),
    firedCount: num(row.fired_count),
    createdAt: str(row.created_at),
  };
}

/** 模板成员数组：只保留形状完整的项（name/role/三开关/工作区模式），坏行如实丢弃。 */
function parseTemplateMembers(raw: unknown): TeamTemplateMember[] {
  const text = nullableStr(raw);
  if (text === null) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return [];
    const members: TeamTemplateMember[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const m = item as Record<string, unknown>;
      if (typeof m.name !== 'string' || typeof m.role !== 'string') continue;
      if (!TEAM_MEMBER_ROLES.includes(m.role as TeamMemberRole)) continue;
      const workspaceMode =
        typeof m.workspaceMode === 'string' &&
        TEAM_WORKSPACE_MODES.includes(m.workspaceMode as TeamWorkspaceMode)
          ? (m.workspaceMode as TeamWorkspaceMode)
          : 'inherit';
      members.push({
        name: m.name,
        role: m.role as TeamMemberRole,
        modelId: typeof m.modelId === 'string' ? m.modelId : null,
        ...(typeof m.providerId === 'string' ? { providerId: m.providerId } : {}),
        ...(typeof m.profileId === 'string' ? { profileId: m.profileId } : {}),
        ...(typeof m.duty === 'string' ? { duty: m.duty } : {}),
        enableWrite: m.enableWrite !== false,
        enableMcp: m.enableMcp === true,
        enableSubagent: m.enableSubagent === true,
        workspaceMode,
        brief: typeof m.brief === 'string' ? m.brief : null,
      });
    }
    return members;
  } catch {
    return [];
  }
}

function mapTeamTemplateRow(row: SqlRow): TeamTemplate {
  return {
    id: str(row.id),
    name: str(row.name),
    members: parseTemplateMembers(row.members_json),
    defaultReadonly: boolInt(row.default_readonly),
    createdAt: str(row.created_at),
    archivedAt: nullableStr(row.archived_at),
    scope: parseCollaborationScope(row.scope_json),
    // 老库在 v20 之前没有这一列；缺列的行按 1 处理，与迁移默认值一致。
    revision: Number.isFinite(Number(row.revision)) && Number(row.revision) > 0 ? Number(row.revision) : 1,
  };
}

// ---------------------------------------------------------------- Subagent 存储层输入与行映射（v17）

export interface CreateSubagentRunStorageInput {
  parentSessionId: string;
  childSessionId: string;
  tier: SubagentTier;
  agentSlug?: string | null;
  agentName: string;
  taskSummary: string;
  status?: SubagentRunStatus;
  suggestPromote?: boolean;
  promotedSlug?: string | null;
  errorMessage?: string | null;
}

export interface UpdateSubagentRunStorageInput {
  tier?: SubagentTier;
  agentSlug?: string | null;
  agentName?: string;
  taskSummary?: string;
  status?: SubagentRunStatus;
  suggestPromote?: boolean;
  promotedSlug?: string | null;
  errorMessage?: string | null;
}

function mapSubagentRunRow(row: SqlRow): SubagentRunRecord {
  return {
    id: str(row.id),
    parentSessionId: str(row.parent_session_id),
    childSessionId: str(row.child_session_id),
    tier: row.tier === 'persistent' ? 'persistent' : 'ephemeral',
    agentSlug: nullableStr(row.agent_slug),
    agentName: str(row.agent_name),
    taskSummary: str(row.task_summary),
    status: (SUBAGENT_RUN_STATUSES.includes(str(row.status) as SubagentRunStatus)
      ? str(row.status)
      : 'failed') as SubagentRunStatus,
    suggestPromote: boolInt(row.suggest_promote),
    promotedSlug: nullableStr(row.promoted_slug),
    errorMessage: nullableStr(row.error_message),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

// ---------------------------------------------------------------- Memory 存储层输入与行映射（v18）

export interface SaveUserProfileStorageInput {
  id?: string;
  category: UserProfileCategory;
  scope?: UserProfileScope;
  projectId?: string | null;
  key?: string;
  label: string;
  value: string;
  enabled?: boolean;
  protectedPersona?: boolean;
  sourceSessionId?: string | null;
  sourceTurnId?: string | null;
  sourceSnippet?: string | null;
  changedBy?: 'user' | 'agent';
  reason?: string | null;
}

export interface SaveMemoryEntryStorageInput {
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
  status?: MemoryStatus;
  supersededById?: string | null;
  mergedFromIds?: string[];
  decayScore?: number;
}

function normalizeProfileKey(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^\p{L}\p{N}_-]+/gu, '');
  return cleaned || 'item';
}

function parseProfileVersionHistory(raw: unknown): UserProfileVersionEntry[] {
  const text = nullableStr(raw);
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: UserProfileVersionEntry[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.version !== 'number' || typeof obj.value !== 'string') continue;
      out.push({
        version: obj.version,
        value: obj.value,
        changedBy: obj.changedBy === 'agent' ? 'agent' : 'user',
        reason: typeof obj.reason === 'string' ? obj.reason : null,
        createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : '',
      });
    }
    return out;
  } catch {
    return [];
  }
}

function mapUserProfileRow(row: SqlRow, sourceMissing: boolean): UserProfileItem {
  const category = str(row.category);
  const resolvedCategory: UserProfileCategory = USER_PROFILE_CATEGORIES.includes(
    category as UserProfileCategory,
  )
    ? (category as UserProfileCategory)
    : 'identity';
  return {
    id: str(row.id),
    category: resolvedCategory,
    scope: row.scope === 'project' ? 'project' : 'global',
    projectId: nullableStr(row.project_id),
    key: str(row.key),
    label: str(row.label),
    value: str(row.value),
    enabled: boolInt(row.enabled),
    protectedPersona: boolInt(row.protected_persona),
    version: num(row.version ?? 1),
    previousValue: nullableStr(row.previous_value),
    versionHistory: parseProfileVersionHistory(row.version_history_json),
    sourceSessionId: nullableStr(row.source_session_id),
    sourceTurnId: nullableStr(row.source_turn_id),
    sourceSnippet: nullableStr(row.source_snippet),
    sourceMissing,
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    revokedAt: nullableStr(row.revoked_at),
  };
}

function mapMemoryEntryRow(row: SqlRow, sourceMissing: boolean): MemoryEntry {
  const layerRaw = str(row.layer);
  const layer: MemoryLayer = MEMORY_LAYERS.includes(layerRaw as MemoryLayer)
    ? (layerRaw as MemoryLayer)
    : 'fact';
  const statusRaw = str(row.status);
  const status: MemoryStatus = MEMORY_STATUSES.includes(statusRaw as MemoryStatus)
    ? (statusRaw as MemoryStatus)
    : 'active';
  return {
    id: str(row.id),
    projectId: nullableStr(row.project_id),
    scope: row.scope === 'global' ? 'global' : 'project',
    layer,
    title: str(row.title),
    summary: str(row.summary),
    body: str(row.body ?? ''),
    triggerCondition: nullableStr(row.trigger_condition),
    tags: parseStringArrayJson(row.tags_json),
    touchedFiles: parseStringArrayJson(row.touched_files_json),
    emotion: nullableStr(row.emotion),
    intensity: nullableNum(row.intensity),
    quoteAnchor: nullableStr(row.quote_anchor),
    occurredOn: nullableStr(row.occurred_on),
    sourceSessionId: nullableStr(row.source_session_id),
    sourceTurnId: nullableStr(row.source_turn_id),
    sourceSnippet: nullableStr(row.source_snippet),
    sourceMissing,
    extractorVersion: str(row.extractor_version ?? 'm5-v1'),
    status,
    supersededById: nullableStr(row.superseded_by_id),
    mergedFromIds: parseStringArrayJson(row.merged_from_ids_json),
    hitCount: num(row.hit_count ?? 0),
    lastInjectedAt: nullableStr(row.last_injected_at),
    decayScore: Number(row.decay_score ?? 1),
    revokedAt: nullableStr(row.revoked_at),
    revokedReason: nullableStr(row.revoked_reason),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapSessionHandoffRow(row: SqlRow): SessionHandoff {
  const stateRaw = str(row.state);
  const state: HandoffState = HANDOFF_STATES.includes(stateRaw as HandoffState)
    ? (stateRaw as HandoffState)
    : 'open';
  return {
    id: str(row.id),
    projectId: nullableStr(row.project_id),
    title: str(row.title),
    completedSummary: str(row.completed_summary),
    commitBaseline: nullableStr(row.commit_baseline),
    nextSteps: parseStringArrayJson(row.next_steps_json),
    verifiedPitfalls: parseStringArrayJson(row.verified_pitfalls_json),
    touchedFiles: parseStringArrayJson(row.touched_files_json),
    blockers: parseStringArrayJson(row.blockers_json),
    sourceSessionId: nullableStr(row.source_session_id),
    sourceTurnId: nullableStr(row.source_turn_id),
    acceptedSessionId: nullableStr(row.accepted_session_id),
    state,
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapMemoryJournalRow(row: SqlRow): MemoryJournalEntry {
  return {
    id: str(row.id),
    action: str(row.action) as MemoryJournalAction,
    actor:
      row.actor === 'user' || row.actor === 'agent' ? row.actor : 'system',
    sessionId: nullableStr(row.session_id),
    turnId: nullableStr(row.turn_id),
    targetIds: parseStringArrayJson(row.target_ids_json),
    relatedIds: parseStringArrayJson(row.related_ids_json),
    summary: str(row.summary),
    createdAt: str(row.created_at),
  };
}

function mapMemoryConfigRow(row: SqlRow): MemorySystemConfig {
  return {
    dreamEnabled: boolInt(row.dream_enabled),
    dreamIdleMinutes: num(row.dream_idle_minutes ?? 15),
    autoExtractProfileEnabled: boolInt(row.auto_extract_profile_enabled),
    autoReflectEnabled: boolInt(row.auto_reflect_enabled),
    lastReflectAt: nullableStr(row.last_reflect_at),
    lastReflectStatus: nullableStr(row.last_reflect_status) as ReflectRunStatus | null,
    lastReflectReason: nullableStr(row.last_reflect_reason),
    lastDreamAt: nullableStr(row.last_dream_at),
    lastDreamStatus: nullableStr(row.last_dream_status) as MemorySystemConfig['lastDreamStatus'],
    lastDreamSummary: nullableStr(row.last_dream_summary),
    updatedAt: str(row.updated_at),
  };
}
