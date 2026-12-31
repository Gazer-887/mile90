import { deliverToConversation, type AttachmentDeliveryStatus } from '@renderer/services/conversation-attachments';
import React, {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useI18n } from '@renderer/i18n';
import { createPortal } from 'react-dom';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  ExternalLink,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type {
  WorkbenchFileContent,
  WorkbenchImportProgress,
  WorkbenchImportResult,
  WorkbenchMediaPreview,
  WorkbenchTreeNode,
} from '@shared/contracts';
import { remapWorkbenchFilePath } from '@shared/workbench-window';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { readWindowFrameHeight } from '@renderer/components/common/WindowFrame';
import { FileTypeIcon } from '@renderer/components/common/file-icons';
import { SafeTextRenderer } from '@renderer/components/common/SafeTextRenderer';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { IconButton } from '@renderer/components/ui/IconButton';
import { PortalContainerContext } from '@renderer/components/ui/PortalContainerContext';
import { useToast } from '@renderer/components/ui/Toast';
import {
  WorkbenchMediaPreviewView,
  isMarkdownFilePath,
  isMediaOrBinaryPreviewPath,
  type MarkdownPreviewMode,
} from '@renderer/components/workbench/EditorPane';
import { copyTextToClipboard, getBridgeOrNull, requireBridge } from '@renderer/services/host-bridge';
import { formatBytes } from '@renderer/utils/format';
import { filterExplorerImportFiles, isFileLikeDrag, isWorkbenchFileDrag, writeWorkbenchFileDrag } from './file-drag';

export interface ExplorerPaneProps {
  sessionId: string;
  workspaceRoot: string;
  initialFilePath?: string | null;
  /** 提供后点击文件交给外层开编辑器页签，本面板不再内联预览，文件树占满 100% 宽度。 */
  onOpenFile?: (filePath: string) => void;
  /** 提供后允许 HTML/HTM 文件在内置浏览器中打开。 */
  onOpenInBrowser?: (filePath: string) => void;
  htmlFileClickPreview?: boolean;
  onAttachToChat?: (filePath: string) => Promise<AttachmentDeliveryStatus>;
}

interface CreatingState {
  parentPath: string;
  kind: 'file' | 'directory';
  value: string;
}

interface RenamingState {
  targetPath: string;
  kind: 'file' | 'directory';
  value: string;
}

export function isEventInsideContextMenu(
  target: EventTarget | null,
  menuEl: Pick<Node, 'contains'> | null,
): boolean {
  if (!menuEl || !target) return false;
  if ((target as unknown) === menuEl) return true;
  try {
    return menuEl.contains(target as Node);
  } catch {
    return false;
  }
}

interface ContextMenuState {
  node: WorkbenchTreeNode;
  anchorX: number;
  anchorY: number;
  x: number;
  y: number;
  maxHeight: number;
}

export function computeExplorerContextMenuPosition(params: {
  clientX: number;
  clientY: number;
  viewportWidth: number;
  viewportHeight: number;
  frameHeight: number;
  nodeKind: WorkbenchTreeNode['kind'];
  margin?: number;
  menuWidth?: number;
  menuHeight?: number;
}): { x: number; y: number; maxHeight: number } {
  const margin = params.margin ?? 8;
  const menuW =
    typeof params.menuWidth === 'number' && Number.isFinite(params.menuWidth) && params.menuWidth > 0
      ? params.menuWidth
      : 216;
  const minTop = Math.max(0, params.frameHeight) + margin;
  const availableHeight = Math.max(120, params.viewportHeight - minTop - margin);
  const fallbackHeight = params.nodeKind === 'directory' ? 320 : 380;
  const targetHeight =
    typeof params.menuHeight === 'number' && Number.isFinite(params.menuHeight) && params.menuHeight > 0
      ? params.menuHeight
      : fallbackHeight;
  const effectiveH = Math.min(targetHeight, availableHeight);
  const maxX = Math.max(margin, params.viewportWidth - menuW - margin);
  const x = Math.max(margin, Math.min(params.clientX, maxX));
  const maxY = Math.max(minTop, params.viewportHeight - effectiveH - margin);
  const y = Math.max(minTop, Math.min(params.clientY, maxY));
  const remainingHeight = Math.max(0, params.viewportHeight - y - margin);
  const maxHeight = Math.min(availableHeight, Math.max(1, remainingHeight));
  return { x, y, maxHeight };
}

function measureExplorerContextMenuSize(el: HTMLDivElement | null): {
  menuWidth?: number;
  menuHeight?: number;
} {
  if (!el) return {};
  const measuredWidth = Math.ceil(el.offsetWidth);
  const measuredHeight = Math.ceil(el.scrollHeight + Math.max(0, el.offsetHeight - el.clientHeight));
  return {
    ...(measuredWidth > 0 ? { menuWidth: measuredWidth } : {}),
    ...(measuredHeight > 0 ? { menuHeight: measuredHeight } : {}),
  };
}

export function isHtmlPreviewPath(filePath: string): boolean {
  return /\.(?:html|htm)$/i.test(filePath.trim());
}

export function isZipArchivePath(filePath: string): boolean {
  return /\.zip$/i.test(filePath.trim());
}

export interface ExplorerContextActions {
  showOpenInBrowser: boolean;
  showExtractArchive: boolean;
  showCompressArchive: boolean;
}

export function resolveExplorerContextActions(
  node: Pick<WorkbenchTreeNode, 'kind' | 'path'>,
  workspaceRoot: string,
): ExplorerContextActions {
  const isFile = node.kind === 'file';
  return {
    showOpenInBrowser: isFile && isHtmlPreviewPath(node.path),
    showExtractArchive: isFile && isZipArchivePath(node.path),
    showCompressArchive: toRelativeWorkspacePath(workspaceRoot, node.path) !== '.',
  };
}

function toRelativeWorkspacePath(workspaceRoot: string, fullPath: string): string {
  const normRoot = workspaceRoot.replace(/[\\/]+$/, '');
  const compareRoot = normRoot.toLowerCase();
  const compareFull = fullPath.toLowerCase();
  if (compareFull.startsWith(compareRoot)) {
    const rest = fullPath.slice(normRoot.length).replace(/^[\\/]+/, '');
    return rest || '.';
  }
  return fullPath;
}

function findNodeByPath(
  nodes: readonly WorkbenchTreeNode[],
  targetPath: string | null,
): WorkbenchTreeNode | null {
  if (!targetPath) return null;
  for (const node of nodes) {
    if (node.path === targetPath) return node;
    if (node.children.length > 0) {
      const found = findNodeByPath(node.children, targetPath);
      if (found) return found;
    }
  }
  return null;
}

function parentDirOf(fullPath: string, fallbackRoot: string): string {
  const idx = Math.max(fullPath.lastIndexOf('/'), fullPath.lastIndexOf('\\'));
  if (idx <= 0) return fallbackRoot;
  const parent = fullPath.slice(0, idx);
  return parent.length >= fallbackRoot.replace(/[\\/]+$/, '').length ? parent : fallbackRoot;
}

interface InlineNameInputRowProps {
  depth: number;
  kind: 'file' | 'directory';
  value: string;
  placeholder: string;
  ariaLabel: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

const InlineNameInputRow: React.FC<InlineNameInputRowProps> = ({
  depth,
  kind,
  value,
  placeholder,
  ariaLabel,
  onChange,
  onSubmit,
  onCancel,
}) => {
  const submittedRef = useRef(false);
  return (
    <div
      style={{ paddingLeft: `${depth * 14 + 8}px` }}
      className="w-full flex items-center gap-1.5 pr-2 py-0.5"
    >
      <span className="w-3.5 shrink-0" aria-hidden="true" />
      <FileTypeIcon
        fileName={value || (kind === 'directory' ? 'folder' : 'file')}
        isDir={kind === 'directory'}
        size={14}
      />
      <input
        type="text"
        autoFocus
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            if (submittedRef.current) return;
            submittedRef.current = true;
            onSubmit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            submittedRef.current = true;
            onCancel();
          }
        }}
        onBlur={() => {
          if (submittedRef.current) return;
          if (value.trim().length > 0) {
            submittedRef.current = true;
            onSubmit();
          } else {
            onCancel();
          }
        }}
        className="flex-1 min-w-0 px-1.5 py-0.5 rounded-[var(--radius-tag)] bg-[var(--bg-island)] border border-[var(--focus-ring)] text-[length:var(--fs-xs)] text-[var(--text-primary)] outline-none"
      />
    </div>
  );
};

interface TreeNodeRowProps {
  node: WorkbenchTreeNode;
  depth: number;
  selectedPath: string | null;
  expandedMap: Record<string, boolean>;
  dropTarget: string | null;
  loadingMap: Record<string, boolean>;
  creatingState: CreatingState | null;
  renamingState: RenamingState | null;
  onToggleDir: (node: WorkbenchTreeNode) => void;
  onSelectFile: (node: WorkbenchTreeNode) => void;
  nativeDragAvailable: boolean;
  onFileDragStart: (event: React.DragEvent, path: string) => void;
  onContextMenuNode: (e: React.MouseEvent, node: WorkbenchTreeNode) => void;
  onStartRename: (node: WorkbenchTreeNode) => void;
  onTrashNode: (node: WorkbenchTreeNode) => void;
  onChangeCreatingValue: (value: string) => void;
  onSubmitCreating: () => void;
  onCancelCreating: () => void;
  onChangeRenamingValue: (value: string) => void;
  onSubmitRenaming: () => void;
  onCancelRenaming: () => void;
}

const TreeNodeRow: React.FC<TreeNodeRowProps> = ({
  node,
  depth,
  selectedPath,
  expandedMap,
  dropTarget,
  loadingMap,
  creatingState,
  renamingState,
  onToggleDir,
  onSelectFile,
  nativeDragAvailable,
  onFileDragStart,
  onContextMenuNode,
  onStartRename,
  onTrashNode,
  onChangeCreatingValue,
  onSubmitCreating,
  onCancelCreating,
  onChangeRenamingValue,
  onSubmitRenaming,
  onCancelRenaming,
}) => {
  const { t } = useI18n();
  const isDir = node.kind === 'directory';
  const isExpanded = Boolean(expandedMap[node.path]);
  const isLoading = Boolean(loadingMap[node.path]);
  const isSelected = selectedPath === node.path;
  const isRenamingHere = renamingState?.targetPath === node.path;
  const isCreatingInsideHere = isDir && isExpanded && creatingState?.parentPath === node.path;

  return (
    <div>
      {isRenamingHere ? (
        <InlineNameInputRow
          depth={depth}
          kind={node.kind}
          value={renamingState.value}
          placeholder={t('workbench.explorerRenamePlaceholder')}
          ariaLabel={t('workbench.explorerRenameNamed', { name: node.name })}
          onChange={onChangeRenamingValue}
          onSubmit={onSubmitRenaming}
          onCancel={onCancelRenaming}
        />
      ) : (
        <button
          type="button"
          title={isDir ? node.path : `${node.path}\n${t(nativeDragAvailable ? 'workbench.explorerDragExternal' : 'workbench.explorerDragAttachment')}`}
          draggable={!isDir}
          onDragStart={isDir ? undefined : (event) => onFileDragStart(event, node.path)}
          data-import-path={node.path}
          data-import-kind={node.kind}
          aria-label={t(isDir ? 'workbench.explorerFolderNamed' : 'workbench.explorerFileNamed', { name: node.name })}
          onClick={() => (isDir ? onToggleDir(node) : onSelectFile(node))}
          onContextMenu={(e) => onContextMenuNode(e, node)}
          onKeyDown={(e) => {
            if (e.key === 'F2') {
              e.preventDefault();
              e.stopPropagation();
              onStartRename(node);
            } else if (e.key === 'Delete') {
              e.preventDefault();
              e.stopPropagation();
              onTrashNode(node);
            }
          }}
          style={{ paddingLeft: `${depth * 14 + 8}px` }}
          className={[
            'w-full flex items-center gap-1.5 pr-2 py-1 text-left text-[length:var(--fs-xs)]',
            'rounded-[var(--radius-tag)] cursor-pointer transition-[background-color] duration-[var(--duration-micro)]',
            isSelected
              ? 'bg-[var(--bg-active)] text-[var(--text-primary)] font-medium'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            isDir && dropTarget === node.path ? 'ring-1 ring-inset ring-[var(--focus-ring)]' : '',
          ].join(' ')}
        >
          {isDir ? (
            isExpanded ? (
              <ChevronDown className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            ) : (
              <ChevronRight className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            )
          ) : (
            <span className="w-3.5 shrink-0" aria-hidden="true" />
          )}
          <FileTypeIcon fileName={node.name} isDir={isDir} isOpen={isExpanded} size={14} />
          <span className="truncate">{node.name}</span>
          {isLoading ? (
            <span className="ml-auto text-[length:var(--fs-count)] text-[var(--text-faint)]">…</span>
          ) : null}
        </button>
      )}

      {isDir && isExpanded ? (
        <div className="relative">
          <div
            aria-hidden="true"
            style={{ left: `${depth * 14 + 14}px` }}
            className="absolute top-0 bottom-0 w-px bg-[var(--border-hairline)] pointer-events-none"
          />
          {isCreatingInsideHere && creatingState ? (
            <InlineNameInputRow
              depth={depth + 1}
              kind={creatingState.kind}
              value={creatingState.value}
              placeholder={
                creatingState.kind === 'directory'
                  ? t('workbench.explorerNewFolderPlaceholder')
                  : t('workbench.explorerNewFilePlaceholder')
              }
              ariaLabel={
                creatingState.kind === 'directory' ? t('workbench.explorerNewFolderName') : t('workbench.explorerNewFileName')
              }
              onChange={onChangeCreatingValue}
              onSubmit={onSubmitCreating}
              onCancel={onCancelCreating}
            />
          ) : null}
          {node.children.length === 0 && node.childrenLoaded && !isCreatingInsideHere ? (
            <div
              style={{ paddingLeft: `${(depth + 1) * 14 + 12}px` }}
              className="py-1 text-[length:var(--fs-count)] text-[var(--text-faint)]"
            >
              {t('workbench.explorerEmptyDirectory')}
            </div>
          ) : (
            node.children.map((child) => (
              <TreeNodeRow
                key={child.path}
                node={child}
                depth={depth + 1}
                selectedPath={selectedPath}
                expandedMap={expandedMap}
                dropTarget={dropTarget}
                loadingMap={loadingMap}
                creatingState={creatingState}
                renamingState={renamingState}
                onToggleDir={onToggleDir}
                onSelectFile={onSelectFile}
                nativeDragAvailable={nativeDragAvailable}
                onFileDragStart={onFileDragStart}
                onContextMenuNode={onContextMenuNode}
                onStartRename={onStartRename}
                onTrashNode={onTrashNode}
                onChangeCreatingValue={onChangeCreatingValue}
                onSubmitCreating={onSubmitCreating}
                onCancelCreating={onCancelCreating}
                onChangeRenamingValue={onChangeRenamingValue}
                onSubmitRenaming={onSubmitRenaming}
                onCancelRenaming={onCancelRenaming}
              />
            ))
          )}
        </div>
      ) : null}
    </div>
  );
};

function mergeDirectoryChildren(
  nodes: WorkbenchTreeNode[],
  targetPath: string,
  children: WorkbenchTreeNode[],
): WorkbenchTreeNode[] {
  return nodes.map((n) => {
    if (n.path === targetPath) {
      return { ...n, childrenLoaded: true, children };
    }
    if (n.children.length > 0) {
      return { ...n, children: mergeDirectoryChildren(n.children, targetPath, children) };
    }
    return n;
  });
}

export const ExplorerPane: React.FC<ExplorerPaneProps> = ({
  sessionId,
  workspaceRoot,
  initialFilePath,
  onOpenFile,
  onOpenInBrowser,
  htmlFileClickPreview = false,
  onAttachToChat,
}) => {
  const { locale, t } = useI18n();
  const toast = useToast();
  const portalContainer = useContext(PortalContainerContext);
  const [tree, setTree] = useState<WorkbenchTreeNode[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<unknown>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [cancelingImport, setCancelingImport] = useState(false);
  const [importProgress, setImportProgress] = useState<WorkbenchImportProgress | null>(null);
  const [importReport, setImportReport] = useState<WorkbenchImportResult | null>(null);
  const [importError, setImportError] = useState<unknown>(null);
  const importPendingRef = useRef<string | null>(null);
  const currentScope = useRef({ sessionId, workspaceRoot });
  currentScope.current = { sessionId, workspaceRoot };
  const treeRequest = useRef(0);

  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
  const expandedMapRef = useRef<Record<string, boolean>>({});
  expandedMapRef.current = expandedMap;
  const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});
  const [selectedPath, setSelectedPath] = useState<string | null>(initialFilePath ?? null);

  const [creatingState, setCreatingState] = useState<CreatingState | null>(null);
  const [renamingState, setRenamingState] = useState<RenamingState | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  /** 待确认移入回收站的节点；确认框非阻塞，所以删除动作改到确认后执行。 */
  const [trashTarget, setTrashTarget] = useState<WorkbenchTreeNode | null>(null);
  const [trashing, setTrashing] = useState(false);
  /** 确认框打开期间可能连点两次确认：用 ref 立即封口，不等下一次渲染。 */
  const trashConfirmRef = useRef(false);

  const [fileContent, setFileContent] = useState<WorkbenchFileContent | null>(null);
  const [mediaPreview, setMediaPreview] = useState<WorkbenchMediaPreview | null>(null);
  const [mdMode, setMdMode] = useState<MarkdownPreviewMode>('preview');
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<unknown>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isWideContainer, setIsWideContainer] = useState(false);

  // 主窗口停靠态（提供 onOpenFile）时，点文件直接开编辑器页签，文件树占满 100% 宽度，不留右侧空白预览区。
  const showInlinePreview = !onOpenFile;

  useEffect(() => {
    setImportReport(null);
    setImportError(null);
    return () => {
      const requestId = importPendingRef.current;
      if (requestId) void getBridgeOrNull()?.workbenchCancelImport?.(requestId).catch(() => undefined);
    };
  }, [sessionId, workspaceRoot]);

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

  // 点击外部、按 Esc 或外部容器滚动时关闭右键菜单（菜单自身滚动不关闭）；窗口缩放时实时重限位置与高度，保障窄窗底部项可达。
  const contextMenuOpen = contextMenu !== null;
  const contextMenuIdentity = contextMenu
    ? `${contextMenu.node.path}:${contextMenu.anchorX}:${contextMenu.anchorY}`
    : null;
  useLayoutEffect(() => {
    if (!contextMenuIdentity) return;
    const measured = measureExplorerContextMenuSize(contextMenuRef.current);
    if (!(measured.menuWidth && measured.menuHeight)) return;
    setContextMenu((prev) => {
      if (!prev) return null;
      const pos = computeExplorerContextMenuPosition({
        clientX: prev.anchorX,
        clientY: prev.anchorY,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        frameHeight: readWindowFrameHeight(),
        nodeKind: prev.node.kind,
        menuWidth: measured.menuWidth,
        menuHeight: measured.menuHeight,
      });
      if (pos.x === prev.x && pos.y === prev.y && pos.maxHeight === prev.maxHeight) {
        return prev;
      }
      return { ...prev, x: pos.x, y: pos.y, maxHeight: pos.maxHeight };
    });
  }, [contextMenuIdentity]);

  useEffect(() => {
    if (!contextMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (isEventInsideContextMenu(e.target, contextMenuRef.current)) return;
      setContextMenu(null);
    };
    const onScroll = (e: Event) => {
      if (isEventInsideContextMenu(e.target, contextMenuRef.current)) return;
      setContextMenu(null);
    };
    const onResize = () => {
      setContextMenu((prev) => {
        if (!prev) return null;
        const measured = measureExplorerContextMenuSize(contextMenuRef.current);
        const pos = computeExplorerContextMenuPosition({
          clientX: prev.anchorX,
          clientY: prev.anchorY,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          frameHeight: readWindowFrameHeight(),
          nodeKind: prev.node.kind,
          ...measured,
        });
        if (pos.x === prev.x && pos.y === prev.y && pos.maxHeight === prev.maxHeight) {
          return prev;
        }
        return { ...prev, x: pos.x, y: pos.y, maxHeight: pos.maxHeight };
      });
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [contextMenuOpen]);

  const loadRootTree = useCallback(async () => {
    const request = ++treeRequest.current;
    const isCurrent = () => request === treeRequest.current && currentScope.current.sessionId === sessionId &&
      currentScope.current.workspaceRoot === workspaceRoot;
    setTreeLoading(true);
    setTreeError(null);
    try {
      const bridge = requireBridge();
      let nodes = await bridge.workbenchReadTree({
        sessionId,
        rootPath: workspaceRoot,
        maxDepth: 1,
      });
      // 刷新时顺手恢复当前已展开的子目录内容，避免新建/重命名/删除后整棵树坍缩。
      const expandedDirs = Object.entries(expandedMapRef.current)
        .filter(([, open]) => open)
        .map(([dirPath]) => dirPath)
        .sort((a, b) => a.length - b.length);
      for (const dirPath of expandedDirs) {
        try {
          const children = await bridge.workbenchReadTree({
            sessionId,
            rootPath: dirPath,
            maxDepth: 1,
          });
          nodes = mergeDirectoryChildren(nodes, dirPath, children);
        } catch {
          // 已被重命名或删除的子目录跳过
        }
      }
      if (isCurrent()) setTree(nodes);
    } catch (err) {
      if (isCurrent()) setTreeError(err);
    } finally {
      if (isCurrent()) setTreeLoading(false);
    }
  }, [sessionId, workspaceRoot]);

  const loadFile = useCallback(
    async (path: string) => {
      setSelectedPath(path);
      // 外层接管打开动作（开编辑器页签）时，本面板不再内联读一遍同一文件。
      if (onOpenFile) {
        onOpenFile(path);
        return;
      }
      setFileLoading(true);
      setFileError(null);
      setMediaPreview(null);
      try {
        const bridge = requireBridge();
        if (isMediaOrBinaryPreviewPath(path) && bridge.workbenchReadMediaPreview) {
          const preview = await bridge.workbenchReadMediaPreview({
            sessionId,
            targetPath: path,
          });
          setFileContent(null);
          setMediaPreview(preview);
          return;
        }
        const content = await bridge.workbenchReadFile({ sessionId, path });
        if (content.encoding !== 'utf-8') {
          setFileContent(null);
          if (bridge.workbenchReadMediaPreview) {
            const preview = await bridge.workbenchReadMediaPreview({
              sessionId,
              targetPath: path,
            });
            setMediaPreview(preview);
          } else {
            setMediaPreview({
              path: content.path || path,
              kind: 'binary',
              mimeType: 'application/octet-stream',
              sizeBytes: content.sizeBytes,
              dataUrl: null,
            });
          }
          return;
        }
        setFileContent(content);
      } catch (err) {
        setFileContent(null);
        setMediaPreview(null);
        setFileError(err);
      } finally {
        setFileLoading(false);
      }
    },
    [sessionId, onOpenFile],
  );

  const openSelectedFile = (path: string) => {
    if (htmlFileClickPreview && onOpenInBrowser && isHtmlPreviewPath(path)) {
      setSelectedPath(path);
      onOpenInBrowser(path);
      return;
    }
    void loadFile(path);
  };

  useEffect(() => {
    void loadRootTree();
  }, [loadRootTree]);

  useEffect(() => {
    if (initialFilePath) {
      void loadFile(initialFilePath);
    }
  }, [initialFilePath, loadFile]);

  const ensureDirExpanded = useCallback(
    async (dirNode: WorkbenchTreeNode) => {
      setExpandedMap((prev) => ({ ...prev, [dirNode.path]: true }));
      if (!dirNode.childrenLoaded) {
        setLoadingMap((prev) => ({ ...prev, [dirNode.path]: true }));
        try {
          const bridge = requireBridge();
          const children = await bridge.workbenchReadTree({
            sessionId,
            rootPath: dirNode.path,
            maxDepth: 1,
          });
          setTree((prev) => mergeDirectoryChildren(prev, dirNode.path, children));
        } catch (err) {
          setTreeError(err);
        } finally {
          setLoadingMap((prev) => ({ ...prev, [dirNode.path]: false }));
        }
      }
    },
    [sessionId],
  );

  const handleToggleDir = async (node: WorkbenchTreeNode) => {
    setSelectedPath(node.path);
    const nextOpen = !expandedMap[node.path];
    setExpandedMap((prev) => ({ ...prev, [node.path]: nextOpen }));
    if (nextOpen && !node.childrenLoaded) {
      setLoadingMap((prev) => ({ ...prev, [node.path]: true }));
      try {
        const bridge = requireBridge();
        const children = await bridge.workbenchReadTree({
          sessionId,
          rootPath: node.path,
          maxDepth: 1,
        });
        setTree((prev) => mergeDirectoryChildren(prev, node.path, children));
      } catch (err) {
        setTreeError(err);
      } finally {
        setLoadingMap((prev) => ({ ...prev, [node.path]: false }));
      }
    }
  };

  /** 解析新建文件/文件夹的目标父目录：选中文件夹则在其中新建，选中文件则在其父目录新建，否则在工作区根新建。 */
  const resolveTargetParentDir = useCallback(
    (explicitDirNode?: WorkbenchTreeNode | null): string => {
      if (explicitDirNode && explicitDirNode.kind === 'directory') {
        return explicitDirNode.path;
      }
      const selectedNode = findNodeByPath(tree, selectedPath);
      if (selectedNode) {
        if (selectedNode.kind === 'directory') {
          return selectedNode.path;
        }
        return parentDirOf(selectedNode.path, workspaceRoot);
      }
      return workspaceRoot;
    },
    [tree, selectedPath, workspaceRoot],
  );

  const handleStartCreate = useCallback(
    async (kind: 'file' | 'directory', explicitDirNode?: WorkbenchTreeNode | null) => {
      setContextMenu(null);
      setRenamingState(null);
      setTreeError(null);
      const targetParent = resolveTargetParentDir(explicitDirNode);
      const dirNode = explicitDirNode ?? findNodeByPath(tree, targetParent);
      if (dirNode && dirNode.kind === 'directory') {
        await ensureDirExpanded(dirNode);
      }
      setCreatingState({
        parentPath: targetParent,
        kind,
        value: '',
      });
    },
    [resolveTargetParentDir, tree, ensureDirExpanded],
  );

  const handleSubmitCreating = useCallback(async () => {
    if (!creatingState) return;
    const trimmed = creatingState.value.trim();
    const current = creatingState;
    setCreatingState(null);
    if (!trimmed) return;
    setTreeError(null);
    try {
      const bridge = requireBridge();
      if (current.kind === 'directory') {
        if (!bridge.workbenchCreateDir) {
          throw new Error(t('workbench.explorerCannotCreateFolder'));
        }
        const created = await bridge.workbenchCreateDir({
          sessionId,
          dirPath: current.parentPath,
          name: trimmed,
        });
        setSelectedPath(created.path);
        await loadRootTree();
      } else {
        if (!bridge.workbenchCreateFile) {
          throw new Error(t('workbench.explorerCannotCreateFile'));
        }
        const created = await bridge.workbenchCreateFile({
          sessionId,
          dirPath: current.parentPath,
          name: trimmed,
        });
        await loadRootTree();
        await loadFile(created.path);
      }
    } catch (err) {
      setTreeError(err);
    }
  }, [creatingState, sessionId, loadRootTree, loadFile]);

  const handleStartRename = useCallback((node: WorkbenchTreeNode) => {
    setContextMenu(null);
    setCreatingState(null);
    setTreeError(null);
    setSelectedPath(node.path);
    setRenamingState({
      targetPath: node.path,
      kind: node.kind,
      value: node.name,
    });
  }, []);

  const handleSubmitRenaming = useCallback(async () => {
    if (!renamingState) return;
    const current = renamingState;
    const trimmed = current.value.trim();
    setRenamingState(null);
    const oldName = current.targetPath.split(/[\\/]/u).pop() ?? '';
    if (!trimmed || trimmed === oldName) return;
    setTreeError(null);
    try {
      const bridge = requireBridge();
      if (!bridge.workbenchRenamePath) {
        throw new Error(t('workbench.explorerCannotRename'));
      }
      const res = await bridge.workbenchRenamePath({
        sessionId,
        targetPath: current.targetPath,
        newName: trimmed,
      });
      if (currentScope.current.sessionId !== sessionId || currentScope.current.workspaceRoot !== workspaceRoot) return;
      if (current.kind === 'directory') {
        const rename = { fromPath: current.targetPath, toPath: res.path, isDirectory: true, windows: /^[a-z]:[\\/]/iu.test(res.path) };
        const expanded = Object.fromEntries(Object.entries(expandedMapRef.current).map(([filePath, open]) => [
          remapWorkbenchFilePath(filePath, rename) ?? filePath, open,
        ]));
        expandedMapRef.current = expanded;
        setExpandedMap(expanded);
      }
      setSelectedPath(res.path);
      await loadRootTree();
    } catch (err) {
      setTreeError(err);
    }
  }, [renamingState, sessionId, workspaceRoot, loadRootTree]);

  const handleTrashNode = useCallback((node: WorkbenchTreeNode) => {
    setContextMenu(null);
    trashConfirmRef.current = false;
    setTrashTarget(node);
  }, []);

  const confirmTrashNode = useCallback(
    async (node: WorkbenchTreeNode) => {
      if (trashConfirmRef.current) return;
      trashConfirmRef.current = true;
      setTrashing(true);
      setTreeError(null);
      try {
        const bridge = requireBridge();
        if (!bridge.workbenchTrashPath) {
          throw new Error(t('workbench.explorerCannotTrash'));
        }
        await bridge.workbenchTrashPath({
          sessionId,
          targetPath: node.path,
        });
        if (selectedPath === node.path) {
          setSelectedPath(null);
          setFileContent(null);
          setMediaPreview(null);
        }
        toast?.show({ tone: 'success', message: t('workbench.explorerTrashed', { name: node.name }) });
        await loadRootTree();
      } catch (err) {
        setTreeError(err);
      } finally {
        trashConfirmRef.current = false;
        setTrashing(false);
        setTrashTarget(null);
      }
    },
    [sessionId, selectedPath, toast, loadRootTree],
  );

  const handleAttachToChat = useCallback(
    (node: WorkbenchTreeNode) => {
      setContextMenu(null);
      // 附件结果走 Toast：fileError 只在文件预览分支渲染，写它会顶掉已打开的文件或在树视图里不可见。
      const showUnavailable = () => toast?.show({
        tone: 'error', message: t('workbench.explorerCrossWindowAttachUnavailable'),
      });
      const delivery = onAttachToChat ? onAttachToChat(node.path) : deliverToConversation(sessionId, node.path);
      void delivery.then(status => {
        if (status === 'saved') {
          toast?.show({ tone: 'success', message: t('workbench.explorerAttached', { name: node.name }) });
        } else if (status === 'path-inserted') {
          toast?.show({ tone: 'success', message: t('workbench.explorerPathInserted', { name: node.name }) });
        } else if (status === 'rejected') {
          toast?.show({ tone: 'error', message: t('chat.composerDropItemRejected') });
        } else showUnavailable();
      }, showUnavailable);
    },
    [toast, onAttachToChat, sessionId, t],
  );

  const handleOpenExternalPath = useCallback(
    async (node: WorkbenchTreeNode) => {
      setContextMenu(null);
      setTreeError(null);
      try {
        const bridge = requireBridge();
        if (!bridge.workbenchOpenExternalPath) {
          throw new Error(t('workbench.openInSystemUnavailable'));
        }
        await bridge.workbenchOpenExternalPath({
          sessionId,
          targetPath: node.path,
        });
      } catch (err) {
        setTreeError(err);
      }
    },
    [sessionId],
  );

  const handleRevealInFolder = useCallback(
    async (node: WorkbenchTreeNode) => {
      setContextMenu(null);
      setTreeError(null);
      try {
        const bridge = requireBridge();
        if (!bridge.workbenchRevealInFolder) {
          throw new Error(t('workbench.revealInExplorerUnavailable'));
        }
        await bridge.workbenchRevealInFolder({
          sessionId,
          targetPath: node.path,
        });
      } catch (err) {
        setTreeError(err);
      }
    },
    [sessionId],
  );

  const handleCopyPath = useCallback(
    async (text: string, label: string) => {
      setContextMenu(null);
      const ok = await copyTextToClipboard(text).catch(() => false);
      if (ok) {
        toast?.show({ tone: 'success', message: label });
      } else if (toast) {
        toast.show({ tone: 'error', message: t('workbench.tabPathCopyFailed') });
      } else {
        setTreeError(new Error(t('workbench.tabPathCopyFailed')));
      }
    },
    [toast, t],
  );

  const handleOpenInBrowser = useCallback(
    (node: WorkbenchTreeNode) => {
      setContextMenu(null);
      onOpenInBrowser?.(node.path);
    },
    [onOpenInBrowser],
  );

  const handleExtractArchive = useCallback(
    async (node: WorkbenchTreeNode, mode: 'here' | 'subfolder') => {
      setContextMenu(null);
      setTreeError(null);
      try {
        const bridge = requireBridge();
        if (!bridge.workbenchExtractArchive) {
          throw new Error(t('workbench.explorerCannotExtractZip'));
        }
        const res = await bridge.workbenchExtractArchive({
          sessionId,
          targetPath: node.path,
          mode,
        });
        await loadRootTree();
        toast?.show({
          tone: 'success',
          message: t('workbench.explorerExtracted', { name: node.name, count: res.extractedFiles }),
        });
      } catch (err) {
        setTreeError(err);
      }
    },
    [sessionId, loadRootTree, toast],
  );

  const handleCompressArchive = useCallback(
    async (node: WorkbenchTreeNode) => {
      setContextMenu(null);
      setTreeError(null);
      try {
        const bridge = requireBridge();
        if (!bridge.workbenchCompressArchive) {
          throw new Error(t('workbench.explorerCannotCreateZip'));
        }
        const res = await bridge.workbenchCompressArchive({
          sessionId,
          targetPath: node.path,
        });
        await loadRootTree();
        const archiveName = res.archivePath.split(/[\\/]/u).pop() ?? `${node.name}.zip`;
        toast?.show({
          tone: 'success',
          message: t('workbench.explorerZipped', { name: archiveName }),
        });
      } catch (err) {
        setTreeError(err);
      }
    },
    [sessionId, loadRootTree, toast],
  );

  const handleContextMenuNode = useCallback(
    (e: React.MouseEvent, node: WorkbenchTreeNode) => {
      e.preventDefault();
      e.stopPropagation();
      setSelectedPath(node.path);
      const pos = computeExplorerContextMenuPosition({
        clientX: e.clientX,
        clientY: e.clientY,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        frameHeight: readWindowFrameHeight(),
        nodeKind: node.kind,
      });
      setContextMenu({ node, anchorX: e.clientX, anchorY: e.clientY, ...pos });
    },
    [],
  );

  const resolveDropTarget = (event: React.DragEvent<HTMLDivElement>): string => {
    const row = (event.target as Element).closest<HTMLElement>('[data-import-path]');
    const rowPath = row?.dataset.importPath;
    if (!rowPath) return workspaceRoot;
    return row.dataset.importKind === 'directory' ? rowPath : parentDirOf(rowPath, workspaceRoot);
  };

  const handleCancelImport = async () => {
    const requestId = importPendingRef.current;
    if (!requestId) return;
    setCancelingImport(true);
    try {
      const canceled = await requireBridge().workbenchCancelImport?.(requestId);
      if (!canceled && importPendingRef.current === requestId) setCancelingImport(false);
    } catch (error) {
      if (importPendingRef.current === requestId) {
        setImportError(error);
        setCancelingImport(false);
      }
    }
  };

  const handleDropFiles = async (event: React.DragEvent<HTMLDivElement>) => {
    if (!isFileLikeDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(null);
    const bridge = getBridgeOrNull();
    const files = filterExplorerImportFiles(event.dataTransfer, workspaceRoot, (file) => bridge?.getPathForFile?.(file));
    if (importPendingRef.current || files.length === 0) return;

    const requestId = window.crypto.randomUUID();
    const targetDir = resolveDropTarget(event);
    const stillHere = () => currentScope.current.sessionId === sessionId &&
      currentScope.current.workspaceRoot === workspaceRoot;
    importPendingRef.current = requestId;
    setImporting(true);
    setCancelingImport(false);
    setImportError(null);
    setImportReport(null);
    setImportProgress(null);
    let unsubscribe: (() => void) | undefined;
    try {
      const bridge = requireBridge();
      if (!bridge.workbenchImportFiles) throw new Error(t('workbench.explorerCannotImport'));
      unsubscribe = bridge.workbenchSubscribeImportProgress?.((progress) => {
        if (progress.requestId === requestId && stillHere()) setImportProgress(progress);
      });
      const result = await bridge.workbenchImportFiles({ requestId, sessionId, targetDir }, files);
      if (!stillHere()) return;
      if (result.changed) {
        if (targetDir !== workspaceRoot) {
          const next = { ...expandedMapRef.current, [targetDir]: true };
          expandedMapRef.current = next;
          setExpandedMap(next);
        }
        await loadRootTree();
      }
      if (!stillHere()) return;
      if (result.skippedCount > 0 || result.canceled) {
        setImportReport(result);
      } else if (result.imported.length > 0) {
        toast?.show({ tone: 'success', message: t('workbench.explorerImported', { count: result.imported.length }) });
      }
    } catch (error) {
      if (stillHere()) setImportError(error);
    } finally {
      unsubscribe?.();
      importPendingRef.current = null;
      setCancelingImport(false);
      setImporting(false);
    }
  };

  const bridgeHasNativeDrag = Boolean(getBridgeOrNull()?.workbenchStartDrag);
  const [nativeDragAvailable, setNativeDragAvailable] = useState(bridgeHasNativeDrag);
  useEffect(() => {
    if (!bridgeHasNativeDrag) {
      setNativeDragAvailable(false);
      return;
    }
    const bridge = getBridgeOrNull();
    if (!bridge?.getAppInfo) return;
    let cancelled = false;
    void Promise.resolve(bridge.getAppInfo())
      .then((info) => {
        if (!cancelled && typeof info?.nativeWorkbenchDragAvailable === 'boolean') {
          setNativeDragAvailable(info.nativeWorkbenchDragAvailable);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bridgeHasNativeDrag]);

  const handleFileDragStart = (event: React.DragEvent, path: string) => {
    const bridge = getBridgeOrNull();
    if (event.ctrlKey && nativeDragAvailable && bridge?.workbenchStartDrag) {
      event.preventDefault();
      setImportError(null);
      void bridge.workbenchStartDrag({ sessionId, path }).catch(setImportError);
      return;
    }
    writeWorkbenchFileDrag(event.dataTransfer, path);
  };

  const isCreatingAtRoot = creatingState?.parentPath === workspaceRoot;
  const inlineIsMarkdown = Boolean(fileContent && isMarkdownFilePath(fileContent.path));

  const renderTreeNodes = () => (
    <>
      {isCreatingAtRoot && creatingState ? (
        <InlineNameInputRow
          depth={0}
          kind={creatingState.kind}
          value={creatingState.value}
          placeholder={
            creatingState.kind === 'directory'
              ? t('workbench.explorerNewFolderPlaceholder')
              : t('workbench.explorerNewFilePlaceholder')
          }
          ariaLabel={creatingState.kind === 'directory' ? t('workbench.explorerNewFolderName') : t('workbench.explorerNewFileName')}
          onChange={(val) =>
            setCreatingState((prev) => (prev ? { ...prev, value: val } : null))
          }
          onSubmit={() => void handleSubmitCreating()}
          onCancel={() => setCreatingState(null)}
        />
      ) : null}
      {tree.length === 0 && !treeLoading && !treeError && !isCreatingAtRoot ? (
        <div className="p-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.explorerEmptyWorkspace')}
        </div>
      ) : (
        tree.map((node) => (
          <TreeNodeRow
            key={node.path}
            node={node}
            depth={0}
            selectedPath={selectedPath}
            expandedMap={expandedMap}
            dropTarget={dropTarget}
            loadingMap={loadingMap}
            creatingState={creatingState}
            renamingState={renamingState}
            onToggleDir={(n) => void handleToggleDir(n)}
            onSelectFile={(node) => openSelectedFile(node.path)}
            nativeDragAvailable={nativeDragAvailable}
            onFileDragStart={handleFileDragStart}
            onContextMenuNode={handleContextMenuNode}
            onStartRename={handleStartRename}
            onTrashNode={(n) => handleTrashNode(n)}
            onChangeCreatingValue={(val) =>
              setCreatingState((prev) => (prev ? { ...prev, value: val } : null))
            }
            onSubmitCreating={() => void handleSubmitCreating()}
            onCancelCreating={() => setCreatingState(null)}
            onChangeRenamingValue={(val) =>
              setRenamingState((prev) => (prev ? { ...prev, value: val } : null))
            }
            onSubmitRenaming={() => void handleSubmitRenaming()}
            onCancelRenaming={() => setRenamingState(null)}
          />
        ))
      )}
    </>
  );

  const renderTreePane = (className: string) => (
    <div
      role="group"
      aria-label={t('workbench.explorerFileTree')}
      aria-busy={importing}
      className={`${className} ${dropTarget === workspaceRoot ? 'ring-1 ring-inset ring-[var(--focus-ring)]' : ''}`}
      onDragOver={(event) => {
        if (!isFileLikeDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        const blocked = importPendingRef.current || isWorkbenchFileDrag(event.dataTransfer);
        event.dataTransfer.dropEffect = blocked ? 'none' : 'copy';
        setDropTarget(blocked ? null : resolveDropTarget(event));
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) setDropTarget(null);
      }}
      onDrop={(event) => void handleDropFiles(event)}
    >
      {renderTreeNodes()}
    </div>
  );

  return (
    <div ref={containerRef} className="h-full flex flex-col min-h-0 relative">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-muted)] shrink-0">
        <span className="truncate font-[family-name:var(--font-mono)]" title={workspaceRoot}>
          {workspaceRoot}
        </span>
        <div className="flex items-center gap-0.5 shrink-0">
          <IconButton
            label={t('workbench.explorerNewFile')}
            size="sm"
            className="w-7 h-7"
            onClick={() => void handleStartCreate('file')}
          >
            <FilePlus className="icon-14" aria-hidden="true" />
          </IconButton>
          <IconButton
            label={t('workbench.explorerNewFolder')}
            size="sm"
            className="w-7 h-7"
            onClick={() => void handleStartCreate('directory')}
          >
            <FolderPlus className="icon-14" aria-hidden="true" />
          </IconButton>
          <IconButton
            label={t('workbench.explorerRefresh')}
            size="sm"
            className="w-7 h-7"
            onClick={() => void loadRootTree()}
          >
            <RefreshCw className={`icon-14 ${treeLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
          </IconButton>
          <IconButton
            label={t('workbench.explorerCollapseAll')}
            size="sm"
            className="w-7 h-7"
            onClick={() => setExpandedMap({})}
          >
            <ChevronsDownUp className="icon-14" aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      {treeError ? (
        <div className="p-3">
          <ErrorBanner
            error={treeError}
            onDismiss={() => setTreeError(null)}
            onAction={() => void loadRootTree()}
            actionLabel={t('workbench.explorerRefresh')}
          />
        </div>
      ) : null}

      {importError ? (
        <div className="p-3">
          <ErrorBanner error={importError} onDismiss={() => setImportError(null)} />
        </div>
      ) : null}

      {importReport ? (
        <div className="mx-2 my-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] px-2.5 py-1.5 text-[length:var(--fs-xs)]">
          <div className="flex items-start justify-between gap-1.5">
            <span role="status">
              {importReport.canceled ? t('workbench.explorerImportCancelled') : t('workbench.explorerImportResult')}{t('workbench.explorerImportCopied', { count: importReport.imported.length })}
              {importReport.skippedCount > 0 ? t('workbench.explorerImportSkipped', { count: importReport.skippedCount }) : ''}
              {importReport.partialNames.length > 0 ? (
                <span className="block text-[var(--status-warning)]">
                  {t('workbench.explorerImportPartial', { count: importReport.partialNames.length })}
                </span>
              ) : null}
            </span>
            <IconButton label={t('workbench.explorerDismissImportResult')} size="sm" onClick={() => setImportReport(null)}>
              <X className="icon-14" aria-hidden="true" />
            </IconButton>
          </div>
          {importReport.skipped.length > 0 ? (
            <details className="text-[var(--text-secondary)]">
              <summary className="cursor-pointer">{t('workbench.errorBannerExpandDetails')}</summary>
              {importReport.partialNames.length > 0 ? (
                <p className="my-1 break-words">{t('workbench.explorerPartialCopy', { names: new Intl.ListFormat(locale, { type: 'unit' }).format(importReport.partialNames) })}</p>
              ) : null}
              <ul className="max-h-32 overflow-y-auto thin-scrollbar space-y-1 py-1 break-words">
                {importReport.skipped.map(({ name, reason }, index) => (
                  <li key={index}>{name} · {reason}</li>
                ))}
              </ul>
              {importReport.skippedCount > importReport.skipped.length ? (
                <p>{t('workbench.explorerImportListLimit', { count: importReport.skipped.length })}</p>
              ) : null}
            </details>
          ) : null}
        </div>
      ) : null}

      {importing ? (
        <div className="flex items-center justify-between gap-2 px-3 py-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          <span role="status" className="sr-only">{cancelingImport ? t('workbench.explorerCancellingImport') : t('workbench.explorerImportingFiles')}</span>
          <span>
            {cancelingImport ? t('workbench.explorerCancelling') : importProgress
              ? t('workbench.explorerImportProgress', { processed: importProgress.processedItems, total: importProgress.totalItems })
              : t('workbench.explorerImporting')}
            {!cancelingImport && importProgress?.copiedBytes ? ` · ${formatBytes(importProgress.copiedBytes)}` : ''}
          </span>
          <button
            type="button"
            className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] disabled:opacity-50"
            disabled={cancelingImport}
            onClick={() => void handleCancelImport()}
          >
            {t('workbench.shellCancel')}
          </button>
        </div>
      ) : null}

      {!showInlinePreview ? (
        renderTreePane('flex-1 min-h-0 w-full overflow-y-auto thin-scrollbar p-1.5')
      ) : (
        <div className={`flex-1 min-h-0 flex ${isWideContainer ? 'flex-row' : 'flex-col'}`}>
          {renderTreePane([
            'overflow-y-auto thin-scrollbar p-1.5',
            isWideContainer
              ? 'w-[44%] min-w-[160px] max-w-[280px] border-r border-[var(--border-hairline)]'
              : 'max-h-[42%] border-b border-[var(--border-hairline)]',
          ].join(' '))}

          <div className="flex-1 min-w-0 min-h-0 flex flex-col">
            {fileLoading ? (
              <div className="p-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('workbench.explorerLoadingFile')}
              </div>
            ) : fileError ? (
              <div className="p-3">
                <ErrorBanner error={fileError} onDismiss={() => setFileError(null)} />
              </div>
            ) : mediaPreview ? (
              <WorkbenchMediaPreviewView sessionId={sessionId} preview={mediaPreview} />
            ) : fileContent ? (
              <>
                <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-muted)] shrink-0">
                  <span
                    className="truncate font-[family-name:var(--font-mono)]"
                    title={fileContent.path}
                  >
                    {fileContent.path}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    {inlineIsMarkdown ? (
                      <div
                        role="group"
                        aria-label={t('workbench.markdownPreviewModes')}
                        className="inline-flex items-center p-0.5 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-xs)]"
                      >
                        {(
                          [
                            { id: 'preview', label: t('workbench.viewPreview') },
                            { id: 'source', label: t('workbench.viewSource') },
                            { id: 'split', label: t('workbench.viewSplit') },
                          ] as const
                        ).map((item) => {
                          const selected = mdMode === item.id;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              aria-label={t('workbench.markdownModeNamed', { mode: item.label })}
                              aria-pressed={selected}
                              onClick={() => setMdMode(item.id)}
                              className={[
                                'px-2 py-0.5 rounded-[var(--radius-tag)] cursor-pointer transition-colors',
                                selected
                                  ? 'bg-[var(--bg-island)] text-[var(--text-primary)] font-medium shadow-2xs'
                                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                              ].join(' ')}
                            >
                              {item.label}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                    <span>
                      {fileContent.encoding} · {formatBytes(fileContent.sizeBytes)}
                      {fileContent.truncated ? t('workbench.previewTruncated') : ''}
                    </span>
                  </div>
                </div>
                {inlineIsMarkdown && mdMode === 'preview' ? (
                  <div className="flex-1 min-h-0 p-4 overflow-auto thin-scrollbar text-[length:var(--fs-sm)] leading-[1.65] text-[var(--text-primary)]">
                    <SafeTextRenderer text={fileContent.content} />
                  </div>
                ) : inlineIsMarkdown && mdMode === 'split' ? (
                  <div className="flex-1 min-h-0 flex flex-row">
                    <pre className="w-1/2 h-full min-h-0 m-0 p-3 overflow-auto thin-scrollbar border-r border-[var(--border-hairline)] text-[length:var(--fs-xs)] leading-[1.55] font-[family-name:var(--font-mono)] text-[var(--text-primary)] whitespace-pre">
                      {fileContent.content}
                    </pre>
                    <div className="w-1/2 h-full min-h-0 p-4 overflow-auto thin-scrollbar text-[length:var(--fs-sm)] leading-[1.65] text-[var(--text-primary)]">
                      <SafeTextRenderer text={fileContent.content} />
                    </div>
                  </div>
                ) : (
                  <pre className="flex-1 min-h-0 m-0 p-3 overflow-auto thin-scrollbar text-[length:var(--fs-xs)] leading-[1.55] font-[family-name:var(--font-mono)] text-[var(--text-primary)] whitespace-pre">
                    {fileContent.content}
                  </pre>
                )}
              </>
            ) : (
              <div className="flex-1 flex items-center justify-center p-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('workbench.explorerSelectFile')}
              </div>
            )}
          </div>
        </div>
      )}

      {(() => {
        if (!contextMenu) return null;
        const contextMenuNode = (
          <div
            ref={contextMenuRef}
          data-overlay-open
          role="menu"
          aria-label={t('workbench.explorerContextMenu')}
          style={{
            left: `${contextMenu.x}px`,
            top: `${contextMenu.y}px`,
            maxHeight: `${contextMenu.maxHeight}px`,
          }}
          onMouseDown={(e) => e.stopPropagation()}
          className="fixed z-50 min-w-[208px] overflow-y-auto thin-scrollbar py-1 rounded-[var(--radius-panel)] bg-[var(--bg-elevated)] border border-[var(--border-hairline)] shadow-[var(--shadow-popover)] text-[length:var(--fs-xs)] text-[var(--text-primary)]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = contextMenu.node;
              setContextMenu(null);
              if (target.kind === 'directory') {
                void handleToggleDir(target);
              } else {
                openSelectedFile(target.path);
              }
            }}
            className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <FolderOpen className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
              <span>{t('workbench.sessionOpen')}</span>
            </span>
          </button>

          {contextMenu.node.kind === 'file' ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => handleAttachToChat(contextMenu.node)}
              className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <MessageSquarePlus
                  className="icon-14 text-[var(--text-secondary)]"
                  aria-hidden="true"
                />
                <span>{t('workbench.explorerAttachFile')}</span>
              </span>
            </button>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => void handleStartCreate('file', contextMenu.node)}
                className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  <FilePlus className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
                  <span>{t('workbench.explorerNewFile')}</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => void handleStartCreate('directory', contextMenu.node)}
                className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  <FolderPlus
                    className="icon-14 text-[var(--text-secondary)]"
                    aria-hidden="true"
                  />
                  <span>{t('workbench.explorerNewFolder')}</span>
                </span>
              </button>
            </>
          )}

          <button
            type="button"
            role="menuitem"
            onClick={() => void handleOpenExternalPath(contextMenu.node)}
            className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <ExternalLink className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
              <span>{t('workbench.openInSystemApp')}</span>
            </span>
          </button>

          {(() => {
            const actions = resolveExplorerContextActions(contextMenu.node, workspaceRoot);
            return (
              <>
                {actions.showOpenInBrowser ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => handleOpenInBrowser(contextMenu.node)}
                    className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <Globe className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
                      <span>{t('workbench.openInBuiltinBrowser')}</span>
                    </span>
                  </button>
                ) : null}

                {actions.showExtractArchive ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void handleExtractArchive(contextMenu.node, 'here')}
                      className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      <span className="flex items-center gap-2">
                        <Archive className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
                        <span>{t('workbench.extractHere')}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void handleExtractArchive(contextMenu.node, 'subfolder')}
                      className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      <span className="flex items-center gap-2">
                        <Archive className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
                        <span>{t('workbench.extractToFolder')}</span>
                      </span>
                    </button>
                  </>
                ) : null}

                {actions.showCompressArchive ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleCompressArchive(contextMenu.node)}
                    className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <Archive className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
                      <span>{t('workbench.explorerZip')}</span>
                    </span>
                  </button>
                ) : null}
              </>
            );
          })()}

          <button
            type="button"
            role="menuitem"
            onClick={() => void handleRevealInFolder(contextMenu.node)}
            className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <Folder className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
              <span>{t('workbench.revealInExplorer')}</span>
            </span>
          </button>

          <div className="my-1 border-t border-[var(--border-hairline)]" role="separator" />

          <button
            type="button"
            role="menuitem"
            onClick={() => void handleCopyPath(contextMenu.node.path, t('workbench.explorerAbsoluteCopied'))}
            className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <Copy className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
              <span>{t('workbench.explorerCopyPath')}</span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() =>
              void handleCopyPath(
                toRelativeWorkspacePath(workspaceRoot, contextMenu.node.path),
                t('workbench.explorerRelativeCopied'),
              )
            }
            className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <Copy className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
              <span>{t('workbench.explorerCopyRelative')}</span>
            </span>
          </button>

          <div className="my-1 border-t border-[var(--border-hairline)]" role="separator" />

          <button
            type="button"
            role="menuitem"
            onClick={() => handleStartRename(contextMenu.node)}
            className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <Pencil className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
              <span>{t('workbench.renameAction')}</span>
            </span>
            <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">F2</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => handleTrashNode(contextMenu.node)}
            className="w-full flex items-center justify-between gap-3 px-3 py-1.5 text-left text-[var(--status-danger)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <Trash2 className="icon-14" aria-hidden="true" />
              <span>{t('workbench.explorerDeleteToTrash')}</span>
            </span>
            <span className="text-[length:var(--fs-count)] opacity-80">Del</span>
          </button>
        </div>
        );
        return typeof document !== 'undefined'
          ? createPortal(contextMenuNode, portalContainer ?? document.body)
          : contextMenuNode;
      })()}

      <ModalDialog
        open={trashTarget !== null}
        onOpenChange={(open) => {
          // 执行中不让确认框关掉：否则用户以为取消了，实际已经移入回收站。
          if (!open && !trashing) setTrashTarget(null);
        }}
        title={trashTarget ? t('workbench.explorerTrashNamed', { name: trashTarget.name }) : t('workbench.explorerTrashQuestion')}
        description={t('workbench.explorerTrashWarning')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setTrashTarget(null)} disabled={trashing}>
              {t('workbench.shellCancel')}
            </Button>
            <Button
              variant="danger"
              loading={trashing}
              onClick={() => {
                if (trashTarget) void confirmTrashNode(trashTarget);
              }}
            >
              {t('workbench.explorerMoveToTrash')}
            </Button>
          </>
        }
      >
        {null}
      </ModalDialog>
    </div>
  );
};
