import type {
  ClaimHandoffInput,
  ClaimHandoffResult,
  CreateHandoffInput,
  DreamRunResult,
  HandoffState,
  ListMemoryEntriesInput,
  ListUserProfilesInput,
  MemoryEntry,
  RecordMemoryEffectivenessInput,
  MemoryEvent,
  TurnMemoryActivityItem,
  TurnMemoryActivityRecord,
  TurnMemoryActivityOrigin,
  MemoryJournalEntry,
  MemoryLayer,
  MemoryMoodProjection,
  MemorySystemConfig,
  MemorySystemStatusSnapshot,
  PagedResult,
  RawProviderUsageInput,
  ReflectRunStatus,
  RestoreMemoryInput,
  RestoreMemoryResult,
  RevokeMemoryInput,
  RevokeMemoryResult,
  RollbackUserProfileInput,
  SaveMemoryEntryInput,
  SaveUserProfileInput,
  Session,
  SessionHandoff,
  ToggleUserProfileInput,
  Turn,
  UpdateMemoryConfigInput,
  UpdateMemoryEntryInput,
  UserProfileCategory,
  UserProfileItem,
} from '../../shared/contracts.js';
import { USER_PROFILE_CATEGORIES } from '../../shared/contracts.js';
import {
  IMPORT_TARGET_CATEGORIES,
  classifyImportCandidateOffline,
  type ImportTargetCategory,
} from '../../shared/memory/import-parser.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { notFound, validationError } from '../errors.js';
import type { CompleteOnceRequest, CompleteOnceResult } from '../ports.js';
import type { SqliteStorage } from '../sqlite-storage.js';
import { analyzeTurnCausalEvidence } from './ace-causal.js';
import {
  ACE_RELIABILITY_MODE_KEY, type AceReliabilityMode, evaluateRecalledEntryOutcome,
  MemoryEffectivenessStore, readAceReliabilityMode, SHOULD_CREDIT_MEMORY_FROM_MESSAGE_LIKE, shouldSuppressHarmfulRecall,
} from './ace-effectiveness.js';
import { MemoryDreamer } from './memory-dreamer.js';
import { MemoryGovernance, memoryConflicts } from './memory-governance.js';
import type { MemoryPromotionService } from './memory-promotion.js';
import { EXTRACTOR_VERSION, MemoryExtractor } from './memory-extractor.js';
import {
  buildDynamicTurnContext,
  buildStaticPrefixSnapshot,
  detectMoodFromText,
  isEntryInSessionScope,
  sanitizeMemoryJournalText,
  type StaticPrefixCacheEntry,
} from './memory-recall.js';

const ACTIVITY_KEY = 'memory.turnActivity.v1';

interface StoredActivity extends Omit<TurnMemoryActivityRecord, 'recalled' | 'saved'> {
  recalledIds: string[];
  saved: Array<{ id: string; origin: TurnMemoryActivityOrigin }>;
}

export interface MemoryBoundContext {
  sessionId?: string | null;
  turnId?: string | null;
}

export interface MemoryTurnHooks {
  notifyUserActivity?(sessionId: string): void;
  buildStaticPrefix(session: Session): string | null;
  buildDynamicTail(input: {
    turnId?: string;
    session: Session;
    userText: string;
    isFirstTurn: boolean;
  }): string | null;
  onTurnCompleted?(input: {
    session: Session;
    turn: Turn;
    userText: string;
    hadToolCalls: boolean;
    hadErrorRecovery: boolean;
  }): void | Promise<void>;
}

export interface MemoryServiceOptions {
  storage: SqliteStorage;
  clock?: ClockPort;
  completeOnceDetailed?: (request: CompleteOnceRequest) => Promise<CompleteOnceResult>;
  isNetworkPreAuthorized?: (providerId: string) => boolean;
  resolveModel?: (session: Session | null) => { providerId: string; modelId: string } | null;
  recordAuxiliaryUsage?: (raw: RawProviderUsageInput) => void;
  onEvent?: (event: MemoryEvent) => void;
  moodTtlMs?: number;
  dynamicRecallMaxChars?: number;
}

const EMPTY_MOOD: MemoryMoodProjection = {
  label: null,
  intensity: null,
  note: null,
  expiresAt: null,
  updatedAt: null,
};

const CANONICAL_IDENTITY_ADDRESS_KEY_RE =
  /^(?:preferred_address|preferred_name|call_me|nickname|address|name|称呼|期望称呼|称呼我|怎么称呼|名字|昵称)$/i;

/** 归一化画像键名：避免对话手写 key（如「称呼」）与自动提取（preferred_address）裂成两条。 */
export function canonicalizeProfileKey(
  category: UserProfileCategory,
  key?: string | null,
  label?: string | null,
): string | undefined {
  const trimmedKey = key?.trim();
  const trimmedLabel = label?.trim();
  if (category === 'identity') {
    if (
      (trimmedKey && CANONICAL_IDENTITY_ADDRESS_KEY_RE.test(trimmedKey)) ||
      (trimmedLabel && CANONICAL_IDENTITY_ADDRESS_KEY_RE.test(trimmedLabel))
    ) {
      return 'preferred_address';
    }
  }
  return trimmedKey || undefined;
}

/** 统一历史层级别名：`episodic` 统一归口为 `episode`。 */
export function canonicalizeMemoryLayer(layer: MemoryLayer): MemoryLayer {
  return layer === 'episodic' ? 'episode' : layer;
}

/** 清理涉文件列表：过滤空项与无意义的工作区根占位 `.` / `./`。 */
export function normalizeTouchedFiles(files?: readonly string[] | null): string[] {
  if (!files || files.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of files) {
    const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleaned || cleaned === '.' || cleaned === '..') continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export class MemoryService extends MemoryGovernance {
  private promotion?: MemoryPromotionService;

  attachPromotion(service: MemoryPromotionService) {
    this.promotion = service;
  }

  protected governanceChanged(entryIds: string[]) {
    this.revocationEpoch += 1;
    this.staticPrefixCache.clear();
    this.emit({ type: 'entry.changed', entryIds, action: 'update' });
  }
  private readonly listeners = new Set<(event: MemoryEvent) => void>();
  private readonly moodTtlMs: number;
  private readonly dynamicRecallMaxChars: number;
  private readonly extractor: MemoryExtractor;
  private readonly dreamer: MemoryDreamer;
  private readonly completeOnceDetailed?: (request: CompleteOnceRequest) => Promise<CompleteOnceResult>;
  private readonly resolveModel?: (session: Session | null) => { providerId: string; modelId: string } | null;
  private readonly recordAuxiliaryUsage?: (raw: RawProviderUsageInput) => void;

  private revocationEpoch = 0;
  private readonly revokedTurns = new Set<string>();
  private readonly revokedSessions = new Set<string>();
  private readonly staticPrefixCache = new Map<string, StaticPrefixCacheEntry>();
  private readonly inflightReflectTasks = new Set<Promise<unknown>>();
  private readonly shutdownAbortController = new AbortController();
  private disposed = false;
  private moodProjection: MemoryMoodProjection = { ...EMPTY_MOOD };
  private moodExpiresAtMs = 0;
  private lastRecallStats = { trimmedCount: 0, injectedCount: 0 };

  constructor(options: MemoryServiceOptions) {
    super(options.storage, options.clock ?? systemClock);
    this.effectivenessStore = new MemoryEffectivenessStore(this.storage, () => this.clock.nowIso());
    this.moodTtlMs = options.moodTtlMs ?? 20 * 60_000;
    this.dynamicRecallMaxChars = options.dynamicRecallMaxChars ?? 2200;
    this.completeOnceDetailed = options.completeOnceDetailed;
    this.resolveModel = options.resolveModel;
    this.recordAuxiliaryUsage = options.recordAuxiliaryUsage;
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }

    this.extractor = new MemoryExtractor({
      storage: this.storage,
      clock: this.clock,
      completeOnceDetailed: options.completeOnceDetailed,
      isNetworkPreAuthorized: options.isNetworkPreAuthorized,
      resolveModel: (session) => options.resolveModel?.(session) ?? null,
      recordAuxiliaryUsage: options.recordAuxiliaryUsage,
      getRevocationEpoch: () => this.revocationEpoch,
      isRevokedForWrite: (sessionId, turnId, startEpoch) =>
        this.isTurnOrSessionRevoked(sessionId, turnId, startEpoch),
      isDisposed: () => this.disposed,
      onProfilesChanged: (ids) => {
        for (const id of ids) {
          this.emit({ type: 'profile.changed', profileId: id, action: 'save' });
        }
      },
      onEntriesChanged: (ids) => {
        for (const id of ids) {
          const entry = this.storage.getMemoryEntry(id);
          if (entry?.sourceSessionId && entry.sourceTurnId) {
            this.recordActivity(entry.sourceSessionId, entry.sourceTurnId, { id, origin: 'auto-reflect' });
          }
        }
        if (ids.length > 0) {
          this.emit({ type: 'entry.changed', entryIds: ids, action: 'save' });
        }
      },
    });

    this.dreamer = new MemoryDreamer({
      prepare: projectId => this.prepareDream(projectId),
      storage: this.storage,
      clock: this.clock,
      completeOnceDetailed: options.completeOnceDetailed,
      isNetworkPreAuthorized: options.isNetworkPreAuthorized,
      resolveDefaultModel: () => options.resolveModel?.(null) ?? null,
      recordAuxiliaryUsage: options.recordAuxiliaryUsage,
      onEvent: (event) => {
        if (event.type === 'entry.changed') {
          this.revocationEpoch += 1;
          this.staticPrefixCache.clear();
        }
        this.emit(event);
      },
    });

    // 启动时仅当 dreamEnabled === true 才挂载空闲计时器（默认 false，不启动）
    this.dreamer.armIdleTimerIfEnabled();
  }

  private readonly effectivenessStore: MemoryEffectivenessStore;
  private readonly recalledByTurn = new Map<string, string[]>();
  private readonly pendingRecallBySession = new Map<string, { ids: string[]; recordedAtMs: number }>();

  private readActivities(): StoredActivity[] {
    const raw = this.storage.getAppState?.(ACTIVITY_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.filter((row): row is StoredActivity =>
      typeof row?.sessionId === 'string' && typeof row.turnId === 'string' &&
      typeof row.updatedAt === 'string' && typeof row.unread === 'boolean' &&
      Array.isArray(row.recalledIds) && row.recalledIds.every((id: unknown) => typeof id === 'string') &&
      Array.isArray(row.saved) && row.saved.every((item: StoredActivity['saved'][number]) =>
        typeof item?.id === 'string' && (item.origin === 'active' || item.origin === 'auto-reflect')));
  }

  private recordActivity(
    sessionId: string, turnId: string,
    change: string[] | StoredActivity['saved'][number] | 'read',
    seenSavedIds?: readonly string[],
  ): boolean {
    if (!this.storage.setAppState || !this.storage.getAppState) return false;
    const rows = this.readActivities();
    const current = rows.find(row => row.sessionId === sessionId && row.turnId === turnId);
    const row: StoredActivity = current ?? {
      sessionId, turnId, recalledIds: [], saved: [], unread: false, updatedAt: '',
    };
    if (change === 'read') {
      if (!row.unread) return false;
      // 打开弹层后才落库的自动复盘尚未被用户看到，不用旧快照的已读请求把它清掉。
      if (seenSavedIds) {
        const seen = new Set(seenSavedIds);
        if (row.saved.some(item => item.origin === 'auto-reflect' && !seen.has(item.id))) return false;
      }
      row.unread = false;
    } else if (Array.isArray(change)) {
      if (!change.length && !row.recalledIds.length) return false;
      row.recalledIds = [...new Set(change)];
    } else {
      const existing = row.saved.find(item => item.id === change.id);
      if (existing) {
        // 主动保存归属优先于自动复盘，避免同一条目被误标为自动复盘并误点未读。
        if (existing.origin === 'active' || change.origin !== 'active') return false;
        existing.origin = 'active';
        if (!row.saved.some(item => item.origin === 'auto-reflect')) row.unread = false;
      } else {
        row.saved.push(change);
        if (change.origin === 'auto-reflect') row.unread = true;
      }
    }
    row.updatedAt = this.clock.nowIso();
    // 同一毫秒内按最近写入优先，先去重再截断。
    const seen = new Set<string>();
    const next = [row, ...rows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .filter(item => {
        const key = JSON.stringify([item.sessionId, item.turnId]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    this.storage.setAppState(ACTIVITY_KEY, next.slice(0, 200));
    this.emit({ type: 'turnActivity.changed', sessionId, turnId });
    return true;
  }

  getTurnMemoryActivity({ sessionId }: { sessionId: string }): TurnMemoryActivityRecord[] {
    const cache = new Map<string, TurnMemoryActivityItem | null>();
    const hydrate = (id: string, origin?: TurnMemoryActivityOrigin): TurnMemoryActivityItem[] => {
      if (!cache.has(id)) {
        const entry = this.storage.getMemoryEntry(id);
        if (entry) {
          const { title, summary, layer, scope, status, triggerCondition, updatedAt } = entry;
          cache.set(id, { id, title, summary, layer, scope, status, triggerCondition, updatedAt });
        } else cache.set(id, null);
      }
      const item = cache.get(id);
      return item ? [origin ? { ...item, origin } : item] : [];
    };
    return this.readActivities().filter(row => row.sessionId === sessionId)
      .map(({ turnId, recalledIds, saved, unread, updatedAt }) => ({
        sessionId, turnId, unread, updatedAt,
        recalled: recalledIds.flatMap(id => hydrate(id)),
        saved: saved.flatMap(item => hydrate(item.id, item.origin)),
      }));
  }

  markTurnMemoryActivityRead(input: { sessionId: string; turnId: string; seenSavedIds?: string[] }): { updated: boolean } {
    return { updated: this.recordActivity(input.sessionId, input.turnId, 'read', input.seenSavedIds) };
  }

  private emit(event: MemoryEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 单个订阅者异常不影响其他监听者
      }
    }
  }

  subscribe(listener: (event: MemoryEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRevocationEpoch(): number {
    return this.revocationEpoch;
  }

  isTurnOrSessionRevoked(
    sessionId: string,
    turnId: string | null,
    startEpoch?: number,
  ): boolean {
    if (this.revokedSessions.has(sessionId)) return true;
    if (turnId && (this.revokedTurns.has(turnId) || this.revokedTurns.has(`${sessionId}::${turnId}`))) {
      return true;
    }
    if (startEpoch !== undefined && this.revocationEpoch !== startEpoch) {
      return true;
    }
    return false;
  }

  getMoodProjection(): MemoryMoodProjection {
    if (this.moodProjection.label === null) {
      return { ...EMPTY_MOOD };
    }
    if (this.clock.nowMs() > this.moodExpiresAtMs) {
      this.moodProjection = { ...EMPTY_MOOD };
      this.moodExpiresAtMs = 0;
    }
    return { ...this.moodProjection };
  }

  getLastRecallStats(): { trimmedCount: number; injectedCount: number } {
    return { ...this.lastRecallStats };
  }

  notifyUserActivity(): void {
    this.dreamer.notifyUserActivity();
  }

  dispose(): void {
    this.disposed = true;
    this.shutdownAbortController.abort();
    this.dreamer.dispose();
    this.listeners.clear();
    this.recalledByTurn.clear();
    this.pendingRecallBySession.clear();
    this.staticPrefixCache.clear();
  }

  async flushBackgroundTasks(): Promise<void> {
    while (this.inflightReflectTasks.size > 0) {
      await Promise.allSettled([...this.inflightReflectTasks]);
    }
  }

  // ---------------------------------------------------------------- 状态与配置

  getConfig(): MemorySystemConfig {
    return this.storage.getMemoryConfig();
  }

  updateConfig(patch: UpdateMemoryConfigInput): MemorySystemConfig {
    const updated = this.storage.updateMemoryConfig(patch);
    this.storage.appendMemoryJournal({
      action: 'config_change',
      actor: 'user',
      summary: `更新记忆配置（dream=${updated.dreamEnabled}, idle=${updated.dreamIdleMinutes}m, extract=${updated.autoExtractProfileEnabled}, reflect=${updated.autoReflectEnabled}）`,
    });
    if (updated.dreamEnabled) {
      this.dreamer.armIdleTimerIfEnabled();
    } else {
      this.dreamer.cancelDream();
      this.dreamer.armIdleTimerIfEnabled();
    }
    this.emit({
      type: 'config.changed',
      dreamEnabled: updated.dreamEnabled,
      autoExtractProfileEnabled: updated.autoExtractProfileEnabled,
      autoReflectEnabled: updated.autoReflectEnabled,
    });
    return updated;
  }

  getStatus(input?: { projectId?: string | null }): MemorySystemStatusSnapshot {
    const config = this.storage.getMemoryConfig();
    const projectId = input?.projectId ?? null;
    const allProfiles = this.storage.listAllActiveUserProfiles().filter((p) =>
      projectId ? p.scope === 'global' || p.projectId === projectId : true,
    );

    const byCategory: Record<UserProfileCategory, number> = {
      identity: 0,
      tone: 0,
      workflow: 0,
      taboo: 0,
      companion: 0,
    };
    let enabledProfiles = 0;
    for (const p of allProfiles) {
      byCategory[p.category] += 1;
      if (p.enabled) enabledProfiles += 1;
    }

    const allEntries = this.storage.listAllMemoryEntries({
      status: 'all',
      ...(input?.projectId !== undefined ? { projectId: input.projectId } : {}),
    });
    const memoryCountsByLayer: Record<MemoryLayer, number> = {
      fact: 0,
      playbook: 0,
      negative: 0,
      episodic: 0,
      episode: 0,
    };
    let revokedCount = 0;
    let supersededCount = 0;
    for (const e of allEntries) {
      if (e.status === 'active') {
        const layer = canonicalizeMemoryLayer(e.layer);
        memoryCountsByLayer[layer] += 1;
      } else if (e.status === 'revoked') {
        revokedCount += 1;
      } else if (e.status === 'superseded') {
        supersededCount += 1;
      }
    }

    const openHandoffs = this.storage.listSessionHandoffs({
      ...(input?.projectId !== undefined ? { projectId: input.projectId } : {}),
      state: 'open',
    });

    return {
      config,
      memoryProtectionUnavailable: this.projectOverridesUnavailable() || !this.effectivenessStore.readForRecall(),
      profileCounts: {
        total: allProfiles.length,
        enabled: enabledProfiles,
        byCategory,
      },
      memoryCountsByLayer,
      revokedCount,
      supersededCount,
      openHandoffCount: openHandoffs.length,
      dreamRunning: this.dreamer.isRunning(),
      mood: this.getMoodProjection(),
    };
  }

  // ---------------------------------------------------------------- 用户画像

  listProfiles(input?: ListUserProfilesInput): PagedResult<UserProfileItem> {
    return this.storage.listUserProfiles(input);
  }

  getProfile(id: string): UserProfileItem | null {
    return this.storage.getUserProfile(id);
  }

  saveProfile(
    input: SaveUserProfileInput,
    boundContext?: MemoryBoundContext,
  ): UserProfileItem {
    if (!USER_PROFILE_CATEGORIES.includes(input.category)) {
      throw validationError(`非法画像类别：${input.category}`);
    }
    const existing = input.id ? this.storage.getUserProfile(input.id) : null;
    const effectiveSessionId =
      boundContext !== undefined ? (boundContext.sessionId ?? null) : (input.sourceSessionId ?? null);
    const effectiveTurnId =
      boundContext !== undefined ? (boundContext.turnId ?? null) : (input.sourceTurnId ?? null);

    const canonicalKey = canonicalizeProfileKey(input.category, input.key, input.label);
    const saved = this.storage.saveUserProfileRecord({
      ...input,
      ...(canonicalKey !== undefined ? { key: canonicalKey } : {}),
      protectedPersona: input.category === 'companion',
      sourceSessionId: effectiveSessionId,
      sourceTurnId: effectiveTurnId,
    });

    // 作用域收窄或核心人格变化：立即递增 epoch 失效静态前缀缓存
    const scopeNarrowed =
      existing !== null && existing.scope === 'global' && saved.scope === 'project';
    if (saved.category === 'companion' || scopeNarrowed || existing !== null) {
      this.revocationEpoch += 1;
      this.staticPrefixCache.clear();
    }

    this.storage.appendMemoryJournal({
      action: 'profile_save',
      actor: input.changedBy ?? 'user',
      projectId: saved.projectId,
      sessionId: effectiveSessionId,
      turnId: effectiveTurnId,
      targetIds: [saved.id],
      summary: sanitizeMemoryJournalText(`保存用户画像（${saved.category} / v${saved.version}）`),
    });
    this.emit({ type: 'profile.changed', profileId: saved.id, action: 'save' });
    return saved;
  }

  toggleProfile(input: ToggleUserProfileInput): UserProfileItem {
    const updated = this.storage.toggleUserProfileRecord(input.id, input.enabled);
    if (!updated.enabled || updated.category === 'companion') {
      this.revocationEpoch += 1;
      this.staticPrefixCache.clear();
    }
    this.emit({ type: 'profile.changed', profileId: updated.id, action: 'toggle' });
    return updated;
  }

  rollbackProfile(input: RollbackUserProfileInput): UserProfileItem {
    const updated = this.storage.rollbackUserProfileRecord(input);
    this.revocationEpoch += 1;
    this.staticPrefixCache.clear();
    this.storage.appendMemoryJournal({
      action: 'profile_rollback',
      actor: input.changedBy ?? 'user',
      projectId: updated.projectId,
      targetIds: [updated.id],
      summary: `回退用户画像（${updated.category} → v${updated.version}）`,
    });
    this.emit({ type: 'profile.changed', profileId: updated.id, action: 'rollback' });
    return updated;
  }

  deleteProfile(id: string): { deleted: boolean } {
    const existing = this.storage.getUserProfile(id);
    const deleted = this.storage.deleteUserProfileRecord(id);
    if (deleted) {
      this.revocationEpoch += 1;
      this.staticPrefixCache.clear();
      this.storage.appendMemoryJournal({
        action: 'profile_save',
        actor: 'user',
        projectId: existing?.projectId ?? null,
        targetIds: [id],
        summary: `删除用户画像（${existing?.category ?? 'unknown'}）`,
      });
      this.emit({ type: 'profile.changed', profileId: id, action: 'delete' });
    }
    return { deleted };
  }

  // ---------------------------------------------------------------- 记忆条目与级联撤回

  listEntries(input?: ListMemoryEntriesInput): PagedResult<MemoryEntry> {
    // 只读查询绝不递增 hitCount，也不注入下轮 prompt
    return this.storage.listMemoryEntries(input);
  }

  getEntry(id: string): MemoryEntry | null {
    return this.storage.getMemoryEntry(id);
  }

  saveEntry(
    input: SaveMemoryEntryInput,
    boundContext?: MemoryBoundContext,
  ): MemoryEntry {
    const effectiveSessionId =
      boundContext !== undefined ? (boundContext.sessionId ?? null) : (input.sourceSessionId ?? null);
    const effectiveTurnId =
      boundContext !== undefined ? (boundContext.turnId ?? null) : (input.sourceTurnId ?? null);

    const canonicalLayer = canonicalizeMemoryLayer(input.layer);
    const saved = this.storage.saveMemoryEntryRecord({
      ...input,
      layer: canonicalLayer,
      touchedFiles: normalizeTouchedFiles(input.touchedFiles),
      sourceSessionId: effectiveSessionId,
      sourceTurnId: effectiveTurnId,
      extractorVersion: input.extractorVersion ?? EXTRACTOR_VERSION,
    });

    this.storage.appendMemoryJournal({
      action: 'save',
      actor: boundContext ? 'agent' : 'user',
      projectId: saved.projectId,
      sessionId: effectiveSessionId,
      turnId: effectiveTurnId,
      targetIds: [saved.id],
      summary: sanitizeMemoryJournalText(`保存记忆条目（${saved.layer}）`),
    });
    if (effectiveSessionId && effectiveTurnId) {
      this.recordActivity(effectiveSessionId, effectiveTurnId, { id: saved.id, origin: 'active' });
    }
    this.emit({ type: 'entry.changed', entryIds: [saved.id], action: 'save' });
    return saved;
  }

  updateEntry(input: UpdateMemoryEntryInput): MemoryEntry {
    const existing = this.storage.getMemoryEntry(input.id);
    if (!existing) {
      throw notFound('MemoryEntry', input.id);
    }
    const updated = this.storage.updateMemoryEntryFields(input.id, {
      title: input.title,
      summary: input.summary,
      body: input.body,
      triggerCondition: input.triggerCondition,
      tags: input.tags,
      emotion: input.emotion,
      intensity: input.intensity,
      quoteAnchor: input.quoteAnchor,
      occurredOn: input.occurredOn,
    });
    this.staticPrefixCache.clear();
    this.storage.appendMemoryJournal({
      action: 'update',
      actor: 'user',
      projectId: updated.projectId,
      targetIds: [updated.id],
      summary: sanitizeMemoryJournalText(`更新记忆条目（${updated.layer}）`),
    });
    this.emit({ type: 'entry.changed', entryIds: [updated.id], action: 'update' });
    return updated;
  }

  private revokeTargets(input: RevokeMemoryInput) {
    const idFilter = input.id?.trim() || undefined;
    const keywordFilter = input.keyword?.trim().toLowerCase() || undefined;
    const turnFilter = input.turnId?.trim() || undefined;
    const sessionFilter = input.sessionId?.trim() || undefined;

    if (!idFilter && !keywordFilter && !turnFilter && !sessionFilter) {
      throw validationError('revokeMemory 至少需要提供 id、keyword、turnId 或 sessionId 之一');
    }

    const allEntries = this.storage.listAllMemoryEntries({ status: 'all' });
    const directMatches = allEntries.filter((e) => {
      if (e.status !== 'active') return false;
      if (idFilter && e.id !== idFilter) return false;
      if (turnFilter && e.sourceTurnId !== turnFilter) return false;
      if (sessionFilter && e.sourceSessionId !== sessionFilter) return false;
      if (keywordFilter) {
        const haystack = `${e.title}\n${e.summary}\n${e.body}\n${e.tags.join(' ')}`.toLowerCase();
        if (!haystack.includes(keywordFilter)) return false;
      }
      return true;
    });

    const revokedIds = directMatches.map(e => e.id);

    // 递归级联撤回所有直接/间接引用了已撤回 ID 的派生条目
    const allRevokedSet = new Set<string>(revokedIds);
    const cascadedIds: string[] = [];
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const entry of allEntries) {
        if (entry.status === 'revoked' || allRevokedSet.has(entry.id)) continue;
        if (entry.mergedFromIds.some((upId) => allRevokedSet.has(upId))) {
          allRevokedSet.add(entry.id);
          cascadedIds.push(entry.id);
          expanded = true;
        }
      }
    }
    return { revokedIds, cascadedIds, sessionFilter, turnFilter };
  }

  previewRevokeMemory(input: RevokeMemoryInput) {
    const { revokedIds, cascadedIds } = this.revokeTargets(input);
    const linkedArtifacts = this.promotion?.previewRevokeArtifacts([...revokedIds, ...cascadedIds]) ?? [];
    return { revokedIds, cascadedIds, linkedArtifacts };
  }

  listRestoreLinkedArtifacts({ id }: { id: string }) {
    return this.promotion?.listRestoreLinkedArtifacts(id) ?? [];
  }

  revokeMemory(input: RevokeMemoryInput): RevokeMemoryResult {
    const { revokedIds, cascadedIds, sessionFilter, turnFilter } = this.revokeTargets(input);
    const nowIso = this.clock.nowIso();
    const actor = input.actor ?? 'user';
    const reason = input.reason?.trim() || 'user_revoked';

    if (sessionFilter) {
      this.revokedSessions.add(sessionFilter);
    }
    if (turnFilter) {
      this.revokedTurns.add(turnFilter);
      if (sessionFilter) {
        this.revokedTurns.add(`${sessionFilter}::${turnFilter}`);
      }
    }

    // 同步撤回按轮次/会话关联的非保护画像项（受保护的搭档人格须经显式审批修改或删除）
    const revokedProfileIds =
      sessionFilter || turnFilter
        ? this.storage.revokeUserProfilesBySource({
            sessionId: sessionFilter,
            turnId: turnFilter,
            nowIso,
          })
        : [];

    for (const id of [...revokedIds, ...cascadedIds]) {
      this.storage.updateMemoryEntryFields(id, {
        status: 'revoked', revokedAt: nowIso,
        revokedReason: revokedIds.includes(id) ? reason : 'cascade_upstream_revoked',
      });
    }

    // 无论是否已有已写条目命中，撤回动作必须递增 epoch 并失效静态前缀缓存，阻断在途复盘写回
    this.revocationEpoch += 1;
    this.staticPrefixCache.clear();

    this.promotion?.invalidateRevoked([...revokedIds, ...cascadedIds]);
    if (revokedIds.length > 0) {
      this.storage.appendMemoryJournal({
        action: 'revoke',
        actor,
        sessionId: sessionFilter ?? null,
        turnId: turnFilter ?? null,
        targetIds: revokedIds,
        summary: sanitizeMemoryJournalText(`撤回 ${revokedIds.length} 条记忆条目（原因：${reason}）`),
      });
    }
    if (cascadedIds.length > 0) {
      this.storage.appendMemoryJournal({
        action: 'cascade_revoke',
        actor: 'system',
        sessionId: sessionFilter ?? null,
        turnId: turnFilter ?? null,
        targetIds: cascadedIds,
        relatedIds: revokedIds,
        summary: `级联撤回 ${cascadedIds.length} 条派生记忆条目（上游已撤回）`,
      });
    }
    for (const pid of revokedProfileIds) {
      this.emit({ type: 'profile.changed', profileId: pid, action: 'delete' });
    }
    if (revokedIds.length > 0 || cascadedIds.length > 0) {
      this.emit({
        type: 'entry.changed',
        entryIds: [...revokedIds, ...cascadedIds],
        action: 'revoke',
      });
    }

    // 未显式传 disableArtifactIds 时绝不自动停用关联规则（Agent 工具、回复弹层直接撤回无影响预览）。
    // 停用失败不回滚已落盘的记忆撤回，避免部分成功被误报为整体失败。
    if (this.promotion && input.disableArtifactIds?.length) {
      try {
        const linked = this.promotion.previewRevokeArtifacts([...revokedIds, ...cascadedIds]);
        this.promotion.disableArtifacts(linked.filter(item => input.disableArtifactIds?.includes(item.artifactId)));
      } catch { /* 关联规则可稍后手动停用，记忆撤回结果保持有效 */ }
    }
    return {
      revokedIds,
      cascadedIds,
      skippedCount: 0,
    };
  }

  private duplicateRestore(entries: MemoryEntry[], replacing?: string): RestoreMemoryResult | null {
    const key = (e: MemoryEntry) => JSON.stringify([e.scope, e.projectId, e.layer, e.sourceSessionId,
      e.sourceTurnId, e.title, e.summary, e.body, e.triggerCondition, e.tags, e.touchedFiles]);
    const seen = new Set(this.storage.listAllMemoryEntries({ status: 'active' })
      .filter(e => e.id !== replacing).map(key));
    for (const entry of entries) {
      // 手工录入和旧版归并条目可能都缺失来源，两个空值不能证明同源。
      if (!entry.sourceSessionId && !entry.sourceTurnId) continue;
      const signature = key(entry);
      if (seen.has(signature)) {
        return { restoredIds: [], blockedByUpstreamIds: [], message: '已存在内容相同的同源活跃条目，未重复恢复' };
      }
      seen.add(signature);
    }
    return null;
  }

  restoreMemory(input: RestoreMemoryInput): RestoreMemoryResult {
    const target = this.storage.getMemoryEntry(input.id);
    if (!target) {
      throw notFound('MemoryEntry', input.id);
    }

    const actor = input.actor ?? 'user';
    const nowIso = this.clock.nowIso();

    // 两个入口都按完整来源组撤销，不能用单条还原绕开项目例外或批量整理的校验。
    if (target.status === 'superseded' || (target.status === 'active' && target.mergedFromIds.length)) {
      const derivedId = target.status === 'superseded' ? target.supersededById : target.id;
      if (!derivedId) throw validationError('归并来源不完整，请刷新后重试');
      if (this.storage.getMemoryEntry(derivedId)?.status === 'revoked') {
        return { restoredIds: [], blockedByUpstreamIds: [derivedId], message: '归并结果已撤回，请先确认是否恢复该结果。' };
      }
      const result = this.storage.runMemoryMaintenanceTransaction(() => {
        const all = this.storage.listAllMemoryEntries({ status: 'all' });
        const derived = all.find(e => e.id === derivedId);
        if (!derived || derived.status !== 'active' || this.mergeProtection(all).has(derivedId)) {
          throw validationError('归并结果已变更或存在项目例外，请刷新后重试');
        }
        if (derived.extractorVersion === 'maintenance-v1') throw validationError('请从批量整理记录撤销本次操作');
        const originals = all.filter(e => e.status === 'superseded' && e.supersededById === derivedId);
        const ids = new Set(originals.map(e => e.id));
        if (!ids.size || ids.size !== derived.mergedFromIds.length ||
            derived.mergedFromIds.some(id => !ids.has(id)) || (target.id !== derivedId && !ids.has(target.id)) ||
            originals.some(e => e.scope !== derived.scope || e.projectId !== derived.projectId)) {
          throw validationError('归并来源已变更，请刷新后重试');
        }
        const duplicate = this.duplicateRestore(originals, derivedId);
        if (duplicate) throw validationError(duplicate.message);
        for (const id of ids) this.storage.updateMemoryEntryFields(id, { status: 'active', supersededById: null });
        this.storage.updateMemoryEntryFields(derivedId, {
          status: 'revoked', revokedAt: nowIso, revokedReason: 'dream_restore',
        });
        this.storage.appendMemoryJournal({
          action: 'dream_restore', actor, projectId: derived.projectId,
          targetIds: [...ids], relatedIds: [derivedId],
          summary: `还原梦境归并前条目（恢复 ${ids.size} 条原条目）`,
        });
        return {
          id: derivedId, projectId: derived.projectId, createdAt: derived.createdAt, undone: true,
          mergedIds: [derivedId], supersededIds: [...ids], priorSnapshots: originals,
        };
      });
      this.revocationEpoch += 1;
      this.staticPrefixCache.clear();
      this.emit({ type: 'entry.changed', entryIds: [...result.supersededIds, derivedId], action: 'restore' });
      try {
        this.promotion?.invalidateRevoked([derivedId]);
      } catch { /* 已提交还原，通知缓存清理失败不能让调用方重复撤销。候选仍以实际状态为准。 */ }
      return {
        restoredIds: result.supersededIds, blockedByUpstreamIds: [],
        message: `已还原归并前原条目（共 ${result.supersededIds.length} 条）`,
      };
    }

    if (target.status === 'revoked' && target.mergedFromIds.length &&
        (target.revokedReason === 'dream_restore' || target.revokedReason === 'maintenance_undo')) {
      return { restoredIds: [], blockedByUpstreamIds: target.mergedFromIds, message: '已还原归并前版本，无需重复恢复' };
    }

    if (target.status !== 'revoked') {
      return {
        restoredIds: [],
        blockedByUpstreamIds: [],
        message: '该记忆条目当前已处于活跃状态',
      };
    }

    // 检查上游 mergedFromIds（含传递上游）是否有仍处于 revoked 状态者
    const blockedSet = new Set<string>();
    const visited = new Set<string>();
    const queue = [...target.mergedFromIds];
    while (queue.length > 0) {
      const upId = queue.shift()!;
      if (visited.has(upId)) continue;
      visited.add(upId);
      const up = this.storage.getMemoryEntry(upId);
      if (!up) continue;
      if (up.status === 'revoked') {
        blockedSet.add(up.id);
      }
      for (const nextUp of up.mergedFromIds) {
        queue.push(nextUp);
      }
    }

    if (blockedSet.size > 0) {
      const blockedByUpstreamIds = [...blockedSet];
      return {
        restoredIds: [],
        blockedByUpstreamIds,
        message: `无法恢复：上游来源条目（${blockedByUpstreamIds.join(', ')}）仍处于已撤回状态`,
      };
    }

    const duplicate = this.duplicateRestore([target]);
    if (duplicate) return duplicate;
    this.storage.updateMemoryEntryFields(target.id, {
      status: 'active',
      revokedAt: null,
      revokedReason: null,
    });
    this.revocationEpoch += 1;
    this.staticPrefixCache.clear();
    this.storage.appendMemoryJournal({
      action: 'restore',
      actor,
      projectId: target.projectId,
      targetIds: [target.id],
      summary: sanitizeMemoryJournalText(`恢复记忆条目（${target.layer}）`),
    });
    this.emit({ type: 'entry.changed', entryIds: [target.id], action: 'restore' });
    if (input.enableArtifactIds?.length) {
      this.promotion?.enableArtifacts(this.listRestoreLinkedArtifacts(input)
        .filter(item => input.enableArtifactIds?.includes(item.artifactId)));
    }
    return {
      restoredIds: [target.id],
      blockedByUpstreamIds: [],
      message: '已恢复记忆条目',
    };
  }

  // ---------------------------------------------------------------- 日志、复盘与梦境

  listJournal(input?: { projectId?: string | null; limit?: number }): MemoryJournalEntry[] {
    return this.storage.listMemoryJournal(input);
  }

  async distillTurn(input: {
    sessionId: string;
    turnId?: string | null;
    signal?: AbortSignal;
  }): Promise<{ status: ReflectRunStatus; createdIds: string[]; reason: string }> {
    const session = this.storage.getSession(input.sessionId);
    if (!session) {
      throw notFound('Session', input.sessionId);
    }
    return this.extractor.reflectOnTurn({
      session,
      turnId: input.turnId ?? null,
      manual: true,
      signal: input.signal,
    });
  }

  async runDream(input?: {
    projectId?: string | null;
    signal?: AbortSignal;
  }): Promise<DreamRunResult> {
    return this.dreamer.runDream({
      projectId: input?.projectId,
      trigger: 'manual',
      signal: input?.signal,
    });
  }

  cancelDream(): { canceled: boolean } {
    return this.dreamer.cancelDream();
  }

  // ---------------------------------------------------------------- Offer-not-Claim 交接

  listHandoffs(input?: {
    projectId?: string | null;
    state?: HandoffState | 'all';
  }): SessionHandoff[] {
    return this.storage.listSessionHandoffs(input);
  }

  createHandoff(
    input: CreateHandoffInput,
    boundContext?: MemoryBoundContext,
  ): SessionHandoff {
    const effectiveSessionId =
      boundContext !== undefined ? (boundContext.sessionId ?? null) : (input.sourceSessionId ?? null);
    const effectiveTurnId =
      boundContext !== undefined ? (boundContext.turnId ?? null) : (input.sourceTurnId ?? null);

    const created = this.storage.createSessionHandoff({
      ...input,
      touchedFiles: normalizeTouchedFiles(input.touchedFiles),
      sourceSessionId: effectiveSessionId,
      sourceTurnId: effectiveTurnId,
    });
    this.storage.appendMemoryJournal({
      action: 'handoff_create',
      actor: boundContext ? 'agent' : 'user',
      projectId: created.projectId,
      sessionId: effectiveSessionId,
      turnId: effectiveTurnId,
      targetIds: [created.id],
      summary: sanitizeMemoryJournalText(`创建会话交接单（${created.title}）`),
    });
    this.emit({ type: 'handoff.changed', handoffId: created.id, state: created.state });
    return created;
  }

  peekHandoff(id: string): SessionHandoff | null {
    // 严格只读：绝不改变 'open' 状态
    return this.storage.getSessionHandoff(id);
  }

  claimHandoff(input: ClaimHandoffInput): ClaimHandoffResult {
    const nowIso = this.clock.nowIso();
    const res = this.storage.claimSessionHandoffAtomic(input.id, input.targetSessionId, nowIso);
    if (res.claimed && res.handoff) {
      this.storage.appendMemoryJournal({
        action: 'handoff_claim',
        actor: 'user',
        projectId: res.handoff.projectId,
        sessionId: input.targetSessionId,
        targetIds: [res.handoff.id],
        summary: `认领会话交接单`,
      });
      this.emit({ type: 'handoff.changed', handoffId: res.handoff.id, state: 'accepted' });
    }
    return res;
  }

  dismissHandoff(id: string): SessionHandoff {
    const updated = this.storage.dismissSessionHandoff(id, this.clock.nowIso());
    this.storage.appendMemoryJournal({
      action: 'handoff_dismiss',
      actor: 'user',
      projectId: updated.projectId,
      targetIds: [updated.id],
      summary: `忽略会话交接单`,
    });
    this.emit({ type: 'handoff.changed', handoffId: updated.id, state: 'dismissed' });
    return updated;
  }

  // ---------------------------------------------------------------- SessionService 召回与轮次钩子

  buildStaticPrefix(session: Session): string | null {
    if (session.kind !== 'main') return null;
    const profiles = this.storage.listAllActiveUserProfiles();
    const evidence = this.effectivenessStore.readForRecall();
    const entries = evidence ? this.projectedEntries(session.projectId) : null;
    // 保护异常时只保留画像。临时空结果不应成为本会话之后每一轮的固定前缀。
    const cached = entries === null ? null : this.staticPrefixCache.get(session.id) ?? null;
    const snapshot = buildStaticPrefixSnapshot({
      session,
      profiles,
      entries: entries?.filter(e => !shouldSuppressHarmfulRecall(evidence?.get(e.id))) ?? [],
      revocationEpoch: this.revocationEpoch,
      cached,
    });
    if (entries === null) this.staticPrefixCache.delete(session.id);
    else this.staticPrefixCache.set(session.id, snapshot);
    return snapshot.text;
  }

  getAceReliabilityMode(): AceReliabilityMode {
    return readAceReliabilityMode(this.storage);
  }

  setAceReliabilityMode(mode: AceReliabilityMode): AceReliabilityMode {
    if (mode !== 'enhanced' && mode !== 'legacy') throw validationError('非法 ACE 可靠性模式');
    if (mode === this.getAceReliabilityMode()) return mode;
    this.storage.setAppState(ACE_RELIABILITY_MODE_KEY, mode);
    this.pendingRecallBySession.clear();
    this.recalledByTurn.clear();
    this.governanceChanged([]);
    return mode;
  }

  recordMemoryEffectiveness(input: RecordMemoryEffectivenessInput) {
    return this.effectivenessStore.record(input);
  }

  getMemoryEffectiveness(entryId: string) {
    return this.effectivenessStore.read().get(entryId);
  }

  // 消息点赞只表达对整条回答的偏好，不能据此给注入的每条经验记功。
  recordMessageLikeFeedback() {
    return SHOULD_CREDIT_MEMORY_FROM_MESSAGE_LIKE;
  }

  buildDynamicTail(input: {
    turnId?: string;
    session: Session;
    userText: string;
    isFirstTurn: boolean;
  }): string | null {
    if (input.session.kind !== 'main') return null;

    // 短期心境轻量投影（纯内存 TTL，不落库、不弹审批、不改静态前缀）
    const detectedMood = detectMoodFromText(
      input.userText,
      this.clock.nowMs(),
      this.moodTtlMs,
    );
    if (detectedMood) {
      this.moodProjection = detectedMood;
      this.moodExpiresAtMs = Date.parse(detectedMood.expiresAt ?? '') || this.clock.nowMs() + this.moodTtlMs;
      this.emit({ type: 'mood.changed', mood: { ...this.moodProjection } });
    }

    const staticSnap = this.staticPrefixCache.get(input.session.id);
    const excludeEntryIds = new Set<string>(staticSnap?.injectedFactIds ?? []);
    const evidence = this.effectivenessStore.readForRecall();
    const entries = evidence ? this.projectedEntries(input.session.projectId) ?? [] : [];
    const claimedHandoff = input.isFirstTurn
      ? this.storage.findAcceptedHandoffBySession(input.session.id)
      : null;

    const isLegacy = this.getAceReliabilityMode() === 'legacy';
    const effectivenessMap = isLegacy ? undefined : evidence ?? undefined;
    const costs = new Map<string, number>();
    const scoped = isLegacy ? [] : entries.filter(e => isEntryInSessionScope(e, input.session.projectId));
    const conflictedEntryIds = memoryConflicts(scoped);
    const result = buildDynamicTurnContext({
      ...(isLegacy ? {} : { effectivenessMap, conflictedEntryIds }),
      onInjectedLine: (id, chars) => costs.set(id, Math.ceil(chars / 4)),
      session: input.session,
      userText: input.userText,
      entries,
      excludeEntryIds,
      claimedHandoff,
      isFirstTurn: input.isFirstTurn,
      maxChars: this.dynamicRecallMaxChars,
      nowMs: this.clock.nowMs(),
    });

    if (result.injectedEntryIds.length > 0) {
      this.storage.incrementMemoryHits(result.injectedEntryIds, this.clock.nowIso());
      try {
        if (!isLegacy) this.effectivenessStore.recordMany(result.injectedEntryIds.map(entryId => ({
          entryId, outcome: 'recalled', sourceSessionId: input.session.id, sourceTurnId: input.turnId,
          environmentFingerprint: `${process.platform}:${input.session.projectId ?? 'global'}`,
          learningCostTokens: costs.get(entryId),
        })));
      } catch { /* 效果账本写入失败不阻断召回注入（hitCount 已记），退回仅原策略的退路 */ }
    }
    if (input.turnId) {
      this.pendingRecallBySession.delete(input.session.id);
      const key = JSON.stringify([input.session.id, input.turnId]);
      this.recalledByTurn.delete(key);
      this.recalledByTurn.set(key, result.injectedEntryIds);
      if (this.recalledByTurn.size > 200) this.recalledByTurn.delete(this.recalledByTurn.keys().next().value!);
      this.recordActivity(input.session.id, input.turnId, result.injectedEntryIds);
    } else {
      this.pendingRecallBySession.delete(input.session.id);
      if (result.injectedEntryIds.length) {
        this.pendingRecallBySession.set(input.session.id, {
          ids: result.injectedEntryIds, recordedAtMs: this.clock.nowMs(),
        });
        if (this.pendingRecallBySession.size > 200) {
          this.pendingRecallBySession.delete(this.pendingRecallBySession.keys().next().value!);
        }
      }
    }
    this.lastRecallStats = {
      trimmedCount: result.trimmedCount,
      injectedCount: result.injectedEntryIds.length,
    };

    return result.text;
  }

  handleTurnCompleted(input: {
    session: Session;
    turn: Turn;
    userText: string;
    hadToolCalls: boolean;
    hadErrorRecovery: boolean;
  }): void {
    if (input.session.kind !== 'main') return;
    const key = JSON.stringify([input.session.id, input.turn.id]);
    let ids = this.recalledByTurn.get(key);
    this.recalledByTurn.delete(key);
    const pending = ids ? undefined : this.pendingRecallBySession.get(input.session.id);
    if (pending) this.pendingRecallBySession.delete(input.session.id);
    if (this.isTurnOrSessionRevoked(input.session.id, input.turn.id)) return;
    const turnStartedMs = Date.parse(input.turn.startedAt);
    if (pending && Number.isFinite(turnStartedMs) && pending.recordedAtMs >= turnStartedMs) {
      this.recordActivity(input.session.id, input.turn.id, pending.ids);
      ids = pending.ids;
    }
    if (ids?.length && this.getAceReliabilityMode() !== 'legacy') {
      const messages = this.storage.listMessages(input.session.id, input.turn.id);
      const causal = analyzeTurnCausalEvidence(messages);
      const observations: RecordMemoryEffectivenessInput[] = [];
      for (const entryId of ids) {
        const entry = this.storage.getMemoryEntry(entryId);
        if (!entry || !isEntryInSessionScope(entry, input.session.projectId)) continue;
        const source = { entryId, sourceSessionId: input.session.id, sourceTurnId: input.turn.id };
        const outcome = evaluateRecalledEntryOutcome(entry, messages, causal);
        if (outcome === 'effective') observations.push({ ...source, outcome: 'adopted' });
        observations.push({ ...source, outcome });
      }
      try {
        this.effectivenessStore.recordMany(observations);
      } catch { /* 效果账本写入失败不阻断后续画像提取、自动复盘与轮次收尾 */ }
    }

    const cfg = this.storage.getMemoryConfig();
    if (cfg.autoExtractProfileEnabled) {
      this.extractor.extractTrack1FromUserInput({
        session: input.session,
        turnId: input.turn.id,
        userText: input.userText,
      });
    }

    if (cfg.autoReflectEnabled && !this.disposed) {
      const task = Promise.resolve().then(() =>
        this.extractor.reflectOnTurn({
          session: input.session,
          turnId: input.turn.id,
          userText: input.userText,
          manual: false,
          forceTrigger: input.hadToolCalls || input.hadErrorRecovery,
          signal: this.shutdownAbortController.signal,
        }),
      );
      this.inflightReflectTasks.add(task);
      void task.finally(() => {
        this.inflightReflectTasks.delete(task);
      });
    }

    this.dreamer.armIdleTimerIfEnabled();
  }

  /**
   * 显式按需调用当前辅助/默认模型对导入候选做语义归类（profile / fact / playbook / episode）。
   * 绝不自动在读文件时触发；仅当用户主动点击「使用模型智能归类」时才消耗少量 Token。
   */
  async classifyImportCandidates(input: {
    items: ReadonlyArray<{ key: string; title: string; summary: string }>;
  }): Promise<{
    items: Array<{ key: string; category: ImportTargetCategory }>;
    usedModel: boolean;
    modelLabel: string | null;
  }> {
    const batch = input.items.slice(0, 80);
    if (batch.length === 0) {
      return { items: [], usedModel: false, modelLabel: null };
    }
    const completeOnce = this.completeOnceDetailed;
    const modelRef = this.resolveModel?.(null) ?? null;
    if (!completeOnce || !modelRef) {
      return {
        items: batch.map((item) => ({
          key: item.key,
          category: classifyImportCandidateOffline({ title: item.title, body: item.summary }).category,
        })),
        usedModel: false,
        modelLabel: null,
      };
    }
    const numbered = batch
      .map((item, idx) => `${idx + 1}. [${item.key}] ${item.title} — ${item.summary.slice(0, 160)}`)
      .join('\n');
    const resp = await completeOnce({
      providerId: modelRef.providerId,
      modelId: modelRef.modelId,
      system:
        '你是记忆导入分类器。请把每条候选归入以下四类之一：profile（个人偏好、称呼、沟通风格、禁忌）、fact（客观事实、环境、项目背景）、playbook（工作流、规则、避坑经验、规范）、episode（带时间的事件、复盘、经历）。只输出严格 JSON 数组：[{"key":"...","category":"profile|fact|playbook|episode"}]，不要解释。',
      prompt: numbered,
      maxOutputTokens: Math.min(2000, Math.max(256, batch.length * 36)),
      timeoutMs: 25_000,
      signal: this.shutdownAbortController.signal,
    });
    if (resp.usage && this.recordAuxiliaryUsage) {
      this.recordAuxiliaryUsage({
        ...resp.usage,
        providerId: modelRef.providerId,
        modelId: modelRef.modelId,
        sessionId: null,
        turnId: null,
        callId: `mem_import_cls_${this.clock.nowMs()}`,
        role: 'auxiliary',
        status: 'completed',
        createdAt: this.clock.nowIso(),
      });
    }
    const text = resp.text.trim();
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    const map = new Map<string, ImportTargetCategory>();
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]) as unknown;
        if (Array.isArray(parsed)) {
          for (const row of parsed) {
            if (!row || typeof row !== 'object') continue;
            const key = (row as { key?: unknown }).key;
            const category = (row as { category?: unknown }).category;
            if (
              typeof key === 'string' &&
              typeof category === 'string' &&
              (IMPORT_TARGET_CATEGORIES as readonly string[]).includes(category)
            ) {
              map.set(key, category as ImportTargetCategory);
            }
          }
        }
      } catch {
        // 解析失败时逐条回退离线规则，不丢任何条目
      }
    }
    return {
      items: batch.map((item) => ({
        key: item.key,
        category:
          map.get(item.key) ??
          classifyImportCandidateOffline({ title: item.title, body: item.summary }).category,
      })),
      usedModel: map.size > 0,
      modelLabel: `${modelRef.providerId}/${modelRef.modelId}`,
    };
  }

  asTurnHooks(): MemoryTurnHooks {
    return {
      notifyUserActivity: () => this.notifyUserActivity(),
      buildStaticPrefix: (session) => this.buildStaticPrefix(session),
      buildDynamicTail: (input) => this.buildDynamicTail(input),
      onTurnCompleted: (input) => this.handleTurnCompleted(input),
    };
  }
}
