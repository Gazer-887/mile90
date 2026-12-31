import zh from '@shared/i18n/locales/zh-CN/chat';
import en from '@shared/i18n/locales/en-US/chat';

export interface LocalPredictionContext {
  sessionId: string | null;
  draft: string;
  turnId?: string | null;
  lastTurnStatus?: 'completed' | 'failed' | 'stopped' | null;
  lastAssistantText?: string;
  recentFiles?: readonly string[];
  hasExplicitActionBar?: boolean;
  isRunning?: boolean;
  disabled?: boolean;
  slashMenuOpen?: boolean;
  mentionMenuOpen?: boolean;
  voiceActive?: boolean;
  isComposing?: boolean;
  hasSelection?: boolean;
  caretAtEnd?: boolean;
  isSensitive?: boolean;
  dismissedKeys?: ReadonlySet<string>;
}

const sensitive = /api[_ -]?key|password|secret|token|\bsk-|-----BEGIN|密码|密钥|口令|令牌/i;

type Words = typeof zh | typeof en;

function nextIntent(c: LocalPredictionContext, words: Words) {
  if (c.hasExplicitActionBar) return null;
  if (c.lastTurnStatus === 'stopped') return words.predictionResume;
  if (c.lastTurnStatus !== 'completed') return null;
  const text = c.lastAssistantText ?? '';
  if (c.recentFiles?.length || /已(?:完成)?修改|已修复|files? (?:changed|updated)/i.test(text)) return words.predictionVerify;
  if (/审查结果|审查完成|完成审查|代码审查|review (?:results|complete)/i.test(text)) return words.predictionReview;
  if (/实施方案|执行方案|方案如下|实施计划|implementation plan/i.test(text)) return words.predictionPlan;
  return null;
}

function completion(c: LocalPredictionContext, words: Words) {
  const prefix = c.draft.trimStart();
  if (!c.caretAtEnd || prefix.trimEnd().length < 2 || /[\r\n]/.test(c.draft)) return null;
  const candidates = new Set<string>([words.predictionCheck, words.predictionValidate, words.predictionSummarize]);
  for (const file of c.recentFiles ?? []) {
    if (sensitive.test(file) || /[\r\n]/.test(file)) continue;
    const name = file.split(/[\\/]/).at(-1);
    if (!name) continue;
    candidates.add(name);
    if (!/^(?:[a-z]:|[\\/])/i.test(file)) candidates.add(file);
  }
  const matches = [...candidates].filter(value => value.startsWith(prefix));
  return matches.length === 1 ? matches[0]!.slice(prefix.length) : null;
}

export function predictLocalInput(c: LocalPredictionContext, locale = 'zh-CN') {
  const words = locale === 'en-US' ? en : zh;
  if (!c.sessionId || c.disabled || c.isRunning || c.isComposing || c.slashMenuOpen ||
      c.mentionMenuOpen || c.voiceActive || c.hasSelection || c.isSensitive || sensitive.test(c.draft)) return null;
  const layer = c.draft.trim() ? 'suffix' as const : 'empty' as const;
  const insertText = layer === 'empty' ? nextIntent(c, words) : completion(c, words);
  if (!insertText) return null;
  const key = `${c.sessionId}::${c.turnId ?? ''}::${layer}::${insertText}`;
  if (c.dismissedKeys?.has(key)) return null;
  return { layer, key, displayText: insertText, insertText };
}
