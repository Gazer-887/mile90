import React, { useMemo, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';

const PAGE_SIZE = 100;

/**
 * 按 RFC-4180 解析 CSV / TSV 文本：
 * 支持引号包裹字段、`""` 转义引号以及字段内的分隔符与换行符。
 */
export function parseDelimitedText(text: string, delimiter: ',' | '\t'): string[][] {
  if (!text) return [];
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (normalized.length === 0) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (normalized[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  // 末尾以换行结束时不额外产生一个空行
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

export interface CsvPreviewViewProps {
  filePath: string;
  content: string;
  delimiter?: ',' | '\t';
}

type SortState = { col: number; dir: 'asc' | 'desc' } | null;

export const CsvPreviewView: React.FC<CsvPreviewViewProps> = (props) => (
  <CsvPreviewTable key={props.filePath} {...props} />
);

const CsvPreviewTable: React.FC<CsvPreviewViewProps> = ({
  filePath,
  content,
  delimiter,
}) => {
  const { t } = useI18n();
  const effectiveDelimiter: ',' | '\t' =
    delimiter ?? (/\.tsv$/i.test(filePath) ? '\t' : ',');

  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortState>(null);
  const [page, setPage] = useState(0);

  const parsedRows = useMemo(
    () => parseDelimitedText(content, effectiveDelimiter),
    [content, effectiveDelimiter],
  );

  const headers = parsedRows[0] ?? [];
  const bodyRows = useMemo(() => parsedRows.slice(1), [parsedRows]);

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return bodyRows;
    return bodyRows.filter((row) =>
      row.some((cell) => cell.toLowerCase().includes(q)),
    );
  }, [bodyRows, query]);

  const sortedRows = useMemo(() => {
    if (!sort) return filteredRows;
    const { col, dir } = sort;
    const factor = dir === 'asc' ? 1 : -1;
    return [...filteredRows].sort((a, b) => {
      const va = a[col] ?? '';
      const vb = b[col] ?? '';
      const na = Number(va);
      const nb = Number(vb);
      if (va !== '' && vb !== '' && Number.isFinite(na) && Number.isFinite(nb)) {
        return (na - nb) * factor;
      }
      return va.localeCompare(vb, 'zh-CN', { numeric: true }) * factor;
    });
  }, [filteredRows, sort]);

  const totalPages = Math.max(1, Math.ceil(sortedRows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = useMemo(
    () => sortedRows.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE),
    [sortedRows, safePage],
  );

  const toggleSort = (colIndex: number) => {
    setPage(0);
    setSort((prev) => {
      if (!prev || prev.col !== colIndex) return { col: colIndex, dir: 'asc' };
      if (prev.dir === 'asc') return { col: colIndex, dir: 'desc' };
      return null;
    });
  };

  if (parsedRows.length === 0) {
    return (
      <div className="h-full w-full flex items-center justify-center p-6 text-[length:var(--fs-xs)] text-[var(--text-muted)] bg-[var(--bg-island)]">
        {t('workbench.csvEmpty')}
      </div>
    );
  }

  return (
    <div className="h-full w-full flex flex-col min-h-0 bg-[var(--bg-island)]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="relative flex items-center">
            <Search
              className="icon-14 text-[var(--text-muted)] absolute left-2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(0);
              }}
              placeholder={t('workbench.csvSearchPlaceholder')}
              aria-label={t('workbench.csvSearch')}
              className="h-7 pl-7 pr-2.5 w-52 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          </div>
          <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)] tabular-nums">
            {t('workbench.csvDimensions', { rows: filteredRows.length, columns: headers.length })}
            {query.trim() ? t('workbench.csvOriginalRows', { count: bodyRows.length }) : ''}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          <span className="tabular-nums">
            {t('workbench.pageCount', { page: safePage + 1, total: totalPages })}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={safePage <= 0}
            aria-label={t('workbench.previousPage')}
            leftIcon={<ChevronLeft className="icon-14" aria-hidden="true" />}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            {t('workbench.previousPage')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={safePage >= totalPages - 1}
            aria-label={t('workbench.nextPage')}
            rightIcon={<ChevronRight className="icon-14" aria-hidden="true" />}
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
          >
            {t('workbench.nextPage')}
          </Button>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-auto thin-scrollbar">
        <table className="w-full border-collapse text-left text-[length:var(--fs-xs)]">
          <thead className="sticky top-0 z-10 bg-[var(--bg-subtle)] border-b border-[var(--border-hairline)]">
            <tr>
              <th className="px-2.5 py-1.5 text-[var(--text-muted)] font-normal border-r border-[var(--border-hairline)] w-12 text-right select-none">
                #
              </th>
              {headers.map((header, idx) => {
                const isSorted = sort?.col === idx;
                return (
                  <th
                    key={idx}
                    className="px-2.5 py-1.5 font-medium text-[var(--text-primary)] border-r border-[var(--border-hairline)] last:border-r-0 whitespace-nowrap"
                  >
                    <button
                      type="button"
                      aria-label={t('workbench.csvSortColumn', { name: header || t('workbench.columnNumber', { index: idx + 1 }) })}
                      onClick={() => toggleSort(idx)}
                      className="inline-flex items-center gap-1 w-full text-left cursor-pointer hover:text-[var(--accent)]"
                    >
                      <span className="truncate max-w-[240px]">
                        {header || t('workbench.columnNumber', { index: idx + 1 })}
                      </span>
                      {isSorted && sort?.dir === 'asc' ? (
                        <ArrowUp className="icon-12 shrink-0" aria-hidden="true" />
                      ) : isSorted && sort?.dir === 'desc' ? (
                        <ArrowDown className="icon-12 shrink-0" aria-hidden="true" />
                      ) : (
                        <ArrowUpDown
                          className="icon-12 shrink-0 opacity-40"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {pageRows.length === 0 ? (
              <tr>
                <td
                  colSpan={headers.length + 1}
                  className="px-3 py-8 text-center text-[var(--text-muted)]"
                >
                  {t('workbench.csvNoRows')}
                </td>
              </tr>
            ) : (
              pageRows.map((row, rIdx) => (
                <tr
                  key={safePage * PAGE_SIZE + rIdx}
                  className="border-b border-[var(--border-hairline)] hover:bg-[var(--bg-subtle)]/50"
                >
                  <td className="px-2.5 py-1 text-[var(--text-muted)] border-r border-[var(--border-hairline)] text-right tabular-nums select-none">
                    {safePage * PAGE_SIZE + rIdx + 1}
                  </td>
                  {headers.map((_, cIdx) => {
                    const cell = row[cIdx] ?? '';
                    return (
                      <td
                        key={cIdx}
                        title={cell}
                        className="px-2.5 py-1 text-[var(--text-primary)] border-r border-[var(--border-hairline)] last:border-r-0 max-w-[320px] truncate font-[family-name:var(--font-mono)]"
                      >
                        {cell}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
