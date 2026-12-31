import type { AttachmentDeliveryStatus } from '@renderer/services/conversation-attachments';
import { DEFAULT_WORKBENCH_PINNED_CARDS } from '@shared/workbench-window';
import { WorkbenchHomeCards, type WorkbenchHomeCardsProps } from './WorkbenchHomeCards';
import React from 'react';
import { useI18n } from '@renderer/i18n';
import type { FileChange } from '@shared/contracts';
import type { WorkbenchTabState } from '@shared/workbench-window';
import { ChangesPane, type ChangesPaneProps } from '@renderer/components/workbench/ChangesPane';
import { EditorPane } from '@renderer/components/workbench/EditorPane';
import { ExplorerPane } from '@renderer/components/workbench/ExplorerPane';
import { TerminalPane } from '@renderer/components/workbench/TerminalPane';
import { TAB_KIND_META } from './tab-meta';
import { setTabFile } from '@renderer/services/workbench-layout-client';

/**
 * 单个工作台页签的内容渲染。
 *
 * 主窗右工作台与拖出的独立窗口共用同一份实现：页签在哪个窗口显示，内容都由同一份
 * 页签状态驱动，避免两处各写一套导致「拖出后行为变了」。
 * 页签元数据与空态菜单种类统一来自 tab-meta（U-01）；需要元数据的调用方请直接从
 * tab-meta 导入，不经本文件转手（避免中间层再分叉一份）。
 */

export interface WorkbenchTabContentProps extends Partial<Omit<WorkbenchHomeCardsProps, 'onOpenKind'>> {
  tab: WorkbenchTabState;
  sessionId: string;
  workspaceRoot: string;
  sessionFileChanges: FileChange[];
  themeMode: 'light' | 'dark' | 'custom';
  /** 该页签是否为当前激活页；非激活页签被隐藏，Monaco 不在隐藏容器里初始化。 */
  active: boolean;
  onOpenFile?: (filePath: string, pane: 'primary' | 'secondary') => void;
  onOpenInBrowser?: (filePath: string, pane: 'primary' | 'secondary') => void;
  onAttachToChat?: (path: string) => Promise<AttachmentDeliveryStatus>;
  htmlFileClickPreview?: boolean;
  onTabDirtyChange?: (tabId: string, dirty: boolean) => void;
  /** 编辑器内层活动文件变化：外层据此同步大标签标题与路径（F-01）。 */
  onActiveFileChange?: (tabId: string, filePath: string | null) => void;
  /** 「新标签页」菜单：点选后就地替换当前页签。 */
  onPickKind?: (kind: WorkbenchTabState['kind']) => void;
  /** 终端页签 PTY 归属回写：PTY 归主进程，拖出/回嵌不重建 shell。 */
  onPtyChange?: (tabId: string, ptyId: string | null) => void;
  /** 将恢复回执带回当前更改面板。 */
  onRestoreChange?: ChangesPaneProps['onRestoreChange'];
  restoringChangeId?: string | null;
}

export const WorkbenchTabContent: React.FC<WorkbenchTabContentProps> = ({
  tab,
  sessionId,
  workspaceRoot,
  sessionFileChanges,
  themeMode,
  active,
  onOpenFile,
  onOpenInBrowser,
  onAttachToChat,
  htmlFileClickPreview,
  onTabDirtyChange,
  onActiveFileChange,
  pinnedCards = DEFAULT_WORKBENCH_PINNED_CARDS, onUpdatePinnedCards, pluginSlots, onOpenPluginTab,
  onPickKind,
  onPtyChange,
  onRestoreChange,
  restoringChangeId = null,
}) => {
  const { t } = useI18n();
  switch (tab.kind) {
    case 'menu':
      return (
        <WorkbenchHomeCards
          pinnedCards={pinnedCards}
          onUpdatePinnedCards={onUpdatePinnedCards}
          onOpenKind={(kind) => onPickKind?.(kind)}
          pluginSlots={pluginSlots}
          onOpenPluginTab={onOpenPluginTab}
        />
      );
    case 'explorer':
      return (
        <ExplorerPane
          sessionId={sessionId}
          workspaceRoot={workspaceRoot}
          initialFilePath={tab.selectedFilePath}
          htmlFileClickPreview={htmlFileClickPreview}
          onAttachToChat={onAttachToChat}
          onOpenFile={onOpenFile ? (filePath) => onOpenFile(filePath, tab.pane) : undefined}
          onOpenInBrowser={
            onOpenInBrowser ? (filePath) => onOpenInBrowser(filePath, tab.pane) : undefined
          }
        />
      );
    case 'changes':
      return (
        <ChangesPane
          sessionId={sessionId}
          sessionFileChanges={sessionFileChanges}
          selectedFilePath={tab.selectedFilePath}
          selectedChangeId={tab.selectedChangeId}
          onRestoreChange={onRestoreChange}
          restoringChangeId={restoringChangeId}
        />
      );
    case 'terminal':
      return (
        <TerminalPane
          sessionId={sessionId}
          workspaceRoot={workspaceRoot}
          themeMode={themeMode}
          tabId={tab.id}
          ptyId={tab.ptyId}
          onPtyChange={onPtyChange}
        />
      );
    case 'editor':
      return tab.selectedFilePath ? (
        <EditorPane
          sessionId={sessionId}
          filePath={tab.selectedFilePath}
          themeMode={themeMode}
          active={active}
          onOpenInBrowser={
            onOpenInBrowser ? (filePath) => onOpenInBrowser(filePath, tab.pane) : undefined
          }
          onDirtyChange={(dirty) => onTabDirtyChange?.(tab.id, dirty)}
          onActiveFileChange={(nextPath) => {
            if (onActiveFileChange) {
              onActiveFileChange(tab.id, nextPath);
              return;
            }
            const title = nextPath
              ? nextPath.split(/[\\/]/u).pop() || nextPath
              : TAB_KIND_META.editor.title;
            void setTabFile(tab.id, nextPath, title).catch(() => {});
          }}
        />
      ) : (
        <div className="p-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.pickFileToOpen')}
        </div>
      );
    case 'browser':
      return (
        <p className="p-4 text-[length:var(--fs-sm)] text-[var(--text-muted)]">
          {t('workbench.browserReturnToMain')}
        </p>
      );
    case 'review':
      return (
        <div className="h-full flex items-center justify-center p-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.reviewMainOnly')}
        </div>
      );
    case 'side-chat':
      // 侧边对话自带会话/模型/草稿/审批，内容由主窗的 renderSideChat 渲染；
      // 独立窗口不承载它（否则会出现第二个侧边会话实例）。这里如实说明，不留空白。
      return (
        <div className="h-full flex items-center justify-center p-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.sideChatMainOnly')}
        </div>
      );
    case 'team':
      // 团队看板绑在协调会话上，拖出窗口里没有那份会话快照与订阅；
      // 与其在独立窗里画一张永远「正在读取」的空板，不如如实说明该回主窗用。
      return (
        <div className="h-full flex items-center justify-center p-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.teamMainOnly')}
        </div>
      );
    case 'subagent-session':
      return (
        <div className="h-full flex items-center justify-center p-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.subagentMainOnly')}
        </div>
      );
    case 'external-cli':
      return (
        <div className="h-full flex items-center justify-center p-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.externalCliMainOnly')}
        </div>
      );
    case 'plugin':
      return (
        <div className="h-full flex items-center justify-center p-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.pluginMainOnly')}
        </div>
      );
    default:
      return null;
  }
};
