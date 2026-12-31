import React from 'react';
import {
  Bot,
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
import { FileTypeIcon } from '@renderer/components/common/file-icons';
import { renderSlotIcon } from '@renderer/components/plugins/PluginSlotRenderer';
import { t, translate, type TranslationKey } from '@shared/i18n/index.js';
import { WORKBENCH_TAB_TITLES, workbenchTabDisplayTitle, workbenchTabTitle, type WorkbenchTabKind, type WorkbenchTabState } from '@shared/workbench-window';

/**
 * 工作台页签元数据与空态菜单的**唯一真源**（U-01）。
 *
 * 主窗右工作台、拖出的独立窗口、页签内容三处共用这一份：
 * 此前 RightWorkbench 与 WorkbenchTabContent 各写一份 TAB_KIND_META、
 * 空态菜单各列一套种类，已经漂移（独立窗缺 browser/side-chat）。
 * 新增页签种类时只改这里，三处自动一致。
 */
export const TAB_KIND_META: Record<
  WorkbenchTabKind,
  { title: string; description: Extract<TranslationKey, `workbench.tabDescription${string}`>; icon: React.ReactNode }
> = {
  menu: {
    title: WORKBENCH_TAB_TITLES.menu,
    description: 'workbench.tabDescriptionMenu',
    icon: <SquareDashed className="icon-16" aria-hidden="true" />,
  },
  explorer: {
    title: WORKBENCH_TAB_TITLES.explorer,
    description: 'workbench.tabDescriptionExplorer',
    icon: <FolderTree className="icon-16" aria-hidden="true" />,
  },
  changes: {
    title: WORKBENCH_TAB_TITLES.changes,
    description: 'workbench.tabDescriptionChanges',
    icon: <FileDiff className="icon-16" aria-hidden="true" />,
  },
  review: {
    title: WORKBENCH_TAB_TITLES.review,
    description: 'workbench.tabDescriptionReview',
    icon: <ShieldCheck className="icon-16" aria-hidden="true" />,
  },
  terminal: {
    title: WORKBENCH_TAB_TITLES.terminal,
    description: 'workbench.tabDescriptionTerminal',
    icon: <TerminalIcon className="icon-16" aria-hidden="true" />,
  },
  editor: {
    title: WORKBENCH_TAB_TITLES.editor,
    description: 'workbench.tabDescriptionEditor',
    icon: <FileTypeIcon fileName="code.ts" size={16} />,
  },
  'side-chat': {
    title: WORKBENCH_TAB_TITLES['side-chat'],
    description: 'workbench.tabDescriptionSideChat',
    icon: <MessagesSquare className="icon-16" aria-hidden="true" />,
  },
  browser: {
    title: WORKBENCH_TAB_TITLES.browser,
    description: 'workbench.tabDescriptionBrowser',
    icon: <Globe className="icon-16" aria-hidden="true" />,
  },
  team: {
    title: WORKBENCH_TAB_TITLES.team,
    description: 'workbench.tabDescriptionTeam',
    icon: <Users className="icon-16" aria-hidden="true" />,
  },
  'subagent-session': {
    title: WORKBENCH_TAB_TITLES['subagent-session'],
    description: 'workbench.tabDescriptionSubagent',
    icon: <Bot className="icon-16" aria-hidden="true" />,
  },
  'external-cli': {
    title: WORKBENCH_TAB_TITLES['external-cli'],
    description: 'workbench.tabDescriptionExternalCli',
    icon: <TerminalSquare className="icon-16" aria-hidden="true" />,
  },
  plugin: {
    title: WORKBENCH_TAB_TITLES.plugin,
    description: 'workbench.tabDescriptionPlugin',
    icon: <Puzzle className="icon-16" aria-hidden="true" />,
  },
};

/** 布局标题可能是旧版默认名，也可能是实际文件、插件或用户内容。 */
export function resolveWorkbenchTabTitle(tab: Pick<WorkbenchTabState, 'kind' | 'title' | 'selectedFilePath' | 'selectedPluginId'>): string {
  const { kind, title } = tab;
  if ((kind === 'editor' && tab.selectedFilePath) || (kind === 'plugin' && tab.selectedPluginId)) return title;
  if (kind === 'changes' && (
    title === translate('zh-CN', 'errors.hookSideChanges') || title === translate('en-US', 'errors.hookSideChanges')
  )) return t('errors.hookSideChanges');
  return title === workbenchTabTitle(kind) || title === translate('en-US', `common.workbenchTab.${kind}`)
    ? workbenchTabDisplayTitle(kind)
    : title;
}

export function resolveWorkbenchTabIcon(
  kind: WorkbenchTabKind,
  selectedFilePath?: string | null,
  size = 16,
  pluginIcon?: string,
): React.ReactNode {
  if (kind === 'editor' && selectedFilePath) {
    return <FileTypeIcon fileName={selectedFilePath} size={size} />;
  }
  if (kind === 'plugin' && pluginIcon) {
    return renderSlotIcon(pluginIcon);
  }
  return TAB_KIND_META[kind].icon;
}

/**
 * 「从这里开始」空态菜单列出的种类（主窗与独立窗共用）。
 * editor 由资源管理器点开文件创建、menu 是容器自身，都不进菜单。
 */
export { WORKBENCH_STARTER_TAB_KINDS as STARTER_TAB_KINDS } from '@shared/workbench-window';
