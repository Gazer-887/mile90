import { decodeComposerDraft, encodeComposerDraft } from '@shared/composer-chips';

/** 审查修复提示追加到现有草稿，保留批注、长文本与用户尚未发送的内容。 */
export function appendReviewPromptToDraft(currentDraft: string, promptText: string): string {
  const prompt = promptText.trim();
  if (!prompt) return currentDraft;
  const decoded = decodeComposerDraft(currentDraft);
  const current = decoded.text;
  const nextText = !current.trim()
    ? prompt
    : current.endsWith('\n')
      ? `${current}\n${prompt}`
      : `${current}\n\n${prompt}`;
  return encodeComposerDraft({
    ...decoded,
    text: nextText,
  });
}
