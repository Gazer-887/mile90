import React, { useEffect, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { ExternalLink, FileSpreadsheet, FileText, Loader2, Presentation } from 'lucide-react';
import type { WorkbenchOfficePreviewResult } from '@shared/contracts';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { formatBytes } from '@renderer/utils/format';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';

export interface OfficePreviewViewProps {
  sessionId: string;
  filePath: string;
  sizeBytes?: number;
  onOpenExternal?: () => void;
}

export const OfficePreviewView: React.FC<OfficePreviewViewProps> = ({
  sessionId,
  filePath,
  sizeBytes,
  onOpenExternal,
}) => {
  const { t } = useI18n();
  const [data, setData] = useState<WorkbenchOfficePreviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);

  const name = filePath.split(/[\\/]/u).pop() || filePath;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    setActiveSheetIdx(0);

    const bridge = getBridgeOrNull();
    if (!bridge?.workbenchPreviewOffice) {
      setLoading(false);
      setError(new Error(t('workbench.officePreviewUnavailable')));
      return;
    }

    void bridge
      .workbenchPreviewOffice({ sessionId, targetPath: filePath })
      .then((res) => {
        if (cancelled) return;
        setData(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [sessionId, filePath]);

  const handleOpenExternal = async () => {
    if (onOpenExternal) {
      onOpenExternal();
      return;
    }
    try {
      const bridge = getBridgeOrNull();
      if (!bridge?.workbenchOpenExternalPath) {
        throw new Error(t('workbench.openFileFailed'));
      }
      await bridge.workbenchOpenExternalPath({ sessionId, targetPath: filePath });
    } catch (err) {
      setError(err);
    }
  };

  const displaySize = data?.sizeBytes ?? sizeBytes;

  return (
    <div className="h-full w-full flex flex-col min-h-0 bg-[var(--bg-island)]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="truncate font-medium text-[var(--text-primary)]" title={filePath}>
            {name}
          </span>
          {displaySize !== undefined ? (
            <span className="text-[var(--text-muted)] shrink-0 tabular-nums">
              {formatBytes(displaySize)}
            </span>
          ) : null}
          {data?.format !== 'legacy' ? (
            <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-island)] text-[var(--text-secondary)] text-[11px] font-medium shrink-0">
              {t('workbench.readOnlyPreview')}
            </span>
          ) : null}
        </div>
        <Button
          size="sm"
          variant="secondary"
          aria-label={t('workbench.openInSystemApp')}
          leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
          onClick={() => void handleOpenExternal()}
        >
          {t('workbench.openInSystemApp')}
        </Button>
      </div>

      {error ? (
        <div className="p-3 shrink-0">
          <ErrorBanner error={error} onDismiss={() => setError(null)} />
        </div>
      ) : null}

      {loading ? (
        <div className="flex-1 flex items-center justify-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          <Loader2 className="icon-16 animate-spin" aria-hidden="true" />
          {t('workbench.previewLoading')}
        </div>
      ) : null}

      {!loading && data ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          {data.truncated ? (
            <div className="px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-muted)] border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/30 shrink-0">
              {t('workbench.officePartial')}
            </div>
          ) : null}

          {data.format === 'docx' ? (
            <div className="flex-1 min-h-0 overflow-y-auto thin-scrollbar p-5">
              <div className="max-w-3xl mx-auto space-y-3 text-[length:var(--fs-sm)] text-[var(--text-primary)] leading-relaxed">
                {(data.docx?.blocks ?? []).length === 0 ? (
                  <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)] text-center py-8">
                    {t('workbench.officeNothingToPreview')}
                  </div>
                ) : (
                  (data.docx?.blocks ?? []).map((block, idx) => {
                    if (block.kind === 'heading') {
                      const lvl = Math.min(Math.max(block.level ?? 1, 1), 6);
                      const cls =
                        lvl === 1
                          ? 'text-lg font-semibold pt-2'
                          : lvl === 2
                            ? 'text-base font-semibold pt-1.5'
                            : 'text-sm font-medium pt-1';
                      return (
                        <div key={idx} className={cls}>
                          {block.text}
                        </div>
                      );
                    }
                    if (block.kind === 'table' && block.rows) {
                      return (
                        <div key={idx} className="overflow-x-auto border border-[var(--border-hairline)] rounded-[var(--radius-control)]">
                          <table className="w-full border-collapse text-[length:var(--fs-xs)]">
                            <tbody>
                              {block.rows.map((row, rIdx) => (
                                <tr
                                  key={rIdx}
                                  className="border-b border-[var(--border-hairline)] last:border-b-0"
                                >
                                  {row.map((cell, cIdx) => (
                                    <td
                                      key={cIdx}
                                      className="px-2.5 py-1.5 border-r border-[var(--border-hairline)] last:border-r-0 align-top"
                                    >
                                      {cell}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      );
                    }
                    return (
                      <p key={idx} className="whitespace-pre-wrap break-words">
                        {block.text}
                      </p>
                    );
                  })
                )}
              </div>
            </div>
          ) : null}

          {data.format === 'xlsx' ? (() => {
            const sheets = data.xlsx?.sheets ?? [];
            const current = sheets[activeSheetIdx] ?? sheets[0] ?? null;
            return (
              <div className="flex-1 min-h-0 flex flex-col">
                {sheets.length > 0 ? (
                  <div
                    role="tablist"
                    aria-label={t('workbench.officeSheetSwitcher')}
                    className="flex items-center gap-1 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] overflow-x-auto no-scrollbar-x shrink-0"
                    onWheel={handleHorizontalWheel}
                    onKeyDown={(event) => {
                      const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
                      if (!delta || event.target === event.currentTarget) return;
                      event.preventDefault();
                      const index = (activeSheetIdx + sheets.length + delta) % sheets.length;
                      setActiveSheetIdx(index);
                      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')[index]?.focus();
                    }}
                  >
                    <FileSpreadsheet className="icon-14 text-[var(--text-muted)] mr-1 shrink-0" aria-hidden="true" />
                    {sheets.map((sheet, idx) => {
                      const active = idx === activeSheetIdx;
                      return (
                        <button
                          key={sheet.name}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          tabIndex={active ? 0 : -1}
                          aria-label={t('workbench.officeSheetNamed', { name: sheet.name })}
                          onClick={() => setActiveSheetIdx(idx)}
                          className={[
                            'px-2.5 py-1 rounded-[var(--radius-control)] text-[length:var(--fs-xs)] cursor-pointer shrink-0 transition-colors',
                            active
                              ? 'bg-[var(--bg-island)] border border-[var(--border-hairline)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-control)]'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                          ].join(' ')}
                        >
                          {sheet.name}
                        </button>
                      );
                    })}
                    {current ? (
                      <span className="ml-auto text-[length:var(--fs-xs)] text-[var(--text-muted)] shrink-0 tabular-nums">
                        {t('workbench.rowCount', { count: current.totalRows })}
                        {current.truncated ? t('workbench.previewTruncated') : ''}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                <div className="flex-1 min-h-0 overflow-auto thin-scrollbar">
                  {current && current.rows.length > 0 ? (
                    <table className="w-full border-collapse text-left text-[length:var(--fs-xs)]">
                      <tbody>
                        {current.rows.map((row, rIdx) => (
                          <tr
                            key={rIdx}
                            className={[
                              'border-b border-[var(--border-hairline)]',
                              rIdx === 0
                                ? 'bg-[var(--bg-subtle)] font-medium text-[var(--text-primary)]'
                                : 'hover:bg-[var(--bg-subtle)]/40 text-[var(--text-primary)]',
                            ].join(' ')}
                          >
                            <td className="px-2 py-1 text-[var(--text-muted)] border-r border-[var(--border-hairline)] w-10 text-right tabular-nums select-none">
                              {rIdx + 1}
                            </td>
                            {row.map((cell, cIdx) => (
                              <td
                                key={cIdx}
                                className="px-2.5 py-1 border-r border-[var(--border-hairline)] last:border-r-0 max-w-[280px] truncate"
                                title={cell}
                              >
                                {cell}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div className="p-6 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                      {t('workbench.officeEmptySheet')}
                    </div>
                  )}
                </div>
              </div>
            );
          })() : null}

          {data.format === 'pptx' ? (
            <div className="flex-1 min-h-0 overflow-y-auto thin-scrollbar p-4">
              <div className="max-w-3xl mx-auto space-y-3">
                {(data.pptx?.slides ?? []).length === 0 ? (
                  <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)] text-center py-8">
                    {t('workbench.officeNothingToPreview')}
                  </div>
                ) : (
                  (data.pptx?.slides ?? []).map((slide) => (
                    <div
                      key={slide.index}
                      className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 p-4 space-y-2"
                    >
                      <div className="flex items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                        <Presentation className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                        <span>
                          {t('workbench.officeSlideNumber', { index: slide.index })}{slide.title ? ` · ${slide.title}` : ''}
                        </span>
                      </div>
                      {slide.paragraphs.length > 0 ? (
                        <ul className="space-y-1 pl-5 list-disc text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                          {slide.paragraphs.map((p, pIdx) => (
                            <li key={pIdx} className="whitespace-pre-wrap break-words">
                              {p}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                          {t('workbench.officeNoBody')}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : null}

          {data.format === 'legacy' ? (
            <div className="flex-1 flex items-center justify-center p-6">
              <div className="w-full max-w-[420px] rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-5 flex flex-col items-center text-center gap-3">
                <div className="w-10 h-10 rounded-full bg-[var(--bg-island)] border border-[var(--border-hairline)] flex items-center justify-center text-[var(--text-secondary)]">
                  <FileText className="icon-20" aria-hidden="true" />
                </div>
                <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                  {t('workbench.officeLegacyUnsupported')}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};
