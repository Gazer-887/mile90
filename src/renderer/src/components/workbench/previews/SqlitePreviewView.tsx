import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { translate } from '@shared/i18n';
import { ChevronLeft, ChevronRight, Database, ExternalLink, Eye, Loader2, ShieldCheck, Table2 } from 'lucide-react';
import type { WorkbenchSqlitePreviewResult } from '@shared/contracts';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { formatBytes } from '@renderer/utils/format';

const PAGE_SIZE = 50;

export interface SqlitePreviewViewProps {
  sessionId: string;
  filePath: string;
  sizeBytes?: number;
  onOpenExternal?: () => void;
}

export const SqlitePreviewView: React.FC<SqlitePreviewViewProps> = ({
  sessionId,
  filePath,
  sizeBytes,
  onOpenExternal,
}) => {
  const { locale, t } = useI18n();
  const [data, setData] = useState<WorkbenchSqlitePreviewResult | null>(null);
  const [selectedTable, setSelectedTable] = useState<string | undefined>(undefined);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const requestRef = useRef(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  /** 窄工作台里左右并排会把表格挤到不足百像素：不足 520px 时改为上下堆叠。 */
  const [isWideContainer, setIsWideContainer] = useState(true);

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

  const name = filePath.split(/[\\/]/u).pop() || filePath;

  const loadData = useCallback(
    async (table?: string, nextOffset = 0) => {
      const request = ++requestRef.current;
      const bridge = getBridgeOrNull();
      if (!bridge?.workbenchPreviewSqlite) {
        setLoading(false);
        setError(new Error(t('workbench.sqlitePreviewUnavailable')));
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await bridge.workbenchPreviewSqlite({
          sessionId,
          targetPath: filePath,
          table,
          limit: PAGE_SIZE,
          offset: nextOffset,
        });
        if (request !== requestRef.current) return;
        setData(res);
        setSelectedTable(res.selectedTable ?? undefined);
        setOffset(res.offset);
      } catch (err) {
        if (request === requestRef.current) setError(err);
      } finally {
        if (request === requestRef.current) setLoading(false);
      }
    },
    [sessionId, filePath],
  );

  useEffect(() => {
    setData(null);
    setSelectedTable(undefined);
    setOffset(0);
    void loadData(undefined, 0);
    return () => { requestRef.current += 1; };
  }, [loadData]);

  const handleSelectTable = (tableName: string) => {
    if (tableName === selectedTable) return;
    setSelectedTable(tableName);
    void loadData(tableName, 0);
  };

  const handleOpenExternal = async () => {
    if (onOpenExternal) {
      onOpenExternal();
      return;
    }
    try {
      const bridge = getBridgeOrNull();
      if (!bridge?.workbenchOpenExternalPath) {
        throw new Error(t('workbench.sqliteOpenUnavailable'));
      }
      await bridge.workbenchOpenExternalPath({ sessionId, targetPath: filePath });
    } catch (err) {
      setError(err);
    }
  };

  const displaySize = data?.sizeBytes ?? sizeBytes;
  const totalRows = data?.totalRows ?? 0;
  const limit = data?.limit ?? PAGE_SIZE;
  const hasMore = data?.hasMore ?? offset + limit < totalRows;
  const currentPage = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(currentPage + (hasMore ? 1 : 0), Math.ceil(totalRows / limit));

  return (
    <div ref={containerRef} className="h-full w-full flex flex-col min-h-0 bg-[var(--bg-island)]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Database className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
          <span className="truncate font-medium text-[var(--text-primary)]" title={filePath}>
            {name}
          </span>
          {displaySize !== undefined ? (
            <span className="text-[var(--text-muted)] shrink-0 tabular-nums">
              {formatBytes(displaySize)}
            </span>
          ) : null}
          <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-island)] text-[var(--text-secondary)] text-[11px] shrink-0">
            {t('workbench.sqliteReadOnly')}
          </span>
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

      {data && data.redactedColumns.length > 0 ? (
        <div className="flex items-center gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
          <ShieldCheck className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
          <span>
            {t('workbench.sqliteRedactedColumns', { columns: new Intl.ListFormat(locale, { type: 'unit' }).format(data.redactedColumns) })}
          </span>
        </div>
      ) : null}

      <div className={`flex-1 min-h-0 flex ${isWideContainer ? 'flex-row' : 'flex-col'}`}>
        <aside
          className={[
            'shrink-0 bg-[var(--bg-subtle)]/30 flex flex-col min-h-0',
            isWideContainer
              ? 'w-52 border-r border-[var(--border-hairline)]'
              : 'max-h-[38%] border-b border-[var(--border-hairline)]',
          ].join(' ')}
        >
          <div className="px-3 py-2 text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)] border-b border-[var(--border-hairline)]">
            {t('workbench.sqliteTablesAndViews', { count: data?.tables.length ?? 0 })}
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto thin-scrollbar p-1.5 space-y-0.5">
            {(data?.tables ?? []).map((tbl) => {
              const active = tbl.name === data?.selectedTable;
              return (
                <button
                  key={tbl.name}
                  type="button"
                  aria-label={t(tbl.type === 'view' ? 'workbench.sqliteViewNamed' : 'workbench.sqliteTableNamed', { name: tbl.name })}
                  onClick={() => handleSelectTable(tbl.name)}
                  className={[
                    'w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-control)] text-left text-[length:var(--fs-xs)] cursor-pointer transition-colors',
                    active
                      ? 'bg-[var(--bg-island)] border border-[var(--border-hairline)] text-[var(--text-primary)] font-medium shadow-2xs'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                  ].join(' ')}
                >
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    {tbl.type === 'view' ? (
                      <Eye className="icon-12 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                    ) : (
                      <Table2 className="icon-12 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                    )}
                    <span className="truncate">{tbl.name}</span>
                  </span>
                  {tbl.rowCount !== null ? (
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">
                      {tbl.rowCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </aside>

        <div className="flex-1 min-w-0 flex flex-col min-h-0">
          {loading ? (
            <div className="flex-1 flex items-center justify-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              <Loader2 className="icon-16 animate-spin" aria-hidden="true" />
              {t('workbench.sqliteLoading')}
            </div>
          ) : data && data.selectedTable ? (
            <>
              <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
                <span className="font-medium text-[var(--text-primary)] truncate">
                  {data.selectedTable}
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="text-[var(--text-muted)] tabular-nums">
                    {t('workbench.sqliteRowsAndPage', { count: totalRows, page: currentPage, total: totalPages })}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={offset <= 0}
                    aria-label={t('workbench.previousPage')}
                    leftIcon={<ChevronLeft className="icon-14" aria-hidden="true" />}
                    onClick={() => void loadData(data.selectedTable ?? undefined, Math.max(0, offset - limit))}
                  >
                    {t('workbench.previousPage')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!hasMore}
                    aria-label={t('workbench.nextPage')}
                    rightIcon={<ChevronRight className="icon-14" aria-hidden="true" />}
                    onClick={() => void loadData(data.selectedTable ?? undefined, offset + limit)}
                  >
                    {t('workbench.nextPage')}
                  </Button>
                </div>
              </div>
              <div className="flex-1 min-h-0 overflow-auto thin-scrollbar">
                <table className="w-full border-collapse text-left text-[length:var(--fs-xs)]">
                  <thead className="sticky top-0 z-10 bg-[var(--bg-subtle)] border-b border-[var(--border-hairline)]">
                    <tr>
                      {data.columns.map((col) => (
                        <th
                          key={col}
                          className="px-2.5 py-1.5 font-medium text-[var(--text-primary)] border-r border-[var(--border-hairline)] last:border-r-0 whitespace-nowrap"
                        >
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.length === 0 ? (
                      <tr>
                        <td
                          colSpan={Math.max(1, data.columns.length)}
                          className="px-3 py-8 text-center text-[var(--text-muted)]"
                        >
                          {t('workbench.sqliteEmptyTable')}
                        </td>
                      </tr>
                    ) : (
                      data.rows.map((row, rIdx) => (
                        <tr
                          key={rIdx}
                          className="border-b border-[var(--border-hairline)] hover:bg-[var(--bg-subtle)]/40"
                        >
                          {data.columns.map((col) => {
                            const val = row[col];
                            const redactedSentinel = translate('zh-CN', 'workbench.sqliteRedactedCell');
                            const truncatedSentinel = translate('zh-CN', 'workbench.sqliteTruncatedCell');
                            const rawText = val === null || val === undefined ? 'NULL' : String(val);
                            const text =
                              rawText === redactedSentinel
                                ? t('workbench.sqliteRedactedCell')
                                : rawText.endsWith(truncatedSentinel)
                                  ? `${rawText.slice(0, -truncatedSentinel.length)}${t('workbench.sqliteTruncatedCell')}`
                                  : rawText;
                            return (
                              <td
                                key={col}
                                title={text}
                                className={[
                                  'px-2.5 py-1 border-r border-[var(--border-hairline)] last:border-r-0 max-w-[280px] truncate font-[family-name:var(--font-mono)]',
                                  val === null || val === undefined
                                    ? 'text-[var(--text-muted)] italic'
                                    : 'text-[var(--text-primary)]',
                                ].join(' ')}
                              >
                                {text}
                              </td>
                            );
                          })}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('workbench.sqliteEmpty')}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
