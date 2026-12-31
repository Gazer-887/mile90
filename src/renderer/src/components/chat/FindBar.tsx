import { shouldYieldEscapeForLayer } from '@renderer/services/overlay-escape';
import { translate } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { extractAnnotationsBlock, extractUserMessageMeta, parseQuoteSegments } from '@shared/composer-chips';
import { parseSubagentToolResult } from '@renderer/components/chat/subagent-store';
import type { FileChange, Message } from '@shared/contracts';

/**
 * 会话内搜索（B-5，2026-11-19）。
 *
 * 规格：在任务中查找，双范围
 * （搜索消息 / 搜索文件变更）、上一个/下一个、结果计数、双向空态。
 *
 * 设计口径：
 * - **只搜已加载的消息**，不触发后端全量拉取：当前会话的消息本就在内存里，
 *   为搜索再打一次 IPC 是浪费；量级（几百条）也在可接受范围。
 * - 命中定位用 messageId → TimelineList 的 messageRefs 滚动；
 *   文件变更走 onOpenFileDiff（复用已有入口，不另开一套）。
 * - Ctrl/Cmd+F 打开，Esc 关闭，Enter 下一个、Shift+Enter 上一个。
 * - 不区分大小写；不引入正则（用户搜的是字，不是语法）。
 */
export type FindScope = 'conversation' | 'changes';

export interface FindTarget {
  messageId: string;
  area: 'content' | 'reasoning' | 'tool';
  occurrence: number;
  seq: number;
}

export function canShowToolPayload(message: Message): boolean {
  return message.toolName !== 'vault_list' && message.toolName !== 'vault_request_credential' &&
    message.toolName !== 'browser_fill_secret' && !message.content.includes('vault_ref_');
}

const LEGACY_STICKER_LINE = /^\s*\[表情附件语义：(.+?)（(.+)）\]\s*$/u;

export function visibleUserMessage(content: string) {
  const { meta, body } = extractUserMessageMeta(content);
  const legacyStickers = new Map<string, string>();
  const text = body.split(/\r?\n/).filter((line) => {
    const match = LEGACY_STICKER_LINE.exec(line);
    if (match) legacyStickers.set(match[1]!, match[2]!);
    return !match && !/^\s*\[表情附件语义：.*\]\s*$/u.test(line);
  }).join('\n').trim();
  return { meta, text, legacyStickers };
}

export function splitTrailingAttachmentPaths(body: string) {
  const lines = body.trimEnd().split(/\r?\n/);
  const paths: string[] = [];
  // 输入台会把超限附件的绝对路径加在正文末尾，路径含空格时带引号。
  while (lines.length) {
    const candidate = lines.at(-1)!.trim();
    const path = candidate.startsWith('"') && candidate.endsWith('"')
      ? candidate.slice(1, -1)
      : /\s/.test(candidate) ? '' : candidate;
    if (!/^(?:[a-z]:[\\/]|\\\\[^\\]+\\|\/[^/])[^<>|:*?"]+\.[^\\/.<>|:*?"\s]+$/iu.test(path)) break;
    paths.unshift(path);
    lines.pop();
  }
  const remaining = lines.join('\n');
  const fences = remaining.match(/^\s*(?:\x60{3,}|~{3,})/gm);
  return fences && fences.length % 2 ? { body, paths: [] } : { body: remaining, paths };
}

/**
 * 用户消息可被定位的正文文本：与 TimelineList 气泡内非忽略文本段同源。
 * 剥离批注块、附件路径、引用胶囊与长文本胶囊编码，避免搜到 JSON 编码字段后定位不到。
 */
export function getUserFindText(content: string): string {
  const { text } = visibleUserMessage(content);
  const { body } = extractAnnotationsBlock(text);
  const { body: withoutPaths } = splitTrailingAttachmentPaths(body);
  return parseQuoteSegments(withoutPaths)
    .filter(seg => seg.type === 'text' && seg.text.trim())
    .map(seg => (seg.type === 'text' ? seg.text : ''))
    .join('');
}

/**
 * 只有以通用 ToolRow 展示的工具载荷才进入会话查找：敏感/脱敏工具不展示原文，计入会虚增计数且跳不准；
 * 子代理结果卡工具由专用卡片渲染，扫原始 JSON 会命中界面看不到的键名与转义符。
 */
export function isToolRowFindable(message: Message): boolean {
  if (message.role !== 'tool' || !canShowToolPayload(message)) return false;
  return !(message.toolName === 'subagent' && parseSubagentToolResult(message.content) !== null);
}

export function getToolFindSource(message: Message): string {
  return message.content || message.toolName || '';
}

interface FindBarInstance {
  token: object;
  getInput: () => HTMLInputElement | null;
}

const mountedFindBars: FindBarInstance[] = [];
let lastFocusedFindToken: object | null = null;

function findBarPanelOf(entry: FindBarInstance): Element | null {
  return entry.getInput()?.closest?.('[data-voice-composer-panel], [data-side-find]') ?? null;
}

export interface FindMatch {
  area: FindTarget['area'] | 'changes';
  occurrence: number;
  /** 会话消息用 messageId；文件变更用 changeId。 */
  id: string;
  /** 用于展示的短标签（消息角色 / 文件路径）。 */
  label: string;
  /** 命中的上下文片段（前后各截一段）。 */
  snippet: string;
  /** 命中的字符偏移（用于高亮展示，暂只用于选中态提示）。 */
  index: number;
}

export interface FindBarProps {
  messages: Message[];
  fileChanges: FileChange[];
  /** 跳到某条消息。 */
  onJumpToMessage: (messageId: string) => void;
  onJumpToMatch?: (target: FindTarget) => void;
  /** 打开某个文件改动（复用现有差异页）。 */
  onOpenFileDiff: (change: FileChange) => void;
  onClose: () => void;
  onQueryChange?: (query: string) => void;
}

const ROLE_LABEL = {
  user: 'chat.findRoleUser',
  assistant: 'chat.findRoleAssistant',
  tool: 'chat.findRoleTool',
  system: 'chat.findRoleSystem',
} as const satisfies Record<Message['role'], string>;

/** 截命中点前后各 40 字的上下文，过长处用省略号。 */
function makeSnippet(text: string, index: number): string {
  const start = Math.max(0, index - 40);
  const end = Math.min(text.length, index + 60);
  const head = start > 0 ? '…' : '';
  const tail = end < text.length ? '…' : '';
  return `${head}${text.slice(start, end).replace(/\s+/g, ' ')}${tail}`;
}

export const FindBar: React.FC<FindBarProps> = ({
  messages,
  fileChanges,
  onJumpToMessage,
  onJumpToMatch,
  onOpenFileDiff,
  onClose,
  onQueryChange,
}) => {
  const { locale, t } = useI18n();
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<FindScope>('conversation');
  const [position, setCursor] = useState(-1);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const seq = useRef(0);
  const tokenRef = useRef<object>({});
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const entry: FindBarInstance = { token: tokenRef.current, getInput: () => inputRef.current };
    mountedFindBars.push(entry);
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const input = inputRef.current;
      const owner = input?.closest?.('[role="dialog"]') ?? null;
      if (shouldYieldEscapeForLayer(event, 'find', owner)) return;
      const active = document.activeElement as HTMLElement | null;
      // 审批卡聚焦时的 Esc 是审批卡自身的快捷键，不连带关闭查找条。
      if (active && active !== document.body && active.closest?.('[data-approval-pager]')) return;

      const candidates = mountedFindBars.slice();
      if (!candidates.length) return;
      let chosen = candidates.find((item) => {
        const itemInput = item.getInput();
        const root = itemInput?.closest?.('[data-find-bar]') ?? itemInput;
        return Boolean(root && active && (root === active || root.contains?.(active)));
      });
      if (!chosen) {
        const activePanel = active && active !== document.body
          ? active.closest?.('[data-voice-composer-panel], [data-side-find]') ?? null
          : null;
        if (activePanel) {
          chosen = candidates.find(item => findBarPanelOf(item) === activePanel);
          // 焦点在某个未开查找的面板内时交回该面板处理，不隔空关别处的查找条。
          if (!chosen) return;
        } else {
          chosen = candidates.find(item => !findBarPanelOf(item))
            ?? candidates.find(item => item.token === lastFocusedFindToken)
            ?? candidates[candidates.length - 1];
        }
      }
      // 多实例只让被选中的那一个实例消费，其余实例见到 defaultPrevented 或 token 不符直接退出。
      if (!chosen || chosen.token !== tokenRef.current) return;
      event.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('keydown', escape);
      const index = mountedFindBars.indexOf(entry);
      if (index >= 0) mountedFindBars.splice(index, 1);
      if (lastFocusedFindToken === entry.token) lastFocusedFindToken = null;
    };
  }, []);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // 换关键词或换范围都要把游标归零，否则会停在越界位置。
  useEffect(() => {
    setCursor(-1);
  }, [query, scope]);

  const matches = useMemo<FindMatch[]>(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];

    if (scope === 'conversation') {
      const out: FindMatch[] = [];
      for (const message of messages) {
        // 内部输入（界面动作合成）不参与搜索：用户看不到它，搜到只会困惑。
        if (message.visibility === 'internal' || (message.role === 'user' && message.content.startsWith('[goal-continuation]'))) continue;
        if (message.role === 'system') continue;
        const label = ROLE_LABEL[message.role] ? translate(locale, ROLE_LABEL[message.role]) : message.role;
        const scan = (content: string, area: FindTarget['area']) => {
          const text = content.toLowerCase();
          let occurrence = 0;
          for (let index = text.indexOf(needle); index >= 0 && out.length < 2000; index = text.indexOf(needle, index + needle.length)) {
            out.push({
              id: message.id, area, occurrence: occurrence++, index,
              label: area === 'reasoning' ? label + ' · ' + translate(locale, 'team.reasoning') : label,
              snippet: makeSnippet(content, index),
            });
          }
        };
        if (message.role === 'user') scan(getUserFindText(message.content), 'content');
        if (message.role === 'assistant') {
          if (message.reasoning) scan(message.reasoning, 'reasoning');
          scan(message.content, 'content');
        }
        if (isToolRowFindable(message)) scan(getToolFindSource(message), 'tool');
        if (out.length >= 2000) break;
      }
      return out;
    }

    const out: FindMatch[] = [];
    for (const change of fileChanges) {
      const haystack = `${change.path} ${change.patch ?? ''}`;
      const index = haystack.toLowerCase().indexOf(needle);
      if (index < 0) continue;
      out.push({
        area: 'changes', occurrence: 0,
        id: change.id,
        label: change.path,
        snippet: makeSnippet(haystack, index),
        index,
      });
    }
    return out;
  }, [query, scope, messages, fileChanges, locale]);

  const cursor = position >= matches.length ? 0 : Math.max(0, position);
  const nextIndex = position < 0 ? 0 : cursor + 1;
  const goTo = useCallback(
    (next: number) => {
      if (matches.length === 0) return;
      const safe = ((next % matches.length) + matches.length) % matches.length;
      setCursor(safe);
      const target = matches[safe]!;
      if (target.area !== 'changes') {
        onJumpToMatch?.({ messageId: target.id, area: target.area, occurrence: target.occurrence, seq: ++seq.current });
        onJumpToMessage(target.id);
      } else {
        const change = fileChanges.find((item) => item.id === target.id);
        if (change) onOpenFileDiff(change);
      }
    },
    [matches, onJumpToMatch, onJumpToMessage, onOpenFileDiff, fileChanges],
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && event.target === inputRef.current) {
      event.preventDefault();
      goTo(event.shiftKey ? cursor - 1 : nextIndex);
    }
  };

  const placeholder =
    scope === 'conversation' ? t('chat.findMessagesPlaceholder') : t('chat.findChangesPlaceholder');
  const emptyHint =
    scope === 'conversation' ? t('chat.findMessagesInput') : t('chat.findChangesInput');
  const noResults =
    scope === 'conversation' ? t('chat.findMessagesEmpty') : t('chat.findChangesEmpty');

  return (
    <div
      className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50"
      onKeyDown={handleKeyDown}
      role="search"
      data-find-bar="true"
      onFocusCapture={() => { lastFocusedFindToken = tokenRef.current; }}
      aria-label={t('chat.findTitle')}
    >
      <div className="flex items-center gap-1.5 px-3 py-1.5">
        <Search className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            onQueryChange?.(event.target.value);
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent border-0 outline-none text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
        />

        {/* 结果计数：有查询词才显示，避免空态噪音 */}
        {query.trim() ? (
          <span
            className="shrink-0 tabular-nums text-[length:var(--fs-count)] text-[var(--text-muted)]"
            aria-live="polite"
          >
            {matches.length === 0 ? noResults : t('chat.findResultCount', { index: position < 0 ? 0 : cursor + 1, count: matches.length })}
          </span>
        ) : (
          <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {emptyHint}
          </span>
        )}

        <button
          type="button"
          onClick={() => goTo(cursor - 1)}
          disabled={matches.length === 0}
          aria-label={t('chat.findPrevious')}
          title={t('chat.findPreviousShortcut')}
          className="shrink-0 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-control)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer"
        >
          <ChevronUp className="icon-14" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => goTo(nextIndex)}
          disabled={matches.length === 0}
          aria-label={t('chat.findNext')}
          title={t('chat.findNextShortcut')}
          className="shrink-0 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-control)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer"
        >
          <ChevronDown className="icon-14" aria-hidden="true" />
        </button>

        {/* 范围切换：一个按钮轮换两个范围，比下拉省一次点击 */}
        <button
          type="button"
          onClick={() => {
            setScope(scope === 'conversation' ? 'changes' : 'conversation');
            onQueryChange?.(query);
          }}
          title={t('chat.findSwitchScope')}
          className="shrink-0 h-6 rounded-[var(--radius-control)] border border-[var(--border-hairline)] px-1.5 text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          {scope === 'conversation' ? t('chat.findMessages') : t('chat.findChanges')}
        </button>

        <button
          type="button"
          onClick={onClose}
          aria-label={t('chat.findClose')}
          title={t('chat.findCloseShortcut')}
          className="shrink-0 inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-control)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <X className="icon-14" aria-hidden="true" />
        </button>
      </div>

      {/* 当前命中预览：让用户知道「跳到哪儿了」，而不是只看到计数变化 */}
      {matches.length > 0 ? (
        <div className="px-3 pb-1.5">
          <div className="truncate text-[length:var(--fs-count)] text-[var(--text-secondary)]" title={matches[cursor]?.snippet}>
            <span className="text-[var(--text-muted)]">{t('chat.findResultLabel', { label: matches[cursor]?.label ?? '' })}</span>
            {matches[cursor]?.snippet}
          </div>
        </div>
      ) : null}
    </div>
  );
};
