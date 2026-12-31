import crypto from 'node:crypto';
import type {
  ApprovalActionIdentity,
  ApprovalActionType,
  ApprovalAuditRecord,
  ApprovalDecision,
  ApprovalRequest,
} from '../shared/contracts.js';
import { approvalMismatch } from './errors.js';

export interface CreateApprovalActionInput {
  sessionId: string;
  turnId: string;
  callId: string;
  toolName: string;
  actionType: ApprovalActionType;
  normalizedPath?: string | null;
  cwd?: string | null;
  command?: string | null;
  args?: readonly string[];
  beforeContentHash?: string | null;
  afterContentHash?: string | null;
  envPolicy?: string | null;
}

export function computeActionDigest(
  fields: Omit<ApprovalActionIdentity, 'actionDigest'>,
): string {
  const canonical = JSON.stringify({
    sessionId: fields.sessionId,
    turnId: fields.turnId,
    callId: fields.callId,
    toolName: fields.toolName,
    actionType: fields.actionType,
    normalizedPath: fields.normalizedPath,
    cwd: fields.cwd,
    command: fields.command,
    args: fields.args,
    beforeContentHash: fields.beforeContentHash,
    afterContentHash: fields.afterContentHash,
    envPolicy: fields.envPolicy,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function createApprovalActionIdentity(
  input: CreateApprovalActionInput,
): ApprovalActionIdentity {
  const base: Omit<ApprovalActionIdentity, 'actionDigest'> = {
    sessionId: input.sessionId,
    turnId: input.turnId,
    callId: input.callId,
    toolName: input.toolName,
    actionType: input.actionType,
    normalizedPath: input.normalizedPath ?? null,
    cwd: input.cwd ?? null,
    command: input.command ?? null,
    args: input.args ? [...input.args] : [],
    beforeContentHash: input.beforeContentHash ?? null,
    afterContentHash: input.afterContentHash ?? null,
    envPolicy: input.envPolicy ?? null,
  };
  return {
    ...base,
    actionDigest: computeActionDigest(base),
  };
}

export type ApprovalVerificationResult =
  | { valid: true }
  | { valid: false; reason: string };

export function verifyApprovalBinding(
  request: ApprovalRequest,
  decision: ApprovalDecision,
  currentAction: ApprovalActionIdentity,
  nowIso: string,
): ApprovalVerificationResult {
  if ('auditOnly' in (decision as unknown as Record<string, unknown>)) {
    return {
      valid: false,
      reason: '数据库审计记录不可用作执行授权凭证',
    };
  }
  if (decision.decision !== 'approved') {
    return {
      valid: false,
      reason: `审批未通过（${decision.decision}）：${decision.reason ?? '未提供原因'}`,
    };
  }
  if (decision.approvalId !== request.id) {
    return {
      valid: false,
      reason: '审批 ID 不匹配',
    };
  }
  if (
    decision.sessionId !== request.sessionId ||
    currentAction.sessionId !== request.sessionId
  ) {
    return {
      valid: false,
      reason: '审批不允许跨会话复用',
    };
  }
  const recomputedDigest = computeActionDigest({
    sessionId: currentAction.sessionId,
    turnId: currentAction.turnId,
    callId: currentAction.callId,
    toolName: currentAction.toolName,
    actionType: currentAction.actionType,
    normalizedPath: currentAction.normalizedPath,
    cwd: currentAction.cwd,
    command: currentAction.command,
    args: currentAction.args,
    beforeContentHash: currentAction.beforeContentHash,
    afterContentHash: currentAction.afterContentHash,
    envPolicy: currentAction.envPolicy,
  });
  if (
    recomputedDigest !== currentAction.actionDigest ||
    decision.actionDigest !== request.action.actionDigest ||
    currentAction.actionDigest !== request.action.actionDigest
  ) {
    return {
      valid: false,
      reason: '动作身份摘要与已审批内容不一致，审批已失效',
    };
  }
  if (nowIso > request.expiresAt) {
    return {
      valid: false,
      reason: '审批已过期',
    };
  }
  return { valid: true };
}

export function assertAuditRecordCannotAuthorize(
  record: ApprovalAuditRecord,
): never {
  throw approvalMismatch(
    `审批记录 ${record.approvalId}（auditOnly=${String(record.auditOnly)}）仅用于审计展示，不可作为执行授权`,
  );
}
