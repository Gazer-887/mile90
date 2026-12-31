import type { AttachmentInput, SendMessageInput } from '../../shared/contracts.js';
import { unsupported } from '../errors.js';
import type { SessionRuntimeState } from './session-state.js';

export function getDraftAttachments(state: SessionRuntimeState, sessionId: string): AttachmentInput[] {
  const refs = state.storage.getAppState?.(`session_draft_attachments:${sessionId}`);
  return Array.isArray(refs) ? refs as AttachmentInput[] : [];
}

export function setDraftAttachments(state: SessionRuntimeState, sessionId: string, refs: AttachmentInput[]): void {
  if (refs.length > 0 && !state.storage.setAppState) throw unsupported('保存草稿附件');
  state.storage.setAppState?.(`session_draft_attachments:${sessionId}`, refs.length > 0 ? refs : null);
}

export function clearAcceptedDraft(state: SessionRuntimeState, input: SendMessageInput): void {
  if (!input.clearDraft || input.internal) return;
  const draft = state.storage.getSession(input.sessionId)?.draftText ?? '';
  if (draft.length > 0 && draft === input.text) state.storage.saveDraft(input.sessionId, '');
  const refs = getDraftAttachments(state, input.sessionId);
  const sent = input.attachments ?? [];
  const remaining = refs.filter((ref) => !sent.some((item) =>
    item.path.trim() === ref.path.trim() &&
    (!ref.sha256 || item.sha256?.toLowerCase() === ref.sha256.toLowerCase()),
  ));
  if (remaining.length !== refs.length) setDraftAttachments(state, input.sessionId, remaining);
}
