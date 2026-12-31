import { useI18n } from '@renderer/i18n';
import { useRef, useState } from 'react';
import { Paperclip, Pin, StickyNote } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { Popover } from '@renderer/components/ui/Popover';
import type {
  ScratchpadAttachmentNote,
  useScratchpad,
} from '@renderer/hooks/useScratchpad';

/**
 * 顶栏迷你速记浮贴（M12-2 / P2-D）。
 *
 * 为什么顶栏也要有入口：便签墙在侧栏舞台里，但用户「突然想到一件事」的时刻
 * 往往正盯着对话——切舞台会把当前上下文整个换掉。
 *
 * `collisionPadding` 防压住窗口顶部 40px 拖拽带：浮贴贴边时会被拖拽带盖住，
 * 用户就拖不动窗口了。
 *
 * 「填入当前输入框」走 `onFillDraft`：由调用方用 `decodeComposerDraft` /
 * `encodeComposerDraft` **追加**到现有草稿，不抹掉既有胶囊。
 */
export function QuickNotePopover({
  scratchpad,
  onFillDraft,
  canFillDraft,
  controlledOpen,
  onOpenChange,
  onSetGoal,
  onAttachNote,
}: {
  scratchpad: ReturnType<typeof useScratchpad>;
  /** 把便签内容追加进当前输入框草稿（不覆盖既有内容）。 */
  onFillDraft?: (content: string) => void;
  /** 无活跃会话时禁用：没有「当前输入框」可填。 */
  canFillDraft?: boolean;
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSetGoal?: (objective: string) => Promise<void>;
  /** 把便签作为附件导入当前会话；未传 = 没有可接收的会话，按钮禁用并提示。 */
  onAttachNote?: (note: ScratchpadAttachmentNote) => void;
}) {
  const { t } = useI18n();
  const { available, notes, create, update, saving } = scratchpad;
  const [localOpen, setLocalOpen] = useState(false);
  const [draft, setDraftState] = useState('');
  const draftRef = useRef('');
  const open = controlledOpen ?? localOpen;
  const setOpen = onOpenChange ?? setLocalOpen;

  if (!available) return null;

  const setDraft = (value: string) => {
    draftRef.current = value;
    setDraftState(value);
  };

  const pinnedNotes = notes.filter((note) => note.pinned && note.content.trim().length > 0).slice(0, 3);

  const finishSubmission = (submittedText: string) => {
    const current = draftRef.current;
    if (current === submittedText) {
      setDraft('');
      setOpen(false);
    } else if (current.startsWith(submittedText)) {
      setDraft(current.slice(submittedText.length).trimStart());
    }
  };

  /**
   * 保存当前草稿并返回真实落库的便签。
   *
   * R46 B#20：回执返回时不能无条件清空/关窗。保存期间用户可能继续打字，
   * 因此拿提交时的快照和**最新**草稿比对：完全一致才清空关窗；
   * 若只是在快照后面续写，只移除已提交前缀并保持浮层；若改写则原样保留。
   */
  const saveDraft = async (): Promise<ScratchpadAttachmentNote | null> => {
    const submittedText = draftRef.current;
    const submitted = submittedText.trim();
    if (submitted.length === 0) return null;
    // 有空的最近便签就续写；否则新建。不悄悄并进有内容的旧便签，
    // 用户在速记里写的是新想法，合并会让人找不到自己刚写的字。
    const latest = notes[0];
    const saved = latest && latest.content.trim().length === 0
      ? await update(latest.id, { content: submitted })
      : await create({ content: submitted });
    finishSubmission(submittedText);
    return saved ? { id: saved.id, content: saved.content, color: saved.color } : null;
  };

  const attach = (note: ScratchpadAttachmentNote) => {
    onAttachNote?.(note);
  };

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="end"
      sideOffset={8}
      collisionPadding={44}
      ariaLabel={t('workbench.quickNoteTitle')}
      trigger={
        <IconButton label={t('workbench.quickNoteTitle')} size="sm" className="shrink-0 @max-[540px]/chat-header:w-7 @max-[540px]/chat-header:h-7">
          <StickyNote className="icon-18" aria-hidden="true" />
        </IconButton>
      }
      className="w-[min(320px,calc(100vw-24px))] rounded-[var(--radius-panel)] p-2.5 shadow-[var(--shadow-popover)]"
    >
      <div className="flex flex-col gap-2">
        {pinnedNotes.length > 0 ? (
          <div className="flex flex-col gap-1" aria-label={t('workbench.quickNotePinned')}>
            <div className="flex items-center gap-1 px-0.5 text-[length:var(--fs-count)] font-medium text-[var(--text-muted)]">
              <Pin className="icon-12" fill="currentColor" aria-hidden="true" />
              {t('workbench.quickNotePinned')}
            </div>
            {pinnedNotes.map((note) => (
              <div
                key={note.id}
                title={note.content}
                className={[
                  // 同步恒定物理纸色（3.0-R2-5）：速记里贴出的置顶便签也必须是一张亮纸，
                  // 不能退回成第二个灰岛——否则同一张便签在墙上是纸、在这里是面板。
                  'note-paper note-strip-paper',
                  `note-${note.color}`,
                ].join(' ')}
              >
                <span className="min-w-0 flex-1 line-clamp-2 text-[length:var(--fs-xs)]">
                  {note.content}
                </span>
                <span title={onAttachNote ? undefined : t('workbench.quickNoteAttachUnavailable')} className="inline-flex shrink-0">
                  <IconButton
                    label={t('workbench.quickNoteAttach')}
                    size="sm"
                    className="h-6 w-6"
                    disabled={!onAttachNote}
                    onClick={() => attach({ id: note.id, content: note.content, color: note.color })}
                  >
                    <Paperclip className="icon-12" aria-hidden="true" />
                  </IconButton>
                </span>
              </div>
            ))}
          </div>
        ) : null}

        <textarea
          className="min-h-[72px] w-full resize-none rounded-[var(--radius-control)] border border-[var(--note-butter-muted)] bg-[var(--note-butter-bg)] p-2 text-[length:var(--fs-sm)] text-[var(--note-butter-fg)] placeholder:text-[var(--note-butter-muted)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]"
          value={draft}
          placeholder={t('workbench.scratchpadPlaceholder')}
          aria-label={t('workbench.quickNoteContent')}
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            disabled={!onSetGoal || !draft.trim() || saving}
            title={onSetGoal ? undefined : t('workbench.quickNoteGoalUnavailable')}
            onClick={() => {
              if (!onSetGoal) return;
              const submittedText = draftRef.current;
              void onSetGoal(submittedText.trim()).then(() => finishSubmission(submittedText), () => undefined);
            }}
          >
            {t('workbench.quickNoteSetGoal')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={draft.trim().length === 0 || !canFillDraft}
            title={canFillDraft ? undefined : t('workbench.quickNoteDraftUnavailable')}
            onClick={() => {
              onFillDraft?.(draft);
              setDraft('');
              setOpen(false);
            }}
          >
            {t('workbench.quickNoteFillDraft')}
          </Button>
          <span title={onAttachNote ? undefined : t('workbench.quickNoteAttachUnavailable')} className="inline-flex">
            <Button
              size="sm"
              variant="ghost"
              disabled={!onAttachNote || draft.trim().length === 0 || saving}
              onClick={() => { void saveDraft().then((note) => { if (note) attach(note); }); }}
            >
              {t('workbench.quickNoteAttach')}
            </Button>
          </span>
          <Button size="sm" disabled={saving || draft.trim().length === 0} onClick={() => void saveDraft()}>
            {t('workbench.quickNoteSave')}
          </Button>
        </div>
      </div>
    </Popover>
  );
}
