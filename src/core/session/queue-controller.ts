import { t } from '../../shared/i18n/index.js';
import type {
  AttachmentInput, QueuedMessageRecord, SendMessageInput, SessionQueueSnapshot,
} from '../../shared/contracts.js';
import { notFound, validationError } from '../errors.js';
import { readRouteGroupId } from '../provider/model-router.js';
import { scheduleGoalContinuation } from './goal-controller.js';
import type { SessionRuntimeState } from './session-state.js';
import type { QueuedStart, ReclaimOwner } from './session-state.js';
import { runFencedTurnWrite } from './session-events.js';
import { getDraftAttachments, setDraftAttachments } from './session-drafts.js';

export function getQueueSnapshot(state: SessionRuntimeState, sessionId: string): SessionQueueSnapshot {
  const queuedMessages = state.storage.listQueuedMessages(sessionId);
  return {
    queuedMessages,
    draftAttachments: getDraftAttachments(state, sessionId),
    queuePaused: state.pausedQueues.has(sessionId)
      ? { reason: state.pausedQueueReasons.get(sessionId) ?? 'error', pendingCount: queuedMessages.length }
      : null,
  };
}

/**
 * 入队一条待发消息（会话运行中发送时用）。
 * `mode` 决定它在本轮结束后发出（queue）还是插进当前轮的工具步之间（inject）。
 *
 * 带附件或指定技能的消息需要独立轮次。插话钩子只接收纯文本 `{role,content}`，
 * 无法传附件原件或为当前轮次激活技能。
 * 这里是所有入队路径的唯一汇合点（主输入台、侧边会话、团队 `inject` 工具都经此），
 * 兜底放在这里，避免任一调用方硬传 `'inject'` 就绕过守卫。
 */
export function enqueueMessage(
  state: SessionRuntimeState,
  input: SendMessageInput,
  mode: 'queue' | 'inject' = 'queue',
): QueuedMessageRecord {
  const text = input.text.trim();
  const attachments = input.attachments ?? [];
  if (!text && attachments.length === 0) {
    throw validationError(t('errors.session.emptyQueuedMessage'));
  }
  const effectiveMode = attachments.length > 0 || input.forcedSkillSlugs?.length || input.planForTurn || input.modeIntent ? 'queue' : mode;
  // 模型与高级参数随消息一起存：本轮结束后按当时的意图发出，不被后续切换影响。
  return state.storage.enqueueMessage({
    sessionId: input.sessionId,
    mode: effectiveMode,
    text,
    attachments: {
      routeGroupId: input.routeGroupId === undefined ? readRouteGroupId(state.storage, input.sessionId) : input.routeGroupId,
      providerId: input.providerId ?? null,
      modelId: input.modelId ?? null,
      reasoningEffort: input.reasoningEffort ?? null,
      maxOutputTokens: input.maxOutputTokens ?? null,
      attachments,
      ...(input.forcedSkillSlugs?.length ? { forcedSkillSlugs: input.forcedSkillSlugs } : {}),
      ...(input.planForTurn ? { planForTurn: true, ...(input.goalAfterPlan ? { goalAfterPlan: true } : {}) } : {}),
      ...(input.modeIntent ? { modeIntent: input.modeIntent } : {}),
    },
  });
}

export function listQueuedMessages(state: SessionRuntimeState, sessionId: string): QueuedMessageRecord[] {
  return state.storage.listQueuedMessages(sessionId);
}

export function removeQueuedMessage(state: SessionRuntimeState, sessionId: string, messageId: string): boolean {
  if (state.immediateQueuedMessages.get(sessionId) === messageId || state.reclaimingMessages.has(messageId) || state.startingQueuedMessages.get(sessionId)?.messageId === messageId) {
    return false;
  }
  const removed = state.storage.removeQueuedMessage(sessionId, messageId);
  if (removed) notifyQueueChanged(state, sessionId);
  return removed;
}

/**
 * 把一条待发消息取回输入台（撤回排队，正文与附件原样交还）。
 *
 * 为什么不能只给「删除」：附件在出队前被移走/改写时校验必然失败，条目虽被放回队首，
 * 但用户拿不回正文与附件，只能删掉重打一遍——那是把系统的失败转嫁成用户的返工。
 * 取回后附件按当前磁盘状态重新校验，失效的会如实标红并引导重选。
 *
 * 只回传发送时保存的原始附件引用（路径/名称/类型/哈希），不回传模型与高级参数：
 * 那些属于队列内部意图，取回后按输入台当前选择重新决定。
 *
 * 输入台确认空闲后提交，草稿与出队一起落库。这样回执途中关闭窗口也能恢复内容。
 */
export function reclaimQueuedMessage(
  state: SessionRuntimeState,
  sessionId: string,
  messageId: string,
  owner?: ReclaimOwner,
): {
  reclaimed: boolean;
  text: string;
  attachments: AttachmentInput[];
  remaining: QueuedMessageRecord[];
} {
  const claim = state.reclaimingMessages.get(messageId);
  const canCommit = owner === undefined
    ? !claim || claim.owner === 0
    : claim?.sessionId === sessionId && claim.owner === owner;
  try {
    const draft = canCommit ? runFencedTurnWrite(state, sessionId, null, () => {
      const peeked = state.service.peekQueuedMessage(sessionId, messageId);
      if (!peeked.found) return null;
      const session = state.storage.getSession(sessionId);
      if (!session) throw notFound('Session', sessionId);
      if (session.draftText?.trim() || getDraftAttachments(state, sessionId).length > 0) {
        throw validationError(t('errors.session.queueDraftExists'));
      }
      // 草稿和出队共用事务；即使窗口关闭或宿主退出，正文和原附件仍能一起恢复。
      state.storage.saveDraft(sessionId, peeked.text);
      if (peeked.attachments.length > 0) setDraftAttachments(state, sessionId, peeked.attachments);
      if (!state.storage.removeQueuedMessage(sessionId, messageId)) {
        throw notFound('QueuedMessage', messageId);
      }
      return peeked;
    }) : null;
    if (draft) notifyQueueChanged(state, sessionId);
    return {
      reclaimed: draft !== null,
      text: draft?.text ?? '',
      attachments: draft?.attachments ?? [],
      remaining: state.storage.listQueuedMessages(sessionId),
    };
  } finally {
    state.service.releaseQueuedReclaim(sessionId, messageId, owner);
  }
}

/**
 * 只读预读一条待发消息的正文与原始附件引用，**不删行**。
 * 供输入台确认自己仍能接收内容，宿主提交后才允许发送取回的草稿。
 */
export function peekQueuedMessage(
  state: SessionRuntimeState,
  sessionId: string,
  messageId: string,
  /**
     * `claim: true` 时把该条目标记为「正在取回」，自动调度与插话消费立即跳过它。
     * 取回是两阶段、中间有 await，不认领的话自动发送可能抢先把同一条发出去，
     * 用户输入台里还留一份，再按发送就重复投递。
     */
    options?: { claim?: boolean; owner?: ReclaimOwner },
): { found: boolean; text: string; attachments: AttachmentInput[]; claimed: boolean } {
  const target = state.storage.listQueuedMessages(sessionId).find((item) => item.id === messageId);
  if (!target) return { found: false, text: '', attachments: [], claimed: false };
  if (options?.claim) {
    if (state.immediateQueuedMessages.get(sessionId) === messageId || state.reclaimingMessages.has(messageId) || state.startingQueuedMessages.get(sessionId)?.messageId === messageId) {
      return { found: true, text: '', attachments: [], claimed: false };
    }
    state.reclaimingMessages.set(messageId, { sessionId, owner: options.owner ?? 0 });
  }
  if (state.startingQueuedMessages.get(sessionId)?.messageId === messageId) {
    return { found: false, text: '', attachments: [], claimed: false };
  }
  const meta =
    target.attachments !== null && typeof target.attachments === 'object'
      ? (target.attachments as Pick<SendMessageInput, 'attachments' | 'planForTurn' | 'goalAfterPlan' | 'modeIntent'>)
      : null;
  // 保留认领后可见的规划意图。只恢复本地布尔标记支持的命令，消息正文内的元数据不授权调用其他工具。
  const commands = meta?.planForTurn === true || meta?.modeIntent?.mode === 'plan'
    ? `/plan${meta.goalAfterPlan || meta.modeIntent?.objective ? ' /goal' : ''}`
    : meta?.modeIntent?.mode === 'goal' ? '/goal' : '';
  const text = commands ? `${commands}\n${target.text}` : target.text;
  return {
    found: true,
    text,
    attachments: Array.isArray(meta?.attachments) ? meta.attachments : [],
    claimed: options?.claim === true,
  };
}

/** 释放取回认领（取回成功出队后、或接收失败放弃时调用）。 */
export function releaseQueuedReclaim(
  state: SessionRuntimeState,
  sessionId: string,
  messageId: string,
  owner: ReclaimOwner = 0,
): boolean {
  const claim = state.reclaimingMessages.get(messageId);
  if (claim?.sessionId !== sessionId || claim.owner !== owner) return false;
  state.reclaimingMessages.delete(messageId);
  if (state.queuesWaitingForReclaim.delete(sessionId)) {
    scheduleNextQueued(state, sessionId);
  }
  return true;
}

export function releaseQueuedReclaimsForOwner(state: SessionRuntimeState, owner: ReclaimOwner): void {
  for (const [messageId, claim] of state.reclaimingMessages) {
    if (claim.owner === owner) state.service.releaseQueuedReclaim(claim.sessionId, messageId, owner);
  }
}

export function notifyQueueChanged(state: SessionRuntimeState, sessionId: string): void {
  try {
    if (state.storage.listQueuedMessages(sessionId).length === 0) {
      state.pausedQueues.delete(sessionId);
      state.pausedQueueReasons.delete(sessionId);
    }
    state.service.emitEvent({
      sessionId,
      turnId: null,
      callId: null,
      owner: { kind: 'main', id: 'queue', label: null },
      type: 'queue.changed',
      payload: {},
    });
  } catch {
    // 广播失败不改变已提交的队列状态。
  }
}

/**
 * 暂停队列自动发送（P0）。条目原样保留，只停「自动」，并广播原因供界面提示。
 * 暂停语义：`stopped` →「由于你中断了当前响应，队列已暂停」；
 * `error` →「由于当前响应出错，队列已暂停（内容未丢失）」。
 */
export function pauseQueue(state: SessionRuntimeState, sessionId: string, reason: 'stopped' | 'error'): void {
  // 读库容错：本方法也在后台失败回调里被调用，可能在 dispose/关库之后执行。
  // 读不到队列就什么都不做——此时进程正在收尾，没有界面需要暂停条。
  let pending: QueuedMessageRecord[];
  try {
    pending = state.storage.listQueuedMessages(sessionId);
  } catch {
    return;
  }
  if (pending.length === 0) return;
  state.pausedQueues.add(sessionId);
  state.pausedQueueReasons.set(sessionId, reason);
  try {
    state.service.emitEvent({
      sessionId,
      turnId: null,
      callId: null,
      owner: { kind: 'main', id: 'queue', label: null },
      type: 'queue.paused',
      payload: { reason, pendingCount: pending.length },
    });
  } catch {
    // 事件写入失败不影响暂停本身；界面下次读队列时仍能看到条目。
  }
}

/**
 * 恢复队列自动发送（用户点「继续」）。立即尝试调度队首。
 * 队列为空时也清标记——避免残留暂停态影响后续入队。
 */
export function resumeQueue(state: SessionRuntimeState, sessionId: string): {
  resumed: boolean;
  pendingCount: number;
  remaining: QueuedMessageRecord[];
} {
  if (!state.storage.getSession(sessionId)) {
    throw notFound('Session', sessionId);
  }
  state.pausedQueues.delete(sessionId);
  state.pausedQueueReasons.delete(sessionId);
  const pending = state.storage.listQueuedMessages(sessionId);
  if (pending.length > 0) {
    scheduleNextQueued(state, sessionId);
  }
  try {
    state.service.emitEvent({
      sessionId,
      turnId: null,
      callId: null,
      owner: { kind: 'main', id: 'queue', label: null },
      type: 'queue.resumed',
      payload: { pendingCount: pending.length },
    });
  } catch {
    // 事件失败不影响恢复结果
  }
  // 恢复后的队列条目一并返回：界面就地刷新，不必再单独 list。
  return {
    resumed: true,
    pendingCount: pending.length,
    remaining: state.storage.listQueuedMessages(sessionId),
  };
}

/** 队列是否处于暂停态（界面据此显示「继续」入口）。 */
export function isQueuePaused(state: SessionRuntimeState, sessionId: string): boolean {
  return state.pausedQueues.has(sessionId);
}

/**
 * 本轮结束后自动发出队首消息（P0 修正 2026-11-19）。
 *
 * 暂停语义（队列暂停态提示）：
 * - 用户主动停止 → 队列**暂停**，并明示「内容未丢失」；
 * - 本轮失败 → 队列**暂停**，避免后续消息连环失败；
 * - 正常完成 → 继续按序发送。
 * 暂停只停自动发送，队列条目原样保留，用户可从面板「继续」恢复。
 *
 * 顺序：**队列优先于 Goal 续行**——用户插的话先发，避免自动续跑抢在前面。
 */
export function scheduleNextQueued(state: SessionRuntimeState, sessionId: string, allowGoalContinuation = true): void {
  // 会话已有新一轮在跑（并发调度）就不抢
  if (state.activeRuns.has(sessionId) || state.startingQueuedMessages.has(sessionId)) return;
  const immediateId = state.immediateQueuedMessages.get(sessionId);
  if (!immediateId && state.pausedQueues.has(sessionId)) return;
  const pending = state.storage.listQueuedMessages(sessionId);
  const next = immediateId ? pending.find((item) => item.id === immediateId) : pending[0];
  if (immediateId) state.immediateQueuedMessages.delete(sessionId);
  if (!next) {
    // 队列空了才看目标续行：两者共用这一处调度器，不会抢租约。
    if (!immediateId && allowGoalContinuation) scheduleGoalContinuation(state, sessionId);
    return;
  }
  if (state.reclaimingMessages.has(next.id)) {
    state.queuesWaitingForReclaim.add(sessionId);
    return;
  }
  const acceptance: QueuedStart = { messageId: next.id, stopped: false };
  state.startingQueuedMessages.set(sessionId, acceptance);

  const meta =
    next.attachments !== null && typeof next.attachments === 'object'
      ? (next.attachments as {
          routeGroupId?: string | null;
          providerId?: string | null;
          modelId?: string | null;
          reasoningEffort?: string | null;
          maxOutputTokens?: number | null;
          attachments?: SendMessageInput['attachments'];
          forcedSkillSlugs?: SendMessageInput['forcedSkillSlugs'];
          planForTurn?: true;
          goalAfterPlan?: true;
          modeIntent?: SendMessageInput['modeIntent'];
        })
      : null;

  // 不 await：让本轮调用尽快返回，队列在后台继续跑。
  void state.runTurn({
    sessionId,
    text: next.text,
    ...(meta?.routeGroupId !== undefined ? { routeGroupId: meta.routeGroupId } : {}),
    ...(meta?.providerId ? { providerId: meta.providerId } : {}),
    ...(meta?.modelId ? { modelId: meta.modelId } : {}),
    ...(meta?.reasoningEffort ? { reasoningEffort: meta.reasoningEffort } : {}),
    ...(meta?.maxOutputTokens ? { maxOutputTokens: meta.maxOutputTokens } : {}),
    ...(meta?.attachments && meta.attachments.length > 0
      ? { attachments: meta.attachments }
      : {}),
    ...(Array.isArray(meta?.forcedSkillSlugs) ? { forcedSkillSlugs: meta.forcedSkillSlugs } : {}),
    ...(meta?.planForTurn === true ? { planForTurn: true, ...(meta.goalAfterPlan === true ? { goalAfterPlan: true } : {}) } : {}),
    ...(meta?.modeIntent ? { modeIntent: meta.modeIntent } : {}),
  }, acceptance).catch((err) => {
    // 队列消息发送失败：优先把原消息置顶放回队列（用户仍能看到、能再发），
    // 并广播失败事件让界面说明原因——不静默吞掉。
    const reason = err instanceof Error ? err.message : String(err);
    // 已落轮次（供应商报错等）：正文与附件都在那条失败轮里，用户可从轮次「重试」。
    // 此时再重入队会造成两个恢复入口重复发送同一条消息，故只暂停 + 报因，不重入队。
    const turnWasCreated = acceptance.turnId !== undefined;
    if (acceptance.stopped && !turnWasCreated) {
      state.startingQueuedMessages.delete(sessionId);
      scheduleNextQueued(state, sessionId);
      return;
    }
    let requeued: boolean;
    let requeuedId: string | undefined;
    try {
      if (!turnWasCreated && !immediateId) {
        requeuedId = runFencedTurnWrite(state, sessionId, null, () => {
          if (!state.storage.removeQueuedMessage(sessionId, next.id)) return;
          return state.storage.enqueueMessage({
            sessionId,
            text: next.text,
            mode: next.mode,
            attachments: next.attachments,
            front: true,
          }).id;
        });
      }
    } catch {
      // 置顶事务失败时，原队首仍在库中。
    } finally {
      if (!turnWasCreated) state.startingQueuedMessages.delete(sessionId);
    }
    try {
      requeued = !turnWasCreated && state.storage.listQueuedMessages(sessionId).some(
        (item) => item.id === next.id || item.id === requeuedId,
      );
    } catch {
      return;
    }
    try {
      state.service.emitEvent({
        sessionId,
        turnId: null,
        callId: null,
        owner: { kind: 'main', id: 'queue', label: null },
        type: 'queue.failed',
        payload: {
          textPreview: next.text.slice(0, 80),
          reason,
          requeued,
          // 区分「已落失败轮，可重试」与「真的没能恢复队列」，界面才能给对入口。
          accepted: turnWasCreated,
          turnId: acceptance.turnId ?? null,
        },
      });
    } catch {
      // 事件写入失败不影响队列恢复结果。
    }
    // 放回队首还不够：条目还在，但用户既没有「继续」也拿不回正文与附件，只能删掉重打。
    // 附件在出队前被移走/改写时校验必然再失败，自动重试只会连环报错——按既有暂停语义
    // 停在原处（对齐上面「本轮失败 → 队列暂停，避免后续消息连环失败」），等用户显式处理。
    // 已落轮次那支虽不重入队，剩余条目同样不该继续自动发，故一并暂停（pauseQueue 内部空队列自退）。
    pauseQueue(state, sessionId, 'error');
  });
}
