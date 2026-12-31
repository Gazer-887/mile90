import { t } from '@shared/i18n/index.js';
import type {
  AttachmentInput,
  AttachmentKind,
  MessageAttachment,
  SessionGoal,
  WorkMode,
} from '@shared/contracts';
import { isLongPaste, looksLikeMarkdown } from '@renderer/components/common/markdown-parse';

/**
 * 输入台附件与模式的纯逻辑：全部与 React 无关，便于用 node 环境直接测。
 */

/** 输入台里的附件条目：已通过核心校验的用 attachment，正在校验/失败的用 pending 状态。 */
export type ComposerAttachmentState = 'checking' | 'ok' | 'missing' | 'changed' | 'rejected';

export interface ComposerAttachment {
  /** 渲染层临时 id：核心返回的附件 id 到位前用它做 key 与对齐。 */
  localId: string;
  path: string;
  name: string;
  kind: AttachmentKind;
  state: ComposerAttachmentState;
  /** 校验通过后的真实元数据（哈希、大小、预览）。 */
  attachment: MessageAttachment | null;
  /** 图片缩略图 data URL（渲染端生成，仅用于显示）。 */
  previewDataUrl: string | null;
  previewOriginalDataUrl?: string | null;
  localVideo?: File;
  videoPreviewUrl?: string;
  /** 失败原因。 */
  message: ComposerFeedback | null;
  draftReference?: AttachmentInput;
  /** 表情包等语义附件的人工标签与视觉标签（仅附着到发送语义，不破坏附件 schema）。 */
  semanticLabel?: string | null;
  semanticTags?: string[];
}

export type ComposerFeedback = string | { resolve: () => string };

export function renderComposerFeedback(feedback: ComposerFeedback): string {
  return typeof feedback === 'string' ? feedback : feedback.resolve();
}

export const COMPOSER_ATTACHMENT_MAX = 8;

export function createLocalId(): string {
  const cryptoObj = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : null;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `local_${cryptoObj.randomUUID().replace(/-/g, '')}`;
  }
  return `local_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 按扩展名给一个**临时**类型：核心会按魔数复核并覆盖。
 * 这里只影响「校验中」阶段显示的标签，不做任何内容判断。
 */
export function guessAttachmentKind(name: string): 'image' | 'text' | 'pdf' | 'video' {
  if (/\.(png|jpe?g|webp|gif)$/i.test(name)) return 'image';
  if (/\.pdf$/i.test(name)) return 'pdf';
  if (/\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(name)) return 'video';
  return 'text';
}

/** 附件类型的界面标签（输入台与会话正文共用同一口径）。 */
export function attachmentKindLabel(kind: AttachmentKind): string {
  switch (kind) {
    case 'image':
      return t('chat.composerImageKind');
    case 'pdf':
      return 'PDF';
    case 'video':
      return t('chat.composerVideoKind');
    default:
      return t('chat.composerTextKind');
  }
}

/** 同一路径不重复添加：重复选同一个文件是常见误操作，静默忽略比报错好。 */
export function dedupeByPath<T extends { path: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = item.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** 只有状态为 ok 的附件可以发送。 */
export function sendableAttachments(items: readonly ComposerAttachment[]): ComposerAttachment[] {
  return items.filter((item) => item.state === 'ok' && item.attachment !== null);
}

/**
 * 取回排队消息时按原哈希核对附件：文件被原地改写过的标 `changed`，让用户明确重选。
 *
 * 为什么必须比对：重校验只按路径读盘，改写过的文件会拿到新内容并被标为可发送，
 * 等于静默把用户排队时那份附件换成别的。发送路径本来就按原哈希拒绝改写，取回不能松一档。
 * 没有原哈希（旧数据）或本就不是 ok 态的条目原样保留，不误标。
 */
export function markRewrittenReclaimedAttachments(
  items: readonly ComposerAttachment[],
): ComposerAttachment[] {
  return items.map((item) => {
    const expected = item.draftReference?.sha256?.toLowerCase();
    if (!expected || item.state !== 'ok' || item.attachment?.sha256.toLowerCase() === expected) return item;
    return { ...item, state: 'changed', message: { resolve: () => t('chat.composerReclaimedChanged') } };
  });
}

export function toAttachmentInputs(items: readonly ComposerAttachment[]): AttachmentInput[] {
  return sendableAttachments(items).map((item) => ({
    id: item.attachment!.id,
    path: item.draftReference?.path ?? item.attachment!.path,
    kind: item.attachment!.kind,
    name: item.attachment!.name,
    sha256: item.attachment!.sha256,
  }));
}

/** 存在不可发送的附件（校验中/失效）时禁止发送，并给出原因。 */
export function describeBlockingAttachments(
  items: readonly ComposerAttachment[],
): string | null {
  if (items.some((item) => item.state === 'checking')) {
    return t('chat.composerAttachmentsChecking');
  }
  if (items.some((item) => item.state !== 'ok')) {
    return t('chat.composerAttachmentsInvalid');
  }
  return null;
}

export interface ComposerSendabilityInput {
  text: string;
  attachments: readonly ComposerAttachment[];
  isRunning: boolean;
  disabled: boolean;
  sending: boolean;
}

export function canSendComposer(input: ComposerSendabilityInput): boolean {
  if (input.isRunning || input.disabled || input.sending) return false;
  const hasText = input.text.trim().length > 0;
  const sendable = sendableAttachments(input.attachments).length;
  if (describeBlockingAttachments(input.attachments)) return false;
  return hasText || sendable > 0;
}

/**
 * 按 Enter 时到底发哪份文本：优先编辑器的实时文本，为空则回退到 props.draft。
 *
 * 为什么不能写 `liveText ?? draft`：`??` 只兜 null/undefined，编辑器 liveText 是
 * 空串时照样拿空串去判定，canSendComposer 返回 false，再配上无条件的
 * preventDefault 就是「按回车毫无反应」（D1 实测）。
 */
export function resolveComposerEnterText(
  liveText: string | null | undefined,
  draft: string,
): string {
  const live = typeof liveText === 'string' ? liveText : '';
  return live.trim().length > 0 ? live : draft;
}

/**
 * 粘贴处理：超长文本不塞进 textarea（会把输入框撑成一屏代码），
 * 折成 inline 附件 chip，可展开回编辑区。
 */
export interface PasteDecision {
  kind: 'ignore' | 'inline-long-text' | 'auto-preview';
}

export function decidePaste(text: string): PasteDecision {
  if (!text) return { kind: 'ignore' };
  if (isLongPaste(text)) return { kind: 'inline-long-text' };
  if (looksLikeMarkdown(text)) return { kind: 'auto-preview' };
  return { kind: 'ignore' };
}

/** 图片粘贴/拖拽只接受受支持位图；其余（svg、视频）直接拒绝并说明。 */
export function isSupportedImageFile(file: { type?: string; name?: string }): boolean {
  const type = (file.type ?? '').toLowerCase();
  if (type) {
    return (
      type === 'image/png' ||
      type === 'image/jpeg' ||
      type === 'image/webp' ||
      type === 'image/gif'
    );
  }
  return /\.(png|jpe?g|webp|gif)$/i.test(file.name ?? '');
}

/** 工作模式文案：输入台切换器与徽章共用。 */
export const WORK_MODE_LABEL_KEYS = {
  chat: 'chat.composerChat',
  plan: 'chat.composerPlan',
  goal: 'chat.composerContinue',
} as const;

export const WORK_MODE_HINT_KEYS = {
  chat: 'chat.composerChatHint',
  plan: 'chat.composerPlanHint',
  goal: 'chat.composerContinueHint',
} as const;

/**
 * 工作模式图标名（U-08）：「+」菜单与顶部模式胶囊共用同一图标源，不再各写一份。
 * plan=灯泡（lightbulb）；goal=靶心。
 * 纯逻辑层只存名字不存 JSX，渲染端按名取 Lucide 组件。
 */
export const WORK_MODE_ICONS = {
  chat: 'MessageSquare',
  plan: 'Lightbulb',
  goal: 'Target',
} as const;

/**
 * Plan 与 Goal 正交状态判定：
 * 两者独立存在——`plan` 管只读规划锁，`goal` 管持续推进与完成度校验。
 * 目标已完成（done）时不再视为活跃持续态，确保边框与仪表盘干净退场。
 */
export function isComposerGoalActive(input: {
  workMode?: WorkMode;
  goal?: Pick<SessionGoal, 'status' | 'continuation'> | null;
  goalContinuationEnabled?: boolean;
}): boolean {
  if (input.goal?.status === 'done' && !input.goalContinuationEnabled) return false;
  if (input.goalContinuationEnabled) return true;
  if (input.workMode === 'goal' && input.goal?.status !== 'done') return true;
  return Boolean(input.goal?.status === 'active' && input.goal.continuation === true);
}

export type ComposerModeDashboardKind = 'plan' | 'goal-active' | 'goal-paused' | null;

/**
 * 解析输入台外沿右上方仪表盘与边框变色的持续态：
 * - `workMode === 'plan'` 优先进入 `plan`（跨多轮澄清与审批期间持续生效）；
 * - 否则存在未完成的目标时，按 `paused` / `active` 展示 `goal-paused` 或 `goal-active`；
 * - 目标完成（done）或普通对话态返回 `null`，仪表盘不占位、边框回常态。
 */
export function resolveComposerModeDashboardState(input: {
  workMode?: WorkMode;
  goal?: Pick<SessionGoal, 'status' | 'continuation'> | null;
  goalContinuationEnabled?: boolean;
}): ComposerModeDashboardKind {
  if (input.workMode === 'plan') return 'plan';
  if (input.goal && input.goal.status === 'paused') return 'goal-paused';
  if (isComposerGoalActive(input)) return 'goal-active';
  return null;
}

export type PolishUiState =
  | { kind: 'idle' }
  | { kind: 'running' }
  | {
      kind: 'ready';
      original: string;
      result: string;
      action: 'proofread' | 'rewrite' | 'prompt';
      truncated?: boolean;
    }
  | { kind: 'error'; message: ComposerFeedback };

export const POLISH_ACTION_LABEL_KEYS = {
  proofread: 'chat.composerProofread',
  rewrite: 'chat.composerRewrite',
  prompt: 'chat.composerPrompt',
} as const;

/** 润色替换范围：有选中文本就只替换选中片段，否则替换全文。 */
export function applyPolishResult(
  text: string,
  selection: { start: number; end: number } | null,
  result: string,
): { text: string; selectionStart: number; selectionEnd: number } {
  if (selection && selection.end > selection.start) {
    const next = `${text.slice(0, selection.start)}${result}${text.slice(selection.end)}`;
    return {
      text: next,
      selectionStart: selection.start,
      selectionEnd: selection.start + result.length,
    };
  }
  return { text: result, selectionStart: result.length, selectionEnd: result.length };
}

export const COMPOSER_ATTACHMENT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

/** 自动插入时标明路径边界，避免编辑器把文件名中的链接或图片语法当作正文格式。 */
export function formatFilePathForDraft(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed || (trimmed.startsWith('"') && trimmed.endsWith('"'))) return trimmed;
  const linkLike = trimmed.includes('](') || trimmed.includes('][');
  return /\s/.test(trimmed) || linkLike ? '"' + trimmed + '"' : trimmed;
}

/** 将超限或暂不支持的文件路径作为纯文本追加到输入框草稿末尾。 */
export function appendFilePathToDraft(currentBody: string, filePath: string): string {
  const formatted = formatFilePathForDraft(filePath);
  if (!formatted) return currentBody;
  if (!currentBody) return formatted;
  return /\s$/.test(currentBody) ? `${currentBody}${formatted}` : `${currentBody}\n${formatted}`;
}
