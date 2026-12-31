import { t } from '@shared/i18n';
import type { Message, RunEvent, RunEventPayloadMap, SessionDetail } from '@shared/contracts';

export function isQueueSnapshotEvent(event: RunEvent): boolean {
  return event.type === 'queue.changed' || event.type === 'queue.failed' ||
    event.type === 'queue.paused' || event.type === 'queue.resumed';
}

export function describeQueueFailure(payload: RunEventPayloadMap['queue.failed']): string {
  const hint = payload.requeued
    ? t('chat.queueFailedRequeued')
    : payload.accepted
      ? t('chat.queueFailedAccepted')
      : t('chat.queueFailedResend');
  return t('chat.queueFailedDetail', { reason: payload.reason, hint });
}

/**
 * 3.0-SWM-2：按到达序折叠整批事件，语义与逐条 `applyRunEventToDetail` 完全等价。
 *
 * 批量直通不改变顺序语义：批内即到达序，尾字不丢、不乱序。
 */
export function applyRunEventsToDetail(
  detail: SessionDetail,
  events: readonly RunEvent[],
): SessionDetail {
  let next = detail;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.type !== 'message.delta') {
      next = applyRunEventToDetail(next, event);
      continue;
    }
    let { contentDelta, reasoningDelta } = event.payload;
    while (index + 1 < events.length) {
      const following = events[index + 1]!;
      if (following.type !== 'message.delta' || following.sessionId !== event.sessionId ||
        following.turnId !== event.turnId || following.payload.messageId !== event.payload.messageId ||
        following.payload.role !== event.payload.role) break;
      if (following.payload.contentDelta) contentDelta = (contentDelta ?? '') + following.payload.contentDelta;
      if (following.payload.reasoningDelta) reasoningDelta = (reasoningDelta ?? '') + following.payload.reasoningDelta;
      index += 1;
    }
    next = applyRunEventToDetail(next, { ...event, payload: { ...event.payload, contentDelta, reasoningDelta } });
  }
  return next;
}

export function applyRunEventToDetail(
  detail: SessionDetail,
  event: RunEvent,
): SessionDetail {
  switch (event.type) {
    case 'vault.requested':
    case 'vault.resolved':
      return detail.events.some(e => e.id === event.id) ? detail : { ...detail, events: [...detail.events, event] };
    case 'session.status': {
      return {
        ...detail,
        session: {
          ...detail.session,
          status: event.payload.status,
          activeTurnId:
            event.payload.status === 'running' || event.payload.status === 'waitingApproval'
              ? event.turnId ?? detail.session.activeTurnId
              : null,
        },
      };
    }
    case 'session.compaction_changed':
      return { ...detail, compaction: event.payload };
    case 'session.plan_team_changed':
      return { ...detail, pendingPlanTeam: event.payload.draft };
    case 'session.orchestrator_changed': {
      return { ...detail, orchestrator: event.payload.orchestrator,
        session: { ...detail.session, workMode: event.payload.workMode },
      };
    }
    case 'session.goal_changed': {
      return {
        ...detail,
        goal: event.payload.goal,
        session: { ...detail.session, workMode: event.payload.workMode },
      };
    }
    case 'turn.model_switched': {
      if (detail.events.some(item => item.id === event.id)) return detail;
      return { ...detail, events: [...detail.events, event] };
    }
    case 'turn.started': {
      const exists = detail.turns.some((t) => t.id === event.payload.turn.id);
      const turns = exists
        ? detail.turns.map((t) => (t.id === event.payload.turn.id ? event.payload.turn : t))
        : [...detail.turns, event.payload.turn];
      const events =
        event.payload.requestId && !detail.events.some((item) => item.id === event.id)
          ? [...detail.events, event]
          : detail.events;
      return { ...detail, turns, events };
    }
    case 'turn.completed':
    case 'turn.stopped':
    case 'turn.failed': {
      const target = event.payload.turn;
      const exists = detail.turns.some((t) => t.id === target.id);
      const turns = exists
        ? detail.turns.map((t) => (t.id === target.id ? target : t))
        : [...detail.turns, target];
      return { ...detail, turns };
    }
    case 'message.delta': {
      const { messageId, role, contentDelta, reasoningDelta } = event.payload;
      const idx = detail.messages.findIndex((m) => m.id === messageId);
      if (idx >= 0) {
        const current = detail.messages[idx]!;
        const updated: Message = {
          ...current,
          content: contentDelta ? current.content + contentDelta : current.content,
          reasoning: reasoningDelta
            ? (current.reasoning ?? '') + reasoningDelta
            : current.reasoning,
          reasoningVisible: current.reasoningVisible || Boolean(reasoningDelta),
        };
        const nextMessages = [...detail.messages];
        nextMessages[idx] = updated;
        return { ...detail, messages: nextMessages };
      }
      const created: Message = {
        id: messageId,
        sessionId: event.sessionId,
        turnId: event.turnId ?? '',
        seq: detail.messages.length + 1,
        role,
        content: contentDelta ?? '',
        reasoning: reasoningDelta ?? null,
        reasoningVisible: Boolean(reasoningDelta),
        toolCallId: null,
        toolName: null,
        status: 'running',
        createdAt: event.createdAt,
        updatedAt: event.createdAt,
      };
      return { ...detail, messages: [...detail.messages, created] };
    }
    case 'message.completed': {
      const msg = event.payload.message;
      const idx = detail.messages.findIndex((m) => m.id === msg.id);
      const nextMessages =
        idx >= 0
          ? detail.messages.map((m) => (m.id === msg.id ? msg : m))
          : [...detail.messages, msg];
      return { ...detail, messages: nextMessages };
    }
    case 'file.changed': {
      const fc = event.payload.fileChange;
      const idx = detail.fileChanges.findIndex((f) => f.id === fc.id);
      const nextChanges =
        idx >= 0
          ? detail.fileChanges.map((f) => (f.id === fc.id ? fc : f))
          : [...detail.fileChanges, fc];
      return { ...detail, fileChanges: nextChanges };
    }
    case 'approval.requested': {
      const req = event.payload.request;
      const pendingAudit = {
        id: `pending_${req.id}`,
        approvalId: req.id,
        sessionId: req.sessionId,
        turnId: req.turnId,
        callId: req.callId,
        actionDigest: req.action.actionDigest,
        toolName: req.action.toolName,
        actionType: req.action.actionType,
        normalizedPath: req.action.normalizedPath,
        summary: req.summary,
        decision: 'pending' as const,
        decidedByProcessId: null,
        reason: null,
        auditOnly: true as const,
        requestedAt: req.requestedAt,
        decidedAt: null,
      };
      const exists = detail.approvalAudits.some((a) => a.approvalId === req.id);
      if (exists) return detail;
      return { ...detail, approvalAudits: [...detail.approvalAudits, pendingAudit] };
    }
    case 'approval.resolved': {
      const audit = event.payload.audit;
      const idx = detail.approvalAudits.findIndex(
        (a) => a.id === audit.id || a.approvalId === audit.approvalId,
      );
      const nextAudits =
        idx >= 0
          ? detail.approvalAudits.map((a) =>
              a.id === audit.id || a.approvalId === audit.approvalId ? audit : a,
            )
          : [...detail.approvalAudits, audit];
      return { ...detail, approvalAudits: nextAudits };
    }
    default:
      return detail;
  }
}
