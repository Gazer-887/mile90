import { t } from '@shared/i18n/index.js';
import React, { useMemo } from 'react';
import { useI18n } from '@renderer/i18n';
import {
  ArrowDownToLine,
  Bot,
  ExternalLink,
  FileCode2,
  FileDiff,
  FolderTree,
  Globe,
  MessagesSquare,
  Puzzle,
  ShieldCheck,
  SquareDashed,
  Terminal as TerminalIcon,
  TerminalSquare,
  Users,
} from 'lucide-react';
import { workbenchTabDisplayTitle } from '@shared/workbench-window';
import { resolveWorkbenchTabTitle } from '@renderer/components/workbench/tab-meta';
import { Button } from '@renderer/components/ui/Button';
import type { WorkbenchTabKind, WorkbenchTabState } from '@shared/workbench-window';

/**
 * 工作台页签的占位卡与拖出交互。
 *
 * 只由顶栏与页签条承担窗口拖动（Design.md §23）：页签条与卡片本身保持 no-drag 语义，
 * 长滚动容器不设 app-region，避免正文滚动后把顶栏拖拽区挖掉。
 */

export const TAB_KIND_ICONS: Record<WorkbenchTabKind, React.ReactNode> = {
  menu: <SquareDashed className="icon-14" aria-hidden="true" />,
  explorer: <FolderTree className="icon-14" aria-hidden="true" />,
  changes: <FileDiff className="icon-14" aria-hidden="true" />,
  review: <ShieldCheck className="icon-14" aria-hidden="true" />,
  terminal: <TerminalIcon className="icon-14" aria-hidden="true" />,
  editor: <FileCode2 className="icon-14" aria-hidden="true" />,
  browser: <Globe className="icon-14" aria-hidden="true" />,
  'side-chat': <MessagesSquare className="icon-14" aria-hidden="true" />,
  team: <Users className="icon-14" aria-hidden="true" />,
  'subagent-session': <Bot className="icon-14" aria-hidden="true" />,
  'external-cli': <TerminalSquare className="icon-14" aria-hidden="true" />,
  plugin: <Puzzle className="icon-14" aria-hidden="true" />,
};

export interface DetachedPlaceholderProps {
  tab: WorkbenchTabState;
  /** 回嵌：把页签收回主窗原位。 */
  onReattach: () => void;
  /** 聚焦已打开的独立窗口（用户点占位卡时）。 */
  onFocusDetached: () => void;
}

/**
 * 主窗原位占位卡：页签已拖出时占住原位置，说明类型与「已拖出」状态，并提供回嵌入口。
 * 不做成可点击的假内容区，避免用户以为还能在占位处操作原面板。
 */
export const DetachedPlaceholder: React.FC<DetachedPlaceholderProps> = ({
  tab,
  onReattach,
  onFocusDetached,
}) => {
  const { t } = useI18n();
  return (
    <div className="h-full w-full flex items-center justify-center p-4">
      <div className="max-w-[420px] w-full flex flex-col gap-3 p-4 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
        <div className="flex items-center gap-2 text-[var(--text-primary)]">
          <span className="text-[var(--text-secondary)]">{TAB_KIND_ICONS[tab.kind]}</span>
          <span className="text-[length:var(--fs-sm)] font-medium truncate" title={resolveWorkbenchTabTitle(tab)}>
            {resolveWorkbenchTabTitle(tab)}
          </span>
          <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)] shrink-0">
            {workbenchTabDisplayTitle(tab.kind)}
          </span>
        </div>
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-[var(--lh-base)]">
          {t('workbench.detachedPlaceholder')}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="info"
            leftIcon={<ArrowDownToLine className="icon-14" aria-hidden="true" />}
            onClick={onReattach}
          >
            {t('workbench.reattachWorkbench')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
            onClick={onFocusDetached}
          >
            {t('workbench.focusDetached')}
          </Button>
        </div>
      </div>
    </div>
  );
};

/** 供外层判断：页签是否允许拖出（编辑器脏、启动菜单不允许）。 */
export function canDetachTab(tab: WorkbenchTabState): { ok: true } | { ok: false; reason: string } {
  if (tab.kind === 'menu') {
    return { ok: false, reason: t('workbench.shellDetachMenu') };
  }
  if (!isDetachableTabKind(tab.kind)) {
    return { ok: false, reason: t('workbench.detachUnsupported') };
  }
  if (tab.dirty) {
    return { ok: false, reason: t('workbench.shellDetachDirtyEditor') };
  }
  if (tab.detachedWindowId) {
    return { ok: false, reason: t('workbench.shellAlreadyDetached') };
  }
  return { ok: true };
}

/** 支持直接拖出为独立窗口的页签种类（Chrome/WPS 式拖拽脱离）。 */
export const DETACHABLE_TAB_KINDS: ReadonlySet<WorkbenchTabKind> = new Set<WorkbenchTabKind>([
  'explorer',
  'editor',
  'changes',
  'terminal',
  'plugin',
  'review',
  'team',
  'side-chat',
  'subagent-session',
]);

export function isDetachableTabKind(kind: WorkbenchTabKind): boolean {
  return DETACHABLE_TAB_KINDS.has(kind);
}

export const WORKBENCH_TAB_DRAG_MIME = 'application/x-jsll-workbench-tab';

export interface WorkbenchTabDragPayload {
  tabId: string;
  pane?: 'primary' | 'secondary';
  detachedWindowId?: string | null;
}

export function serializeWorkbenchTabDragPayload(payload: WorkbenchTabDragPayload): string {
  return JSON.stringify(payload);
}

export function parseWorkbenchTabDragPayload(raw: string): WorkbenchTabDragPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<WorkbenchTabDragPayload>;
    if (typeof parsed?.tabId === 'string' && parsed.tabId.trim()) {
      return {
        tabId: parsed.tabId.trim(),
        pane: parsed.pane === 'secondary' ? 'secondary' : 'primary',
        detachedWindowId:
          typeof parsed.detachedWindowId === 'string' && parsed.detachedWindowId.trim()
            ? parsed.detachedWindowId.trim()
            : null,
      };
    }
  } catch {
    // 非 JSON 载荷忽略
  }
  return null;
}

/** 用于页签条上判断当前页签是否处于拖出状态。 */
export function useDetachedTabIds(tabs: WorkbenchTabState[]): Set<string> {
  return useMemo(
    () => new Set(tabs.filter((t) => t.detachedWindowId).map((t) => t.id)),
    [tabs],
  );
}
