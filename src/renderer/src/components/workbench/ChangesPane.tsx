import type { TranslationKey } from '@shared/i18n/index.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { FileDiff, RefreshCw, ShieldCheck } from 'lucide-react';
import type { FileChange } from '@shared/contracts';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { requireBridge } from '@renderer/services/host-bridge';
import { extractBaseName, extractDirPath } from '@renderer/utils/format';

export interface ChangesPaneProps {
  sessionId: string;
  sessionFileChanges?: FileChange[];
  selectedFilePath?: string | null;
  selectedChangeId?: string | null;
  /** 返回宿主确认的新记录，供当前更改面板更新。 */
  onRestoreChange?: (change: FileChange) => Promise<FileChange | undefined>;
  /** 正在恢复的改动 id（禁用按钮防重复点）。 */
  restoringChangeId?: string | null;
  /** 打开绑定当前主会话的代码审查页签。 */
  onOpenReview?: () => void;
}

const EMPTY_FILE_CHANGES: FileChange[] = [];

const OP_LABELS: Record<FileChange['operation'], Extract<TranslationKey, 'workbench.changeCreate' | 'workbench.changeModify' | 'workbench.deleteAction' | 'workbench.renameAction'>> = {
  create: 'workbench.changeCreate',
  modify: 'workbench.changeModify',
  delete: 'workbench.deleteAction',
  rename: 'workbench.renameAction',
};

export const ChangesPane: React.FC<ChangesPaneProps> = ({
  sessionId,
  sessionFileChanges = EMPTY_FILE_CHANGES,
  selectedFilePath,
  selectedChangeId,
  onRestoreChange,
  restoringChangeId = null,
  onOpenReview,
}) => {
  const { t } = useI18n();
  const [changes, setChanges] = useState<FileChange[]>(sessionFileChanges);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const diffRequestVersion = useRef(0);
  const [isWideContainer, setIsWideContainer] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        setIsWideContainer(entry.contentRect.width >= 520);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const loadDiffs = useCallback(async () => {
    const version = ++diffRequestVersion.current;
    setLoading(true);
    setError(null);
    try {
      const bridge = requireBridge();
      const rows = await bridge.workbenchGetDiff({ sessionId });
      if (version === diffRequestVersion.current) setChanges(rows);
    } catch (err) {
      if (version === diffRequestVersion.current) setError(err);
    } finally {
      if (version === diffRequestVersion.current) setLoading(false);
    }
  }, [sessionId]);

  const restoreChange = async (change: FileChange) => {
    if (change.sessionId !== sessionId) return;
    const restored = await onRestoreChange?.(change);
    if (restored?.sessionId !== sessionId) return;
    // 较早发出的刷新可能仍在途中，保留已确认的恢复记录。
    diffRequestVersion.current += 1;
    setLoading(false);
    setChanges((current) => [restored, ...current.filter((item) => item.id !== restored.id)]);
  };

  useEffect(() => {
    setChanges(sessionFileChanges);
  }, [sessionFileChanges]);

  useEffect(() => {
    void loadDiffs();
    return () => {
      diffRequestVersion.current += 1;
    };
  }, [loadDiffs]);

  useEffect(() => {
    setActiveId(null);
  }, [selectedFilePath, selectedChangeId]);

  const activeChange = changes.find((c) => c.id === activeId)
    ?? changes.find((c) => c.id === selectedChangeId)
    ?? changes.findLast((c) => c.path === selectedFilePath)
    ?? changes[0]
    ?? null;

  return (
    <div ref={containerRef} className="h-full flex flex-col min-h-0">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-muted)] shrink-0">
        <span className="min-w-0 truncate">{t('workbench.changesCount', { count: changes.length })}</span>
        <div className="flex shrink-0 items-center gap-1">
          {onOpenReview ? (
            <Button
              size="sm"
              variant="ghost"
              leftIcon={<ShieldCheck className="icon-14 shrink-0" aria-hidden="true" />}
              title={t('workbench.reviewOpenAction')}
              onClick={onOpenReview}
            >
              {t('workbench.reviewOpenAction')}
            </Button>
          ) : null}
          <IconButton label={t('workbench.changesRefresh')} size="sm" className="w-7 h-7" onClick={() => void loadDiffs()}>
            <RefreshCw className={`icon-14 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      {error ? (
        <div className="p-2.5 border-b border-[var(--border-hairline)]">
          <ErrorBanner error={error} />
        </div>
      ) : null}

      {changes.length === 0 ? (
        <div className="flex-1 flex items-center justify-center p-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.changesEmpty')}
        </div>
      ) : (
        <div className={`flex-1 min-h-0 flex ${isWideContainer ? 'flex-row' : 'flex-col'}`}>
          <div
            className={[
              'overflow-y-auto thin-scrollbar p-1.5 space-y-0.5',
              isWideContainer
                ? 'w-[40%] min-w-[160px] max-w-[280px] border-r border-[var(--border-hairline)]'
                : 'max-h-[40%] border-b border-[var(--border-hairline)]',
            ].join(' ')}
          >
            {changes.map((fc) => {
              const selected = activeChange?.id === fc.id;
              return (
                <button
                  key={fc.id}
                  type="button"
                  title={fc.path}
                  onClick={() => setActiveId(fc.id)}
                  className={[
                    'w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-control)] text-left text-[length:var(--fs-xs)] cursor-pointer',
                    selected
                      ? 'bg-[var(--bg-active)] text-[var(--text-primary)] font-medium'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  ].join(' ')}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <FileDiff
                      className="icon-14 shrink-0 text-[var(--status-readonly)]"
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <div className="truncate">{extractBaseName(fc.path)}</div>
                      <div className="truncate text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                        {t(OP_LABELS[fc.operation])} · {extractDirPath(fc.path) || '.'}
                      </div>
                    </div>
                  </div>
                  <span className="font-[family-name:var(--font-mono)] shrink-0">
                    <span className="text-[var(--diff-add)]">
                      {fc.addedLines === null ? '+—' : `+${fc.addedLines}`}
                    </span>{' '}
                    <span className="text-[var(--diff-del)]">
                      {fc.removedLines === null ? '-—' : `-${fc.removedLines}`}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex-1 min-w-0 min-h-0 flex flex-col">
            {activeChange ? (
              <>
                <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-muted)] shrink-0">
                  <span className="truncate font-[family-name:var(--font-mono)]" title={activeChange.path}>
                    {activeChange.path}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <span>{t(OP_LABELS[activeChange.operation])}</span>
                    {onRestoreChange ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={restoringChangeId !== null}
                        title={t('workbench.changesRestoreHint')}
                        onClick={() => void restoreChange(activeChange)}
                      >
                        {restoringChangeId === activeChange.id ? t('workbench.changesRestoring') : t('workbench.changesRestore')}
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div className="flex-1 min-h-0 overflow-auto thin-scrollbar p-2 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] leading-[1.55]">
                  {activeChange.isBinary ? (
                    <div className="p-2 text-[var(--text-muted)]">{t('workbench.changesBinary')}</div>
                  ) : !activeChange.patch ? (
                    <div className="p-2 text-[var(--text-muted)]">{t('workbench.changesMissingPatch')}</div>
                  ) : (
                    activeChange.patch.split(/\r?\n/).map((line, i) => {
                      const isAdd = line.startsWith('+') && !line.startsWith('+++');
                      const isDel = line.startsWith('-') && !line.startsWith('---');
                      const isHunk = line.startsWith('@@');
                      return (
                        <div
                          key={i}
                          className={[
                            'px-2 whitespace-pre',
                            isAdd
                              ? 'text-[var(--diff-add)] bg-[var(--diff-add)]/8'
                              : isDel
                                ? 'text-[var(--diff-del)] bg-[var(--diff-del)]/8'
                                : isHunk
                                  ? 'text-[var(--status-readonly)]'
                                  : 'text-[var(--text-primary)]',
                          ].join(' ')}
                        >
                          {line || ' '}
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
};
