import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, HelpCircle } from 'lucide-react';
import type { UserQuestion, UserQuestionRequest } from '@shared/contracts';
import { Button } from '@renderer/components/ui/Button';
import type { PluginSummary } from '@shared/plugin';
import { fetchVoiceEngineStatus } from '@renderer/services/composer-host';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { ComposerVoiceButton } from './ComposerVoiceButton';
import { VoicePanel } from './VoicePanel';

export function questionVoiceEnabled(plugins: readonly PluginSummary[]): boolean {
  return plugins.some((p) => p.manifest.id === 'voice-input' && p.enabled && !p.loadError && p.trustState !== 'revoked');
}

export interface QuestionCardProps {
  voiceEnabled?: boolean;
  checkVoiceInstalled?: () => Promise<boolean>;
  onRequestVoiceInstall?: () => void;
  request: UserQuestionRequest;
  onRespond: (
    requestId: string,
    answers: Record<string, string>,
    cancelled?: boolean,
  ) => Promise<void>;
}

/** 单选题点选后自动翻页的停顿：留出「已选中」的视觉确认时间。 */
const AUTO_ADVANCE_MS = 180;

const OPTION_BASE_CLASS =
  'question-option flex items-start gap-2.5 w-full text-left px-3 py-2 rounded-[var(--radius-control)] border transition-[background-color,border-color,box-shadow] duration-[var(--duration-micro)]';

/**
 * 问答卡片：模型提问 → 用户点选 → 答案作为工具结果回到同一轮。
 *
 * 设计口径：
 * - 每次只展示当前 1 道题（分页单题），保住上方对话上下文不被长卡挤掉。
 * - 单选题点选后约 180ms 自动翻到下一页；多选题手点「下一题 / 提交」。
 * - 自定义入口常驻为与选项同宽同字号的直输行，不再是 12px 隐藏下划线链接。
 * - 未作答的问题在提交时如实留空（模型侧会收到「跳过 N 个」的说明），
 *   不替用户编造偏好。
 * - 全部问题答完或主动跳过都能提交；跳过不等于拒绝。
 */
export const QuestionCard: React.FC<QuestionCardProps> = (props) => (
  <QuestionSession key={props.request.id} {...props} />
);

const QuestionSession: React.FC<QuestionCardProps> = ({
  request, onRespond, voiceEnabled = false, checkVoiceInstalled, onRequestVoiceInstall,
}) => {
  useI18n();
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [otherText, setOtherText] = useState<Record<string, string>>({});
  const [pageIndex, setPageIndex] = useState(0);
  const [pendingAdvance, setPendingAdvance] = useState<{ token: number; targetPage: number } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const prevPageRef = useRef(0);
  const advanceTokenRef = useRef(0);

  const total = request.questions.length;
  const currentIndex = Math.min(pageIndex, Math.max(0, total - 1));
  const currentQuestion = request.questions[currentIndex];
  const isLastPage = currentIndex >= total - 1;

  const [voiceNoticeOpen, setVoiceNoticeOpen] = useState(false);
  const [cancelSignal, setCancelSignal] = useState(0);
  const target = `${request.id}:${currentIndex}:${currentQuestion?.question}`;
  const cancelVoice = useRef<(() => void) | null>(null);
  const voiceSessionRef = useRef({ epoch: 0, target });
  const canRecord = voiceEnabled && !!currentQuestion && !currentQuestion.choiceOnly;
  useLayoutEffect(() => {
    voiceSessionRef.current.target = target;
    setCancelSignal(voiceSessionRef.current.epoch);
    setVoiceNoticeOpen(false);
    return () => {
      voiceSessionRef.current.epoch++;
      cancelVoice.current?.();
    };
  }, [target, canRecord]);

  const isQuestionAnswered = (q: UserQuestion): boolean => {
    const qPicks = selected[q.question] ?? [];
    const qOther = q.choiceOnly ? '' : (otherText[q.question] ?? '').trim();
    return qPicks.length > 0 || qOther.length > 0;
  };

  const answeredCount = useMemo(
    () =>
      request.questions.filter((q) => {
        const qPicks = selected[q.question] ?? [];
        const qOther = q.choiceOnly ? '' : (otherText[q.question] ?? '').trim();
        return qPicks.length > 0 || qOther.length > 0;
      }).length,
    [request.questions, selected, otherText],
  );

  // 单选自动翻页：挂带序号的目标页，取消选择或改选会重置/取消，卸载时清理定时器。
  useEffect(() => {
    if (!pendingAdvance) return undefined;
    const { targetPage } = pendingAdvance;
    const timer = window.setTimeout(() => {
      setPendingAdvance(null);
      setPageIndex(Math.min(targetPage, Math.max(0, total - 1)));
    }, AUTO_ADVANCE_MS);
    return () => window.clearTimeout(timer);
  }, [pendingAdvance, total]);

  // 翻页后若原焦点按钮卸载回落到 body，把焦点留在卡片容器上，确保 1–9 / ←/→ / Enter 连续可用。
  useEffect(() => {
    if (prevPageRef.current === currentIndex) return;
    prevPageRef.current = currentIndex;
    if (typeof document === 'undefined' || !cardRef.current) return;
    const activeEl = document.activeElement;
    if (!activeEl || activeEl === document.body || cardRef.current.contains(activeEl)) {
      cardRef.current.focus?.({ preventScroll: true });
    }
  }, [currentIndex]);

  const toggleOption = (question: UserQuestion, label: string): void => {
    setSelected((prev) => {
      const current = prev[question.question] ?? [];
      if (question.multiSelect) {
        const next = current.includes(label)
          ? current.filter((item) => item !== label)
          : [...current, label];
        return { ...prev, [question.question]: next };
      }
      // 单选：再点一次取消，避免「选了就改不回去」。
      return {
        ...prev,
        [question.question]: current.includes(label) ? [] : [label],
      };
    });
  };

  const pick = (question: UserQuestion, label: string): void => {
    const wasSelected = (selected[question.question] ?? []).includes(label);
    toggleOption(question, label);
    if (!question.multiSelect) {
      if (!wasSelected) {
        // 单选与自定义互斥：选中预设选项时清空自定义草稿，避免提交拼接两个答案。
        setOtherText((prev) => (prev[question.question] ? { ...prev, [question.question]: '' } : prev));
        if (!isLastPage) {
          advanceTokenRef.current += 1;
          setPendingAdvance({ token: advanceTokenRef.current, targetPage: currentIndex + 1 });
        } else {
          setPendingAdvance(null);
        }
      } else {
        // 取消选中时同步取消尚未触发的自动翻页。
        setPendingAdvance(null);
      }
    }
  };

  const goTo = (index: number): void => {
    setPendingAdvance(null);
    setPageIndex(Math.min(Math.max(index, 0), Math.max(0, total - 1)));
  };

  const submit = async (cancelled: boolean): Promise<void> => {
    setPendingAdvance(null);
    voiceSessionRef.current.epoch++;
    cancelVoice.current?.();
    setCancelSignal(voiceSessionRef.current.epoch);
    setVoiceNoticeOpen(false);
    setSubmitting(true);
    setSubmitError(null);
    try {
      if (cancelled) {
        await onRespond(request.id, {}, true);
        return;
      }
      const answers: Record<string, string> = {};
      for (const question of request.questions) {
        const picks = selected[question.question] ?? [];
        const other = question.choiceOnly ? '' : (otherText[question.question] ?? '').trim();
        const parts = [...picks];
        if (other) parts.push(other);
        if (parts.length > 0) answers[question.question] = parts.join('、');
      }
      await onRespond(request.id, answers, false);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : t('team.questionSubmitFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (submitting || voiceNoticeOpen || !currentQuestion) return;
    // 中文/东亚输入法选词期间的 Enter 归输入法，不误触翻页或提交。
    if (event.nativeEvent?.isComposing || event.key === 'Process' || event.keyCode === 229) return;
    const tag = (event.target as HTMLElement | null)?.tagName;
    const inTextInput = tag === 'INPUT' || tag === 'TEXTAREA';
    const key = event.key;
    if (key === 'Enter') {
      // 聚焦在按钮上时交给按钮自身激活，容器不重复触发。
      if (tag === 'BUTTON') return;
      event.preventDefault();
      if (isLastPage) void submit(false);
      else goTo(currentIndex + 1);
      return;
    }
    // 输入框里的方向键与数字键属于光标移动与打字，容器一律让位。
    if (inTextInput) return;
    if (key === 'ArrowLeft') {
      event.preventDefault();
      goTo(currentIndex - 1);
      return;
    }
    if (key === 'ArrowRight') {
      event.preventDefault();
      goTo(currentIndex + 1);
      return;
    }
    if (/^[1-9]$/.test(key)) {
      const option = currentQuestion.options[Number(key) - 1];
      if (!option) return;
      event.preventDefault();
      pick(currentQuestion, option.label);
    }
  };

  if (!currentQuestion) return null;

  const epoch = cancelSignal;
  const appendVoice = (texts: string[]) => {
    const session = voiceSessionRef.current;
    if (epoch !== session.epoch || target !== session.target) return;
    const joined = texts.join(' ').replace(/[\r\n]+/g, ' ').trim();
    if (!joined) return;
    const q = currentQuestion.question;
    setPendingAdvance(null);
    setOtherText((prev) => ({ ...prev, [q]: [prev[q]?.trim(), joined].filter(Boolean).join(' ') }));
    if (!currentQuestion.multiSelect) setSelected((prev) => ({ ...prev, [q]: [] }));
  };

  const picks = selected[currentQuestion.question] ?? [];
  const customValue = currentQuestion.choiceOnly ? '' : (otherText[currentQuestion.question] ?? '');
  const customActive = customValue.trim().length > 0;

  return (
    <div
      ref={cardRef}
      role="region"
      tabIndex={-1}
      aria-label={t('team.questionWaiting')}
      onKeyDown={handleKeyDown}
      className="composer-surface p-3 border-[var(--border-strong)] space-y-2.5 focus:outline-none"
    >
      <div className="flex items-center gap-2">
        <HelpCircle className="icon-18 text-[var(--status-readonly)] shrink-0" aria-hidden="true" />
        <span className="font-semibold text-[length:var(--fs-sm)] text-[var(--text-primary)]">
          {t('team.questionTitle')}
        </span>
        <span
          data-testid="question-page-indicator"
          className="shrink-0 tabular-nums text-[length:var(--fs-xs)] text-[var(--text-muted)]"
        >
          {t('team.questionPage', { current: currentIndex + 1, total })}
        </span>
        {total > 1 ? (
          <span className="ml-auto flex shrink-0 items-center gap-0.5">
            {request.questions.map((question, index) => {
              const answered = isQuestionAnswered(question);
              return (
                <button
                  key={`${index}:${question.question}`}
                  type="button"
                  aria-label={t('team.questionJumpTo', { number: index + 1 })}
                  aria-current={index === currentIndex ? 'true' : undefined}
                  onClick={() => goTo(index)}
                  className="inline-flex items-center justify-center p-1 cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]"
                >
                  <span
                    aria-hidden="true"
                    className={[
                      'size-2 rounded-full transition-[transform,opacity,background-color] duration-[var(--duration-micro)]',
                      index === currentIndex
                        ? 'bg-[var(--accent)] scale-125'
                        : answered
                          ? 'bg-[var(--accent)] opacity-55 hover:opacity-85'
                          : 'bg-[var(--border-strong)] opacity-70 hover:opacity-100',
                    ].join(' ')}
                  />
                </button>
              );
            })}
          </span>
        ) : null}
      </div>

      <fieldset key={currentIndex} className="question-page-enter m-0 p-0 border-0 space-y-1.5">
        <legend className="p-0 text-[length:var(--fs-sm)] text-[var(--text-primary)] font-medium">
          {currentQuestion.header ? (
            <span className="mr-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              [{currentQuestion.header}]
            </span>
          ) : null}
          {currentQuestion.question}
          {currentQuestion.multiSelect ? (
            <span className="ml-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              {t('team.selectMultiple')}
            </span>
          ) : null}
        </legend>

        <div className="grid gap-1.5">
          {currentQuestion.options.map((option, index) => {
            const active = picks.includes(option.label);
            return (
              <button
                key={option.label}
                type="button"
                aria-pressed={active}
                data-option-index={index < 9 ? index + 1 : undefined}
                onClick={() => pick(currentQuestion, option.label)}
                className={[
                  OPTION_BASE_CLASS,
                  'cursor-pointer',
                  active
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]'
                    : 'border-[var(--border-strong)] bg-[var(--bg-island)] hover:border-[var(--accent)] hover:bg-[var(--bg-subtle)]',
                ].join(' ')}
              >
                <span
                  className={[
                    'mt-0.5 shrink-0 w-4 h-4 rounded-full border flex items-center justify-center',
                    active
                      ? 'border-[var(--accent)] bg-[var(--accent)]'
                      : 'border-[var(--border-strong)] bg-[var(--bg-island)]',
                  ].join(' ')}
                  aria-hidden="true"
                >
                  {active ? (
                    <Check className="icon-14 text-[var(--accent-fg)]" aria-hidden="true" />
                  ) : null}
                </span>
                <span className="min-w-0">
                  <span className="block text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                    {option.label}
                  </span>
                  {option.description ? (
                    <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                      {option.description}
                    </span>
                  ) : null}
                  {option.preview ? (
                    <span className="mt-1 block whitespace-pre-wrap rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1 text-[length:var(--fs-count)] font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                      {option.preview}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}

          {currentQuestion.choiceOnly ? null : (
            <div className="flex min-w-0 items-center gap-1.5">
              <label
                className={[
                  OPTION_BASE_CLASS,
                  'min-w-0 flex-1 items-center',
                  customActive
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]'
                    : 'border-[var(--border-strong)] bg-[var(--bg-island)] focus-within:border-[var(--accent)]',
                ].join(' ')}
              >
                <span
                  className={[
                    'shrink-0 w-4 h-4 rounded-full border flex items-center justify-center',
                    customActive
                      ? 'border-[var(--accent)] bg-[var(--accent)]'
                      : 'border-[var(--border-strong)] bg-[var(--bg-island)]',
                  ].join(' ')}
                  aria-hidden="true"
                >
                  {customActive ? (
                    <Check className="icon-14 text-[var(--accent-fg)]" aria-hidden="true" />
                  ) : null}
                </span>
                <span className="shrink-0 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                  {t('team.customOption')}
                </span>
                <input
                  type="text"
                  value={customValue}
                  onFocus={() => setPendingAdvance(null)}
                  onChange={(event) => {
                    const nextValue = event.target.value;
                    setPendingAdvance(null);
                    setOtherText((prev) => ({
                      ...prev,
                      [currentQuestion.question]: nextValue,
                    }));
                    // 单选题键入自定义内容时清掉原预设选中项，避免同时提交两个答案。
                    if (!currentQuestion.multiSelect && nextValue.trim().length > 0) {
                      setSelected((prev) =>
                        prev[currentQuestion.question]?.length
                          ? { ...prev, [currentQuestion.question]: [] }
                          : prev,
                      );
                    }
                  }}
                  placeholder={t('team.customAnswerPlaceholder')}
                  aria-label={t('team.customAnswerFor', { question: currentQuestion.question })}
                  className="min-w-0 flex-1 bg-transparent text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:outline-none"
                />
              </label>
              {canRecord && (
                <ComposerVoiceButton
                  key={target}
                  size="sm"
                  disabled={submitting}
                  cancelRef={cancelVoice}
                  cancelSignal={cancelSignal}
                  checkInstalled={() => {
                    setPendingAdvance(null);
                    return checkVoiceInstalled ? checkVoiceInstalled() : fetchVoiceEngineStatus().then((status) => status.installed);
                  }}
                  onRequestInstall={onRequestVoiceInstall ?? (() => setVoiceNoticeOpen(true))}
                  onSegments={appendVoice}
                />
              )}
            </div>
          )}
        </div>
      </fieldset>

      {total > 1 ? (
        <p className="m-0 text-[length:var(--fs-count)] text-[var(--text-faint)]">
          {t('team.questionKeyboardHint')}
        </p>
      ) : null}

      {canRecord && voiceNoticeOpen && (
        <ModalDialog open onOpenChange={setVoiceNoticeOpen} title={t('chat.composerVoice')} maxWidthClass="max-w-[520px]">
          <VoicePanel onInsertText={(text) => appendVoice([text])} onClose={() => setVoiceNoticeOpen(false)} />
        </ModalDialog>
      )}
      {submitError ? <p role="alert" className="text-[var(--status-danger)]">{submitError}</p> : null}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <Button
          size="sm"
          variant="ghost"
          disabled={submitting}
          onClick={() => void submit(true)}
        >
          {t('team.skip')}
        </Button>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
          {total > 1 ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={submitting || currentIndex === 0}
              leftIcon={<ChevronLeft className="icon-14" aria-hidden="true" />}
              onClick={() => goTo(currentIndex - 1)}
            >
              {t('team.questionPrev')}
            </Button>
          ) : null}
          {isLastPage ? (
            <Button
              size="sm"
              variant="primary"
              disabled={submitting}
              loading={submitting}
              onClick={() => void submit(false)}
            >
              {answeredCount > 0 ? t('team.submitAnswers') : t('team.continueWithoutAnswer')}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              disabled={submitting}
              rightIcon={<ChevronRight className="icon-14" aria-hidden="true" />}
              onClick={() => goTo(currentIndex + 1)}
            >
              {t('team.questionNext')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};
