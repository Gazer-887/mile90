import type { BtwHandbackProposal, BtwParentProgress, CreateSideSessionInput, ResolveBtwHandbackInput, Session, Turn } from '../../shared/contracts.js';
import { z } from 'zod';
import { notFound, unsupported, validationError } from '../errors.js';
import type { StoragePort } from '../ports.js';
import { newId } from './session-state.js';

const prefixKey = (id: string) => `session:btwPrefixTurn:${id}`;
const proposalKey = (id: string) => `session:btwHandback:${id}`;

function requireBtwParent(storage: StoragePort, sessionId: string): Session {
  const side = storage.getSession(sessionId);
  if (side?.kind !== 'side' || side.deletedAt || !side.parentSessionId) {
    throw validationError('此操作仅适用于有效的 /btw 支线');
  }
  assertBtwInteractive(storage, side);
  const parent = storage.getSession(side.parentSessionId);
  if (!parent || parent.deletedAt || parent.kind !== 'main') throw notFound('Session', side.parentSessionId);
  return parent;
}

export function readBtwParentProgress(storage: StoragePort, sessionId: string): BtwParentProgress {
  const parent = requireBtwParent(storage, sessionId);
  return {
    parentSessionId: parent.id,
    status: parent.status,
    activeTurnId: parent.activeTurnId,
    todos: storage.listTodos(parent.id),
    messages: storage.listMessages(parent.id).filter(message => message.visibility !== 'internal' &&
      message.content.trim() && (message.role === 'assistant' || message.role === 'user' ||
        (message.role === 'tool' && (message.status === 'completed' || message.status === 'failed'))))
      .slice(-10).map(({ role, content, status, toolName }) => ({ role, content: content.slice(0, 1200), status, toolName })),
  };
}

const proposalFields = z.object({
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(4000),
  nextStep: z.string().trim().max(1000).optional(),
}).strict();

export function proposeBtwHandback(storage: StoragePort, sessionId: string, args: unknown): BtwHandbackProposal {
  const parent = requireBtwParent(storage, sessionId);
  if (!storage.setAppState) throw unsupported('保存支线回传提案');
  const parsed = proposalFields.safeParse(args);
  if (!parsed.success) throw validationError('请提供支线回传的标题、摘要和可选下一步');
  const proposal = { id: newId('btw_handback'), parentSessionId: parent.id,
    ...parsed.data, nextStep: parsed.data.nextStep || null };
  storage.setAppState(proposalKey(sessionId), proposal);
  return proposal;
}

export function resolveBtwHandback(storage: StoragePort, input: ResolveBtwHandbackInput): void {
  const parent = requireBtwParent(storage, input.sessionId);
  if (!storage.setAppState) throw unsupported('确认支线回传');
  storage.withUncontestedTurnWrite(parent.id, null, () => {
    const proposal = storage.getAppState?.(proposalKey(input.sessionId)) as BtwHandbackProposal | null;
    if (!proposal || proposal.id !== input.proposalId || proposal.parentSessionId !== parent.id) {
      throw validationError('支线回传提案已处理或已被替换');
    }
    if (input.decision === 'insert_draft') {
      const text = [parent.draftText, proposal.title, proposal.summary, proposal.nextStep].filter(Boolean).join('\n\n');
      storage.saveDraft(parent.id, text);
    }
    storage.setAppState!(proposalKey(input.sessionId), null);
  });
}

export function readBtwPrefix(storage: StoragePort, id: string): number | null {
  const seq = storage.getAppState?.(prefixKey(id));
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

export function assertBtwInteractive(storage: StoragePort, session: Session | null): void {
  if (session?.kind === 'side' && readBtwPrefix(storage, session.id) === null) {
    throw validationError('历史侧边会话仅供查看，请使用 /btw 开启支线');
  }
}

export function createBtwSession(storage: StoragePort, input: CreateSideSessionInput): Session {
  const saveState = storage.setAppState?.bind(storage);
  if (!saveState || !storage.getAppState) throw unsupported('保存支线历史');
  // 本事务只写一条待创建的支线，不加入主会话的执行租约。
  return storage.withUncontestedTurnWrite(newId('btw'), null, () => {
    const parent = storage.getSession(input.parentSessionId);
    if (!parent || parent.deletedAt) throw notFound('Session', input.parentSessionId);
    if (parent.kind !== 'main') throw validationError('侧边会话不能以另一个侧边会话为父会话');
    const turns = new Map(storage.listTurns(parent.id).filter(turn => turn.status === 'completed').map(turn => [turn.id, turn]));
    const completed = storage.listMessages(parent.id).filter(message => turns.has(message.turnId) && message.status === 'completed');
    const anchor = input.atMessageId ? completed.findIndex(message => message.id === input.atMessageId) : completed.length - 1;
    if (input.atMessageId && anchor < 0) throw validationError('请选择主会话中已完成的消息作为支线起点');
    const question = input.question?.trim();
    if (anchor < 0 && !question) throw validationError('请输入要在 /btw 支线中提问的内容');
    const side = storage.createSession({
      parentSessionId: parent.id, kind: 'side', projectId: parent.projectId, workspaceRoot: parent.workspaceRoot,
      title: input.title?.trim() || question?.replace(/\s+/g, ' ').slice(0, 48) || '/btw 支线',
      ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
    });
    // v21 的创建口要求继承父权限，在同一事务内锁为只读再对外返回。
    storage.setPermissionMode(side.id, 'readOnly');
    const copiedTurns = new Map<string, Turn>();
    for (const message of completed.slice(0, anchor + 1)) {
      let copied = copiedTurns.get(message.turnId);
      if (!copied) {
        const source = turns.get(message.turnId)!;
        copied = storage.createTurn({ id: newId('turn'), sessionId: side.id, providerId: source.providerId, modelId: source.modelId });
        storage.updateTurn(copied.id, { status: 'completed', endedAt: source.endedAt });
        copiedTurns.set(source.id, copied);
      }
      storage.upsertMessage({
        ...message, id: newId('msg'), sessionId: side.id, turnId: copied.id,
        visibility: message.visibility === 'internal' ? 'internal' : undefined,
        requestId: undefined,
      });
    }
    saveState(prefixKey(side.id), copiedTurns.size);
    if (question) storage.saveDraft(side.id, question);
    return storage.getSession(side.id)!;
  });
}
