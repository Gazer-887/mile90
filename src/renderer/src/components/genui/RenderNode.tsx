import React, { useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { ChevronDown, ChevronRight, ExternalLink, File, Folder } from 'lucide-react';
import type { GenuiNode } from '@shared/genui/client/spec';
import type { SubmissionRegistry } from '@shared/genui/client/submission-registry';
import { safeHref } from '@shared/genui/client/genui-runtime/value-utils';
import { Button } from '@renderer/components/ui/Button';
import { copyTextToClipboard } from '@renderer/services/host-bridge';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';
import {
  CheckboxView,
  InputView,
  QuizView,
  RadioView,
  SelectView,
  SliderView,
  SubmitView,
  SwitchView,
  TextareaView,
} from './Forms';
import { TableView } from './Table';
import { BlocksView, ChartView, DiagramView, MapView, PlotView } from './Charts';
import { Scene3DLite } from './Scene3DLite';
import { layoutMermaidFlowchart, parseMermaidFlowchart } from '@shared/genui-state/mermaid-lite';
import {
  AudioView,
  CarouselView,
  CopyView,
  ImageGroupView,
  ImageView,
  SvgView,
  VideoView,
} from './Media';

/**
 * GenUI 原生渲染节点（九十里路自有实现，语义令牌绘制）。
 * 协议与校验来自移植层（src/shared/genui），本文件只负责呈现与本地交互。
 *
 * 未实现的组件一律给明确空态说明（不是静默空白）：用户能看到「这个组件要什么」，
 * 模型也能据此纠正。真正做不到的能力在代码里如实标注，不假装支持。
 */

export interface GenuiInteractionState {
  /** radio 分组答案：group → 选中标签。 */
  answers: Record<string, string>;
  /** checkbox 分组答案：group → 选中标签数组。 */
  multiAnswers: Record<string, string[]>;
  /** 具名输入字段（id 绑定，字符串值）。密码类字段永不持久化、不进 submit。 */
  fields: Record<string, string>;
  /**
   * 可编辑表格的单元格改动：`表路径:行:列` → 新值。
   * 与 fields 分开存：单元格改动不是表单字段，不参与 submit 的 fields 收集，
   * 但要在面板关闭再打开、或正文重渲染时保留（否则用户的编辑会静默消失）。
   */
  cellEdits: Record<string, string>;
  /** 卷子提交后锁定。 */
  locked: boolean;
}

export interface GenuiActionContext {
  onAction?: (action: string, payload: Record<string, unknown>) => void;
  state: GenuiInteractionState;
  /** 移植层编译的 submission 成员表（submit 判卷/进度）。 */
  registry: SubmissionRegistry;
  /** 块级作用域 id（radio name 隔离跨消息同名 group）。 */
  blockId: string;
  setField: (id: string, value: string) => void;
  setAnswer: (group: string, label: string) => void;
  toggleMulti: (group: string, label: string) => void;
  lock: () => void;
  resetGroups: (groups: string[]) => void;
  /** 可编辑表格的单元格改动写入（键由表格自身生成，含表路径）。 */
  setCellEdit: (key: string, value: string | null) => void;
}

export const EMPTY_INTERACTION_STATE: GenuiInteractionState = {
  answers: {},
  multiAnswers: {},
  fields: {},
  cellEdits: {},
  locked: false,
};

type Rec = Record<string, unknown>;

function rec(node: unknown): Rec {
  return (node ?? {}) as Rec;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const TONE_TEXT: Record<string, string> = {
  danger: 'text-[var(--status-danger)]',
  error: 'text-[var(--status-danger)]',
  success: 'text-[var(--status-success)]',
  warning: 'text-[var(--status-warning)]',
  warn: 'text-[var(--status-warning)]',
  info: 'text-[var(--status-readonly)]',
  muted: 'text-[var(--text-muted)]',
  accent: 'text-[var(--text-primary)]',
};

const TONE_BORDER: Record<string, string> = {
  danger: 'border-[var(--status-danger)]',
  error: 'border-[var(--status-danger)]',
  success: 'border-[var(--status-success)]',
  warning: 'border-[var(--status-warning)]',
  warn: 'border-[var(--status-warning)]',
  info: 'border-[var(--status-readonly)]',
};

function spanStyle(node: Rec): React.CSSProperties {
  const span = num(node.span, 0);
  return span > 0 ? { gridColumn: `span ${Math.min(span, 12)}` } : {};
}

function Children({ items, ctx, path = 'items' }: { items: unknown; ctx: GenuiActionContext; path?: string }) {
  return (
    <>
      {arr(items).map((child, i) => (
        <RenderNode key={i} node={child as GenuiNode} ctx={ctx} path={`${path}[${i}]`} />
      ))}
    </>
  );
}

/** 组件未实现/缺少数据时的明确空态（不静默空白、不伪装可用）。 */
function NodeEmpty({ text, style }: { text: string; style?: React.CSSProperties }) {
  return (
    <div
      style={style}
      className="rounded-[var(--radius-control)] border border-dashed border-[var(--border-hairline)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]"
    >
      {text}
    </div>
  );
}

function AccordionView({ node, ctx, path }: { node: Rec; ctx: GenuiActionContext; path: string }) {
  const { t } = useI18n();
  const items = arr(node.items);
  const [open, setOpen] = useState<Set<number>>(new Set([0]));
  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)] overflow-hidden">
      {items.map((item, i) => {
        const it = rec(item);
        const isOpen = open.has(i);
        return (
          <div key={i}>
            <button
              type="button"
              className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] cursor-pointer hover:bg-[var(--bg-hover)]"
              aria-expanded={isOpen}
              onClick={() =>
                setOpen((prev) => {
                  const next = new Set(prev);
                  if (next.has(i)) next.delete(i);
                  else next.add(i);
                  return next;
                })
              }
            >
              {str(it.title, t('genui.nodeItem', { index: i + 1 }))}
              {isOpen ? (
                <ChevronDown className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
              ) : (
                <ChevronRight className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
              )}
            </button>
            {isOpen ? (
              <div className="px-3 pb-3 space-y-2">
                <Children items={it.items} ctx={ctx} path={`${path}.items[${i}].items`} />
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function TabsView({ node, ctx, path }: { node: Rec; ctx: GenuiActionContext; path: string }) {
  const { t } = useI18n();
  const tabs = arr(node.tabs);
  const [active, setActive] = useState(0);
  const current = rec(tabs[active]);
  if (tabs.length === 0) return <NodeEmpty text={t('genui.nodeTabsEmpty')} />;
  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] overflow-hidden">
      <div
        role="tablist"
        onWheel={handleHorizontalWheel}
        className="flex gap-1 px-2 pt-2 bg-[var(--bg-subtle)] border-b border-[var(--border-hairline)] overflow-x-auto no-scrollbar-x"
      >
        {tabs.map((tab, i) => (
          <button
            key={i}
            role="tab"
            type="button"
            aria-selected={i === active}
            // 只让当前页签占焦点停靠点；方向键在页签内循环并同步焦点（R46 A#14）。
            tabIndex={i === active ? 0 : -1}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              const next = (i + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
              setActive(next);
              const list = event.currentTarget.parentElement;
              const target = list?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next];
              target?.focus();
            }}
            className={[
              'px-3 py-1.5 text-[length:var(--fs-sm)] rounded-t-[var(--radius-control)] cursor-pointer whitespace-nowrap',
              i === active
                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] font-medium'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            ].join(' ')}
            onClick={() => setActive(i)}
          >
            {str(rec(tab).label, t('genui.nodeTab', { index: i + 1 }))}
          </button>
        ))}
      </div>
      <div className="p-3 space-y-2">
        <Children items={current.items} ctx={ctx} path={`${path}.tabs[${active}].items`} />
      </div>
    </div>
  );
}

/** file-tree：目录可折叠，默认展开第一层。 */
function FileTreeView({ node }: { node: Rec }) {
  const { t } = useI18n();
  const items = arr(node.items);
  if (items.length === 0) return <NodeEmpty text={t('genui.nodeFileTreeEmpty')} />;
  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-2 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)]">
      <FileTreeNodes items={items} depth={0} />
    </div>
  );
}

const FileTreeNodes: React.FC<{ items: unknown; depth: number }> = ({ items, depth }) => {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  return (
    <ul className="m-0 p-0 list-none">
      {arr(items).map((item, i) => {
        const it = rec(item);
        const isDir = str(it.type) === 'dir' || Array.isArray(it.children);
        const name = str(it.name);
        const path = `${depth}/${name}/${i}`;
        const isCollapsed = collapsed.has(path);
        return (
          <li key={path} style={{ paddingLeft: depth * 14 }}>
            <span className="inline-flex items-center gap-1.5 text-[var(--text-primary)]">
              {isDir ? (
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 cursor-pointer"
                  aria-expanded={!isCollapsed}
                  onClick={() =>
                    setCollapsed((prev) => {
                      const next = new Set(prev);
                      if (next.has(path)) next.delete(path);
                      else next.add(path);
                      return next;
                    })
                  }
                >
                  {isCollapsed ? (
                    <ChevronRight className="icon-12 text-[var(--text-muted)]" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="icon-12 text-[var(--text-muted)]" aria-hidden="true" />
                  )}
                  <Folder className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
                  {name}
                </button>
              ) : (
                <>
                  <span className="w-3" aria-hidden="true" />
                  <File className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
                  {name}
                </>
              )}
            </span>
            {Array.isArray(it.children) && !isCollapsed ? (
              <FileTreeNodes items={it.children} depth={depth + 1} />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
};

/** diff：只读文本差异（改动归属与保存走工作台，不在这里编辑）。 */
function DiffView({ node }: { node: Rec }) {
  const { t } = useI18n();
  const diffs = arr(node.diffs).map((entry) => rec(entry));
  if (diffs.length === 0) return <NodeEmpty text={t('genui.nodeDiffEmpty')} />;
  return (
    <div className="space-y-2">
      {diffs.map((diff, index) => {
        const oldLines = str(diff.oldText).split('\n');
        const newLines = str(diff.newText).split('\n');
        return (
          <div key={index} className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] overflow-hidden">
            <div className="flex items-center gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-secondary)]">
              <span className="truncate">{str(diff.path, t('genui.nodeUnnamedFile'))}</span>
              {diff.oldText === null ? (
                <span className="ml-auto shrink-0 text-[var(--status-success)]">{t('genui.nodeNewFile')}</span>
              ) : null}
            </div>
            <div className="overflow-x-auto thin-scrollbar font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] leading-[1.55]">
              {diff.oldText !== null
                ? oldLines.map((line, lineIndex) => (
                    <div key={`old-${lineIndex}`} className="flex" style={{ backgroundColor: 'color-mix(in srgb, var(--diff-del) 9%, transparent)' }}>
                      <span className="w-8 shrink-0 select-none px-1 text-right text-[var(--text-faint)]">-</span>
                      <span className="min-w-0 whitespace-pre-wrap break-words text-[var(--text-primary)]">{line}</span>
                    </div>
                  ))
                : null}
              {newLines.map((line, lineIndex) => (
                <div key={`new-${lineIndex}`} className="flex" style={{ backgroundColor: 'color-mix(in srgb, var(--diff-add) 9%, transparent)' }}>
                  <span className="w-8 shrink-0 select-none px-1 text-right text-[var(--text-faint)]">+</span>
                  <span className="min-w-0 whitespace-pre-wrap break-words text-[var(--text-primary)]">{line}</span>
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** icon：协议图标名不在本地白名单里时降级为中性圆点 + 可访问名称。 */
function IconView({ node }: { node: Rec }) {
  const label = str(node.label);
  const tone = str(node.tone, 'default');
  const size = [16, 20, 24, 32].reduce((best, candidate) =>
    Math.abs(candidate - num(node.size, 16)) < Math.abs(best - num(node.size, 16)) ? candidate : best,
  );
  const toneClass =
    tone === 'danger' ? 'text-[var(--status-danger)]'
      : tone === 'success' ? 'text-[var(--status-success)]'
        : tone === 'warning' ? 'text-[var(--status-warning)]'
          : tone === 'info' ? 'text-[var(--status-readonly)]'
            : tone === 'muted' ? 'text-[var(--text-muted)]'
              : 'text-[var(--text-secondary)]';
  // 本地没有图标库（协议层只约束名字），因此降级为中性圆点；
  // 带 label 时把名字一起显示出来——只画一个孤立圆点，用户会以为渲染坏了。
  const glyph = (
    <span
      className={['inline-flex items-center justify-center', toneClass].join(' ')}
      style={{ width: size, height: size }}
      aria-hidden={label === '' ? 'true' : undefined}
    >
      <span className="block rounded-full bg-current" style={{ width: size / 2, height: size / 2 }} />
    </span>
  );
  const withLabel = (
    <span className="inline-flex items-center gap-1.5">
      {glyph}
      {label !== '' ? (
        <span className="text-[length:var(--fs-sm)] text-[var(--text-secondary)]">{label}</span>
      ) : null}
    </span>
  );
  if (node.tile === true) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className="inline-flex items-center justify-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-1.5">
          {glyph}
        </span>
        {label !== '' ? (
          <span className="text-[length:var(--fs-sm)] text-[var(--text-secondary)]">{label}</span>
        ) : null}
      </span>
    );
  }
  return withLabel;
}

/** arrow：图形流里的细连接线（固定长度，不随正文行高漂移）。 */
function ArrowView({ node }: { node: Rec }) {
  const direction = str(node.dir, 'down');
  const length = Math.min(Math.max(num(node.length, direction === 'right' ? 32 : 26), 16), 96);
  const label = str(node.label);
  const isRight = direction === 'right';
  return (
    <span className="inline-flex items-center gap-1.5 text-[var(--text-muted)]">
      {isRight ? (
        <span className="inline-flex items-center" style={{ width: length }} aria-hidden="true">
          <span className="h-px flex-1 bg-[var(--border-strong)]" />
          <span className="text-[length:var(--fs-count)] leading-none">›</span>
        </span>
      ) : (
        <span className="inline-flex flex-col items-center" style={{ height: length }} aria-hidden="true">
          <span className="w-px flex-1 bg-[var(--border-strong)]" />
          <span className="text-[length:var(--fs-count)] leading-none">⌄</span>
        </span>
      )}
      {label !== '' ? <span className="text-[length:var(--fs-count)]">{label}</span> : null}
    </span>
  );
}

/**
 * UX-25：模型生成 table 时常在 columns 声明 `{ key: 'pick', label: '推荐' }`，
 * 却在 rows 对象里以中文 label（"推荐"）而非 key（"pick"）作为属性名。
 * 进入 TableView 前若 `row[col.key]` 为 undefined，回退取 `col.label ? row[col.label] : undefined`，
 * 避免整列渲染为空白。
 */
function normalizeTableNodeWithLabelFallback(node: Rec): Rec {
  if (!Array.isArray(node.columns) || !Array.isArray(node.rows)) return node;
  const colPairs: Array<{ key: string; label: string }> = [];
  for (const col of node.columns) {
    if (col !== null && typeof col === 'object' && !Array.isArray(col)) {
      const holder = col as Rec;
      const label =
        (['label', 'title', 'key', 'dataIndex', 'name'] as const)
          .map((field) => holder[field])
          .find((text): text is string => typeof text === 'string' && text !== '') ?? '';
      const key =
        (['key', 'dataIndex', 'name', 'label', 'title'] as const)
          .map((field) => holder[field])
          .find((text): text is string => typeof text === 'string' && text !== '') ?? label;
      if (key && label && key !== label) {
        colPairs.push({ key, label });
      }
    }
  }
  if (colPairs.length === 0) return node;
  let mutated = false;
  const nextRows = node.rows.map((row) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return row;
    const holder = row as Rec;
    let copy: Rec | null = null;
    for (const col of colPairs) {
      if (holder[col.key] === undefined) {
        const fallback = col.label ? holder[col.label] : undefined;
        if (fallback !== undefined) {
          if (!copy) copy = { ...holder };
          copy[col.key] = fallback;
        }
      }
    }
    if (copy) {
      mutated = true;
      return copy;
    }
    return row;
  });
  return mutated ? { ...node, rows: nextRows } : node;
}

export const RenderNode: React.FC<{
  node: GenuiNode;
  ctx: GenuiActionContext;
  gap?: number;
  /** 节点在 spec 中的路径：可编辑表格用它给单元格改动生成稳定键。 */
  path?: string;
}> = ({ node, ctx, path = 'items' }) => {
  const { t } = useI18n();
  const n = rec(node);
  const type = str(n.type);
  const style = spanStyle(n);

  switch (type) {
    case 'text': {
      const size = str(n.size, 'body');
      const sizeClass =
        size === 'display'
          ? 'text-[length:var(--fs-hero)] font-semibold'
          : size === 'h1'
            ? 'text-[length:var(--fs-lg)] font-semibold'
            : size === 'h2'
              ? 'text-[length:var(--fs-md)] font-semibold'
              : size === 'h3'
                ? 'text-[length:var(--fs-base)] font-semibold'
                : size === 'muted' || size === 'caption'
                  ? 'text-[length:var(--fs-xs)] text-[var(--text-muted)]'
                  : 'text-[length:var(--fs-base)]';
      const tone = TONE_TEXT[str(n.tone)] ?? '';
      const align = str(n.align);
      return (
        <div
          style={style}
          className={[
            sizeClass,
            tone,
            n.mono ? 'font-[family-name:var(--font-mono)]' : '',
            align === 'center' ? 'text-center' : align === 'right' ? 'text-right' : '',
            'whitespace-pre-wrap break-words',
          ].join(' ')}
        >
          {str(n.content)}
        </div>
      );
    }
    case 'row':
      return (
        <div
          style={{ ...style, gap: num(n.gap, 8) }}
          className={[
            'flex items-start',
            n.wrap ? 'flex-wrap' : '',
            str(n.justify) === 'between'
              ? 'justify-between'
              : str(n.justify) === 'center'
                ? 'justify-center'
                : str(n.justify) === 'end'
                  ? 'justify-end'
                  : '',
          ].join(' ')}
        >
          <Children items={n.items} ctx={ctx} path={`${path}.items`} />
        </div>
      );
    case 'col':
      return (
        <div
          style={{ ...style, width: n.width ? `${num(n.width, 100)}%` : undefined, gap: num(n.gap, 8) }}
          className="flex flex-col"
        >
          <Children items={n.items} ctx={ctx} path={`${path}.items`} />
        </div>
      );
    case 'grid': {
      const cols = Math.min(Math.max(num(n.cols, 2), 1), 12);
      return (
        <div
          style={{
            ...style,
            display: 'grid',
            gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
            gap: num(n.gap, 12),
          }}
        >
          <Children items={n.items} ctx={ctx} path={`${path}.items`} />
        </div>
      );
    }
    case 'card': {
      const tone = str(n.tone);
      return (
        <div
          style={style}
          className={[
            'rounded-[var(--radius-panel)] border p-3.5 space-y-2',
            n.flat ? 'bg-transparent' : 'bg-[var(--bg-subtle)]',
            TONE_BORDER[tone] ?? 'border-[var(--border-hairline)]',
          ].join(' ')}
        >
          {n.eyebrow ? (
            <div className="text-[length:var(--fs-count)] uppercase tracking-wide text-[var(--text-muted)]">
              {str(n.eyebrow)}
            </div>
          ) : null}
          {n.title ? (
            <div className="text-[length:var(--fs-base)] font-semibold text-[var(--text-primary)]">
              {str(n.title)}
            </div>
          ) : null}
          <Children items={n.items} ctx={ctx} path={`${path}.items`} />
        </div>
      );
    }
    case 'stat': {
      // schema 约定 delta 为字符串（如 "+12%"）；按数值符号着色，原样展示。
      const deltaStr = str(n.delta);
      const deltaNum = deltaStr ? Number.parseFloat(deltaStr) : Number.NaN;
      return (
        <div style={style} className="flex flex-col gap-0.5">
          <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{str(n.label)}</span>
          <span className="text-[length:var(--fs-lg)] font-semibold tabular-nums text-[var(--text-primary)]">
            {str(n.value)}
          </span>
          {deltaStr ? (
            <span
              className={[
                'text-[length:var(--fs-xs)] tabular-nums',
                Number.isFinite(deltaNum) && deltaNum < 0
                  ? 'text-[var(--status-danger)]'
                  : 'text-[var(--status-success)]',
              ].join(' ')}
            >
              {deltaStr}
            </span>
          ) : null}
        </div>
      );
    }
    case 'badge': {
      const tone = str(n.tone, 'accent');
      return (
        <span
          style={style}
          className={[
            'inline-flex items-center px-2 py-0.5 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] font-medium border',
            TONE_BORDER[tone] ?? 'border-[var(--border-hairline)]',
            TONE_TEXT[tone] ?? 'text-[var(--text-primary)]',
            'bg-[var(--bg-subtle)]',
          ].join(' ')}
        >
          {str(n.label)}
        </span>
      );
    }
    case 'progress': {
      const value = Math.min(Math.max(num(n.value), 0), 100);
      const ring = str(n.variant) === 'ring';
      if (ring) {
        const radius = 22;
        const circumference = 2 * Math.PI * radius;
        return (
          <div style={style} className="inline-flex items-center gap-2.5">
            <svg width="56" height="56" viewBox="0 0 56 56" role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
              <circle cx="28" cy="28" r={radius} fill="none" stroke="var(--bg-subtle)" strokeWidth="5" />
              <circle
                cx="28"
                cy="28"
                r={radius}
                fill="none"
                stroke="var(--accent)"
                strokeWidth="5"
                strokeLinecap="round"
                strokeDasharray={`${(value / 100) * circumference} ${circumference}`}
                transform="rotate(-90 28 28)"
              />
              <text x="28" y="32" textAnchor="middle" fontSize="11" fill="var(--text-primary)" className="tabular-nums">
                {str(n.valueLabel, `${value}%`)}
              </text>
            </svg>
            {str(n.label) !== '' ? (
              <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{str(n.label)}</span>
            ) : null}
          </div>
        );
      }
      const target = typeof n.target === 'number' ? Math.min(Math.max(num(n.target), 0), 100) : null;
      return (
        <div style={style} className="space-y-1">
          <div className="flex justify-between text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            <span>{str(n.label)}</span>
            <span className="tabular-nums">{str(n.valueLabel, `${value}%`)}</span>
          </div>
          <div
            role="progressbar"
            aria-valuenow={value}
            aria-valuemin={0}
            aria-valuemax={100}
            className="relative h-2 rounded-full bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-hidden"
          >
            <div className="h-full bg-[var(--accent)]" style={{ width: `${value}%` }} />
            {target !== null ? (
              <span
                className="absolute top-0 h-full w-px bg-[var(--text-primary)]"
                style={{ left: `${target}%` }}
                aria-hidden="true"
              />
            ) : null}
          </div>
        </div>
      );
    }
    case 'list':
      return (
        <ul style={style} className="m-0 p-0 list-none space-y-1.5">
          {arr(n.items).map((item, i) => {
            const isNode = item !== null && typeof item === 'object' && 'type' in (item as Rec);
            if (isNode) {
              return (
                <li key={i} className="min-w-0">
                  <RenderNode node={item as GenuiNode} ctx={ctx} />
                </li>
              );
            }
            const it = typeof item === 'string' ? { title: item } : rec(item);
            return (
              <li key={i} className="flex items-start gap-2">
                <span className="text-[var(--text-muted)] select-none mt-0.5" aria-hidden="true">
                  •
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                    {str(it.title)}
                  </div>
                  {it.desc ? (
                    <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                      {str(it.desc)}
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      );
    case 'table':
      return (
        <div style={style}>
          <TableView
            node={normalizeTableNodeWithLabelFallback(n)}
            ctx={ctx}
            path={path}
            renderNode={(child, childCtx) => <RenderNode node={child} ctx={childCtx} />}
          />
        </div>
      );
    case 'keyvalue':
      return (
        <dl style={style} className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[length:var(--fs-sm)]">
          {arr(n.pairs).map((pair, i) => {
            const p = rec(pair);
            return (
              <React.Fragment key={i}>
                <dt className="text-[var(--text-muted)]">{str(p.key)}</dt>
                <dd className="m-0 text-[var(--text-primary)] break-words">{str(p.value, String(p.value ?? ''))}</dd>
              </React.Fragment>
            );
          })}
        </dl>
      );
    case 'callout': {
      const tone = str(n.tone, 'info');
      return (
        <div
          style={style}
          className={[
            'rounded-[var(--radius-panel)] border-l-2 border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3.5 py-2.5 space-y-1',
            TONE_BORDER[tone] ?? 'border-l-[var(--status-readonly)]',
          ].join(' ')}
        >
          {n.title ? (
            <div className={['text-[length:var(--fs-sm)] font-semibold', TONE_TEXT[tone] ?? ''].join(' ')}>
              {str(n.title)}
            </div>
          ) : null}
          <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)] whitespace-pre-wrap">
            {str(n.content)}
          </div>
        </div>
      );
    }
    case 'code':
      return (
        <pre
          style={style}
          className="m-0 p-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] overflow-x-auto thin-scrollbar text-[length:var(--fs-xs)] leading-[1.55] font-[family-name:var(--font-mono)] text-[var(--text-primary)]"
        >
          <code>{str(n.code)}</code>
        </pre>
      );
    case 'json':
      return (
        <pre
          style={style}
          className="m-0 p-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] overflow-x-auto thin-scrollbar text-[length:var(--fs-xs)] leading-[1.55] font-[family-name:var(--font-mono)] text-[var(--text-primary)]"
        >
          <code>{JSON.stringify(n.value, null, 2)}</code>
        </pre>
      );
    case 'divider':
      return (
        <div style={style} className="flex items-center gap-3 py-1">
          <div className="flex-1 border-t border-[var(--border-hairline)]" />
          {n.label ? (
            <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{str(n.label)}</span>
          ) : null}
          <div className="flex-1 border-t border-[var(--border-hairline)]" />
        </div>
      );
    case 'spacer':
      return <div style={{ ...style, height: num(n.height, 12) }} aria-hidden="true" />;
    case 'timeline':
      return (
        <ol style={style} className="m-0 p-0 list-none space-y-3">
          {arr(n.items).map((item, i) => {
            const it = rec(item);
            return (
              <li key={i} className="flex gap-3">
                <div className="flex flex-col items-center">
                  <span className="w-2 h-2 rounded-full bg-[var(--accent)] mt-1.5 shrink-0" aria-hidden="true" />
                  {i < arr(n.items).length - 1 ? (
                    <span className="flex-1 w-px bg-[var(--border-hairline)]" aria-hidden="true" />
                  ) : null}
                </div>
                <div className="min-w-0 flex-1 pb-1">
                  <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                    {str(it.title)}
                  </div>
                  {it.time ? (
                    <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{str(it.time)}</div>
                  ) : null}
                  {it.desc ? (
                    <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{str(it.desc)}</div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      );
    case 'steps': {
      const current = num(n.current, 0);
      return (
        <ol style={style} className="m-0 p-0 list-none space-y-2">
          {arr(n.steps).map((step, i) => {
            const s = rec(step);
            const done = i < current;
            const active = i === current;
            return (
              <li key={i} className="flex items-start gap-2.5">
                <span
                  className={[
                    'w-5 h-5 shrink-0 rounded-full flex items-center justify-center text-[length:var(--fs-count)] font-medium border',
                    done
                      ? 'bg-[var(--accent)] text-[var(--accent-fg)] border-transparent'
                      : active
                        ? 'border-[var(--accent)] text-[var(--text-primary)]'
                        : 'border-[var(--border-hairline)] text-[var(--text-muted)]',
                  ].join(' ')}
                >
                  {i + 1}
                </span>
                <div className="min-w-0">
                  <div className={['text-[length:var(--fs-sm)]', active ? 'font-medium text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'].join(' ')}>
                    {str(s.title)}
                  </div>
                  {s.desc ? (
                    <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{str(s.desc)}</div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      );
    }
    case 'breadcrumb':
      return (
        <nav style={style} aria-label={t('genui.nodeBreadcrumb')} className="flex flex-wrap items-center gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {arr(n.items).map((item, i) => (
            <React.Fragment key={i}>
              {i > 0 ? <span aria-hidden="true">/</span> : null}
              <span className={i === arr(n.items).length - 1 ? 'text-[var(--text-primary)]' : ''}>
                {str(item)}
              </span>
            </React.Fragment>
          ))}
        </nav>
      );
    case 'hero':
      return (
        <div style={style} className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-4 space-y-1">
          <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{str(n.label)}</div>
          <div className="text-[length:var(--fs-hero)] font-semibold text-[var(--text-primary)]">{str(n.title)}</div>
          {n.value != null ? (
            <div className="text-[length:var(--fs-lg)] tabular-nums text-[var(--text-primary)]">
              {str(n.value, String(n.value))}
            </div>
          ) : null}
          {n.subtitle ? (
            <div className="text-[length:var(--fs-sm)] text-[var(--text-secondary)]">{str(n.subtitle)}</div>
          ) : null}
        </div>
      );
    case 'avatar': {
      const name = str(n.name);
      const initial = name.slice(0, 1).toUpperCase();
      return (
        <span
          style={style}
          className="inline-flex items-center justify-center w-8 h-8 rounded-full bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]"
          title={name}
        >
          {initial}
        </span>
      );
    }
    case 'button': {
      const action = str(n.action);
      const tone = str(n.tone, 'primary');
      // 没有 action 的按钮不是「可点但点不动」：按静态呈现，避免假装可交互（T-11）。
      if (!action || !ctx.onAction) {
        return (
          <div style={style} className={n.full ? 'w-full' : 'inline-flex'}>
            <span
              className="inline-flex items-center justify-center h-9 px-3 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-sm)] text-[var(--text-secondary)] select-none"
              title={t('genui.nodeUnboundButton')}
            >
              {str(n.label)}
            </span>
          </div>
        );
      }
      const variant = tone === 'danger' ? 'danger' : tone === 'ghost' ? 'ghost' : 'primary';
      return (
        <div style={style} className={n.full ? 'w-full' : 'inline-flex'}>
          <Button
            variant={variant}
            size={n.small ? 'sm' : 'md'}
            className={n.full ? 'w-full' : ''}
            onClick={() => {
              ctx.onAction?.(action, { type: 'button', label: str(n.label) });
            }}
          >
            {str(n.label)}
          </Button>
        </div>
      );
    }
    case 'link': {
      const href = safeHref(n.href);
      if (!href) {
        return <span style={style} className="text-[var(--text-muted)]">{str(n.label)}</span>;
      }
      const openLink = (event: React.MouseEvent<HTMLAnchorElement>): void => {
        event.preventDefault();
        if (event.button !== 0 && event.button !== 1) return;
        void getBridgeOrNull()?.openExternal?.(href).catch(() => console.warn('无法打开外部链接'));
      };
      return (
        <a
          style={style}
          href={href}
          onClick={openLink}
          onAuxClick={openLink}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex items-center gap-1 text-[length:var(--fs-sm)] text-[var(--status-readonly)] hover:underline"
        >
          {str(n.label)}
          <ExternalLink className="icon-12" aria-hidden="true" />
        </a>
      );
    }
    case 'input':
      return (
        <div style={style}>
          <InputView node={n} ctx={ctx} />
        </div>
      );
    case 'textarea':
      return (
        <div style={style}>
          <TextareaView node={n} ctx={ctx} />
        </div>
      );
    case 'select':
      return (
        <div style={style}>
          <SelectView node={n} ctx={ctx} />
        </div>
      );
    case 'checkbox':
      return (
        <div style={style}>
          <CheckboxView node={n} ctx={ctx} />
        </div>
      );
    case 'radio':
      return (
        <div style={style}>
          <RadioView node={n} ctx={ctx} />
        </div>
      );
    case 'switch':
      return (
        <div style={style}>
          <SwitchView node={n} ctx={ctx} />
        </div>
      );
    case 'slider':
      return (
        <div style={style}>
          <SliderView node={n} ctx={ctx} />
        </div>
      );
    case 'submit':
      return (
        <div style={style}>
          <SubmitView node={n} ctx={ctx} />
        </div>
      );
    case 'quiz':
      return (
        <div style={style}>
          <QuizView node={n} ctx={ctx} />
        </div>
      );
    case 'accordion':
      return (
        <div style={style}>
          <AccordionView node={n} ctx={ctx} path={path} />
        </div>
      );
    case 'tabs':
      return (
        <div style={style}>
          <TabsView node={n} ctx={ctx} path={path} />
        </div>
      );
    case 'file-tree':
      return (
        <div style={style}>
          <FileTreeView node={n} />
        </div>
      );
    case 'chart':
      return (
        <div style={style}>
          <ChartView node={n} ctx={ctx} />
        </div>
      );
    case 'plot':
      return (
        <div style={style}>
          <PlotView node={n} ctx={ctx} />
        </div>
      );
    case 'map':
      return (
        <div style={style}>
          <MapView node={n} ctx={ctx} />
        </div>
      );
    case 'diagram':
      return (
        <div style={style}>
          <DiagramView node={n} />
        </div>
      );
    case 'blocks':
      return (
        <div style={style}>
          <BlocksView node={n} />
        </div>
      );
    case 'image':
      return (
        <div style={style}>
          <ImageView node={n} />
        </div>
      );
    case 'image-group':
      return (
        <div style={style}>
          <ImageGroupView node={n} />
        </div>
      );
    case 'audio':
      return (
        <div style={style}>
          <AudioView node={n} />
        </div>
      );
    case 'video':
      return (
        <div style={style}>
          <VideoView node={n} />
        </div>
      );
    case 'carousel':
      return (
        <div style={style}>
          <CarouselView
            node={n}
            ctx={ctx}
            renderNode={(child, childCtx) => <RenderNode node={child as unknown as GenuiNode} ctx={childCtx} />}
          />
        </div>
      );
    case 'svg':
      return (
        <div style={style}>
          <SvgView node={n} />
        </div>
      );
    case 'copy':
      return (
        <div style={style}>
          <CopyView node={n} onCopy={copyTextToClipboard} />
        </div>
      );
    case 'diff':
      return (
        <div style={style}>
          <DiffView node={n} />
        </div>
      );
    case 'icon':
      return (
        <span style={style}>
          <IconView node={n} />
        </span>
      );
    case 'arrow':
      return (
        <span style={style}>
          <ArrowView node={n} />
        </span>
      );
    case 'mermaid': {
      // 零依赖解析 flowchart 子集 → 节点与边结构化呈现；不支持时如实降级源码。
      const parsed = parseMermaidFlowchart(str(n.code));
      if (parsed.ok) {
        const placed = layoutMermaidFlowchart(parsed);
        return (
          <div style={style}>
            <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3">
              <div className="mb-2 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {t('genui.nodeMermaidSummary', { direction: parsed.direction, nodes: placed.length, edges: parsed.edges.length })}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {placed.map((node) => (
                  <span
                    key={node.id}
                    className="rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-2 py-1 text-[length:var(--fs-xs)] text-[var(--text-primary)]"
                    title={node.id}
                  >
                    {node.label}
                  </span>
                ))}
              </div>
              {parsed.edges.length > 0 ? (
                <ul className="m-0 mt-2 list-none space-y-0.5 p-0 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                  {parsed.edges.map((edge, i) => (
                    <li key={`${edge.from}-${edge.to}-${i}`}>
                      {edge.from} → {edge.to}
                      {edge.label ? `（${edge.label}）` : ''}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
        );
      }
      const mermaidReasons = {
        'empty-source': t('genui.nodeMermaidEmptySource'),
        'unsupported-diagram': t('genui.nodeMermaidUnsupportedDiagram'),
        'unsupported-syntax': parsed.reasonToken
          ? t('genui.nodeMermaidUnsupportedToken', { token: parsed.reasonToken })
          : t('genui.nodeMermaidUnsupportedSyntax'),
        'no-nodes': t('genui.nodeMermaidNoNodes'),
      };
      return (
        <div style={style}>
          <NodeEmpty text={t('genui.nodeMermaidFallback', { reason: mermaidReasons[parsed.reasonCode] })} />
          <pre className="m-0 mt-1 overflow-x-auto thin-scrollbar rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 text-[length:var(--fs-count)] font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
            <code>{str(n.code)}</code>
          </pre>
        </div>
      );
    }
    case 'scene3d': {
      const meshes = arr(n.meshes) as unknown as Array<{
        shape: string;
        color?: string | null;
        position?: [number, number, number] | null;
        rotation?: [number, number, number] | null;
        scale?: number | null;
      }>;
      return (
        <div style={style}>
          <Scene3DLite meshes={meshes} />
        </div>
      );
    }
    case 'echart':
      return (
        <div style={style}>
          <NodeEmpty
            text={t('genui.nodeEchartsFallback')}
          />
        </div>
      );
    default:
      return (
        <div style={style}>
          <NodeEmpty text={type ? t('genui.nodeUnsupported', { type }) : t('genui.nodeUnknown')} />
        </div>
      );
  }
};
