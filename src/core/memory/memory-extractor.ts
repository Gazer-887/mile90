import crypto from 'node:crypto';

import {
  analyzeTurnCausalEvidence,
  formatToolEvidenceSummary,
  isCompactionOrSyntheticMessage,
  isCompactionSummaryText,
  REFLECT_TRANSCRIPT_WINDOW,
  sortMessagesChronologically,
} from './ace-causal.js';
import { unwrapAllComposerChips } from '../../shared/composer-chips.js';
import type {
  MemoryEntry,
  MemoryLayer,
  MemoryScope,
  Message,
  RawProviderUsageInput,
  ReflectRunStatus,
  Session,
  UserProfileCategory,
  UserProfileItem,
} from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import type { CompleteOnceRequest, CompleteOnceResult } from '../ports.js';
import type { SaveMemoryEntryStorageInput, SaveUserProfileStorageInput } from '../sqlite-storage.js';
import { sanitizeMemoryJournalText, tokenizeForRecall } from './memory-recall.js';

export const EXTRACTOR_VERSION = 'm5-v1';

export interface ExtractorStorageAdapter {
  getAppState?(key: string): unknown;
  getSession(sessionId: string): Session | null;
  listMessages(sessionId: string, turnId?: string): Message[];
  listAllActiveUserProfiles(): UserProfileItem[];
  listAllMemoryEntries(filter?: {
    status?: 'active' | 'superseded' | 'revoked' | 'all';
    scope?: MemoryScope | 'all';
    projectId?: string | null;
    layer?: MemoryLayer | 'all' | 'facts_and_experience';
  }): MemoryEntry[];
  saveUserProfileRecord(input: SaveUserProfileStorageInput): UserProfileItem;
  saveMemoryEntryRecord(input: SaveMemoryEntryStorageInput): MemoryEntry;
  appendMemoryJournal(input: {
    action: 'profile_save' | 'save' | 'reflect_run';
    actor: 'user' | 'agent' | 'system';
    projectId?: string | null;
    sessionId?: string | null;
    turnId?: string | null;
    targetIds?: readonly string[];
    relatedIds?: readonly string[];
    summary: string;
  }): unknown;
  updateMemoryConfig(patch: {
    lastReflectAt?: string | null;
    lastReflectStatus?: ReflectRunStatus | null;
    lastReflectReason?: string | null;
  }): unknown;
}

export interface MemoryExtractorDeps {
  storage: ExtractorStorageAdapter;
  clock: ClockPort;
  completeOnceDetailed?: (request: CompleteOnceRequest) => Promise<CompleteOnceResult>;
  isNetworkPreAuthorized?: (providerId: string) => boolean;
  resolveModel?: (session: Session) => { providerId: string; modelId: string } | null;
  recordAuxiliaryUsage?: (raw: RawProviderUsageInput) => void;
  getRevocationEpoch: () => number;
  isRevokedForWrite: (sessionId: string, turnId: string | null, startEpoch: number) => boolean;
  isDisposed?: () => boolean;
  onProfilesChanged?: (profileIds: string[]) => void;
  onEntriesChanged?: (entryIds: string[]) => void;
}

export interface Track1ExtractResult {
  createdProfileIds: string[];
  createdEpisodeIds: string[];
}

export interface ReflectCandidate {
  layer: 'fact' | 'playbook' | 'negative';
  scope: MemoryScope;
  title: string;
  summary: string;
  triggerCondition: string;
  tags: string[];
  touchedFiles?: string[];
}

export interface ReflectRunOutcome {
  status: ReflectRunStatus;
  createdIds: string[];
  reason: string;
}

const PURE_GREETING_RE =
  /^(?:你好|您好|在吗|早上好|早安|晚安|嗨|hi|hello|hey|ok|okay|好的|收到|谢谢|感谢|辛苦了|嗯|哦)[！!。.~～\s]*$/i;

const CORRECTION_SIGNAL_RE =
  /(?:以后别|不要再|千万别|记住以后|别用|不要用|应该用|改用|禁止|以后都|必须用|称呼我|叫我)/i;

const HERMES_PROHIBITION_PATTERNS: Array<{ reason: string; re: RegExp }> = [
  {
    reason: 'hermes_prohibition_temp_env_missing',
    re: /(?:command not found|not installed|ENOENT|EADDRINUSE|端口被占用|未安装|找不到命令|环境临时缺失)/i,
  },
  {
    reason: 'hermes_prohibition_tool_self_limitation',
    re: /(?:我无法访问|工具不支持|没有权限执行|cannot access|tool not available|i cannot|unable to access)/i,
  },
  {
    reason: 'hermes_prohibition_transient_self_healed',
    re: /(?:重试后通过|重试成功|retry succeeded|transient timeout|rate limit|429 too many requests|临时超时)/i,
  },
  {
    reason: 'hermes_prohibition_unresolved_blind_attempt',
    re: /(?:仍未解决|仍然失败|still failing|未能定位|盲试|无法确定原因)/i,
  },
];

export function matchesHermesProhibition(text: string): string | null {
  for (const rule of HERMES_PROHIBITION_PATTERNS) {
    if (rule.re.test(text)) {
      return rule.reason;
    }
  }
  return null;
}

export function normalizeDedupeText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s，。！？、；："'`.,!?;:()（）[\]【】]+/g, '');
}

function clampIntensity(val: number): number {
  if (!Number.isFinite(val)) return 3;
  return Math.min(5, Math.max(1, Math.round(val)));
}

function isSemanticOverlap(a: string, b: string): boolean {
  const normA = normalizeDedupeText(a);
  const normB = normalizeDedupeText(b);
  if (!normA || !normB) return false;
  if (normA === normB || normA.includes(normB) || normB.includes(normA)) {
    return true;
  }
  const tokensA = tokenizeForRecall(a);
  const tokensB = tokenizeForRecall(b);
  if (tokensA.size === 0 || tokensB.size === 0) return false;
  let shared = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) shared += 1;
  }
  const union = tokensA.size + tokensB.size - shared;
  return union > 0 && shared / union >= 0.5;
}

export function shouldAutoReflectTurn(params: {
  turnMessages: readonly Message[];
  userText: string;
}): boolean {
  const { turnMessages, userText } = params;
  return turnMessages.some((m) => m.role === 'tool' && !isCompactionOrSyntheticMessage(m)) ||
    (!isCompactionSummaryText(userText) && CORRECTION_SIGNAL_RE.test(userText) &&
      !turnMessages.some((m) => m.content === userText && isCompactionOrSyntheticMessage(m)));
}

function parseReflectJsonArray(rawText: string): ReflectCandidate[] | null {
  const trimmed = rawText.trim();
  if (!trimmed || /^NO_ENTRY$/i.test(trimmed)) {
    return [];
  }
  const match = trimmed.match(/\[[\s\S]*\]/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as unknown;
    if (!Array.isArray(parsed)) return null;
    const out: ReflectCandidate[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const obj = item as Record<string, unknown>;
      if (obj.evidenceStatus !== 'verified') continue;
      if (isCompactionSummaryText(JSON.stringify(obj))) continue;
      const layer =
        obj.layer === 'playbook' || obj.layer === 'negative' || obj.layer === 'fact'
          ? obj.layer
          : null;
      const title = typeof obj.title === 'string' ? obj.title.trim() : '';
      const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
      const triggerCondition =
        typeof obj.triggerCondition === 'string' ? obj.triggerCondition.trim() : '';
      if (!layer || !title || !summary || !triggerCondition) continue;
      // 自动提炼没有用户跨项目共享授权，模型不能自行扩大范围。
      const scope: MemoryScope = 'project';
      const tags = Array.isArray(obj.tags)
        ? obj.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        : [];
      out.push({ layer, scope, title, summary, triggerCondition, tags });
    }
    return out;
  } catch {
    return null;
  }
}

export class MemoryExtractor {
  private readonly deps: MemoryExtractorDeps;

  constructor(deps: MemoryExtractorDeps) {
    this.deps = deps;
  }

  extractTrack1FromUserInput(params: {
    session: Session;
    turnId: string;
    userText: string;
  }): Track1ExtractResult {
    const { session, turnId, userText } = params;
    const text = userText.trim();
    const createdProfileIds: string[] = [];
    const createdEpisodeIds: string[] = [];

    if (!text || PURE_GREETING_RE.test(text) || session.kind !== 'main') {
      return { createdProfileIds, createdEpisodeIds };
    }

    const existingProfiles = this.deps.storage.listAllActiveUserProfiles();
    const existingProfileVals = new Set(
      existingProfiles.map(p => JSON.stringify([p.scope, p.projectId, p.category, normalizeDedupeText(p.value)])),
    );

    const pushProfile = (input: {
      category: UserProfileCategory;
      key: string;
      label: string;
      value: string;
      scope?: 'global' | 'project';
    }): void => {
      const targetScope = input.scope ?? 'global';
      const targetProjectId = targetScope === 'project' ? session.projectId : null;
      // 同轮内若 Agent 已通过显式 memory 工具写入同类别画像，自动提取让步、不双写。
      const sameTurnSaved = existingProfiles.some(
        (p) =>
          p.sourceSessionId === session.id &&
          p.sourceTurnId === turnId &&
          p.category === input.category,
      );
      if (sameTurnSaved) return;

      const normNew = normalizeDedupeText(input.value);
      if (!normNew) return;
      const norm = JSON.stringify([targetScope, targetProjectId, input.category, normNew]);
      if (existingProfileVals.has(norm)) return;

      // 规范键 / 语义重叠防重（如手工 key='称呼'、value='直接称呼用户为小明' 与自动 preferred_address='小明'）
      const semanticDup = existingProfiles.some((p) => {
        if (p.category !== input.category || p.scope !== targetScope || p.projectId !== targetProjectId) return false;
        if (input.key === 'preferred_address' && p.key === 'preferred_address') {
          return true;
        }
        const normExisting = normalizeDedupeText(p.value);
        if (!normExisting) return false;
        return normExisting.includes(normNew) || normNew.includes(normExisting);
      });
      if (semanticDup) return;

      const saved = this.deps.storage.saveUserProfileRecord({
        category: input.category,
        scope: targetScope,
        projectId: targetProjectId,
        key: input.key,
        label: input.label,
        value: input.value,
        enabled: true,
        sourceSessionId: session.id,
        sourceTurnId: turnId,
        sourceSnippet: text.slice(0, 180),
        changedBy: 'agent',
        reason: 'track1_user_input',
      });
      existingProfiles.push(saved);
      existingProfileVals.add(norm);
      createdProfileIds.push(saved.id);
      this.deps.storage.appendMemoryJournal({
        action: 'profile_save',
        actor: 'agent',
        projectId: session.projectId,
        sessionId: session.id,
        turnId,
        targetIds: [saved.id],
        summary: `自动提取用户画像（${input.category}）`,
      });
    };

    // 称呼偏好
    const callMeMatch = /(?:以后)?(?:请)?(?:称呼我为?|叫我)\s*[「"']?([^\s，。！？"」']{1,24})[」"']?/i.exec(
      text,
    );
    if (callMeMatch?.[1]) {
      pushProfile({
        category: 'identity',
        key: 'preferred_address',
        label: '期望称呼',
        value: callMeMatch[1].trim(),
        scope: 'global',
      });
    }

    // 明确禁忌（禁止/千万别/不要用...）
    const tabooMatch = /(?:以后)?(?:千万别|绝对不要|禁止|不要用|别用)\s*([^，。！？\n]{2,80})/i.exec(
      text,
    );
    if (tabooMatch?.[1]) {
      pushProfile({
        category: 'taboo',
        key: `taboo_${normalizeDedupeText(tabooMatch[1]).slice(0, 24)}`,
        label: '操作禁忌',
        value: tabooMatch[0].trim(),
        scope: session.projectId ? 'project' : 'global',
      });
    }

    // 沟通语气/偏好（记住以后用...风格/简洁/中文）
    const toneMatch = /(?:沟通|回答|回复|说话)(?:请|尽量|都)?(?:用|保持)\s*([^，。！？\n]{2,60})/i.exec(
      text,
    );
    if (toneMatch?.[1]) {
      pushProfile({
        category: 'tone',
        key: 'response_tone',
        label: '沟通语气偏好',
        value: toneMatch[0].trim(),
        scope: 'global',
      });
    }

    // 工作流习惯（每次提交前/先跑测试/必须）
    const workflowMatch = /(?:以后每次|每次改完|工作习惯是)\s*([^，。！？\n]{3,80})/i.exec(text);
    if (workflowMatch?.[1]) {
      pushProfile({
        category: 'workflow',
        key: `wf_${normalizeDedupeText(workflowMatch[1]).slice(0, 24)}`,
        label: '工作流规矩',
        value: workflowMatch[0].trim(),
        scope: session.projectId ? 'project' : 'global',
      });
    }

    // 共同经历提取（带明显情感与真实事件锚点，不提纯技术请求）
    const episodeSignal =
      /(?:今天|昨天|刚才|今晚|凌晨|生日|纪念日|跨年|一起|终于搞定|通宵|好感动|太开心|很感谢|陪我一起)/.test(
        text,
      ) && text.length >= 12;
    if (episodeSignal) {
      const existingEpisodes = this.deps.storage.listAllMemoryEntries({
        status: 'active',
        layer: 'episode',
      }).filter(e => e.projectId === session.projectId);
      const sameTurnEpisodeSaved = existingEpisodes.some(
        (e) => e.sourceSessionId === session.id && e.sourceTurnId === turnId,
      );
      const dup =
        sameTurnEpisodeSaved ||
        existingEpisodes.some(
          (e) =>
            isSemanticOverlap(text, e.summary) ||
            (e.body ? isSemanticOverlap(text, e.body) : false) ||
            (e.quoteAnchor ? isSemanticOverlap(text, e.quoteAnchor) : false),
        );
      if (!dup) {
        let emotion = 'warm';
        let intensity = 3;
        if (/(太开心|终于搞定|太棒了|好耶)/.test(text)) {
          emotion = 'joy';
          intensity = 4;
        } else if (/(难过|崩溃|好累|疲惫|委屈)/.test(text)) {
          emotion = 'tired';
          intensity = 4;
        } else if (/(感动|感谢|谢谢|陪我)/.test(text)) {
          emotion = 'grateful';
          intensity = 4;
        }
        const occurredOn = this.deps.clock.nowIso().slice(0, 10);
        const savedEp = this.deps.storage.saveMemoryEntryRecord({
          projectId: session.projectId,
          scope: session.projectId ? 'project' : 'global',
          layer: 'episode',
          title: `共同经历 · ${occurredOn}`,
          summary: text.slice(0, 160),
          body: text,
          tags: [emotion, 'episode'],
          emotion,
          intensity: clampIntensity(intensity),
          quoteAnchor: text.slice(0, 120),
          occurredOn,
          sourceSessionId: session.id,
          sourceTurnId: turnId,
          sourceSnippet: text.slice(0, 160),
          extractorVersion: EXTRACTOR_VERSION,
        });
        createdEpisodeIds.push(savedEp.id);
        this.deps.storage.appendMemoryJournal({
          action: 'save',
          actor: 'agent',
          projectId: session.projectId,
          sessionId: session.id,
          turnId,
          targetIds: [savedEp.id],
          summary: '提取共同经历记忆条目',
        });
      }
    }

    if (createdProfileIds.length > 0) {
      this.deps.onProfilesChanged?.(createdProfileIds);
    }
    if (createdEpisodeIds.length > 0) {
      this.deps.onEntriesChanged?.(createdEpisodeIds);
    }
    return { createdProfileIds, createdEpisodeIds };
  }

  async reflectOnTurn(params: {
    session: Session;
    turnId: string | null;
    userText?: string;
    manual?: boolean;
    forceTrigger?: boolean;
    signal?: AbortSignal;
  }): Promise<ReflectRunOutcome> {
    const { session, turnId, manual = false, forceTrigger = false } = params;
    const startEpoch = this.deps.getRevocationEpoch();
    const nowIso = this.deps.clock.nowIso();

    const finishState = (
      status: ReflectRunStatus,
      createdIds: string[],
      reason: string,
    ): ReflectRunOutcome => {
      if (this.deps.isDisposed?.()) {
        return { status, createdIds, reason };
      }
      this.deps.storage.updateMemoryConfig({
        lastReflectAt: this.deps.clock.nowIso(),
        lastReflectStatus: status,
        lastReflectReason: sanitizeMemoryJournalText(reason),
      });
      this.deps.storage.appendMemoryJournal({
        action: 'reflect_run',
        actor: manual ? 'user' : 'system',
        projectId: session.projectId,
        sessionId: session.id,
        turnId,
        targetIds: createdIds,
        summary: `复盘运行（${status}）：${sanitizeMemoryJournalText(reason)}`,
      });
      return { status, createdIds, reason };
    };

    if (this.deps.isDisposed?.() || params.signal?.aborted) {
      return { status: 'skipped', createdIds: [], reason: 'service_disposed' };
    }

    if (session.kind !== 'main') {
      return finishState('skipped', [], 'non_main_session');
    }

    if (this.deps.isRevokedForWrite(session.id, turnId, startEpoch)) {
      return finishState('skipped', [], 'revoked_during_flight');
    }

    const raw = this.deps.storage.listMessages(session.id, turnId ?? undefined);
    if (!session.projectId) return finishState('skipped', [], 'NO_ENTRY');
    const visible = sortMessagesChronologically(raw.filter((m) => !isCompactionOrSyntheticMessage(m)));
    // 两种召回模式都只允许同一轮内可验证的修复经验。
    const turnMessages = turnId ? visible : visible.filter(m => m.turnId === visible.at(-1)?.turnId);
    // 落库消息全是合成/压缩内容时不复盘；未落库消息但显式传入非合成 userText 的调用保持原有模型复盘入口。
    if (raw.length > 0 && !turnMessages.length) return finishState('skipped', [], 'NO_ENTRY');
    const fallback = raw.some((m) => m.role === 'user' && isCompactionOrSyntheticMessage(m))
      ? undefined : params.userText;
    const resolvedUserText = unwrapAllComposerChips(
      fallback ?? turnMessages.findLast((m) => m.role === 'user')?.content ?? '',
    );
    if (isCompactionSummaryText(resolvedUserText)) return finishState('skipped', [], 'NO_ENTRY');
    if (!turnMessages.length && !resolvedUserText.trim()) return finishState('skipped', [], 'NO_ENTRY');

    if (
      !manual &&
      !forceTrigger &&
      !shouldAutoReflectTurn({ turnMessages, userText: resolvedUserText })
    ) {
      return finishState('skipped', [], 'NO_ENTRY');
    }

    let candidates: ReflectCandidate[] = [];
    const modelRef = this.deps.resolveModel?.(session) ?? null;
    const canCallModel =
      Boolean(this.deps.completeOnceDetailed) &&
      Boolean(modelRef) &&
      (this.deps.isNetworkPreAuthorized?.(modelRef!.providerId) ?? false);

    try {
      if (canCallModel && this.deps.completeOnceDetailed && modelRef) {
        const hasWindowTruncatedFailure = turnMessages.slice(0, -REFLECT_TRANSCRIPT_WINDOW)
          .some((m) => m.role === 'tool' && m.status === 'failed');
        if (hasWindowTruncatedFailure) {
          return finishState('skipped', [], 'unattributable_truncated_window');
        }
        const verified = analyzeTurnCausalEvidence(turnMessages).status === 'verified';
        if (!verified && turnMessages.some((m) => m.role === 'tool' && m.status === 'failed')) {
          return finishState('skipped', [], 'NO_ENTRY');
        }
        const transcript = turnMessages
          .slice(-REFLECT_TRANSCRIPT_WINDOW)
          .map((m) => {
            const tool = m.role === 'tool' ? `:${m.toolName ?? 'tool'}:${m.status}` : '';
            const body = m.role === 'tool'
              ? formatToolEvidenceSummary(m)
              : unwrapAllComposerChips(m.content);
            return `[${m.role}${tool}] ${body.slice(0, 500)}`;
          })
          .join('\n');
        const systemPrompt = '你是经验复盘器（Harness2 因果归因 + NO_ENTRY 门禁）。只提炼真正可复用的工程经验，严禁记录环境临时缺失、工具自我设限断言、会话内已自愈瞬态报错、未解决盲试。故障经验必须失败在先、目标相关、修复可追踪且复验成功。遇到无关成功、仅改未复验、并发难归因、步骤被截断或压缩摘要，必须输出 NO_ENTRY 或标注 "evidenceStatus":"unattributable"。如果没有高价值因果结论，严格输出 NO_ENTRY。否则输出 JSON 数组，每项含 {"evidenceStatus":"verified","layer":"playbook"|"negative"|"fact","scope":"project","title":"...","summary":"因果结论","triggerCondition":"触发条件","tags":["..."]}。';

        const controller = new AbortController();
        const onAbort = () => controller.abort();
        params.signal?.addEventListener('abort', onAbort, { once: true });
        let result: CompleteOnceResult;
        try {
          result = await this.deps.completeOnceDetailed({
            providerId: modelRef.providerId,
            modelId: modelRef.modelId,
            system: systemPrompt,
            prompt: `用户诉求：${resolvedUserText.slice(0, 600)}\n\n轮次记录：\n${transcript}`,
            maxOutputTokens: 800,
            timeoutMs: 25_000,
            signal: controller.signal,
            operation: 'memory_reflect',
            sessionId: session.id,
          });
        } finally {
          params.signal?.removeEventListener('abort', onAbort);
        }

        if (
          result.usage &&
          this.deps.recordAuxiliaryUsage &&
          !this.deps.isDisposed?.() &&
          !params.signal?.aborted &&
          !controller.signal.aborted
        ) {
          this.deps.recordAuxiliaryUsage({
            callId: `call_reflect_${turnId ?? session.id}_${crypto.randomUUID().slice(0, 8)}`,
            sessionId: session.id,
            turnId: null,
            role: 'auxiliary',
            providerId: modelRef.providerId,
            modelId: modelRef.modelId,
            status: 'completed',
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
            cacheReadTokens: result.usage.cacheReadTokens,
            cacheWriteTokens: result.usage.cacheWriteTokens,
            reasoningTokens: result.usage.reasoningTokens,
            totalTokens: result.usage.totalTokens,
            cacheInclusion: result.usage.cacheInclusion,
            outputDurationMs: null,
            totalDurationMs: result.usage.totalDurationMs,
            contextInputTokens: null,
            contextWindowTokens: null,
            createdAt: nowIso,
          });
        }

        const parsed = parseReflectJsonArray(result.text);
        if (parsed !== null) {
          candidates = parsed.filter(item => item.layer !== 'playbook' || verified);
        }
      } else {
        // 无模型或未预授权联网时：走严格确定性因果规则提炼（绝不弹阻塞审批弹窗）
        candidates = this.deterministicCausalExtract(turnMessages, resolvedUserText);
      }
    } catch (err) {
      if (this.deps.isDisposed?.() || params.signal?.aborted) {
        return { status: 'skipped', createdIds: [], reason: 'service_disposed' };
      }
      if (this.deps.isRevokedForWrite(session.id, turnId, startEpoch)) {
        return finishState('skipped', [], 'revoked_during_flight');
      }
      return finishState(
        'failed',
        [],
        err instanceof Error ? err.message : String(err),
      );
    }

    if (this.deps.isDisposed?.() || params.signal?.aborted) {
      return { status: 'skipped', createdIds: [], reason: 'service_disposed' };
    }

    // 迟到写回拦截：异步模型/提炼结束后，再次校验轮次/会话是否已在飞行途中被撤回
    if (this.deps.isRevokedForWrite(session.id, turnId, startEpoch)) {
      return finishState('skipped', [], 'revoked_during_flight');
    }

    // Hermes 4 类负面禁写门禁 + Harness2 因果归因校验 + 去重（含同轮显式保存让步）
    const existingActive = this.deps.storage.listAllMemoryEntries({ status: 'active' });
    const existingSet = new Set(existingActive
      .filter(e => e.scope === 'project' && e.projectId === session.projectId)
      .map(e => normalizeDedupeText(e.summary)));
    const sameTurnEntries = turnId
      ? existingActive.filter((e) => e.sourceSessionId === session.id && e.sourceTurnId === turnId)
      : [];

    const accepted: ReflectCandidate[] = [];
    for (const c of candidates) {
      const combined = `${c.title} ${c.summary} ${c.triggerCondition}`;
      if (matchesHermesProhibition(combined) !== null) {
        continue;
      }
      const norm = normalizeDedupeText(c.summary);
      if (!norm || existingSet.has(norm)) {
        continue;
      }
      const overlapsSameTurn = sameTurnEntries.some(
        (e) =>
          isSemanticOverlap(c.summary, e.summary) ||
          isSemanticOverlap(c.title, e.title),
      );
      if (overlapsSameTurn) {
        continue;
      }
      existingSet.add(norm);
      accepted.push(c);
    }

    if (accepted.length === 0) {
      return finishState('skipped', [], 'NO_ENTRY');
    }

    const createdIds: string[] = [];
    for (const item of accepted.slice(0, 3)) {
      const saved = this.deps.storage.saveMemoryEntryRecord({
        projectId: item.scope === 'project' ? session.projectId : null,
        scope: item.scope,
        layer: item.layer,
        title: item.title,
        summary: item.summary,
        body: item.summary,
        triggerCondition: item.triggerCondition,
        tags: item.tags,
        touchedFiles: item.touchedFiles,
        sourceSessionId: session.id,
        sourceTurnId: turnId,
        sourceSnippet: resolvedUserText.slice(0, 180) || null,
        extractorVersion: EXTRACTOR_VERSION,
      });
      createdIds.push(saved.id);
      this.deps.storage.appendMemoryJournal({
        action: 'save',
        actor: 'system',
        projectId: session.projectId,
        sessionId: session.id,
        turnId,
        targetIds: [saved.id],
        summary: `复盘沉淀记忆条目（${item.layer}）`,
      });
    }

    this.deps.onEntriesChanged?.(createdIds);
    return finishState('succeeded', createdIds, `distilled_${createdIds.length}`);
  }

  private deterministicCausalExtract(
    turnMessages: readonly Message[],
    userText: string,
  ): ReflectCandidate[] {
    const out: ReflectCandidate[] = [];
    if (turnMessages.some((m) => m.role === 'tool' && !isCompactionOrSyntheticMessage(m))) {
      const evidence = analyzeTurnCausalEvidence(turnMessages);
      const { failedTool, repairTools = [], verifyTool, sharedTargets = [] } = evidence;
      // 故障证据不足只拒写故障配方，不影响同轮真实用户纠正（negative）的独立提取。
      if (evidence.status === 'verified' && failedTool && verifyTool &&
          ![failedTool, ...repairTools, verifyTool].some((m) => matchesHermesProhibition(m.content))) {
        const action = repairTools.map((m) => m.toolName).join(' → ');
        const target = sharedTargets.join('、');
        out.push({
          layer: 'playbook',
          scope: 'project',
          title: `${target} 故障修复经验`,
          summary: `${failedTool.toolName} 在 ${target} 失败，${action} 后由 ${verifyTool.toolName} 复验通过：${formatToolEvidenceSummary(verifyTool).slice(0, 120)}`,
          triggerCondition: `当 ${failedTool.toolName} 在 ${target} 出现类似异常时`,
          tags: [...new Set([failedTool.toolName ?? 'tool', verifyTool.toolName ?? 'check', ...sharedTargets])],
          touchedFiles: sharedTargets.filter((t) =>
            /\.\w+$/.test(t) && !/^(?:\/|[a-z]:)|(?:^|\/)\.\.(?:\/|$)/i.test(t)),
        });
      }
    }

    if (CORRECTION_SIGNAL_RE.test(userText) && matchesHermesProhibition(userText) === null) {
      out.push({
        layer: 'negative',
        scope: 'project',
        title: '用户纠正与避坑约定',
        summary: userText.slice(0, 180),
        triggerCondition: '执行同类修改或命令前核对约束',
        tags: ['correction', 'rule'],
      });
    }

    return out;
  }
}
