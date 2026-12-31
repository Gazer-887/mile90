import type { QuoteChipInput } from '@shared/composer-chips';
import React, { useEffect, useRef } from 'react';
import type { LongTextChipData } from '@shared/long-text-chip';
import type { InlineEditorHandle, SetMarkdownOptions } from '@renderer/components/chat/inline-markdown-editor';
import type { AtMentionRange } from '@renderer/components/chat/composer-mention';
import type { SlashCommandTone, SlashTriggerRange } from '@renderer/components/chat/composer-slash';

/**
 * 输入台的就地渲染输入区（T-15 + UX-03/04/11）。
 */
export interface InlineMarkdownInputProps {
  value: string;
  /** 会话切换标识：变化时重置 ProseMirror 撤销历史，避免 Ctrl+Z 跨会话回滚。 */
  sessionKey?: string | null;
  placeholder: string;
  predictionSuffix?: string;
  /** 可访问名称；缺省「消息输入框」。侧栏须另取名以便与主输入台区分。 */
  ariaLabel?: string;
  suggestionListId?: string;
  suggestionActiveId?: string;
  disabled?: boolean;
  onChange: (markdown: string) => void;
  onCompositionChange?: (active: boolean) => void;
  onKeyDown: (event: KeyboardEvent) => boolean;
  /** 粘贴文件（含非图片）时交由输入台附件管线处理；未提供时回落 onPasteImages。 */
  onPasteFiles?: (files: File[]) => void;
  /** 旧图片粘贴入口，供未接 onPasteFiles 的调用方兼容。 */
  onPasteImages?: (files: File[]) => void;
  /** 粘贴超长文本（> 3000 字）时交由上栏生成 TopLongTextItem 胶囊。 */
  onPasteLongText?: (text: string) => void;
  /** 超长（> 1000 行）胶囊点击时打开只读全文预览弹窗。 */
  onOpenLongTextPreview?: (chip: LongTextChipData) => void;
  /** 光标前触发 `@` 显式选单状态回调。 */
  onAtMentionChange?: (range: AtMentionRange | null) => void;
  /** 光标前的斜杠命令浮层状态回调。 */
  onSlashCommandChange?: (range: SlashTriggerRange | null) => void;
  slashCommands?: ReadonlySet<string> | ReadonlyMap<string, SlashCommandTone>;
  className?: string;
  /** 供外层触发聚焦与受理成功后立即清空（U-09：不等外部渲染回灌）。 */
  focusRef?: React.MutableRefObject<{
    focus: () => void;
    clear: () => void;
    replaceRange?: (from: number, to: number, text: string) => void;
    insertQuoteChip?: (quote: QuoteChipInput) => void;
  } | null>;
  /** 选区文本（润色用）；无选区时 text 为空串但 liveText 仍可用。 */
  selectionRef?: React.MutableRefObject<
    {
      text: string;
      start: number;
      end: number;
      replace: (text: string, range?: { start: number; end: number }) => void;
      liveText: () => string;
      getSelection?: () => { text: string; start: number; end: number } | null;
      isCaretAtEnd?: () => boolean;
    } | null
  >;
}

export const InlineMarkdownInput: React.FC<InlineMarkdownInputProps> = ({
  value,
  sessionKey = null,
  placeholder,
  predictionSuffix,
  ariaLabel,
  suggestionListId,
  suggestionActiveId,
  disabled = false,
  onChange,
  onCompositionChange,
  onKeyDown,
  onPasteFiles,
  onPasteImages,
  onPasteLongText,
  onOpenLongTextPreview,
  onAtMentionChange,
  onSlashCommandChange,
  slashCommands,
  className = '',
  focusRef,
  selectionRef,
}) => {
  const labelsRef = useRef({ placeholder, ariaLabel, suggestionListId, suggestionActiveId });
  labelsRef.current = { placeholder, ariaLabel, suggestionListId, suggestionActiveId };
  const mountRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<{
    liveText: () => string;
    getMarkdown: () => string;
    setMarkdown: (markdown: string, options?: SetMarkdownOptions) => void;
    focus: () => void;
    destroy: () => void;
    setLabels: InlineEditorHandle['setLabels'];
    refreshSlashTokens: () => void;
    getSelectionMarkdown: () => { text: string; start: number; end: number } | null;
    isCaretAtEnd: () => boolean;
    replaceSelection: (text: string, range?: { start: number; end: number }) => void;
    replaceRange: (from: number, to: number, text: string) => void;
    insertQuoteChip: (quote: QuoteChipInput) => void;
  } | null>(null);
  const lastSyncedRef = useRef<string>(value);
  const lastSessionKeyRef = useRef<string | null>(sessionKey);
  const valueRef = useRef<string>(value);
  valueRef.current = value;
  const pendingValueRef = useRef<string | null>(null);
  const pendingResetHistoryRef = useRef<boolean>(false);
  const onChangeRef = useRef(onChange);
  const compositionChangeRef = useRef(onCompositionChange);
  compositionChangeRef.current = onCompositionChange;
  onChangeRef.current = onChange;
  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;
  const onPasteFilesRef = useRef(onPasteFiles);
  onPasteFilesRef.current = onPasteFiles;
  const onPasteImagesRef = useRef(onPasteImages);
  onPasteImagesRef.current = onPasteImages;
  const onPasteLongTextRef = useRef(onPasteLongText);
  onPasteLongTextRef.current = onPasteLongText;
  const onOpenLongTextPreviewRef = useRef(onOpenLongTextPreview);
  onOpenLongTextPreviewRef.current = onOpenLongTextPreview;
  const onAtMentionChangeRef = useRef(onAtMentionChange);
  onAtMentionChangeRef.current = onAtMentionChange;
  const onSlashCommandChangeRef = useRef(onSlashCommandChange);
  onSlashCommandChangeRef.current = onSlashCommandChange;
  const suffixRef = useRef(predictionSuffix);
  suffixRef.current = predictionSuffix;
  const slashCommandsRef = useRef(slashCommands);
  slashCommandsRef.current = slashCommands;

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let cancelled = false;

    void (async () => {
      const { createInlineEditor } = await import(
        '@renderer/components/chat/inline-markdown-editor'
      );
      if (cancelled) return;
      const { placeholder, ariaLabel } = labelsRef.current;
      const editor = createInlineEditor({
        mount,
        initialMarkdown: valueRef.current,
        placeholder,
        ariaLabel,
        onChange: (markdown) => {
          lastSyncedRef.current = markdown;
          onChangeRef.current(markdown);
        },
        onKeyDown: (event) => onKeyDownRef.current(event),
        onCompositionChange: (active) => compositionChangeRef.current?.(active),
        get onPasteFiles() {
          return onPasteFilesRef.current;
        },
        onPasteImages: (files) => onPasteImagesRef.current?.(files),
        onPasteLongText: onPasteLongTextRef.current
          ? (text) => onPasteLongTextRef.current?.(text)
          : undefined,
        onOpenLongTextPreview: (chip) => onOpenLongTextPreviewRef.current?.(chip),
        onAtMentionChange: (range) => onAtMentionChangeRef.current?.(range),
        onSlashCommandChange: (range) => onSlashCommandChangeRef.current?.(range),
        predictionSuffix: () => suffixRef.current,
        slashCommands: () => slashCommandsRef.current,
      });
      editorRef.current = editor;
      editor.setLabels(placeholder, ariaLabel, labelsRef.current.suggestionListId, labelsRef.current.suggestionActiveId);
      lastSyncedRef.current = valueRef.current;
      const pending = pendingValueRef.current;
      const pendingReset = pendingResetHistoryRef.current;
      pendingValueRef.current = null;
      pendingResetHistoryRef.current = false;
      if (pending !== null && editor.getMarkdown() !== pending) {
        editor.setMarkdown(pending, { resetHistory: pendingReset });
        lastSyncedRef.current = pending;
      }
      if (focusRef) {
        focusRef.current = {
          focus: () => editor.focus(),
          clear: () => {
            editor.setMarkdown('', { resetHistory: true });
            lastSyncedRef.current = '';
            editor.focus();
          },
          replaceRange: (from, to, text) => editor.replaceRange(from, to, text),
          insertQuoteChip: (quote) => editor.insertQuoteChip(quote),
        };
      }
      if (selectionRef) {
        selectionRef.current = {
          text: '',
          start: 0,
          end: 0,
          replace: (text: string, range?: { start: number; end: number }) =>
            editor.replaceSelection(text, range),
          liveText: () => editor.liveText(),
          getSelection: () => editor.getSelectionMarkdown(),
          isCaretAtEnd: editor.isCaretAtEnd,
        };
      }
    })();

    return () => {
      cancelled = true;
      editorRef.current?.destroy();
      editorRef.current = null;
      if (focusRef) focusRef.current = null;
      if (selectionRef) selectionRef.current = null;
    };
  }, []);

  useEffect(() => {
    editorRef.current?.setLabels(placeholder, ariaLabel, suggestionListId, suggestionActiveId);
  }, [placeholder, ariaLabel, suggestionListId, suggestionActiveId]);

  useEffect(() => {
    editorRef.current?.refreshSlashTokens();
  }, [slashCommands, predictionSuffix]);

  // 外部值变化（切换会话重置历史；同会话润色/语音填入保留 Ctrl+Z 撤销栈）。
  useEffect(() => {
    const sessionChanged = sessionKey !== lastSessionKeyRef.current;
    lastSessionKeyRef.current = sessionKey;
    const editor = editorRef.current;
    if (!editor) {
      pendingValueRef.current = value;
      pendingResetHistoryRef.current = sessionChanged;
      return;
    }
    if (!sessionChanged && value === lastSyncedRef.current) return;
    if (!sessionChanged && editor.getMarkdown() === value) {
      lastSyncedRef.current = value;
      return;
    }
    editor.setMarkdown(value, { resetHistory: sessionChanged });
    lastSyncedRef.current = value;
  }, [value, sessionKey]);

  // 选区变化时更新 selectionRef，供润色读取。
  useEffect(() => {
    if (!selectionRef) return;
    const timer = window.setInterval(() => {
      const editor = editorRef.current;
      if (!editor) return;
      const selection = editor.getSelectionMarkdown();
      if (selection) {
        selectionRef.current = {
          text: selection.text,
          start: selection.start,
          end: selection.end,
          replace: (text: string, range?: { start: number; end: number }) =>
            editor.replaceSelection(text, range),
          liveText: () => editor.liveText(),
          getSelection: () => editor.getSelectionMarkdown(),
          isCaretAtEnd: editor.isCaretAtEnd,
        };
      } else if (selectionRef.current) {
        // 没有选区：只清掉选区信息，liveText 必须留着（Enter 发送依赖它）。
        selectionRef.current = {
          text: '',
          start: 0,
          end: 0,
          replace: (text: string, range?: { start: number; end: number }) =>
            editor.replaceSelection(text, range),
          liveText: () => editor.liveText(),
          getSelection: () => editor.getSelectionMarkdown(),
          isCaretAtEnd: editor.isCaretAtEnd,
        };
      }
    }, 250);
    return () => window.clearInterval(timer);
  }, [selectionRef]);

  return (
    <div
      ref={mountRef}
      className={[
        'w-full px-1 py-0.5 text-[length:var(--fs-base)] leading-[var(--lh-base)] text-[var(--text-primary)]',
        'max-h-[240px] overflow-y-auto thin-scrollbar',
        disabled ? 'opacity-60 pointer-events-none' : '',
        className,
      ].join(' ')}
      aria-disabled={disabled}
      data-placeholder={placeholder}
    />
  );
};
