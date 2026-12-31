import type { Message, Session } from '../../shared/contracts.js';
import { networkGrantKey } from '../../shared/desktop.js';
import {
  buildAutoCompactSummary, contentToPlainText, estimateHistoryTokens, estimateTextTokens,
  pruneToolOutputs, readMeasuredContextTokens, resolveSessionContextWindowTokens, resolveShadowTarget,
} from './context-and-compact.js';
import { validateGenericProviderConfig } from '../provider/config.js';
import { readRawCompactState } from './compaction-state.js';
import { notifyCompactionChanged } from './compaction-status.js';
import {
  invalidateShadow, newId, preserveCompactSummary,
  type BackgroundCompactPreflight, type BackgroundCompactTask, type CompactShadow, type SessionRuntimeState,
} from './session-state.js';

const BACKGROUND_START_RATIO = 0.65;
const BACKGROUND_STOP_RATIO = 0.8;
const SHADOW_MIN_ADDED_TOKENS = 8_000;
const SHADOW_MIN_ADDED_TURNS = 2;
const SHADOW_MAX_OUTPUT_TOKENS = 1_536;
const SHADOW_TIMEOUT_MS = 20_000;

export function isShadowTargetCurrent(
  state: SessionRuntimeState,
  sessionId: string,
  target: { providerId: string; modelId: string },
  windowTokens: number,
): boolean {
  const session = state.storage.getSession(sessionId);
  if (!session || session.deletedAt) return false;
  const current = resolveShadowTarget(state, session);
  return current.providerId === target.providerId && current.modelId === target.modelId &&
    Number.isFinite(windowTokens) && windowTokens > 0;
}

function backgroundSessionWillContinue(state: SessionRuntimeState, session: Session): boolean {
  return state.pendingWakeups.has(session.id) || state.storage.listQueuedMessages(session.id).length > 0 ||
    state.startingQueuedMessages.has(session.id) || state.activeRuns.has(session.id) || Boolean(state.storage.getSession(session.id)?.activeTurnId);
}

function canUseBackgroundNetwork(state: SessionRuntimeState, grantKey: string): boolean {
  const settings = state.readSettings();
  if (settings.networkAutoApprove !== false) return true;
  return settings.networkAllowedProviders.includes(grantKey);
}

function resolveBackgroundGrantKey(state: SessionRuntimeState, target: { providerId: string; modelId: string }): string | null {
  try {
    const face = validateGenericProviderConfig(state.storage.getProviderConfig(target.providerId), target.providerId, { modelId: target.modelId });
    return networkGrantKey(target.providerId, face.baseUrl);
  } catch {
    return null;
  }
}

function shadowAlreadyCovers(
  state: SessionRuntimeState,
  sessionId: string,
  base: number,
  utilization: number,
  turns: number,
  target: { providerId: string; modelId: string },
  window: number,
): boolean {
  const shadow = state.compactShadows.get(sessionId);
  if (!shadow || shadow.baseCompactedBeforeSeq !== base || shadow.target.providerId !== target.providerId ||
      shadow.target.modelId !== target.modelId || shadow.windowTokens !== window) return false;
  return utilization - shadow.baselineTokens < SHADOW_MIN_ADDED_TOKENS || turns - shadow.baselineTurns < SHADOW_MIN_ADDED_TURNS;
}

function planShadowCut(messages: readonly Message[], base: number): { older: Message[]; throughSeq: number } | null {
  const remaining = messages.filter(message => message.seq > base);
  if (remaining.length < 2) return null;
  let cut = remaining.length - Math.min(4, Math.max(1, Math.floor(remaining.length / 2)));
  while (cut > 0 && remaining[cut - 1]?.turnId === remaining[cut]?.turnId) cut -= 1;
  if (cut <= 0) return null;
  return { older: remaining.slice(0, cut), throughSeq: remaining[cut - 1]!.seq };
}

function hasActiveGoal(state: SessionRuntimeState, session: Session): boolean {
  const goal = state.storage.getSessionGoal(session.id);
  return goal?.status === 'active';
}

function shouldSkipNow(state: SessionRuntimeState, session: Session): boolean {
  const latest = state.storage.getSession(session.id);
  if (!latest) return true;
  return latest.deletedAt !== null || latest.activeTurnId !== null ||
    latest.status === 'running' || latest.status === 'waitingApproval' || state.activeRuns.has(session.id) ||
    state.startingQueuedMessages.has(session.id) || state.backgroundCompactionsDisposed ||
    state.manualCompactControllers.has(session.id) ||
    state.pendingWakeups.has(session.id) || state.storage.listQueuedMessages(session.id).length > 0 ||
    hasActiveGoal(state, latest);
}

function notifyBackgroundStatus(state: SessionRuntimeState, sessionId: string): void {
  try { notifyCompactionChanged(state, sessionId); } catch { /* 界面订阅失败不得改变已完成轮次的结局。 */ }
}

function canPublishShadow(state: SessionRuntimeState, session: Session): boolean {
  const latest = state.storage.getSession(session.id);
  const { autoCompact } = state.readSettings();
  return Boolean(autoCompact.enabled && autoCompact.background && latest && latest.deletedAt === null && !state.backgroundCompactionsDisposed &&
    !state.pendingWakeups.has(session.id) && state.storage.listQueuedMessages(session.id).length === 0 &&
    !hasActiveGoal(state, latest));
}

/**
 * Tier 3 只在轮次结束后启动：草拟期间不取租约、不改持久 compact 状态。
 * 真正的 80% 提交仍在下一轮 prepareAutomaticCompact 的租约事务内完成。
 */
export function startBackgroundCompaction(
  state: SessionRuntimeState,
  session: Session,
  target: { providerId: string; modelId: string },
  baseline: { estimatedTokens: number; prefixTokens?: number; window: number },
): void {
  if (session.kind !== 'main' || state.backgroundCompactTasks.has(session.id) ||
      state.backgroundCompactPreflights.has(session.id) || shouldSkipNow(state, session)) return;
  const { autoCompact, compressionModelOverride } = state.readSettings();
  if (!autoCompact.enabled || !autoCompact.background) return;
  const shadowTarget = compressionModelOverride ?? target;
  const grantKey = resolveBackgroundGrantKey(state, shadowTarget);
  if (!shadowTarget.providerId || !shadowTarget.modelId || shadowTarget.providerId === 'default' ||
      shadowTarget.modelId === 'default' || grantKey === null || !canUseBackgroundNetwork(state, grantKey)) return;
  const complete = state.providerPort.completeOnceDetailed;
  if (!complete) return;
  const persisted = readRawCompactState(state.storage, session.id);
  const base = persisted?.compactedBeforeSeq ?? -1;
  const preflight: BackgroundCompactPreflight = {
    controller: new AbortController(),
    target: { providerId: shadowTarget.providerId, modelId: shadowTarget.modelId },
    grantKey,
    mainTarget: { providerId: target.providerId, modelId: target.modelId },
  };
  const controller = preflight.controller;
  state.backgroundCompactPreflights.set(session.id, preflight);
  const task: BackgroundCompactTask = {
    controller,
    promise: Promise.resolve(),
    baseCompactedBeforeSeq: base,
    throughSeq: -1,
    baselineTokens: 0,
    baselineTurns: 0,
    target: shadowTarget,
    mainTarget: { providerId: target.providerId, modelId: target.modelId },
    windowTokens: 0,
  };
  task.promise = (async () => {
    try {
      const history = state.storage.listMessages(session.id);
      const usage = state.storage.listUsageRecords(session.id);
      const active = history.filter(message => message.seq > base);
      const effectiveActive = state.readSettings().autoCompact.prune
        ? pruneToolOutputs(active, '', persisted?.prunedBeforeSeq ?? -1, 0).history
        : active;
      const estimated = (baseline.prefixTokens ?? 0) + estimateHistoryTokens(effectiveActive) + estimateTextTokens(persisted?.summary ?? '');
      const measured = readMeasuredContextTokens(state, session.id, target, persisted);
      const utilization = Math.max(baseline.estimatedTokens, estimated, measured);
      const usageWindow = usage.slice().reverse().find(record => record.role === 'main' && record.status === 'completed' &&
        record.providerId === target.providerId && record.modelId === target.modelId)?.contextWindowTokens;
      const window = (await resolveSessionContextWindowTokens(state.storage, target.providerId, target.modelId, usage)) ??
        (typeof usageWindow === 'number' && usageWindow > 0 ? usageWindow : null);
      if (window === null || !Number.isFinite(window) || window <= 0 || controller.signal.aborted || shouldSkipNow(state, session)) return;
      const currentMain = resolveShadowTarget(state, state.storage.getSession(session.id)!);
      const currentShadowTarget = state.readSettings().compressionModelOverride ?? currentMain;
      if (currentMain.providerId !== preflight.mainTarget.providerId || currentMain.modelId !== preflight.mainTarget.modelId ||
          currentShadowTarget.providerId !== preflight.target.providerId || currentShadowTarget.modelId !== preflight.target.modelId ||
          !canUseBackgroundNetwork(state, grantKey)) return;
      if (utilization < Math.floor(window * BACKGROUND_START_RATIO) ||
        utilization >= Math.floor(window * BACKGROUND_STOP_RATIO) || controller.signal.aborted ||
        shouldSkipNow(state, session) || backgroundSessionWillContinue(state, session)) return;
      const addedTurns = new Set(active.map(message => message.turnId)).size;
      const plan = planShadowCut(history, base);
      if (!plan || controller.signal.aborted || shouldSkipNow(state, session) ||
          backgroundSessionWillContinue(state, session) || !isShadowTargetCurrent(state, session.id, target, window)) return;
      if (shadowAlreadyCovers(state, session.id, base, utilization, addedTurns, target, window)) {
        const existing = state.compactShadows.get(session.id);
        if (!existing || existing.target.providerId !== target.providerId || existing.target.modelId !== target.modelId ||
            existing.windowTokens !== window) {
          invalidateShadow(state, session.id);
          notifyBackgroundStatus(state, session.id);
        }
        return;
      }
      task.baselineTokens = utilization;
      task.baselineTurns = addedTurns;
      task.throughSeq = plan.throughSeq;
      task.mainTarget = { providerId: target.providerId, modelId: target.modelId };
      task.windowTokens = window;
      state.backgroundCompactPreflights.delete(session.id);
      state.backgroundCompactTasks.set(session.id, task);
      notifyBackgroundStatus(state, session.id);
      const timeout = AbortSignal.timeout(SHADOW_TIMEOUT_MS);
      const signal = AbortSignal.any([controller.signal, timeout]);
      const previous = persisted?.summary ?? '';
      const ruleSummary = buildAutoCompactSummary(plan.older, 4_000);
      let summary = preserveCompactSummary(ruleSummary, previous);
      const authorizationPoll = setInterval(() => {
        if (!canUseBackgroundNetwork(state, grantKey)) controller.abort();
      }, 100);
      try {
        const result = await complete.call(state.providerPort, {
          ...shadowTarget,
          operation: 'compact_summary',
          networkPreauthorized: true,
          sessionId: session.id,
          timeoutMs: SHADOW_TIMEOUT_MS,
          signal,
          maxOutputTokens: SHADOW_MAX_OUTPUT_TOKENS,
          system: '归纳给下一轮工作的接力摘要，保留用户要求、已执行动作、关键证据与未完成项。只返回摘要，不超过 4000 字。',
          prompt: `${persisted?.summary ?? ''}\n${plan.older.map(message =>
            `[${message.role}] ${contentToPlainText(message.content).slice(0, 1_000)}`,
          ).join('\n').slice(0, 16_000)}`,
        });
        if (result.usage) {
          state.service.recordAuxiliaryUsage({
            ...result.usage, ...shadowTarget, sessionId: session.id, turnId: null,
            callId: newId('compact-shadow'), role: 'auxiliary',
            status: signal.aborted ? 'stopped' : 'completed', createdAt: state.clock.nowIso(),
          });
        }
        if (result.text.trim() && !signal.aborted) {
          summary = preserveCompactSummary(`[auto-compact] 早期对话接力摘要\n${result.text.trim()}`, previous);
        }
      } catch {
        // 单次模型失败仍保留规则 Shadow；用户下一轮可直接使用，避免再次等待。
      } finally {
        clearInterval(authorizationPoll);
      }
      if (signal.aborted || !canUseBackgroundNetwork(state, grantKey) || !canPublishShadow(state, session)) return;
      const latest = readRawCompactState(state.storage, session.id);
      if ((latest?.compactedBeforeSeq ?? -1) !== base) return;
      const latestMessages = state.storage.listMessages(session.id);
      if (!latestMessages.some(message => message.seq === plan.throughSeq)) return;
      if (!isShadowTargetCurrent(state, session.id, target, window)) return;
      const shadow: CompactShadow = {
        baseCompactedBeforeSeq: base,
        throughSeq: plan.throughSeq,
        summary,
        baselineTokens: utilization,
        baselineTurns: addedTurns,
        addedTokens: 0,
        addedTurns: 0,
        target: { providerId: target.providerId, modelId: target.modelId },
        windowTokens: window,
      };
      state.compactShadows.set(session.id, shadow);
      notifyBackgroundStatus(state, session.id);
    } catch {
      // 429、断网、超时和空输出都不打扰用户；下一轮按原路径处理。
    } finally {
      if (state.backgroundCompactPreflights.get(session.id) === preflight) {
        state.backgroundCompactPreflights.delete(session.id);
      }
      if (state.backgroundCompactTasks.get(session.id) === task) {
        state.backgroundCompactTasks.delete(session.id);
        notifyBackgroundStatus(state, session.id);
      }
    }
  })().catch(() => undefined);
}

export function syncBackgroundCompactionSettings(state: SessionRuntimeState): void {
  const { autoCompact } = state.readSettings();
  const sessionIds = new Set([
    ...state.backgroundCompactPreflights.keys(),
    ...state.backgroundCompactTasks.keys(),
    ...state.compactShadows.keys(),
  ]);
  if (autoCompact.enabled && autoCompact.background) {
    for (const sessionId of sessionIds) invalidateUnavailableShadows(state, sessionId);
    return;
  }
  for (const sessionId of sessionIds) stopBackgroundCompaction(state, sessionId);
}

/** 设置更新后按最新模型窗口重验；失效摘要立即清除，不能留到下一次请求才失效。 */
export function invalidateUnavailableShadows(state: SessionRuntimeState, sessionId: string): void {
  const shadow = state.compactShadows.get(sessionId);
  const task = state.backgroundCompactTasks.get(sessionId);
  const preflight = state.backgroundCompactPreflights.get(sessionId);
  if (!shadow && !task && !preflight) return;
  const session = state.storage.getSession(sessionId);
  if (!session || session.deletedAt) {
    invalidateShadow(state, sessionId);
    notifyBackgroundStatus(state, sessionId);
    return;
  }
  const target = resolveShadowTarget(state, session);
  const shadowTargetMismatch = shadow !== undefined &&
    (shadow.target.providerId !== target.providerId || shadow.target.modelId !== target.modelId);
  const expectedCompressionTarget = state.readSettings().compressionModelOverride ?? target;
  const taskMainMismatch = task !== undefined &&
    (task.mainTarget.providerId !== target.providerId || task.mainTarget.modelId !== target.modelId);
  const taskTargetMismatch = task !== undefined &&
    (task.target.providerId !== expectedCompressionTarget.providerId || task.target.modelId !== expectedCompressionTarget.modelId);
  const preflightMainMismatch = preflight !== undefined &&
    (preflight.mainTarget.providerId !== target.providerId || preflight.mainTarget.modelId !== target.modelId);
  const preflightTargetMismatch = preflight !== undefined &&
    (preflight.target.providerId !== expectedCompressionTarget.providerId || preflight.target.modelId !== expectedCompressionTarget.modelId);
  const authorizationChanged = preflight !== undefined && !canUseBackgroundNetwork(state, preflight.grantKey);
  if (shadowTargetMismatch || taskMainMismatch || taskTargetMismatch || preflightMainMismatch ||
      preflightTargetMismatch || authorizationChanged) {
    invalidateShadow(state, sessionId);
    notifyBackgroundStatus(state, sessionId);
    return;
  }
  if (!shadow && !task) return;
  const usage = state.storage.listUsageRecords(sessionId);
  void resolveSessionContextWindowTokens(state.storage, target.providerId, target.modelId, usage).then(window => {
    const staleShadow = shadow !== undefined && state.compactShadows.get(sessionId) === shadow && window !== shadow.windowTokens;
    const staleTask = task !== undefined && state.backgroundCompactTasks.get(sessionId) === task && window !== task.windowTokens;
    if (staleShadow) state.compactShadows.delete(sessionId);
    if (staleTask) {
      state.backgroundCompactTasks.delete(sessionId);
      task.controller.abort();
    }
    if (staleShadow || staleTask) {
      notifyBackgroundStatus(state, sessionId);
    }
  }).catch(() => undefined);
}

export function stopBackgroundCompaction(state: SessionRuntimeState, sessionId: string): void {
  invalidateShadow(state, sessionId);
  try { notifyCompactionChanged(state, sessionId); } catch { /* 关库期间无需广播。 */ }
}

/** 撞线时最多等 20 秒让在途草拟合流；超时仍走原同步压缩路径。 */
export async function awaitCompactionShadow(state: SessionRuntimeState, sessionId: string, signal: AbortSignal): Promise<void> {
  const task = state.backgroundCompactTasks.get(sessionId);
  if (!task || signal.aborted) return;
  let onAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      task.promise,
      new Promise<void>(resolve => {
        onAbort = resolve;
        signal.addEventListener('abort', onAbort, { once: true });
      }),
      new Promise<void>(resolve => { timer = setTimeout(resolve, SHADOW_TIMEOUT_MS); }),
    ]);
  } catch {
    // 后台失败不阻断主轮次。
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
