import { translate } from '@shared/i18n/index.js';
import React, { useMemo, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { Check, ChevronDown, ChevronRight, Copy, TriangleAlert } from 'lucide-react';
import {
  GENUI_COMPUTED_CELL,
  type GenuiComputedCell,
  type GenuiNode,
} from '@shared/genui/client/spec';
import { copyTextToClipboard } from '@renderer/services/host-bridge';
import type { GenuiActionContext } from './RenderNode';

/**
 * GenUI 表格（九十里路 G3 重型组件）。
 *
 * 覆盖协议里声明过、此前渲染层没消费的能力：
 * - `types` 每列单元格形态（num/delta/bar/ring/spark/badge/index/group）；
 * - `total` 合计行（数值列求和）；
 * - `export` 复制 Markdown / CSV；
 * - `details` 主从明细（点行展开子节点）；
 * - `filter` / `filterColumn` 本地筛选、`sortField` 本地排序；
 * - `editable` + `editAction` 单元格编辑并回传（G3 新增协议字段）。
 *
 * 编辑回传走既有 submission 动作通道（与 input 失焦提交同一口径），
 * 因此面板、正文、侧边对话三处行为一致，不需要额外通道。
 */

type Rec = Record<string, unknown>;

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 计算单元格：只认协议层生成的格式化值，不让任意对象混进来。 */
function computedCell(value: unknown): GenuiComputedCell | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!Object.hasOwn(value, GENUI_COMPUTED_CELL)) return null;
  const cell = value as GenuiComputedCell;
  return Number.isFinite(cell.value) && typeof cell.formatted === 'string' ? cell : null;
}

/** 单元格显示文本（计算单元格用格式化值，数字保留原样）。 */
function cellText(value: unknown): string {
  const computed = computedCell(value);
  if (computed !== null) return computed.formatted;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return JSON.stringify(value);
}

/** 单元格数值（排序与合计读原始数值，不读格式化文字）。 */
function cellNumber(value: unknown): number | null {
  const computed = computedCell(value);
  if (computed !== null) return computed.value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[,\s%¥$€£]/g, ''));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 列定义归一：协议允许字符串列名与 {key,label} 对象两种写法。
 * 渲染层两种都要接住——对象列在 guard 规整前也会直接到达这里（测试与直调路径）。
 * 保留 `key` 是因为对象行（`{name:'甲'}`）要按列 key 取值。
 */
function normalizeColumn(value: unknown, index: number): { label: string; key: string; hasDefaultLabel?: boolean } {
  if (typeof value === 'string') return { label: value, key: value };
  const holder = (value ?? {}) as Rec;
  const label =
    (['label', 'title', 'key', 'dataIndex', 'name'] as const)
      .map((field) => holder[field])
      .find((text): text is string => typeof text === 'string' && text !== '');
  // 对象行取值、排序和动作回传沿用旧版默认列名。
  const protocolLabel = label ?? translate('zh-CN', 'genui.tableColumn', { index: index + 1 });
  const keyCandidate =
    (['key', 'dataIndex', 'name', 'label', 'title'] as const)
      .map((field) => holder[field])
      .find((text): text is string => typeof text === 'string' && text !== '');
  return { label: protocolLabel, key: keyCandidate ?? protocolLabel, hasDefaultLabel: label === undefined };
}

/** 行归一：数组行按列位置取值，对象行按列 key 取值。 */
function normalizeRow(row: unknown, columns: ReadonlyArray<{ key: string }>): unknown[] {
  if (Array.isArray(row)) return row;
  const holder = (row ?? {}) as Rec;
  return columns.map((column) => holder[column.key]);
}

const NUM_CELL_CLASS = 'tabular-nums text-right';

/** 单元格视觉形态：只表达数据，不铺彩色底块（Design.md §107）。 */
const CellView: React.FC<{ type: string; value: unknown; rowIndex: number }> = ({
  type,
  value,
  rowIndex,
}) => {
  const text = cellText(value);
  switch (type) {
    case 'index':
      return <span className="tabular-nums text-[var(--text-muted)]">{rowIndex + 1}</span>;
    case 'num':
      return <span className={NUM_CELL_CLASS}>{text}</span>;
    case 'delta': {
      const n = cellNumber(value);
      const tone =
        n === null
          ? 'text-[var(--text-primary)]'
          : n < 0
            ? 'text-[var(--status-danger)]'
            : n > 0
              ? 'text-[var(--status-success)]'
              : 'text-[var(--text-muted)]';
      return <span className={`tabular-nums ${tone}`}>{text}</span>;
    }
    case 'bar':
    case 'ring': {
      const n = Math.min(Math.max(cellNumber(value) ?? 0, 0), 100);
      if (type === 'ring') {
        const radius = 8;
        const circumference = 2 * Math.PI * radius;
        return (
          <span className="inline-flex items-center gap-1.5">
            <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r={radius} fill="none" stroke="var(--border-hairline)" strokeWidth="2.5" />
              <circle
                cx="10"
                cy="10"
                r={radius}
                fill="none"
                stroke="var(--accent)"
                strokeWidth="2.5"
                strokeDasharray={`${(n / 100) * circumference} ${circumference}`}
                transform="rotate(-90 10 10)"
              />
            </svg>
            <span className="tabular-nums text-[var(--text-secondary)]">{text}</span>
          </span>
        );
      }
      return (
        <span className="flex items-center gap-2">
          <span className="h-1.5 w-16 shrink-0 rounded-full bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-hidden">
            <span className="block h-full bg-[var(--accent)]" style={{ width: `${n}%` }} />
          </span>
          <span className="tabular-nums text-[var(--text-secondary)]">{text}</span>
        </span>
      );
    }
    case 'spark': {
      const points = arr(value)
        .map((point) => Number(point))
        .filter((point) => Number.isFinite(point));
      const series = points.length > 0
        ? points
        : text
            .split(/[,\s]+/)
            .map((part) => Number(part))
            .filter((part) => Number.isFinite(part));
      if (series.length < 2) return <span className={NUM_CELL_CLASS}>{text}</span>;
      const min = Math.min(...series);
      const max = Math.max(...series);
      const span = max - min || 1;
      const width = 56;
      const height = 16;
      const path = series
        .map((point, index) => {
          const x = (index / (series.length - 1)) * width;
          const y = height - ((point - min) / span) * height;
          return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ');
      return (
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" className="overflow-visible">
          <path d={path} fill="none" stroke="var(--status-readonly)" strokeWidth="1.25" />
        </svg>
      );
    }
    case 'badge':
      return (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-secondary)]">
          {text}
        </span>
      );
    case 'group':
      return <span className="font-medium text-[var(--text-primary)]">{text}</span>;
    case 'text':
    default:
      return <span className="text-[var(--text-primary)]">{text}</span>;
  }
};

/** 复制状态提示（与 CodeBlock 同口径：2 秒后归位）。 */
const useCopyChip = () => {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | null>(null);
  const copy = async (text: string) => {
    const ok = await copyTextToClipboard(text);
    setState(ok ? 'copied' : 'failed');
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 2000);
  };
  return { state, copy };
};

export interface TableViewProps {
  node: Rec;
  ctx: GenuiActionContext;
  /** 该表在 spec 中的路径：单元格改动的持久键按它隔离（同页多表互不串）。 */
  path?: string;
  /** 明细行渲染子节点；由 RenderNode 注入以避免循环依赖。 */
  renderNode: (node: GenuiNode, ctx: GenuiActionContext) => React.ReactNode;
}

export const TableView: React.FC<TableViewProps> = ({ node, ctx, path = 'items', renderNode }) => {
  const { t } = useI18n();
  const columnDefs = useMemo(
    () => arr(node.columns).map((column, index) => normalizeColumn(column, index)),
    [node.columns],
  );
  const columns = useMemo(() => columnDefs.map((column) => column.label), [columnDefs]);
  const displayColumns = columnDefs.map((column, index) =>
    column.hasDefaultLabel ? t('genui.tableColumn', { index: index + 1 }) : column.label,
  );
  const types = useMemo(() => arr(node.types).map((type) => str(type, 'text')), [node.types]);
  const rows = useMemo(
    () => arr(node.rows).map((row) => normalizeRow(row, columnDefs)),
    [node.rows, columnDefs],
  );
  const details = Array.isArray(node.details) ? node.details : [];
  const editable = node.editable === true;
  const editAction = str(node.editAction, 'table-edit');
  const [sortKey, setSortKey] = useState<{ column: number; asc: boolean } | null>(null);
  const [openRows, setOpenRows] = useState<Set<number>>(new Set());
  const markdown = useCopyChip();
  const csv = useCopyChip();

  // 单元格改动存在块级交互状态里（键 = 表路径:行:列），而不是组件内部：
  // 面板关闭再打开、正文重渲染都保留用户的编辑，不会静默丢回原值。
  const editKey = (rowIndex: number, columnIndex: number): string =>
    `${path}:${rowIndex}:${columnIndex}`;
  const edits = ctx.state.cellEdits;

  /** 有效值：用户编辑过的单元格优先（编辑是本地即时生效，回传是另一条线）。 */
  const valueAt = (rowIndex: number, columnIndex: number): unknown => {
    const edited = edits[editKey(rowIndex, columnIndex)];
    if (edited !== undefined) return edited;
    return rows[rowIndex]?.[columnIndex];
  };

  // filter：绑定输入字段 id，零往返本地筛选；filterColumn 限定单列。
  const filterId = str(node.filter);
  const query = (filterId ? str(ctx.state.fields[filterId]) : '').trim().toLowerCase();
  const filterColumn = node.filterColumn;
  const filterIndexes =
    typeof filterColumn === 'number' && Number.isInteger(filterColumn) && filterColumn >= 0 && filterColumn < columns.length
      ? [filterColumn]
      : columns.map((_column, index) => index);
  const visibleIndexes = rows
    .map((_row, index) => index)
    .filter((rowIndex) =>
      query === ''
        ? true
        : filterIndexes.some((columnIndex) => cellText(valueAt(rowIndex, columnIndex)).toLowerCase().includes(query)),
    );

  // sortField：协议语义是「字段 id 的值是列名」；找不到对应字段时按列名直用（兼容旧写法）。
  const sortFieldId = str(node.sortField);
  const sortFieldValue = sortFieldId ? str(ctx.state.fields[sortFieldId]) : '';
  const sortColumnName = sortFieldValue || sortFieldId;
  const sortColumnIndex = sortColumnName
    ? columns.findIndex((column) => column === sortColumnName)
    : -1;

  const orderedIndexes = (() => {
    if (sortKey !== null) {
      const sorted = [...visibleIndexes].sort((a, b) => {
        const av = valueAt(a, sortKey.column);
        const bv = valueAt(b, sortKey.column);
        const an = cellNumber(av);
        const bn = cellNumber(bv);
        const cmp =
          an !== null && bn !== null ? an - bn : cellText(av).localeCompare(cellText(bv));
        return sortKey.asc ? cmp : -cmp;
      });
      return sorted;
    }
    if (sortColumnIndex >= 0) {
      return [...visibleIndexes].sort((a, b) => {
        const an = cellNumber(valueAt(a, sortColumnIndex));
        const bn = cellNumber(valueAt(b, sortColumnIndex));
        if (an !== null && bn !== null) return an - bn;
        return cellText(valueAt(a, sortColumnIndex)).localeCompare(cellText(valueAt(b, sortColumnIndex)));
      });
    }
    return visibleIndexes;
  })();

  const toggleSort = (columnIndex: number) => {
    setSortKey((prev) =>
      prev !== null && prev.column === columnIndex
        ? { column: columnIndex, asc: !prev.asc }
        : { column: columnIndex, asc: true },
    );
  };

  const toggleRow = (rowIndex: number) => {
    setOpenRows((prev) => {
      const next = new Set(prev);
      if (next.has(rowIndex)) next.delete(rowIndex);
      else next.add(rowIndex);
      return next;
    });
  };

  /** 单元格提交：本地立即生效，同时把整表最新值回传给模型。 */
  const commitCell = (rowIndex: number, columnIndex: number, raw: string) => {
    const key = editKey(rowIndex, columnIndex);
    // 改回原值时清掉改动标记，避免「看起来改过」的黄边一直挂着。
    ctx.setCellEdit(key, raw === cellText(rows[rowIndex]?.[columnIndex]) ? null : raw);
    if (!ctx.onAction) return;
    const nextRows = rows.map((row, r) =>
      row.map((cell, c) => {
        if (r === rowIndex && c === columnIndex) return raw;
        const edited = edits[editKey(r, c)];
        return edited !== undefined ? edited : cell;
      }),
    );
    ctx.onAction(editAction, {
      type: 'table-edit',
      columns,
      rows: nextRows,
      row: rowIndex,
      column: columns[columnIndex] ?? String(columnIndex),
      value: raw,
    });
  };

  /**
   * 合计只加「可加」的数值列：`bar`/`ring` 是 0-100 的占比或评分，求和没有意义；
   * `index` 是行号；`spark` 是序列。把它们排除，避免出现「合计 180%」这种假数字。
   */
  const numericColumns = columns
    .map((_column, index) => index)
    .filter((index) => {
      const type = types[index] ?? 'text';
      if (type === 'bar' || type === 'ring' || type === 'index' || type === 'spark') return false;
      return orderedIndexes.every((rowIndex) => cellNumber(valueAt(rowIndex, index)) !== null);
    });

  const buildMarkdown = (): string => {
    const header = `| ${columns.join(' | ')} |`;
    const divider = `| ${columns.map(() => '---').join(' | ')} |`;
    const body = orderedIndexes.map(
      (rowIndex) => `| ${columns.map((_column, index) => cellText(valueAt(rowIndex, index))).join(' | ')} |`,
    );
    return [header, divider, ...body].join('\n');
  };

  const buildCsv = (): string => {
    const escape = (value: string) => (/[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
    return [
      columns.map(escape).join(','),
      ...orderedIndexes.map((rowIndex) =>
        columns.map((_column, index) => escape(cellText(valueAt(rowIndex, index)))).join(','),
      ),
    ].join('\n');
  };

  if (columns.length === 0) {
    return (
      <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {t('genui.tableNoColumns')}
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {node.export === true || editable ? (
        <div className="flex items-center gap-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
          {node.export === true ? (
            <>
              <button
                type="button"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] cursor-pointer"
                onClick={() => void markdown.copy(buildMarkdown())}
              >
                {markdown.state === 'copied' ? (
                  <Check className="icon-12 text-[var(--status-success)]" aria-hidden="true" />
                ) : markdown.state === 'failed' ? (
                  <TriangleAlert className="icon-12 text-[var(--status-danger)]" aria-hidden="true" />
                ) : (
                  <Copy className="icon-12" aria-hidden="true" />
                )}
                {t('genui.tableCopyMarkdown')}
              </button>
              <button
                type="button"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] cursor-pointer"
                onClick={() => void csv.copy(buildCsv())}
              >
                {csv.state === 'copied' ? (
                  <Check className="icon-12 text-[var(--status-success)]" aria-hidden="true" />
                ) : csv.state === 'failed' ? (
                  <TriangleAlert className="icon-12 text-[var(--status-danger)]" aria-hidden="true" />
                ) : (
                  <Copy className="icon-12" aria-hidden="true" />
                )}
                {t('genui.tableCopyCsv')}
              </button>
            </>
          ) : null}
          {editable ? <span>{t('genui.tableEditable')}</span> : null}
          {orderedIndexes.length !== rows.length ? (
            <span className="tabular-nums">
              {t('genui.tableFilterCount', { visible: orderedIndexes.length, total: rows.length })}
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="overflow-x-auto thin-scrollbar rounded-[var(--radius-panel)] border border-[var(--border-hairline)]">
        <table className="w-full border-collapse text-[length:var(--fs-sm)]">
          <thead>
            <tr className="bg-[var(--bg-subtle)]">
              {details.some((detail) => detail !== null && detail !== undefined) ? (
                <th className="w-8 border-b border-[var(--border-hairline)]" aria-label={t('genui.tableExpand')} />
              ) : null}
              {displayColumns.map((column, index) => (
                <th
                  key={index}
                  className={[
                    'px-3 py-2 font-medium text-[var(--text-secondary)] border-b border-[var(--border-hairline)] cursor-pointer select-none whitespace-nowrap',
                    types[index] === 'num' || types[index] === 'delta' ? 'text-right' : 'text-left',
                  ].join(' ')}
                  onClick={() => toggleSort(index)}
                  aria-sort={
                    sortKey?.column === index
                      ? sortKey.asc
                        ? 'ascending'
                        : 'descending'
                      : sortColumnIndex === index
                        ? 'ascending'
                        : 'none'
                  }
                >
                  {column}
                  {sortKey?.column === index ? (sortKey.asc ? ' ↑' : ' ↓') : ''}
                  {sortKey === null && sortColumnIndex === index ? ' ↑' : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {orderedIndexes.length === 0 ? (
              <tr>
                <td
                  colSpan={columns.length + (details.length > 0 ? 1 : 0)}
                  className="px-3 py-3 text-[length:var(--fs-xs)] text-[var(--text-muted)]"
                >
                  {rows.length === 0 ? t('genui.tableEmpty') : t('genui.tableNoMatches')}
                </td>
              </tr>
            ) : null}
            {orderedIndexes.map((rowIndex) => {
              const isGroupRow = types[0] === 'group' && cellText(valueAt(rowIndex, 0)).trim() !== '';
              const detail = details[rowIndex];
              const expandable = detail !== null && detail !== undefined && !isGroupRow;
              const isOpen = openRows.has(rowIndex);
              return (
                <React.Fragment key={rowIndex}>
                  <tr
                    className={[
                      'border-b border-[var(--border-hairline)] last:border-b-0',
                      isGroupRow ? 'bg-[var(--bg-subtle)]' : '',
                    ].join(' ')}
                  >
                    {details.length > 0 ? (
                      <td className="px-1 py-2 align-top">
                        {expandable ? (
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            aria-label={isOpen ? t('genui.tableCollapse') : t('genui.tableExpand')}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
                            onClick={() => toggleRow(rowIndex)}
                          >
                            {isOpen ? (
                              <ChevronDown className="icon-14" aria-hidden="true" />
                            ) : (
                              <ChevronRight className="icon-14" aria-hidden="true" />
                            )}
                          </button>
                        ) : null}
                      </td>
                    ) : null}
                    {columns.map((_column, columnIndex) => {
                      const type = types[columnIndex] ?? 'text';
                      const value = valueAt(rowIndex, columnIndex);
                      // 编辑只对「文字/数字」类单元格开放：bar/ring/spark/index/group
                      // 是派生展示，直接改成文本会破坏它表达的含义。
                      const cellEditable =
                        editable &&
                        !isGroupRow &&
                        type !== 'index' &&
                        type !== 'group' &&
                        type !== 'bar' &&
                        type !== 'ring' &&
                        type !== 'spark';
                      return (
                        <td
                          key={columnIndex}
                          className={[
                            'px-3 py-2 align-top',
                            type === 'num' || type === 'delta' ? 'text-right' : '',
                          ].join(' ')}
                        >
                          {cellEditable ? (
                            <input
                              className={[
                                'w-full min-w-[72px] rounded-[var(--radius-tag)] border border-transparent bg-transparent px-1 py-0.5',
                                'text-[length:var(--fs-sm)] text-[var(--text-primary)]',
                                'hover:border-[var(--border-hairline)] focus:border-[var(--focus-ring)] focus:outline-none',
                                edits[editKey(rowIndex, columnIndex)] !== undefined
                                  ? 'border-[var(--status-warning)]'
                                  : '',
                              ].join(' ')}
                              value={edits[editKey(rowIndex, columnIndex)] ?? cellText(value)}
                              aria-label={t('genui.tableCell', { row: rowIndex + 1, column: displayColumns[columnIndex]! })}
                              onChange={(event) =>
                                ctx.setCellEdit(editKey(rowIndex, columnIndex), event.target.value)
                              }
                              onBlur={(event) => commitCell(rowIndex, columnIndex, event.target.value)}
                              onKeyDown={(event) => {
                                // 输入法选词的 Enter 不代表提交（R46 A#7）。
                                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                                  event.preventDefault();
                                  commitCell(rowIndex, columnIndex, event.currentTarget.value);
                                }
                              }}
                            />
                          ) : (
                            <CellView type={type} value={value} rowIndex={rowIndex} />
                          )}
                        </td>
                      );
                    })}
                  </tr>
                  {expandable && isOpen ? (
                    <tr className="border-b border-[var(--border-hairline)]">
                      <td colSpan={columns.length + 1} className="px-3 pb-3 pt-1 bg-[var(--bg-subtle)]">
                        <div className="space-y-2">
                          {(detail as GenuiNode[]).map((child, childIndex) => (
                            <React.Fragment key={childIndex}>
                              {renderNode(child, ctx)}
                            </React.Fragment>
                          ))}
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </React.Fragment>
              );
            })}
          </tbody>
          {node.total === true && numericColumns.length > 0 ? (
            <tfoot>
              <tr className="bg-[var(--bg-subtle)]">
                {details.length > 0 ? <td /> : null}
                {columns.map((_column, columnIndex) => {
                  if (columnIndex === 0) {
                    return (
                      <td key={columnIndex} className="px-3 py-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-secondary)]">
                        {t('genui.tableTotal')}
                      </td>
                    );
                  }
                  if (!numericColumns.includes(columnIndex)) {
                    return <td key={columnIndex} className="px-3 py-2" />;
                  }
                  const sum = orderedIndexes.reduce(
                    (acc, rowIndex) => acc + (cellNumber(valueAt(rowIndex, columnIndex)) ?? 0),
                    0,
                  );
                  return (
                    <td
                      key={columnIndex}
                      className="px-3 py-2 text-right tabular-nums text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]"
                    >
                      {Number.isInteger(sum) ? sum : Number(sum.toFixed(2))}
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
    </div>
  );
};
