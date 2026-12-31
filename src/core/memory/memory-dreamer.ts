import crypto from 'node:crypto';
import type {
  DreamRunResult,
  MemoryEntry,
  MemoryEvent,
  MaintenanceCluster,
  MaintenanceReceipt,
  MemoryStatus,
  MemorySystemConfig,
  RawProviderUsageInput,
} from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import type { CompleteOnceRequest, CompleteOnceResult } from '../ports.js';
import type { SaveMemoryEntryStorageInput } from '../sqlite-storage.js';
import { EXTRACTOR_VERSION } from './memory-extractor.js';
import { sanitizeMemoryJournalText, tokenizeForRecall } from './memory-recall.js';

export interface DreamerStorageAdapter {
  getMemoryConfig(): MemorySystemConfig;
  updateMemoryConfig(patch: {
    lastDreamAt?: string | null;
    lastDreamStatus?: MemorySystemConfig['lastDreamStatus'];
    lastDreamSummary?: string | null;
  }): MemorySystemConfig;
  runMemoryMaintenanceTransaction(write: () => MaintenanceReceipt): MaintenanceReceipt;
  saveMemoryEntryRecord(input: SaveMemoryEntryStorageInput): MemoryEntry;
  updateMemoryEntryFields(
    id: string,
    patch: {
      status?: MemoryStatus;
      supersededById?: string | null;
    },
  ): MemoryEntry;
  appendMemoryJournal(input: {
    action: 'dream_merge';
    actor: 'user' | 'agent' | 'system';
    projectId?: string | null;
    targetIds?: readonly string[];
    relatedIds?: readonly string[];
    summary: string;
  }): unknown;
}

export interface MemoryDreamerDeps {
  storage: DreamerStorageAdapter;
  prepare(projectId?: string | null): { groups: MaintenanceCluster[]; stillCurrent(): boolean };
  clock: ClockPort;
  completeOnceDetailed?: (request: CompleteOnceRequest) => Promise<CompleteOnceResult>;
  isNetworkPreAuthorized?: (providerId: string) => boolean;
  resolveDefaultModel?: () => { providerId: string; modelId: string } | null;
  recordAuxiliaryUsage?: (raw: RawProviderUsageInput) => void;
  onEvent?: (event: MemoryEvent) => void;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function entryTokens(entry: MemoryEntry): Set<string> {
  return tokenizeForRecall(`${entry.title} ${entry.summary} ${entry.tags.join(' ')}`);
}

function areEntriesSimilar(a: MemoryEntry, b: MemoryEntry): boolean {
  const aTags = new Set(a.tags.map((t) => t.trim().toLowerCase()).filter(Boolean));
  const bTags = new Set(b.tags.map((t) => t.trim().toLowerCase()).filter(Boolean));
  let sharedTags = 0;
  for (const t of aTags) {
    if (bTags.has(t)) sharedTags += 1;
  }
  if (sharedTags >= 2) return true;

  const sim = jaccardSimilarity(entryTokens(a), entryTokens(b));
  return sim >= 0.32;
}

export function clusterSimilarEntries(entries: readonly MemoryEntry[]): MemoryEntry[][] {
  const buckets = new Map<string, MemoryEntry[]>();
  for (const entry of entries) {
    if (entry.status !== 'active') continue;
    const normLayer = entry.layer === 'episodic' ? 'episode' : entry.layer;
    const key = `${entry.scope}::${entry.projectId ?? ''}::${normLayer}`;
    const list = buckets.get(key) ?? [];
    list.push(entry);
    buckets.set(key, list);
  }

  const clusters: MemoryEntry[][] = [];
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const visited = new Set<string>();
    for (let i = 0; i < list.length; i += 1) {
      const seed = list[i]!;
      if (visited.has(seed.id)) continue;
      const group: MemoryEntry[] = [seed];
      visited.add(seed.id);
      for (let j = i + 1; j < list.length; j += 1) {
        const cand = list[j]!;
        if (visited.has(cand.id)) continue;
        if (group.some((g) => areEntriesSimilar(g, cand))) {
          group.push(cand);
          visited.add(cand.id);
        }
      }
      if (group.length >= 2) {
        clusters.push(group);
      }
    }
  }
  return clusters;
}

class StaleDream extends Error {}

export class MemoryDreamer {
  private readonly deps: MemoryDreamerDeps;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeRun: {
    runId: string;
    trigger: 'manual' | 'idle';
    controller: AbortController;
  } | null = null;
  private disposed = false;

  constructor(deps: MemoryDreamerDeps) {
    this.deps = deps;
  }

  isRunning(): boolean {
    return this.activeRun !== null;
  }

  armIdleTimerIfEnabled(): void {
    this.clearIdleTimer();
    if (this.disposed) return;
    const cfg = this.deps.storage.getMemoryConfig();
    if (!cfg.dreamEnabled) return;

    const delayMs = Math.max(1, cfg.dreamIdleMinutes) * 60_000;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.disposed) return;
      const latestCfg = this.deps.storage.getMemoryConfig();
      if (!latestCfg.dreamEnabled || this.activeRun !== null) return;
      void this.runDream({ trigger: 'idle' }).catch(() => {
        // 空闲梦境异常不抛出未捕获拒绝
      });
    }, delayMs);
    (this.idleTimer as unknown as { unref?: () => void }).unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  notifyUserActivity(): void {
    if (this.activeRun && this.activeRun.trigger === 'idle') {
      this.activeRun.controller.abort();
    }
    this.armIdleTimerIfEnabled();
  }

  cancelDream(): { canceled: boolean } {
    if (!this.activeRun) {
      return { canceled: false };
    }
    this.activeRun.controller.abort();
    return { canceled: true };
  }

  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    if (this.activeRun) {
      this.activeRun.controller.abort();
    }
  }

  async runDream(input?: {
    projectId?: string | null;
    trigger?: 'manual' | 'idle';
    signal?: AbortSignal;
  }): Promise<DreamRunResult> {
    if (this.activeRun) {
      return {
        runId: this.activeRun.runId,
        status: 'skipped',
        mergedGroups: 0,
        createdIds: [],
        supersededIds: [],
        tokensUsed: 0,
        message: '已有梦境整固任务正在运行中',
      };
    }

    const trigger = input?.trigger ?? 'manual';
    const runId = `dream_${crypto.randomUUID().replace(/-/g, '')}`;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    input?.signal?.addEventListener('abort', onExternalAbort, { once: true });
    if (this.disposed || input?.signal?.aborted) {
      controller.abort();
    }

    this.activeRun = { runId, trigger, controller };

    let tokensUsed = 0;
    const recordDreamResult = (result: DreamRunResult): DreamRunResult => {
      if (this.disposed) {
        return result;
      }
      if (result.status !== 'succeeded') {
        try {
          this.deps.storage.updateMemoryConfig({
            lastDreamAt: this.deps.clock.nowIso(),
            lastDreamStatus: result.status,
            lastDreamSummary: sanitizeMemoryJournalText(result.message),
          });
        } catch {
          result = { ...result, status: 'failed', message: '梦境未归并，无法保存本次状态' };
        }
      }
      this.deps.onEvent?.({
        type: 'dream.progress',
        runId: result.runId,
        status: result.status,
        mergedGroups: result.mergedGroups,
      });
      return result;
    };

    const empty = (status: DreamRunResult['status'], message: string) =>
      recordDreamResult({ runId, status, message, mergedGroups: 0, createdIds: [], supersededIds: [], tokensUsed });
    const aborted = () => empty('aborted', '梦境整固已中止');
    const stale = () => empty('skipped', '记忆或项目选择已变化，本次未归并');
    try {
      if (controller.signal.aborted) return aborted();
      const { groups, stillCurrent } = this.deps.prepare(input?.projectId);
      if (!groups.length) return empty('skipped', '暂无可安全归并的相似记忆组');

      // 模型调用不占用写锁。发出下一组前以及事务内都要核对来源版本和当前准入条件。
      const drafts: SaveMemoryEntryStorageInput[] = [];
      const modelRef = this.deps.resolveDefaultModel?.() ?? null;
      let requested = false;
      for (const group of groups) {
        if (controller.signal.aborted) return aborted();
        const entries = group.entries;
        const first = entries[0]!;
        let mergedTitle = `${first.title}（归并）`;
        let mergedSummary = group.recommendedSummary;
        const mergedBody = entries
          .map((c) => `- [${c.title}] ${c.summary}${c.body && c.body !== c.summary ? '\n' + c.body : ''}`)
          .join('\n');
        let mergedTrigger =
          Array.from(new Set(entries.map(c => c.triggerCondition).filter(Boolean))).join('\n') || null;

        if (modelRef && this.deps.completeOnceDetailed && this.deps.isNetworkPreAuthorized?.(modelRef.providerId)) {
          if (requested && !stillCurrent()) return stale();
          requested = true;
          try {
            const resp = await this.deps.completeOnceDetailed({
              providerId: modelRef.providerId,
              modelId: modelRef.modelId,
              system:
                '你是记忆归并器。把多条高度相似的记忆整合成一条精炼高信号条目，保留关键因果与约束。输出 JSON：{"title":"...","summary":"...","triggerCondition":"..."}。',
              prompt: entries
                .map((c) => `- ${c.title}: ${c.summary}（触发：${c.triggerCondition ?? '无'}）`)
                .join('\n'),
              maxOutputTokens: 400,
              timeoutMs: 20_000,
              signal: controller.signal,
              operation: 'memory_dream',
              sessionId: null,
            });
            if (resp.usage && !this.disposed) {
              const total = resp.usage.totalTokens ?? (resp.usage.inputTokens ?? 0) + (resp.usage.outputTokens ?? 0);
              tokensUsed += total;
              this.deps.recordAuxiliaryUsage?.({
                callId: `call_dream_${runId}_${drafts.length}`,
                sessionId: null,
                turnId: null,
                role: 'auxiliary',
                providerId: modelRef.providerId,
                modelId: modelRef.modelId,
                status: 'completed',
                inputTokens: resp.usage.inputTokens,
                outputTokens: resp.usage.outputTokens,
                cacheReadTokens: resp.usage.cacheReadTokens,
                cacheWriteTokens: resp.usage.cacheWriteTokens,
                reasoningTokens: resp.usage.reasoningTokens,
                totalTokens: resp.usage.totalTokens,
                cacheInclusion: resp.usage.cacheInclusion,
                outputDurationMs: null,
                totalDurationMs: resp.usage.totalDurationMs,
                contextInputTokens: null,
                contextWindowTokens: null,
                createdAt: this.deps.clock.nowIso(),
              });
            }
            const m = resp.text.match(/\{[\s\S]*\}/);
            if (m) {
              const parsed = JSON.parse(m[0]) as Record<string, unknown>;
              if (typeof parsed.title === 'string' && parsed.title.trim()) {
                mergedTitle = parsed.title.trim();
              }
              if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
                mergedSummary = parsed.summary.trim();
              }
              if (typeof parsed.triggerCondition === 'string' && parsed.triggerCondition.trim()) {
                mergedTrigger = parsed.triggerCondition.trim();
              }
            }
          } catch {
            if (controller.signal.aborted) return aborted();
            // 模型归并异常时退回确定性归并，不丢弃聚类
          }
        }

        if (controller.signal.aborted) return aborted();
        drafts.push({
          projectId: first.projectId,
          scope: first.scope,
          layer: first.layer,
          title: mergedTitle,
          summary: mergedSummary,
          body: mergedBody,
          triggerCondition: mergedTrigger,
          tags: [...new Set(entries.flatMap(c => c.tags))],
          touchedFiles: [...new Set(entries.flatMap(c => c.touchedFiles))],
          sourceSessionId: first.sourceSessionId,
          sourceTurnId: first.sourceTurnId,
          sourceSnippet: null,
          extractorVersion: EXTRACTOR_VERSION,
          status: 'active',
          mergedFromIds: entries.map(e => e.id),
        });
      }

      const snapshots = groups.flatMap(g => g.entries);
      const message = `已归并 ${groups.length} 组记忆（新增 ${groups.length} 条，替代 ${snapshots.length} 条）`;
      const receipt = this.deps.storage.runMemoryMaintenanceTransaction(() => {
        if (!stillCurrent()) throw new StaleDream();
        const batch: MaintenanceReceipt = {
          id: runId, createdAt: this.deps.clock.nowIso(), undone: false,
          mergedIds: [], supersededIds: [], priorSnapshots: snapshots,
        };
        for (const draft of drafts) {
          const synthetic = this.deps.storage.saveMemoryEntryRecord(draft);
          for (const id of synthetic.mergedFromIds) {
            this.deps.storage.updateMemoryEntryFields(id, { status: 'superseded', supersededById: synthetic.id });
            batch.supersededIds.push(id);
          }
          batch.mergedIds.push(synthetic.id);
          this.deps.storage.appendMemoryJournal({
            action: 'dream_merge', actor: trigger === 'manual' ? 'user' : 'system',
            projectId: synthetic.projectId, targetIds: [synthetic.id], relatedIds: synthetic.mergedFromIds,
            summary: `梦境归并 1 组（${synthetic.mergedFromIds.length} 条合并为 1 条，保留原版本链）`,
          });
        }
        this.deps.storage.updateMemoryConfig({
          lastDreamAt: batch.createdAt, lastDreamStatus: 'succeeded', lastDreamSummary: message,
        });
        return batch;
      });
      const { mergedIds: createdIds, supersededIds } = receipt;
      const mergedGroups = createdIds.length;
      this.deps.onEvent?.({ type: 'entry.changed', entryIds: [...createdIds, ...supersededIds], action: 'save' });
      return recordDreamResult({
        runId, status: 'succeeded', mergedGroups, createdIds, supersededIds, tokensUsed,
        message,
      });
    } catch (err) {
      if (err instanceof StaleDream) return stale();
      return empty('failed', err instanceof Error ? err.message : String(err));
    } finally {
      input?.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeRun?.runId === runId) {
        this.activeRun = null;
      }
      this.armIdleTimerIfEnabled();
    }
  }
}
