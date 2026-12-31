import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import {
  ExternalLink,
  File,
  FileCode2,
  FileDiff,
  FileText,
  FileWarning,
  FolderOpen,
  Globe,
  Loader2,
  Music,
  Pencil,
  Save,
  Wand2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type * as Monaco from 'monaco-editor';
import type { WorkbenchMediaPreview } from '@shared/contracts';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { FileTypeIcon } from '@renderer/components/common/file-icons';
import { MilkdownMarkdownEditor } from '@renderer/components/workbench/MilkdownMarkdownEditor';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { IconButton } from '@renderer/components/ui/IconButton';
import { ArchivePreviewView } from '@renderer/components/workbench/previews/ArchivePreviewView';
import { CsvPreviewView } from '@renderer/components/workbench/previews/CsvPreviewView';
import { FontPreviewView } from '@renderer/components/workbench/previews/FontPreviewView';
import { HtmlPreviewView } from '@renderer/components/workbench/previews/HtmlPreviewView';
import { OfficePreviewView } from '@renderer/components/workbench/previews/OfficePreviewView';
import { SqlitePreviewView } from '@renderer/components/workbench/previews/SqlitePreviewView';
import { remapWorkbenchFilePath, workbenchRenamePathKey, type WorkbenchFileRename } from '@shared/workbench-window';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { subscribeWorkbenchFileRenames } from '@renderer/services/workbench-layout-client';
import { formatBytes } from '@renderer/utils/format';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';
import {
  consumePendingEditorReveal,
  peekPendingEditorReveal,
  revealPathsMatch,
  subscribePendingEditorReveal,
  type PendingEditorReveal,
} from '@renderer/components/workbench/editor-reveal-store';

/**
 * Monaco 按需加载：编辑器是重依赖（含全部语言服务），静态引入会把主包从 2.5MB 抬到 8.5MB
 * 并拖慢启动。这里动态 import，只在真正打开编辑器页签时下载。
 */
type MonacoModule = typeof Monaco;

let monacoPromise: Promise<MonacoModule> | null = null;

function loadMonaco(): Promise<MonacoModule> {
  if (!monacoPromise) {
    monacoPromise = (async () => {
      // worker 必须本地打包：CSP 只允许 self + blob:，不能走 CDN 或 AMD loader。
      const [
        monaco,
        { default: editorWorker },
        { default: jsonWorker },
        { default: cssWorker },
        { default: htmlWorker },
        { default: tsWorker },
      ] = await Promise.all([
        import('monaco-editor'),
        import('monaco-editor/esm/vs/editor/editor.worker?worker'),
        import('monaco-editor/esm/vs/language/json/json.worker?worker'),
        import('monaco-editor/esm/vs/language/css/css.worker?worker'),
        import('monaco-editor/esm/vs/language/html/html.worker?worker'),
        import('monaco-editor/esm/vs/language/typescript/ts.worker?worker'),
      ]);

      (globalThis as { MonacoEnvironment?: unknown }).MonacoEnvironment = {
        getWorker(_workerId: string, label: string) {
          if (label === 'json') return new jsonWorker();
          if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker();
          if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker();
          if (label === 'typescript' || label === 'javascript') return new tsWorker();
          return new editorWorker();
        },
      };
      return monaco;
    })();
  }
  return monacoPromise;
}

export interface EditorPaneProps {
  sessionId: string;
  /**
   * 外层请求打开的文件。同一面板内可累积多个文件；再次打开已打开的文件只切回它，
   * 不会丢掉该文件已有的脏缓冲与滚动位置。
   */
  filePath: string | null;
  /**
   * 每次「从资源管理器打开文件」递增。用来区分「再次打开同一路径」与「没有新请求」：
   * 只靠 filePath 变化时，重复点同一个文件不会触发任何效果。
   */
  openNonce?: number;
  themeMode: 'light' | 'dark' | 'custom';
  /** 该页签是否为当前激活页。非激活页签被隐藏，Monaco 在隐藏容器里初始化不会渲染任何行。 */
  active?: boolean;
  /** 聚合脏状态：面板内任一文件有未保存修改即为 true（页签关闭确认用）。 */
  onDirtyChange?: (dirty: boolean) => void;
  /** 当前活动文件变化（页签标题跟随当前文件用）。 */
  onActiveFileChange?: (filePath: string | null) => void;
  /** HTML 文件「在内置浏览器中打开」回调。 */
  onOpenInBrowser?: (filePath: string) => void;
}

/** 按扩展名映射 Monaco 语言；未知扩展名按纯文本处理。 */
function languageOf(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    json: 'json',
    jsonc: 'json',
    css: 'css',
    scss: 'scss',
    less: 'less',
    html: 'html',
    htm: 'html',
    md: 'markdown',
    markdown: 'markdown',
    py: 'python',
    rs: 'rust',
    go: 'go',
    java: 'java',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    hpp: 'cpp',
    sh: 'shell',
    bash: 'shell',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'ini',
    ini: 'ini',
    sql: 'sql',
    xml: 'xml',
  };
  return map[ext] ?? 'plaintext';
}

function fileNameOf(filePath: string): string {
  return filePath.split(/[\\/]/u).pop() || filePath;
}

export type MarkdownPreviewMode = 'preview' | 'source' | 'split';

/** 判断是否为 Markdown 文件（支持预览 / 源码 / 分栏三态切换）。 */
export function isMarkdownFilePath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  return /\.(md|markdown)$/i.test(filePath);
}

/** 判断是否为 CSV / TSV 表格文件（支持表格 / 源码切换）。 */
export function isCsvFilePath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  return /\.(csv|tsv)$/i.test(filePath);
}

/** 判断是否为 HTML 文件（支持预览 / 源码 / 分栏三态切换）。 */
export function isHtmlFilePath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  return /\.html?$/i.test(filePath);
}

/** 判断是否为可直接走多媒体/二进制预览卡片的文件后缀。 */
export function isMediaOrBinaryPreviewPath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  return /\.(png|jpe?g|webp|gif|svg|bmp|ico|mp4|webm|ogv|mov|m4v|mp3|wav|ogg|flac|m4a|aac|opus|pdf|exe|dll|so|dylib|zip|tar|gz|7z|rar|docx?|xlsx?|pptx?|db|sqlite3?|wasm|bin|pyc|class|jar|woff2?|ttf|otf|eot)$/i.test(
    filePath,
  );
}

export interface WorkbenchMediaPreviewViewProps {
  sessionId: string;
  preview: WorkbenchMediaPreview;
}

/**
 * 图片 / 视频 / PDF / 二进制文件统一预览视图（EditorPane 与 ExplorerPane 共用）。
 */
export const WorkbenchMediaPreviewView: React.FC<WorkbenchMediaPreviewViewProps> = ({
  sessionId,
  preview,
}) => {
  const { t } = useI18n();
  const [zoom, setZoom] = useState(100);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const prevPathRef = useRef(preview.path);

  useEffect(() => {
    if (prevPathRef.current !== preview.path) {
      prevPathRef.current = preview.path;
      setZoom(100);
      setDimensions(null);
      setActionError(null);
    }
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setDimensions({ width: el.naturalWidth, height: el.naturalHeight });
    }
  }, [preview.path, preview.dataUrl]);

  const handleOpenExternal = async () => {
    setActionError(null);
    try {
      const bridge = getBridgeOrNull();
      if (!bridge?.workbenchOpenExternalPath) {
        throw new Error(t('workbench.openFileFailed'));
      }
      await bridge.workbenchOpenExternalPath({ sessionId, targetPath: preview.path });
    } catch (err) {
      setActionError(err);
    }
  };

  const handleRevealInFolder = async () => {
    setActionError(null);
    try {
      const bridge = getBridgeOrNull();
      if (!bridge?.workbenchRevealInFolder) {
        throw new Error(t('workbench.revealFileFailed'));
      }
      await bridge.workbenchRevealInFolder({ sessionId, targetPath: preview.path });
    } catch (err) {
      setActionError(err);
    }
  };

  const name = fileNameOf(preview.path);
  const mediaSrc = preview.mediaUrl ?? preview.dataUrl;

  if (preview.kind === 'image' && mediaSrc) {
    return (
      <div className="h-full w-full flex flex-col min-h-0 bg-[var(--bg-subtle)]/30">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-island)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="truncate font-medium text-[var(--text-primary)]" title={preview.path}>
              {name}
            </span>
            <span className="text-[var(--text-muted)] shrink-0">
              {dimensions ? `${dimensions.width} × ${dimensions.height} px · ` : ''}
              {formatBytes(preview.sizeBytes)}
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('workbench.zoomOutImage')}
              leftIcon={<ZoomOut className="icon-14" aria-hidden="true" />}
              onClick={() => setZoom((z) => Math.max(25, z - 25))}
            >
              {t('workbench.zoomOut')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('workbench.resetImageZoom')}
              onClick={() => setZoom(100)}
            >
              {zoom === 100 ? '100%' : `${zoom}% (100%)`}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('workbench.zoomInImage')}
              leftIcon={<ZoomIn className="icon-14" aria-hidden="true" />}
              onClick={() => setZoom((z) => Math.min(400, z + 25))}
            >
              {t('workbench.zoomIn')}
            </Button>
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
        </div>
        {actionError ? (
          <div className="p-3 shrink-0">
            <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} />
          </div>
        ) : null}
        <div className="flex-1 min-h-0 overflow-auto thin-scrollbar flex items-center justify-center p-6">
          <div className="flex flex-col items-center gap-2 max-w-full max-h-full">
            <div
              data-testid="media-preview-checkerboard"
              className="flex items-center justify-center min-w-[64px] min-h-[64px] p-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] shadow-[var(--shadow-control)] overflow-hidden"
              style={{
                backgroundColor: 'var(--bg-island)',
                backgroundImage:
                  'linear-gradient(45deg, var(--border-hairline) 25%, transparent 25%), linear-gradient(-45deg, var(--border-hairline) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--border-hairline) 75%), linear-gradient(-45deg, transparent 75%, var(--border-hairline) 75%)',
                backgroundSize: '16px 16px',
                backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0',
              }}
            >
              <img
                ref={imgRef}
                src={mediaSrc}
                alt={name}
                onLoad={(e) =>
                  setDimensions({
                    width: e.currentTarget.naturalWidth,
                    height: e.currentTarget.naturalHeight,
                  })
                }
                style={{
                  transform: `scale(${zoom / 100})`,
                  transformOrigin: 'center center',
                  imageRendering:
                    dimensions && (dimensions.width <= 32 || dimensions.height <= 32)
                      ? 'pixelated'
                      : undefined,
                }}
                className="max-w-full max-h-full object-contain transition-transform duration-[var(--duration-micro)]"
              />
            </div>
            {dimensions ? (
              <span
                data-testid="media-preview-dimensions"
                className="text-[length:var(--fs-xs)] text-[var(--text-muted)] tabular-nums"
              >
                {dimensions.width} × {dimensions.height} px
              </span>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  if (preview.kind === 'video' && mediaSrc) {
    return (
      <div className="h-full w-full flex flex-col min-h-0 bg-[var(--bg-subtle)]/30">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-island)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="truncate font-medium text-[var(--text-primary)]" title={preview.path}>
              {name}
            </span>
            <span className="text-[var(--text-muted)] shrink-0">
              {formatBytes(preview.sizeBytes)}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="sm"
              variant="secondary"
              aria-label={t('workbench.openInSystemApp')}
              leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
              onClick={() => void handleOpenExternal()}
            >
              {t('workbench.openInSystemApp')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('workbench.revealInExplorer')}
              leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
              onClick={() => void handleRevealInFolder()}
            >
              {t('workbench.revealInExplorer')}
            </Button>
          </div>
        </div>
        {actionError ? (
          <div className="p-3 shrink-0">
            <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} />
          </div>
        ) : null}
        <div className="flex-1 min-h-0 overflow-auto thin-scrollbar flex items-center justify-center p-6">
          <video
            controls
            src={mediaSrc}
            className="max-w-full max-h-full rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] shadow-[var(--shadow-control)]"
          />
        </div>
      </div>
    );
  }

  if (preview.kind === 'audio' && mediaSrc) {
    return (
      <div className="h-full w-full flex flex-col min-h-0 bg-[var(--bg-subtle)]/30">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-island)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="truncate font-medium text-[var(--text-primary)]" title={preview.path}>
              {name}
            </span>
            <span className="text-[var(--text-muted)] shrink-0">
              {formatBytes(preview.sizeBytes)}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="sm"
              variant="secondary"
              aria-label={t('workbench.openInSystemApp')}
              leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
              onClick={() => void handleOpenExternal()}
            >
              {t('workbench.openInSystemApp')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('workbench.revealInExplorer')}
              leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
              onClick={() => void handleRevealInFolder()}
            >
              {t('workbench.revealInExplorer')}
            </Button>
          </div>
        </div>
        {actionError ? (
          <div className="p-3 shrink-0">
            <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} />
          </div>
        ) : null}
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center p-6 gap-4">
          <div className="w-14 h-14 rounded-full bg-[var(--bg-island)] border border-[var(--border-hairline)] flex items-center justify-center text-[var(--text-secondary)]">
            <Music className="icon-20" aria-hidden="true" />
          </div>
          <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] break-all text-center">
            {name}
          </div>
          <audio controls src={mediaSrc} className="w-full max-w-[480px]" />
        </div>
      </div>
    );
  }

  if (preview.kind === 'pdf' && preview.mediaUrl) {
    return (
      <div className="h-full w-full flex flex-col min-h-0 bg-[var(--bg-subtle)]/30">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-island)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="truncate font-medium text-[var(--text-primary)]" title={preview.path}>
              {name}
            </span>
            <span className="text-[var(--text-muted)] shrink-0">
              {formatBytes(preview.sizeBytes)}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="sm"
              variant="secondary"
              aria-label={t('workbench.openInSystemApp')}
              leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
              onClick={() => void handleOpenExternal()}
            >
              {t('workbench.openInSystemApp')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('workbench.revealInExplorer')}
              leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
              onClick={() => void handleRevealInFolder()}
            >
              {t('workbench.revealInExplorer')}
            </Button>
          </div>
        </div>
        {actionError ? (
          <div className="p-3 shrink-0">
            <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} />
          </div>
        ) : null}
        <div className="relative flex-1 min-h-0 w-full">
          <iframe src={preview.mediaUrl} title={name} className="absolute inset-0 w-full h-full border-0" />
        </div>
      </div>
    );
  }

  if (preview.kind === 'font') {
    return (
      <FontPreviewView
        filePath={preview.path}
        sizeBytes={preview.sizeBytes}
        mediaUrl={preview.mediaUrl}
        dataUrl={preview.dataUrl}
        onOpenExternal={() => void handleOpenExternal()}
      />
    );
  }

  if (preview.kind === 'office') {
    return (
      <OfficePreviewView
        sessionId={sessionId}
        filePath={preview.path}
        sizeBytes={preview.sizeBytes}
        onOpenExternal={() => void handleOpenExternal()}
      />
    );
  }

  if (preview.kind === 'sqlite') {
    return (
      <SqlitePreviewView
        sessionId={sessionId}
        filePath={preview.path}
        sizeBytes={preview.sizeBytes}
        onOpenExternal={() => void handleOpenExternal()}
      />
    );
  }

  if (preview.kind === 'archive') {
    return (
      <ArchivePreviewView
        sessionId={sessionId}
        filePath={preview.path}
        sizeBytes={preview.sizeBytes}
        onOpenExternal={() => void handleOpenExternal()}
      />
    );
  }

  const kindLabel =
    preview.kind === 'pdf'
      ? t('workbench.pdfDocument')
      : preview.kind === 'image'
        ? t('workbench.imageTooLargeForPreview')
        : preview.kind === 'video'
          ? t('workbench.videoTooLargeForPreview')
          : t('workbench.binaryFile');

  return (
    <div className="h-full w-full flex flex-col items-center justify-center p-6 overflow-y-auto thin-scrollbar">
      <div className="w-full max-w-[420px] rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-5 flex flex-col items-center text-center gap-3">
        <div className="w-10 h-10 rounded-full bg-[var(--bg-island)] border border-[var(--border-hairline)] flex items-center justify-center text-[var(--text-secondary)]">
          {preview.kind === 'pdf' ? (
            <FileText className="icon-20" aria-hidden="true" />
          ) : (
            <File className="icon-20" aria-hidden="true" />
          )}
        </div>
        <div className="space-y-1 min-w-0 w-full">
          <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] break-all">
            {name}
          </div>
          <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {kindLabel} · {formatBytes(preview.sizeBytes)}
          </div>
          <div
            className="text-[length:var(--fs-xs)] font-[family-name:var(--font-mono)] text-[var(--text-muted)] break-all pt-1"
            title={preview.path}
          >
            {preview.path}
          </div>
        </div>
        {actionError ? (
          <div className="w-full text-left">
            <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} />
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <Button
            size="sm"
            variant="primary"
            aria-label={t('workbench.openInSystemApp')}
            leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
            onClick={() => void handleOpenExternal()}
          >
            {t('workbench.openInSystemApp')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            aria-label={t('workbench.revealInExplorer')}
            leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
            onClick={() => void handleRevealInFolder()}
          >
            {t('workbench.revealInExplorer')}
          </Button>
        </div>
      </div>
    </div>
  );
};

/**
 * 跨卸载保留的脏缓冲（Design.md §102「切换会话保留编辑缓冲」）。
 *
 * 工作台在切换会话时整体卸载，组件内的 ref 随之消失。这里只缓存**文本**，不缓存 Monaco
 * 模型：模型跨挂载复用容易在销毁顺序上出错并长期占内存，而用户真正不能丢的是没保存的文字。
 * 缓存按会话分组、限制总条数，超限先丢最久未用的。干净文件不缓存——重读磁盘结果与它一致。
 */
interface CachedBuffer {
  /** 原始路径（供改名与冲突比对保留原大小写）。 */
  path: string;
  /** 打开/上次保存时的磁盘原文与哈希：恢复后保存仍走同一把乐观锁。 */
  baseline: string;
  baselineHash: string;
  /** 用户未保存的内容。 */
  text: string;
  renameConflictPath?: string;
  pendingSave?: PendingFileSave;
}

type PendingFileSave = Promise<{ content: string; hash: string }>;

const HOST_PLATFORM = (globalThis as { process?: { platform?: string } }).process?.platform;
const IS_WINDOWS_HOST =
  HOST_PLATFORM === 'win32' ||
  (typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent));

/**
 * Windows 路径大小写不敏感缓存键（3.0-SWM-9③）：
 * 同一个文件在不同入口以不同盘符/目录大小写或斜杠风格打开时，必须命中同一份缓冲，
 * 避免出现双页签/双缓冲与互相覆盖脏修改。
 */
export function normalizeEditorPathKey(filePath: string, caseInsensitive = IS_WINDOWS_HOST): string {
  const looksWindows =
    /^[a-z]:[\\/]/i.test(filePath) || filePath.startsWith('\\\\') || filePath.includes('\\');
  if (caseInsensitive || looksWindows) {
    const uncPrefix = filePath.startsWith('\\\\') || filePath.startsWith('//');
    const normalized = filePath
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, (_match, offset: number) => (offset === 0 && uncPrefix ? '//' : '/'));
    return normalized.toLowerCase();
  }
  return filePath;
}

const MAX_CACHED_BUFFERS = 12;
const bufferCache = new Map<string, Map<string, CachedBuffer>>();
/** 最近使用顺序，头部最旧（存储 `${sessionId}\u0000${normalizedPathKey}`）。 */
const cacheOrder: string[] = [];

function cacheKeyOf(sessionId: string, path: string): string {
  return `${sessionId}\u0000${normalizeEditorPathKey(path)}`;
}

export function getCachedBuffer(sessionId: string, path: string): CachedBuffer | null {
  return bufferCache.get(sessionId)?.get(normalizeEditorPathKey(path)) ?? null;
}

export function dropCachedBuffer(sessionId: string, path: string): void {
  const pathKey = normalizeEditorPathKey(path);
  const bucket = bufferCache.get(sessionId);
  bucket?.delete(pathKey);
  if (bucket && bucket.size === 0) bufferCache.delete(sessionId);
  const key = cacheKeyOf(sessionId, path);
  const idx = cacheOrder.indexOf(key);
  if (idx >= 0) cacheOrder.splice(idx, 1);
}

export function rememberDirtyBuffer(sessionId: string, path: string, cached: Omit<CachedBuffer, 'path'> & { path?: string }): void {
  const pathKey = normalizeEditorPathKey(path);
  const bucket = bufferCache.get(sessionId) ?? new Map<string, CachedBuffer>();
  bufferCache.set(sessionId, bucket);
  bucket.set(pathKey, { ...cached, path: cached.path ?? path });
  const key = cacheKeyOf(sessionId, path);
  const idx = cacheOrder.indexOf(key);
  if (idx >= 0) cacheOrder.splice(idx, 1);
  cacheOrder.push(key);
  while (cacheOrder.length > MAX_CACHED_BUFFERS) {
    const oldest = cacheOrder[0];
    if (oldest === undefined) break;
    const sep = oldest.indexOf('\u0000');
    dropCachedBuffer(oldest.slice(0, sep), oldest.slice(sep + 1));
  }
}

export function clearAllCachedBuffersForTest(): void {
  bufferCache.clear();
  cacheOrder.length = 0;
}

// 同一窗口里的打开文件和缓存先共同核对目标，避免新旧草稿落进同一个缓存键。
const mountedEditors = new Set<{
  entries: () => readonly FileEntry[];
  rename: (rename: WorkbenchFileRename, occupiedTargets: ReadonlySet<string>) => void;
}>();

subscribeWorkbenchFileRenames((rename) => {
  const reverse = { ...rename, fromPath: rename.toPath, toPath: rename.fromPath };
  const occupiedTargets = new Set(rename.occupiedTargetPaths?.map(filePath => workbenchRenamePathKey(filePath, rename)));
  const noteTarget = (filePath: string) => {
    if (!remapWorkbenchFilePath(filePath, rename) && remapWorkbenchFilePath(filePath, reverse)) {
      occupiedTargets.add(workbenchRenamePathKey(filePath, rename));
    }
  };
  for (const bucket of bufferCache.values()) for (const cached of bucket.values()) noteTarget(cached.path);
  for (const editor of mountedEditors) for (const entry of editor.entries()) noteTarget(entry.path);

  for (const [sessionId, bucket] of [...bufferCache]) {
    for (const [pathKey, cached] of [...bucket]) {
      const filePath = cached.path;
      if (cached.renameConflictPath) continue;
      if (occupiedTargets.has(workbenchRenamePathKey(filePath, rename))) {
        cached.renameConflictPath = filePath;
        continue;
      }
      const nextPath = remapWorkbenchFilePath(filePath, rename);
      if (!nextPath || nextPath === filePath) continue;
      const nextKey = normalizeEditorPathKey(nextPath);
      if (occupiedTargets.has(workbenchRenamePathKey(nextPath, rename)) || (nextKey !== pathKey && bucket.has(nextKey))) {
        cached.renameConflictPath = nextPath;
        continue;
      }
      dropCachedBuffer(sessionId, filePath);
      rememberDirtyBuffer(sessionId, nextPath, { ...cached, path: nextPath });
    }
  }
  for (const editor of mountedEditors) {
    try {
      editor.rename(rename, occupiedTargets);
    } catch {
      // 单个面板失效时，其余副本仍须处理改名。
    }
  }
});

type ViewMode = 'edit' | 'diff';
type EntryStatus = 'loading' | 'ready' | 'blocked' | 'error';

/** 面板内一个已打开文件的界面状态。Monaco 对象不放进来，避免渲染层持有大对象。 */
interface FileEntry {
  path: string;
  name: string;
  language: string;
  status: EntryStatus;
  /** blocked 的可读原因。 */
  message: string | null;
  error: unknown;
  dirty: boolean;
  /** 该语言是否有 Monaco 内置格式化器（异步语言服务注册完成后才会变 true）。 */
  formatSupported: boolean;
  /** 图片/视频/PDF/二进制预览数据；存在时以可视化预览卡片代替纯错误拦截。 */
  mediaPreview: WorkbenchMediaPreview | null;
}

/** 与界面状态分离的编辑缓冲：模型、磁盘基线、光标与滚动位置。 */
interface FileBuffer {
  path: string;
  renameConflictPath?: string;
  pendingSave?: PendingFileSave;
  model: Monaco.editor.ITextModel | null;
  /** 磁盘基线内容（读取时或上次保存后的原文），用于脏判断与差异视图。 */
  baseline: string;
  baselineHash: string | null;
  /** 编辑视图的光标与滚动位置，切走时保存、切回时恢复。 */
  viewState: Monaco.editor.ICodeEditorViewState | null;
  /** 差异视图的滚动位置，单独保存（两个视图的坐标系不同）。 */
  diffViewState: Monaco.editor.IDiffEditorViewState | null;
  /** 从跨卸载缓存恢复出来的未保存内容；模型创建时优先用它，避免被磁盘内容覆盖。 */
  pendingText: string | null;
  changeSub: Monaco.IDisposable | null;
}

export const EditorPane: React.FC<EditorPaneProps> = ({
  sessionId,
  filePath,
  openNonce = 0,
  themeMode,
  active = true,
  onDirtyChange,
  onActiveFileChange,
  onOpenInBrowser,
}) => {
  const { locale, t } = useI18n();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const diffHostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const diffRef = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null);
  const diffOriginalRef = useRef<Monaco.editor.ITextModel | null>(null);
  const revealDecorationRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
  const revealDecorationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const monacoRef = useRef<MonacoModule | null>(null);
  const buffersRef = useRef<Map<string, FileBuffer>>(new Map());
  /** 当前附着在编辑器上的文件与视图，用来判断何时该保存/恢复光标与滚动位置。 */
  const attachedRef = useRef<{ path: string; mode: ViewMode } | null>(null);
  const mountedRef = useRef(true);

  const [entries, setEntries] = useState<FileEntry[]>([]);
  /** 供无依赖回调/边沿判断读取最新条目（setState 的 updater 里不能派生别的更新）。 */
  const entriesRef = useRef<FileEntry[]>([]);
  entriesRef.current = entries;
  /** 待确认关闭的脏文件；确认框非阻塞，所以关闭动作改到确认后执行。 */
  const [pendingClosePath, setPendingClosePath] = useState<string | null>(null);
  const pendingCloseRef = useRef<string | null>(null);
  const [activePath, setActivePath] = useState<string | null>(null);
  /** 供延时回调校验「检查的还是不是同一个文件」，避免把 A 的格式化能力写到 B 头上。 */
  const activePathRef = useRef<string | null>(null);
  activePathRef.current = activePath;
  const activeEntryRef = useRef<FileEntry | null>(null);
  const revealForSourceRef = useRef<PendingEditorReveal | null>(null);
  const prepareRevealTargetRef = useRef<(reveal: PendingEditorReveal) => void>(() => undefined);

  const [viewMode, setViewMode] = useState<ViewMode>('edit');
  const [mdMode, setMdMode] = useState<MarkdownPreviewMode>('preview');
  const [csvMode, setCsvMode] = useState<'table' | 'source'>('table');
  const [htmlMode, setHtmlMode] = useState<'preview' | 'source' | 'split'>('preview');
  const viewModeRef = useRef(viewMode);
  const mdModeRef = useRef(mdMode);
  const csvModeRef = useRef(csvMode);
  const htmlModeRef = useRef(htmlMode);
  viewModeRef.current = viewMode;
  mdModeRef.current = mdMode;
  csvModeRef.current = csvMode;
  htmlModeRef.current = htmlMode;
  const [liveTextVersion, setLiveTextVersion] = useState(0);
  const [richSyncVersion, setRichSyncVersion] = useState(0);
  /** 双向同步来源守卫：防止 Monaco ↔ Milkdown 写入回环与光标跳动（3.0-R8-2）。 */
  const syncOriginRef = useRef<'milkdown' | 'monaco' | null>(null);
  const [monacoReady, setMonacoReady] = useState(false);
  const savePendingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  /** 保存被拒（通常是磁盘已被改动，哈希失配）：此时提供「重新载入磁盘版本」的恢复入口。 */
  const [conflict, setConflict] = useState(false);
  /** 差异视图是否「完全一致」；null 表示尚未算出。 */
  const [diffSame, setDiffSame] = useState<boolean | null>(null);
  /**
   * 进入差异视图时重新从原文通道读到的磁盘内容。
   * 打开文件时读到的内容只是编辑基线；文件可能在打开后被 Agent 或外部编辑器改过，
   * 差异必须对「磁盘现在的样子」，否则会把别人的改动显示成自己的。
   * 这里只用于对比展示，不更新编辑基线：保存仍用打开时的哈希做乐观锁，失配就该被拒绝。
   */
  const [diskSnapshot, setDiskSnapshot] = useState<{
    path: string;
    content: string;
    sha256: string;
  } | null>(null);
  /** 保存后让视图同步重算差异（基线变了）。 */
  const [diffToken, setDiffToken] = useState(0);
  /** 编辑器实例创建完成的计数：视图同步依赖它，否则建好编辑器后不会自动挂模型。 */
  const [editorEpoch, setEditorEpoch] = useState(0);
  // 只有被激活过才创建 Monaco：在 visibility:hidden 的容器里创建会得到 0 布局，
  // 之后即使切回可见也不会自动补渲染（ResizeObserver 只在尺寸变化时触发）。
  const [everActive, setEverActive] = useState(active);

  useEffect(() => {
    const reveal = peekPendingEditorReveal(sessionId, activePath);
    if (reveal) prepareRevealTargetRef.current(reveal);
  }, [sessionId, activePath]);

  /** 审查定位只高亮当前范围，新定位或卸载时立即清除旧装饰。 */
  const clearRevealHighlight = useCallback(() => {
    if (revealDecorationTimerRef.current !== null) {
      clearTimeout(revealDecorationTimerRef.current);
      revealDecorationTimerRef.current = null;
    }
    revealDecorationRef.current?.clear();
    revealDecorationRef.current = null;
  }, []);

  const revealInEditor = useCallback((editor: Monaco.editor.IStandaloneCodeEditor, target: PendingEditorReveal) => {
    const model = editor.getModel();
    if (!model) return;
    clearRevealHighlight();
    const lineCount = Math.max(1, model.getLineCount());
    const startLine = Math.max(1, Math.floor(target.line));
    const clampedStart = Math.min(lineCount, startLine);
    const endLine = Math.max(clampedStart, Math.min(lineCount, Math.floor(target.endLine ?? startLine)));
    editor.revealLineInCenter(startLine);
    editor.setPosition({ lineNumber: startLine, column: target.column });
    editor.focus();
    const decorations = editor.createDecorationsCollection();
    revealDecorationRef.current = decorations;
    decorations.set([{
      range: {
        startLineNumber: clampedStart,
        startColumn: 1,
        endLineNumber: endLine,
        endColumn: model.getLineMaxColumn(endLine),
      },
      options: {
        isWholeLine: true,
        className: 'jsll-editor-reveal-highlight',
        stickiness: monacoRef.current?.editor.TrackedRangeStickiness?.NeverGrowsWhenTypingAtEdges,
      },
    }]);
    revealDecorationTimerRef.current = setTimeout(clearRevealHighlight, 2500);
  }, [clearRevealHighlight]);

  useEffect(() => {
    if (active) setEverActive(true);
  }, [active]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const monacoTheme = themeMode === 'dark' ? 'vs-dark' : 'vs';

  // 回调放进 ref：外层每次渲染都会新建箭头函数，直接进依赖会让效果反复重跑。
  const onDirtyChangeRef = useRef(onDirtyChange);
  const onActiveFileChangeRef = useRef(onActiveFileChange);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
    onActiveFileChangeRef.current = onActiveFileChange;
  });

  /** 局部更新某个文件的界面状态；值没变时不制造新数组，避免无意义重渲染。 */
  const patchEntry = useCallback((path: string, patch: Partial<FileEntry>) => {
    setEntries((prev) => {
      const idx = prev.findIndex((e) => e.path === path);
      if (idx < 0) return prev;
      const current = prev[idx];
      let changed = false;
      for (const key of Object.keys(patch) as Array<keyof FileEntry>) {
        if ((current[key] as unknown) !== (patch[key] as unknown)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = prev.slice();
      next[idx] = { ...current, ...patch };
      return next;
    });
  }, []);

  /** 丢弃全部缓冲与视图状态（保留跨会话缓存：脏文字在卸载时已经存进去）。 */
  const resetAll = useCallback(() => {
    clearRevealHighlight();
    revealForSourceRef.current = null;
    editorRef.current?.setModel(null);
    diffRef.current?.setModel(null);
    diffOriginalRef.current?.dispose();
    diffOriginalRef.current = null;
    for (const buffer of buffersRef.current.values()) {
      buffer.changeSub?.dispose();
      buffer.model?.dispose();
    }
    buffersRef.current.clear();
    attachedRef.current = null;
    setEntries([]);
    setActivePath(null);
    setViewMode('edit');
    setNotice(null);
    setSaveError(null);
    setConflict(false);
    setDiffSame(null);
    setDiskSnapshot(null);
  }, [clearRevealHighlight]);

  /** 把仍有未保存内容的文件存进跨卸载缓存。会话切换与卸载都走它。 */
  const cacheDirtyBuffers = useCallback((ownerSessionId: string) => {
    for (const entry of entriesRef.current) {
      const buffer = buffersRef.current.get(normalizeEditorPathKey(entry.path));
      const text = buffer?.model?.getValue(undefined, true) ?? buffer?.pendingText;
      if (!buffer || text === null || text === undefined) continue;
      const pendingSave = buffer.pendingSave;
      if (!pendingSave && text === buffer.baseline) continue;
      const cached: CachedBuffer = {
        path: entry.path,
        baseline: buffer.baseline,
        baselineHash: buffer.baselineHash ?? '',
        text,
        renameConflictPath: buffer.renameConflictPath,
        pendingSave,
      };
      rememberDirtyBuffer(ownerSessionId, entry.path, cached);
      if (!pendingSave) continue;
      const finish = (saved?: Awaited<PendingFileSave>) => {
        cached.pendingSave = undefined;
        if (saved) {
          cached.baseline = saved.content;
          cached.baselineHash = saved.hash;
        }
        if (cached.text !== cached.baseline) return;
        // 缓存可能已改名或被新草稿替代，只清理本次保存对应的条目。
        for (const [, value] of bufferCache.get(ownerSessionId) ?? []) {
          if (value !== cached) continue;
          dropCachedBuffer(ownerSessionId, value.path);
          break;
        }
      };
      void pendingSave.then(finish, () => finish());
    }
  }, []);

  const sessionRef = useRef(sessionId);
  useEffect(() => {
    if (sessionRef.current === sessionId) return;
    // 切换会话前先把旧会话的脏缓冲存起来，切回来时才接得上（Design.md §102）。
    cacheDirtyBuffers(sessionRef.current);
    sessionRef.current = sessionId;
    resetAll();
  }, [sessionId, resetAll, cacheDirtyBuffers]);

  /**
   * 打开（或切回）一个文件。
   * - 已打开：只切活动文件，脏缓冲、撤销栈与滚动位置原样保留。
   * - 未打开：登记条目并走原文通道读取；被拒（二进制/超限）或失败的文件重新打开会重读一次。
   */
  const openFile = useCallback(
    (rawPath: string, activate = true) => {
      const pathKey = normalizeEditorPathKey(rawPath);
      const existingEntry = entriesRef.current.find(
        (e) => normalizeEditorPathKey(e.path) === pathKey,
      );
      const path = existingEntry?.path ?? rawPath;
      if (activate) {
        setActivePath(path);
        setNotice(null);
        setSaveError(null);
        setConflict(false);
      }
      setEntries((prev) =>
        prev.some((e) => normalizeEditorPathKey(e.path) === pathKey)
          ? prev
          : [
              ...prev,
              {
                path,
                name: fileNameOf(path),
                language: languageOf(path),
                status: 'loading',
                message: null,
                error: null,
                dirty: false,
                formatSupported: false,
                mediaPreview: null,
              },
            ],
      );

      const buffers = buffersRef.current;
      if (buffers.has(pathKey)) return;
      // 之前被拒（二进制/超限）或读取失败的文件重新点开时，重置状态再读一次。
      patchEntry(path, { status: 'loading', message: null, error: null, mediaPreview: null });

      const bridge = getBridgeOrNull();
      if (isMediaOrBinaryPreviewPath(path) && bridge?.workbenchReadMediaPreview) {
        void bridge
          .workbenchReadMediaPreview({ sessionId, targetPath: path })
          .then((preview) => {
            if (!mountedRef.current) return;
            patchEntry(path, {
              status: 'blocked',
              message: null,
              mediaPreview: preview,
            });
          })
          .catch((err) => {
            if (!mountedRef.current) return;
            patchEntry(path, { status: 'error', error: err });
          });
        return;
      }

      // 会话切换前留下的脏缓冲：恢复用户未保存的内容，不拿磁盘覆盖它。
      const cached = getCachedBuffer(sessionId, path);

      const buffer: FileBuffer = {
        path,
        renameConflictPath: cached?.renameConflictPath,
        pendingSave: cached?.pendingSave,
        model: null,
        baseline: cached?.baseline ?? '',
        baselineHash: cached?.baselineHash || null,
        viewState: null,
        diffViewState: null,
        pendingText: cached?.text ?? null,
        changeSub: null,
      };
      buffers.set(pathKey, buffer);

      if (!bridge?.workbenchReadFileRaw) {
        buffers.delete(pathKey);
        patchEntry(path, {
          status: 'error',
          error: new Error(t('workbench.editorReadUnavailable')),
        });
        return;
      }

      if (cached) {
        // 恢复缓存时保留缓存里的基线哈希，不按当前磁盘内容重新对齐：
        // 若文件在会话切换期间被 Agent 或外部编辑器改过，保存就该被乐观锁拒绝，
        // 而不是拿着别人的新哈希把用户的旧编辑静默盖上去。差异视图会重读磁盘，用户看得见差别。
        if (cached.baselineHash) {
          patchEntry(path, { status: 'ready', dirty: cached.text !== cached.baseline });
          if (buffer.pendingSave) {
            // 重开时继续编辑，等原请求结算后才恢复保存入口。
            const finish = (saved: Awaited<PendingFileSave> | undefined, error?: unknown) => {
              buffer.pendingSave = undefined;
              if (!mountedRef.current || buffersRef.current.get(normalizeEditorPathKey(buffer.path)) !== buffer) return;
              if (saved) {
                buffer.baseline = saved.content;
                buffer.baselineHash = saved.hash;
                const text = buffer.model?.getValue(undefined, true) ?? buffer.pendingText ?? saved.content;
                patchEntry(buffer.path, { dirty: text !== saved.content });
              } else if (activePathRef.current === buffer.path) {
                setSaveError(error);
              }
              setDiffToken((n) => n + 1);
            };
            void buffer.pendingSave.then(finish, (error: unknown) => finish(undefined, error));
          }
          return;
        }
        // 缓存里没有哈希（异常路径）：读一次磁盘只为拿到当前哈希，文字仍用缓存内容。
        void bridge
          .workbenchReadFileRaw({ sessionId, path })
          .then((file) => {
            if (!mountedRef.current) return;
            if (buffersRef.current.get(pathKey) !== buffer) return;
            if (file.encoding === 'utf-8' && !file.truncated) {
              buffer.baselineHash = file.sha256;
            }
            patchEntry(path, { status: 'ready', dirty: cached.text !== buffer.baseline });
          })
          .catch(() => {
            if (!mountedRef.current) return;
            if (buffersRef.current.get(pathKey) !== buffer) return;
            patchEntry(path, { status: 'ready', dirty: cached.text !== buffer.baseline });
          });
        return;
      }

      void bridge
        .workbenchReadFileRaw({ sessionId, path })
        .then((file) => {
          if (!mountedRef.current) return;
          // 读取期间可能被关闭或会话被切换：缓冲已不在表里就丢弃结果。
          if (buffersRef.current.get(pathKey) !== buffer) return;
          if (file.encoding !== 'utf-8') {
            buffersRef.current.delete(pathKey);
            if (bridge.workbenchReadMediaPreview) {
              void bridge
                .workbenchReadMediaPreview({ sessionId, targetPath: path })
                .then((preview) => {
                  if (!mountedRef.current) return;
                  patchEntry(path, {
                    status: 'blocked',
                    message: null,
                    mediaPreview: preview,
                  });
                })
                .catch(() => {
                  if (!mountedRef.current) return;
                  patchEntry(path, {
                    status: 'blocked',
                    message: null,
                    mediaPreview: {
                      path: file.path || path,
                      kind: 'binary',
                      mimeType: 'application/octet-stream',
                      sizeBytes: file.sizeBytes,
                      dataUrl: null,
                    },
                  });
                });
              return;
            }
            patchEntry(path, {
              status: 'blocked',
              message: t('workbench.editorBinaryUnsupported'),
              mediaPreview: {
                path: file.path || path,
                kind: 'binary',
                mimeType: 'application/octet-stream',
                sizeBytes: file.sizeBytes,
                dataUrl: null,
              },
            });
            return;
          }
          if (file.truncated) {
            buffersRef.current.delete(pathKey);
            patchEntry(path, {
              status: 'blocked',
              message: t('workbench.editorTooLarge'),
            });
            return;
          }
          buffer.baseline = file.content;
          buffer.baselineHash = file.sha256;
          patchEntry(path, { status: 'ready' });
        })
        .catch((err) => {
          if (!mountedRef.current) return;
          if (buffersRef.current.get(pathKey) !== buffer) return;
          buffersRef.current.delete(pathKey);
          patchEntry(path, { status: 'error', error: err });
        });
    },
    [sessionId, patchEntry],
  );

  /** 预览模式没有 Monaco，先切源码；同一定位由视图同步效果消费。 */
  const prepareRevealTarget = useCallback((reveal: PendingEditorReveal) => {
    const matched = entriesRef.current.find((item) => revealPathsMatch(reveal.path, item.path));
    const targetPath = matched?.path ?? reveal.path;
    if (targetPath !== activePathRef.current) openFile(targetPath);
    revealForSourceRef.current = reveal;
    setViewMode('edit');
    if (isMarkdownFilePath(targetPath)) setMdMode('source');
    if (isCsvFilePath(targetPath)) setCsvMode('source');
    if (isHtmlFilePath(targetPath)) setHtmlMode('source');
  }, [openFile]);
  prepareRevealTargetRef.current = prepareRevealTarget;

  const renameOpenFiles = useCallback((rename: WorkbenchFileRename, occupiedTargets: ReadonlySet<string>) => {
    const currentEntries = entriesRef.current;
    const moves = new Map<string, string>();
    const reload = new Set<string>();
    const replaced = new Set<string>();
    let hasConflict = false;
    const markConflict = (buffer: FileBuffer, target: string) => {
      buffer.renameConflictPath = target;
      hasConflict = true;
      if (activePathRef.current === buffer.path) {
        setNotice(null);
        setSaveError(null);
        setConflict(false);
      }
    };
    for (const entry of currentEntries) {
      const entryKey = normalizeEditorPathKey(entry.path);
      const buffer = buffersRef.current.get(entryKey);
      if (buffer?.renameConflictPath) continue;
      if (occupiedTargets.has(workbenchRenamePathKey(entry.path, rename))) {
        if (buffer) markConflict(buffer, entry.path);
        continue;
      }
      const nextPath = remapWorkbenchFilePath(entry.path, rename);
      if (!nextPath || nextPath === entry.path) continue;
      if (occupiedTargets.has(workbenchRenamePathKey(nextPath, rename))) {
        if (buffer) markConflict(buffer, nextPath);
        continue;
      }
      const nextKey = normalizeEditorPathKey(nextPath);
      if (currentEntries.some(item => item.path !== entry.path && normalizeEditorPathKey(item.path) === nextKey)) {
        if (buffer && (entry.status === 'ready' || buffer.pendingText !== null)) {
          markConflict(buffer, nextPath);
          continue;
        }
        replaced.add(entry.path);
      }
      moves.set(entry.path, nextPath);
      buffersRef.current.delete(entryKey);
      if (replaced.has(entry.path)) continue;
      if (entry.status === 'ready' && buffer) {
        buffer.path = nextPath;
        buffersRef.current.set(nextKey, buffer);
        const language = languageOf(nextPath);
        if (buffer.model && language !== entry.language) {
          monacoRef.current?.editor.setModelLanguage(buffer.model, language);
        }
      } else {
        reload.add(nextPath);
      }
    }
    if (!moves.size && !hasConflict) return;

    const moveEntries = (entries: FileEntry[]): FileEntry[] => entries.filter(entry => !replaced.has(entry.path)).map(entry => {
      const nextPath = moves.get(entry.path);
      if (!nextPath) return entry;
      return {
        ...entry,
        path: nextPath,
        name: fileNameOf(nextPath),
        language: languageOf(nextPath),
        status: reload.has(nextPath) ? 'loading' : entry.status,
        mediaPreview: null,
      };
    });
    entriesRef.current = moveEntries(currentEntries);
    setEntries(moveEntries);
    const attached = attachedRef.current;
    const nextAttachedPath = attached && moves.get(attached.path);
    if (attached && nextAttachedPath) attached.path = nextAttachedPath;
    const nextActivePath = activePathRef.current && moves.get(activePathRef.current);
    if (nextActivePath) {
      activePathRef.current = nextActivePath;
      setActivePath(nextActivePath);
      setDiskSnapshot(null);
    }
    for (const nextPath of reload) openFile(nextPath, false);
  }, [openFile]);

  useEffect(() => {
    const editor = { entries: () => entriesRef.current, rename: renameOpenFiles };
    mountedEditors.add(editor);
    return () => { mountedEditors.delete(editor); };
  }, [renameOpenFiles]);

  // 外层请求打开文件。openNonce 让「再次点开同一路径」也能生效（props 值不变时 effect 不会重跑）。
  useEffect(() => {
    if (!filePath) return;
    openFile(filePath);
  }, [filePath, openNonce, openFile]);

  /**
   * 页签从隐藏切回可见时，如果该文件已被全部关掉，就重新打开它。
   * 只在 false→true 的边沿触发：否则用户手动关掉当前文件后会被立刻又弹出来。
   */
  const wasActiveRef = useRef(active);
  useEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (!active || wasActive || !filePath) return;
    if (entriesRef.current.some((e) => e.path === filePath)) return;
    openFile(filePath);
  }, [active, filePath, openFile]);

  // 按需加载 Monaco：有可编辑内容且页签可见时才拉取重依赖。
  useEffect(() => {
    if (monacoReady || !everActive) return;
    if (!entries.some((e) => e.status === 'ready')) return;
    let cancelled = false;
    void loadMonaco()
      .then((monaco) => {
        if (cancelled || !mountedRef.current) return;
        monacoRef.current = monaco;
        setMonacoReady(true);
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current) return;
        setSaveError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [monacoReady, everActive, entries]);

  // 每个已打开文件一份独立模型：切换文件即切换模型，脏缓冲、撤销栈与滚动位置各自保留。
  useEffect(() => {
    if (!monacoReady) return;
    const monaco = monacoRef.current;
    if (!monaco) return;
    for (const entry of entries) {
      if (entry.status !== 'ready') continue;
      const buffer = buffersRef.current.get(normalizeEditorPathKey(entry.path));
      if (!buffer || buffer.model) continue;
      const initialText = buffer.pendingText ?? buffer.baseline;
      buffer.pendingText = null;
      const model = monaco.editor.createModel(initialText, entry.language);
      buffer.model = model;
      const path = entry.path;
      // 恢复出来的缓冲本来就是脏的：先按实际内容对一次标记，再开始跟踪后续输入。
      if (initialText !== buffer.baseline) {
        setEntries((prev) => {
          const current = prev.find((e) => e.path === path);
          if (!current || current.dirty) return prev;
          return prev.map((e) => (e.path === path ? { ...e, dirty: true } : e));
        });
      }
      buffer.changeSub = model.onDidChangeContent(() => {
        patchEntry(buffer.path, { dirty: model.getValue(undefined, true) !== buffer.baseline });
        if (isMarkdownFilePath(buffer.path)) {
          setLiveTextVersion((v) => v + 1);
          if (syncOriginRef.current !== 'milkdown') {
            setRichSyncVersion((v) => v + 1);
          }
        }
      });
    }
  }, [monacoReady, entries, patchEntry]);

  // 建代码编辑器：只建一次，之后靠 setModel 在文件之间切换。
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !monacoReady || !everActive || editorRef.current) return;
    const monaco = monacoRef.current;
    if (!monaco) return;
    const editor = monaco.editor.create(host, {
      model: null,
      theme: monacoTheme,
      automaticLayout: true,
      minimap: { enabled: true },
      fontSize: 13,
      lineNumbers: 'on',
      scrollBeyondLastLine: false,
      renderWhitespace: 'selection',
      tabSize: 2,
      wordWrap: 'off',
      contextmenu: true,
      readOnly: false,
      ariaLabel: t('workbench.codeEditor'),
    });
    editorRef.current = editor;
    attachedRef.current = null;
    setEditorEpoch((n) => n + 1);
    // 创建时容器若不可见（页签尚未激活），Monaco 量到的视口是 0×0，
    // 之后 visibility 变化不会触发 automaticLayout 的 ResizeObserver。
    // 因此创建后主动补几次布局，确保首帧就渲染出行。
    const relayout = () => editor.layout();
    window.requestAnimationFrame(relayout);
    window.setTimeout(relayout, 120);
    return () => {
      editor.dispose();
      editorRef.current = null;
      attachedRef.current = null;
    };
    // monacoTheme 只作为创建时的初始主题，后续主题切换走 setTheme。
  }, [monacoReady, everActive]);

  /** 差异编辑器按需创建：容器在差异视图下才可见，隐藏时创建会得到 0 布局。 */
  const ensureDiffEditor = useCallback((): Monaco.editor.IStandaloneDiffEditor | null => {
    const monaco = monacoRef.current;
    const host = diffHostRef.current;
    if (!monaco || !host) return null;
    if (diffRef.current) return diffRef.current;
    const diff = monaco.editor.createDiffEditor(host, {
      theme: monacoTheme,
      automaticLayout: true,
      // 差异视图只读：不在对比里改内容，要改就切回「编辑」视图。
      readOnly: true,
      originalEditable: false,
      renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: true,
      renderSideBySideInlineBreakpoint: 640,
      enableSplitViewResizing: true,
      renderOverviewRuler: false,
      minimap: { enabled: false },
      fontSize: 13,
      lineNumbers: 'on',
      scrollBeyondLastLine: false,
      // 与磁盘版本的差异按真实字符算，不忽略空白变化。
      ignoreTrimWhitespace: false,
      originalAriaLabel: t('workbench.diskVersionReadOnly'),
      modifiedAriaLabel: t('workbench.currentChangesReadOnly'),
    });
    diff.onDidUpdateDiff(() => {
      const changes = diff.getLineChanges();
      setDiffSame(changes ? changes.length === 0 : null);
    });
    diffRef.current = diff;
    return diff;
  }, [monacoTheme]);

  useEffect(() => {
    editorRef.current?.updateOptions({ ariaLabel: t('workbench.codeEditor') });
    diffRef.current?.getOriginalEditor().updateOptions({ ariaLabel: t('workbench.diskVersionReadOnly') });
    diffRef.current?.getModifiedEditor().updateOptions({ ariaLabel: t('workbench.currentChangesReadOnly') });
  }, [locale, t]);

  // 视图同步：编辑视图挂工作模型，差异视图挂「磁盘基线 vs 当前缓冲」。
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    const entry = entries.find((e) => e.path === activePath) ?? null;
    const buffer = entry ? buffersRef.current.get(normalizeEditorPathKey(entry.path)) ?? null : null;
    const model = buffer?.model ?? null;
    // 旧副本确认关闭时会立即解绑模型，避免 Monaco 恢复焦点时排入新的高亮任务。
    const occurrencesHighlight = buffer?.renameConflictPath ? 'off' : 'singleFile';
    editor.updateOptions({ occurrencesHighlight });

    // 离开编辑视图前保存光标与滚动位置，切回时恢复。
    // 只在真正切换文件或视图时保存：每次输入都 saveViewState 是白做功。
    const attached = attachedRef.current;
    if (
      attached &&
      attached.mode === 'edit' &&
      editor.getModel() &&
      (attached.path !== (entry?.path ?? null) || viewMode !== 'edit')
    ) {
      const prev = buffersRef.current.get(normalizeEditorPathKey(attached.path));
      const state = editor.saveViewState();
      if (prev && state) prev.viewState = state;
    }
    // 差异视图同样要保住滚动位置：来回切视图不该把对比位置重置到文件开头。
    if (attached && attached.mode === 'diff' && diffRef.current?.getModel()) {
      const prev = buffersRef.current.get(normalizeEditorPathKey(attached.path));
      const state = diffRef.current.saveViewState();
      if (prev && state) prev.diffViewState = state;
    }

    if (viewMode === 'diff') {
      if (entry && peekPendingEditorReveal(sessionId, entry.path)) {
        setViewMode('edit');
        return;
      }
      if (editor.getModel()) editor.setModel(null);
      if (!entry || !buffer || !model) {
        // 没有可比较的内容时不建差异编辑器：容器此时是隐藏的，建出来只会得到 0 布局。
        if (diffRef.current?.getModel()) diffRef.current.setModel(null);
        setDiffSame(null);
        attachedRef.current = null;
        return;
      }
      const diff = ensureDiffEditor();
      if (!diff) return;
      diff.updateOptions({ occurrencesHighlight });
      // 对比的磁盘版本：优先用进入差异视图时重读到的快照，读不到时退回打开时的基线。
      const diskContent =
        diskSnapshot && diskSnapshot.path === entry.path ? diskSnapshot.content : buffer.baseline;
      const original = diffOriginalRef.current;
      const previous = diff.getModel();
      const sameModels =
        previous !== null && previous.original === original && previous.modified === model;
      if (!original || original.getValue() !== diskContent) {
        // 先挂新模型再释放旧模型：不能把仍挂在差异编辑器上的模型销毁掉。
        const nextOriginal = monaco.editor.createModel(diskContent, entry.language);
        diff.setModel({ original: nextOriginal, modified: model });
        diffOriginalRef.current = nextOriginal;
        original?.dispose();
      } else if (!sameModels) {
        diff.setModel({ original, modified: model });
      }
      const enteredDiff = attached?.mode !== 'diff' || attached.path !== entry.path;
      if (enteredDiff && buffer.diffViewState) {
        diff.restoreViewState(buffer.diffViewState);
        buffer.diffViewState = null;
      }
      attachedRef.current = { path: entry.path, mode: 'diff' };
      window.requestAnimationFrame(() => diff.layout());
      return;
    }

    if (!entry || !model || viewMode !== 'edit') {
      if (editor.getModel()) editor.setModel(null);
      attachedRef.current = null;
      return;
    }

    const markdownSourceHidden = isMarkdownFilePath(entry.path) && mdModeRef.current === 'preview';
    const csvSourceHidden = isCsvFilePath(entry.path) && csvModeRef.current === 'table';
    const htmlSourceHidden = isHtmlFilePath(entry.path) && htmlModeRef.current === 'preview';
    if (markdownSourceHidden || csvSourceHidden || htmlSourceHidden) {
      // 预览模式 Monaco 宿主被隐藏，不能提前消费定位；等切回源码后再消费。
      if (editor.getModel()) editor.setModel(null);
      attachedRef.current = null;
      return;
    }

    // 编辑视图：差异编辑器只保留实例，模型解绑，避免同一模型同时挂在两个编辑器上。
    if (diffRef.current?.getModel()) diffRef.current.setModel(null);
    if (diffOriginalRef.current) {
      diffOriginalRef.current.dispose();
      diffOriginalRef.current = null;
    }
    setDiffSame(null);
    if (editor.getModel() !== model) {
      editor.setModel(model);
      if (model && buffer?.viewState) {
        editor.restoreViewState(buffer.viewState);
        buffer.viewState = null;
      }
    }
    attachedRef.current = entry && model ? { path: entry.path, mode: 'edit' } : null;
    if (entry && model) {
      const pending = peekPendingEditorReveal(sessionId, entry.path)
        ?? (revealForSourceRef.current && revealPathsMatch(revealForSourceRef.current.path, entry.path)
          ? revealForSourceRef.current
          : null);
      if (pending) {
        const consumed = consumePendingEditorReveal(sessionId, entry.path, pending.nonce);
        if (consumed || pending === revealForSourceRef.current) {
          const target = consumed ?? pending;
          revealForSourceRef.current = null;
          revealInEditor(editor, target);
        }
      }
    }
  }, [entries, activePath, viewMode, mdMode, csvMode, htmlMode, monacoReady, diffToken, editorEpoch, diskSnapshot, ensureDiffEditor, sessionId, revealInEditor]);

  useEffect(() => {
    return subscribePendingEditorReveal((reveal) => {
      if (reveal.sessionId && reveal.sessionId !== sessionId) return;
      const currentPath = activePathRef.current;
      const editor = editorRef.current;
      const currentEntry = activeEntryRef.current;
      const sourceVisible = currentEntry
        && viewModeRef.current === 'edit'
        && (!isMarkdownFilePath(currentEntry.path) || mdModeRef.current !== 'preview')
        && (!isCsvFilePath(currentEntry.path) || csvModeRef.current !== 'table')
        && (!isHtmlFilePath(currentEntry.path) || htmlModeRef.current !== 'preview');
      if (currentPath && revealPathsMatch(reveal.path, currentPath)) {
        if (attachedRef.current?.mode === 'edit' && editor?.getModel() && sourceVisible) {
          const consumed = consumePendingEditorReveal(sessionId, currentPath, reveal.nonce);
          revealInEditor(editor, consumed ?? reveal);
          return;
        }
        if (!sourceVisible) {
          if (isMarkdownFilePath(currentPath)) setMdMode('source');
          if (isCsvFilePath(currentPath)) setCsvMode('source');
          if (isHtmlFilePath(currentPath)) setHtmlMode('source');
        }
        setViewMode('edit');
        return;
      }
      const matched = entriesRef.current.find((item) => revealPathsMatch(reveal.path, item.path));
      if (matched) {
        if (matched.path !== currentPath) setActivePath(matched.path);
        setViewMode('edit');
        if (isMarkdownFilePath(matched.path)) setMdMode('source');
        if (isCsvFilePath(matched.path)) setCsvMode('source');
        if (isHtmlFilePath(matched.path)) setHtmlMode('source');
        return;
      }
      prepareRevealTargetRef.current(reveal);
    });
  }, [sessionId, revealInEditor]);

  // 进入差异视图时重读一次磁盘内容：对比的必须是磁盘现在的样子，不是打开时的旧快照。
  useEffect(() => {
    if (viewMode !== 'diff' || !activePath) return;
    const path = activePath;
    const bridge = getBridgeOrNull();
    if (!bridge?.workbenchReadFileRaw) return;
    let cancelled = false;
    void bridge
      .workbenchReadFileRaw({ sessionId, path })
      .then((file) => {
        if (cancelled || !mountedRef.current) return;
        if (file.encoding !== 'utf-8' || file.truncated) return;
        setDiskSnapshot({ path, content: file.content, sha256: file.sha256 });
      })
      .catch(() => {
        // 读不到磁盘版本时退回打开时的基线，差异仍然可用；失败不打断编辑。
        if (cancelled || !mountedRef.current) return;
        setDiskSnapshot(null);
      });
    return () => {
      cancelled = true;
    };
  }, [viewMode, activePath, sessionId, diffToken]);

  // 主题随基底切换，不重建编辑器。
  useEffect(() => {
    monacoRef.current?.editor.setTheme(monacoTheme);
  }, [monacoTheme, monacoReady]);

  // 从隐藏页签或预览模式切回时补一次布局：隐藏期间 Monaco 量不到容器尺寸。
  useEffect(() => {
    if (!active) return;
    const id = window.requestAnimationFrame(() => {
      editorRef.current?.layout();
      diffRef.current?.layout();
    });
    return () => window.cancelAnimationFrame(id);
  }, [active, viewMode, mdMode, csvMode, htmlMode]);

  const activeEntry = entries.find((e) => e.path === activePath) ?? null;
  activeEntryRef.current = activeEntry;
  const activeReady = activeEntry?.status === 'ready';
  const activeIsMarkdown = Boolean(activeEntry && isMarkdownFilePath(activeEntry.path));
  const activeIsCsv = Boolean(activeEntry && isCsvFilePath(activeEntry.path));
  const activeIsHtml = Boolean(activeEntry && isHtmlFilePath(activeEntry.path));
  const activeMediaPreview = activeEntry?.mediaPreview ?? null;
  const activeBuffer = activePath ? buffersRef.current.get(normalizeEditorPathKey(activePath)) ?? null : null;
  // liveTextVersion 参与求值，使分栏或预览态随 Monaco 输入实时刷新渲染。
  const activeBufferText =
    liveTextVersion >= 0
      ? (activeBuffer?.model?.getValue(undefined, true) ??
          activeBuffer?.pendingText ??
          activeBuffer?.baseline ??
          '')
      : '';

  // 格式化能力以 Monaco 自己的编辑器动作为准：TS/CSS/JSON/HTML 的语言服务异步注册，
  // 注册完成后 editorHasDocumentFormattingProvider 才成立，所以要补几次复查。
  useEffect(() => {
    if (!monacoReady || viewMode !== 'edit' || !activePath || !activeReady) return;
    const path = activePath;
    const check = () => {
      if (!mountedRef.current) return;
      // 延时的复查可能在切文件之后才跑：文件已经换了就不要再写它的能力标记。
      if (activePathRef.current !== path) return;
      const action = editorRef.current?.getAction('editor.action.formatDocument');
      patchEntry(path, { formatSupported: Boolean(action?.isSupported()) });
    };
    check();
    // 首次打开某语言时语言服务要下载 worker 并注册 provider，可能超过 1 秒，多复查几次。
    const timers = [400, 1200, 3000].map((delay) => window.setTimeout(check, delay));
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [monacoReady, editorEpoch, viewMode, activePath, activeReady, patchEntry]);

  // 聚合脏状态上报给外层（页签关闭确认与页签标题标记）。
  const reportedDirtyRef = useRef(false);
  useEffect(() => {
    const dirty = entries.some((e) => e.dirty);
    if (dirty === reportedDirtyRef.current) return;
    reportedDirtyRef.current = dirty;
    onDirtyChangeRef.current?.(dirty);
  }, [entries]);

  // 活动文件上报给外层，页签标题跟随当前文件（跳过首次挂载未打开任何文件时的初始 null）。
  const hasReportedActiveFileRef = useRef(false);
  useEffect(() => {
    if (!hasReportedActiveFileRef.current && activePath === null) return;
    hasReportedActiveFileRef.current = true;
    onActiveFileChangeRef.current?.(activePath);
  }, [activePath]);

  const switchFile = useCallback(
    (path: string) => {
      if (path === activePath) return;
      setActivePath(path);
      setNotice(null);
      setSaveError(null);
      setConflict(false);
    },
    [activePath],
  );

  const closeFileNow = useCallback(
    (path: string) => {
      const entry = entries.find((e) => e.path === path);
      if (!entry) return;
      const attached = attachedRef.current;
      if (attached?.path === path) {
        if (attached.mode === 'edit') editorRef.current?.setModel(null);
        else diffRef.current?.setModel(null);
        attachedRef.current = null;
      }
      const pathKey = normalizeEditorPathKey(path);
      const buffer = buffersRef.current.get(pathKey);
      // 先解绑再销毁：Monaco 不允许销毁仍挂在编辑器上的模型。
      if (buffer?.model) {
        if (editorRef.current?.getModel() === buffer.model) editorRef.current.setModel(null);
        if (diffRef.current?.getModel()?.modified === buffer.model) {
          diffRef.current.setModel(null);
        }
      }
      if (diffOriginalRef.current && diffRef.current?.getModel() === null) {
        diffOriginalRef.current.dispose();
        diffOriginalRef.current = null;
      }
      buffer?.changeSub?.dispose();
      buffer?.model?.dispose();
      buffersRef.current.delete(pathKey);
      // 用户明确关掉这个文件：缓存也一并清掉，否则下次打开会把他主动丢弃的内容又拉回来。
      dropCachedBuffer(sessionId, path);

      const idx = entries.findIndex((e) => e.path === path);
      const remaining = entries.filter((e) => e.path !== path);
      setEntries(remaining);
      if (remaining.length === 0) setViewMode('edit');
      if (activePath === path) {
        setActivePath(remaining[Math.min(idx, remaining.length - 1)]?.path ?? null);
      }
    },
    [entries, activePath, sessionId],
  );

  const closeFile = useCallback(
    (path: string) => {
      const entry = entries.find((e) => e.path === path);
      if (!entry) return;
      // 只对脏文件确认；干净文件直接关闭。
      if (entry.dirty) {
        pendingCloseRef.current = path;
        setPendingClosePath(path);
        return;
      }
      closeFileNow(path);
    },
    [entries, closeFileNow],
  );

  const dismissCloseConfirm = useCallback(() => {
    pendingCloseRef.current = null;
    setPendingClosePath(null);
  }, []);

  const confirmCloseFile = useCallback(() => {
    // 确认框是非阻塞的：连点两次确认只会关一次，ref 立刻封口。
    const path = pendingCloseRef.current;
    if (!path) return;
    pendingCloseRef.current = null;
    setPendingClosePath(null);
    closeFileNow(path);
  }, [closeFileNow]);

  const handleSave = useCallback(async () => {
    const entry = entries.find((e) => e.path === activePath) ?? null;
    const buffer = entry ? buffersRef.current.get(normalizeEditorPathKey(entry.path)) ?? null : null;
    const model = buffer?.model ?? null;
    const currentContent = model ? model.getValue(undefined, true) : buffer?.pendingText ?? null;
    if (!entry || entry.status !== 'ready' || !buffer || currentContent === null || buffer.renameConflictPath || buffer.pendingSave || savePendingRef.current) return;
    const savePath = buffer.path;
    const stillOpen = () => mountedRef.current && sessionRef.current === sessionId && buffersRef.current.get(normalizeEditorPathKey(buffer.path)) === buffer;
    const expectedBeforeHash = buffer.baselineHash;
    if (!expectedBeforeHash) {
      setSaveError(
        new Error(t('workbench.editorUnknownVersion')),
      );
      return;
    }
    const content = currentContent;
    if (content === buffer.baseline) {
      setNotice(t('workbench.editorNoChanges'));
      return;
    }
    const bridge = getBridgeOrNull();
    if (!bridge?.workbenchWriteFile) {
      setSaveError(new Error(t('workbench.editorSaveUnavailable')));
      return;
    }

    savePendingRef.current = true;
    setSaving(true);
    setNotice(null);
    setSaveError(null);
    setConflict(false);
    try {
      const pendingSave = bridge.workbenchWriteFile({
        sessionId,
        path: savePath,
        content,
        expectedBeforeHash,
      }).then((change) => ({ content, hash: change.afterHash ?? expectedBeforeHash }));
      buffer.pendingSave = pendingSave;
      const saved = await pendingSave;
      if (!stillOpen()) return;
      buffer.baseline = saved.content;
      buffer.baselineHash = saved.hash;
      // 写入期间的新输入仍是脏缓冲；改名期间则用缓冲当前路径更新界面。
      const latestText = buffer.model?.getValue(undefined, true) ?? buffer.pendingText ?? content;
      patchEntry(buffer.path, { dirty: latestText !== content });
      dropCachedBuffer(sessionId, buffer.path);
      setDiffToken((n) => n + 1);
      if (activePathRef.current === buffer.path && !buffer.renameConflictPath) setNotice(t('workbench.editorSaved'));
    } catch (err) {
      if (!stillOpen() || activePathRef.current !== buffer.path) return;
      if (buffer.path !== savePath) {
        setSaveError(new Error(t('workbench.editorRenamedWhileSaving')));
        return;
      }
      // 仅在乐观锁/并发修改冲突（APPROVAL_MISMATCH）时展示「重新载入磁盘版本」入口；
      // 普通权限或 I/O 错误只报错并保留脏缓冲，不诱导用户误点重载丢弃未保存修改。
      setSaveError(err);
      const code = (err as { code?: unknown } | null)?.code;
      const recoverable = (err as { recoverable?: unknown } | null)?.recoverable;
      const msg = err instanceof Error ? err.message : String(err);
      const isHashConflict =
        code === 'APPROVAL_MISMATCH' ||
        (recoverable !== false &&
          /不一致|已被.*修改|并发|expectedBeforeHash|conflict|hash|(?:has (?:been )?|was )?(?:modified|changed) (?:externally|on disk|since (?:it was |you )?(?:opened|read))/i.test(msg));
      setConflict(isHashConflict);
    } finally {
      buffer.pendingSave = undefined;
      savePendingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [entries, activePath, sessionId, patchEntry]);

  /**
   * 冲突后重新载入磁盘版本：放弃本文件的脏缓冲，以磁盘现状重建模型。
   * 只在用户明确点击时执行——冲突本身不能自动覆盖任何一侧。
   */
  const reloadFromDisk = useCallback(async () => {
    const entry = entries.find((e) => e.path === activePath) ?? null;
    const entryKey = entry ? normalizeEditorPathKey(entry.path) : '';
    const buffer = entry && buffersRef.current.get(entryKey);
    if (!entry || !buffer || buffer.renameConflictPath || buffer.pendingSave || savePendingRef.current) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.workbenchReadFileRaw) return;
    const stillCurrent = () => mountedRef.current && sessionRef.current === sessionId &&
      buffer.path === entry.path && buffersRef.current.get(entryKey) === buffer;
    savePendingRef.current = true;
    setSaving(true);
    setNotice(null);
    setSaveError(null);
    try {
      const file = await bridge.workbenchReadFileRaw({ sessionId, path: entry.path });
      if (!stillCurrent()) return;
      if (file.encoding !== 'utf-8') {
        patchEntry(entry.path, { status: 'blocked', message: t('workbench.editorBinaryUnsupported') });
        return;
      }
      if (file.truncated) {
        patchEntry(entry.path, {
          status: 'blocked',
          message: t('workbench.editorTooLarge'),
        });
        return;
      }
      buffer.baseline = file.content;
      buffer.baselineHash = file.sha256;
      if (buffer.model) {
        syncOriginRef.current = 'monaco';
        try {
          buffer.model.setValue(file.content);
        } finally {
          syncOriginRef.current = null;
        }
      } else {
        buffer.pendingText = file.content;
      }
      if (isMarkdownFilePath(entry.path)) {
        setLiveTextVersion((v) => v + 1);
        setRichSyncVersion((v) => v + 1);
      }
      buffer.viewState = null;
      buffer.diffViewState = null;
      patchEntry(entry.path, { dirty: false });
      dropCachedBuffer(sessionId, entry.path);
      setDiffToken((n) => n + 1);
      setConflict(false);
      setNotice(t('workbench.editorReloaded'));
    } catch (err) {
      if (stillCurrent()) setSaveError(err);
    } finally {
      savePendingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [entries, activePath, sessionId, patchEntry]);

  const handleRichMarkdownChange = useCallback(
    (filePath: string, nextFullMarkdown: string) => {
      if (sessionRef.current !== sessionId) return;
      const buffer = buffersRef.current.get(normalizeEditorPathKey(filePath));
      if (!buffer || buffer.renameConflictPath) return;
      if (buffer.model) {
        const current = buffer.model.getValue(undefined, true);
        if (current === nextFullMarkdown) return;
        // Monaco 将原始 BOM 保存在模型元数据里，全文编辑范围只覆盖正文。
        const hasModelBom = current.length > buffer.model.getValueLength();
        const text = hasModelBom ? nextFullMarkdown.replace(/^\uFEFF/u, '') : nextFullMarkdown;
        syncOriginRef.current = 'milkdown';
        try {
          const fullRange = buffer.model.getFullModelRange();
          buffer.model.pushEditOperations(
            [],
            [{ range: fullRange, text }],
            () => null,
          );
        } finally {
          syncOriginRef.current = null;
        }
      } else {
        if (buffer.pendingText === nextFullMarkdown) return;
        buffer.pendingText = nextFullMarkdown;
        patchEntry(buffer.path, { dirty: nextFullMarkdown !== buffer.baseline });
        setLiveTextVersion((v) => v + 1);
      }
    },
    [patchEntry, sessionId],
  );

  const handleFormat = useCallback(async () => {
    const editor = editorRef.current;
    if (!editor) return;
    const action = editor.getAction('editor.action.formatDocument');
    if (!action || !action.isSupported()) {
      setNotice(t('workbench.editorFormatUnsupported'));
      return;
    }
    const before = editor.getModel()?.getValue() ?? '';
    try {
      await action.run();
      const after = editor.getModel()?.getValue() ?? '';
      setNotice(before === after ? t('workbench.editorAlreadyFormatted') : t('workbench.editorFormatted'));
    } catch (err) {
      setSaveError(err);
    }
  }, []);

  const paneRef = useRef<HTMLDivElement>(null);

  // Ctrl/Cmd+S 只保存当前激活面板的当前文件；非激活面板不抢按键。
  useEffect(() => {
    if (!active) return;
    const handler = (event: KeyboardEvent) => {
      if (!paneRef.current?.contains(document.activeElement) || event.defaultPrevented || event.isComposing) return;
      if (paneRef.current.closest('[inert]') || document.querySelector('.settings-enter[aria-modal="true"]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleSave, active]);

  /**
   * 卸载：先把仍有未保存内容的文件存进跨卸载缓存（Design.md §102「切换会话保留编辑缓冲」），
   * 再解绑并销毁模型。干净文件不缓存，重读磁盘结果与它一致。
   */
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  useEffect(
    () => () => {
      cacheDirtyBuffers(sessionIdRef.current);
      clearRevealHighlight();
      editorRef.current?.setModel(null);
      diffRef.current?.setModel(null);
      diffRef.current?.dispose();
      diffRef.current = null;
      diffOriginalRef.current?.dispose();
      diffOriginalRef.current = null;
      for (const buffer of buffersRef.current.values()) {
        buffer.changeSub?.dispose();
        buffer.model?.dispose();
      }
      buffersRef.current.clear();
      attachedRef.current = null;
    },
    [cacheDirtyBuffers, clearRevealHighlight],
  );

  const handleFileStripKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    if (entries.length === 0) return;
    event.preventDefault();
    const idx = entries.findIndex((e) => e.path === activePath);
    if (idx < 0) return;
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = entries[(idx + delta + entries.length) % entries.length];
    if (next) switchFile(next.path);
  };

  const formatDisabled =
    viewMode === 'diff' ||
    !activeEntry ||
    activeEntry.status !== 'ready' ||
    !activeEntry.formatSupported;
  // 禁用原因要说到具体是哪一种：没文件、还在读、被拒、读取失败、没有格式化器。
  const formatLabel = (() => {
    if (viewMode === 'diff') return t('workbench.editorFormatReadOnly');
    if (!activeEntry) return t('workbench.editorFormatNoFile');
    if (activeEntry.status === 'loading') return t('workbench.editorFormatLoading');
    if (activeEntry.status === 'blocked') return t('workbench.editorFormatLocked');
    if (activeEntry.status === 'error') return t('workbench.editorFormatFailedRead');
    if (!activeEntry.formatSupported) {
      return t('workbench.editorFormatUnsupportedHint');
    }
    return t('workbench.editorFormatFile');
  })();

  const activeBlocked =
    activeEntry?.status === 'blocked' && !activeMediaPreview ? activeEntry.message : null;
  const activeLoading = activeEntry?.status === 'loading';
  const activeError = activeEntry?.status === 'error' ? activeEntry.error : null;
  const hasEntries = entries.length > 0;
  const showCodeHost =
    hasEntries &&
    viewMode === 'edit' &&
    activeReady &&
    (!activeIsMarkdown || mdMode === 'source' || mdMode === 'split') &&
    (!activeIsCsv || csvMode === 'source') &&
    (!activeIsHtml || htmlMode === 'source' || htmlMode === 'split');
  const showMarkdownPreview =
    hasEntries &&
    viewMode === 'edit' &&
    activeReady &&
    activeIsMarkdown &&
    (mdMode === 'preview' || mdMode === 'split');
  const showCsvPreview =
    hasEntries &&
    viewMode === 'edit' &&
    activeReady &&
    activeIsCsv &&
    csvMode === 'table';
  const showHtmlPreview =
    hasEntries &&
    viewMode === 'edit' &&
    activeReady &&
    activeIsHtml &&
    (htmlMode === 'preview' || htmlMode === 'split');
  const isSplitView =
    (activeIsMarkdown && mdMode === 'split') || (activeIsHtml && htmlMode === 'split');
  /** 确认框打开期间文件可能已被别处关掉：按当前条目取名，取不到就不弹。 */
  const pendingCloseEntry = pendingClosePath
    ? entries.find((entry) => entry.path === pendingClosePath) ?? null
    : null;

  return (
    <div ref={paneRef} className="h-full flex flex-col min-h-0">
      {/*
        只有一个文件时不重复工作台页签：文件名与脏标记已由工作台页签承载（完整路径在它的
        悬停提示里），这里只留操作组。打开多个文件后才出现文件切换条，避免同一条信息出现两遍。
      */}
      <div className="flex items-center gap-2 px-2 py-1 min-h-9 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] shrink-0">
        {entries.length > 1 ? (
          <div
            role="tablist"
            aria-label={t('workbench.editorOpenFiles')}
            onKeyDown={handleFileStripKeyDown}
            onWheel={handleHorizontalWheel}
            className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto no-scrollbar-x"
          >
            {entries.map((entry) => {
              const isActive = entry.path === activePath;
              return (
                <div
                  key={entry.path}
                  className={[
                    'group inline-flex items-center gap-1 pl-2 pr-1 h-7 rounded-[var(--radius-control)] text-[length:var(--fs-xs)] shrink-0 max-w-[220px]',
                    isActive
                      ? 'bg-[var(--bg-island)] border border-[var(--border-hairline)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-control)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                  ].join(' ')}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-label={entry.dirty ? t('workbench.unsavedNamed', { name: entry.name }) : entry.name}
                    tabIndex={isActive ? 0 : -1}
                    title={entry.dirty ? t('workbench.unsavedNamed', { name: entry.path }) : entry.path}
                    onClick={() => switchFile(entry.path)}
                    className="inline-flex items-center gap-1.5 min-w-0 cursor-pointer"
                  >
                    <FileTypeIcon fileName={entry.name} size={14} />
                    <span className="truncate">{entry.name}</span>
                    {entry.dirty ? (
                      <span className="text-[var(--status-warning)] shrink-0" aria-hidden="true">
                        ●
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    aria-label={t('workbench.closeFileNamed', { name: entry.name })}
                    title={t('workbench.closeFileNamed', { name: entry.name })}
                    onClick={() => closeFile(entry.path)}
                    className="p-0.5 rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
                  >
                    <X className="icon-14" aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          // 只有一个文件时不再重复文件名与路径：工作台页签已经承载名称与脏标记，
          // 完整路径在页签的悬停提示里。这里只保留右侧操作组。
          <span className="flex-1" aria-hidden="true" />
        )}

        {!activeMediaPreview ? (
          <div className="flex items-center gap-1 shrink-0" data-testid="editor-text-toolbar">
            {activeIsMarkdown && activeReady ? (
              <div
                role="group"
                aria-label={t('workbench.markdownViewModes')}
                className="inline-flex items-center p-0.5 mr-1 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-xs)]"
              >
                {(
                  [
                    { id: 'preview', label: t('workbench.viewRichText') },
                    { id: 'source', label: t('workbench.viewSource') },
                    { id: 'split', label: t('workbench.viewSplit') },
                  ] as const
                ).map((item) => {
                  const selected = viewMode === 'edit' && mdMode === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-label={t('workbench.markdownModeNamed', { mode: item.label })}
                      aria-pressed={selected}
                      onClick={() => {
                        setViewMode('edit');
                        setMdMode(item.id);
                      }}
                      className={[
                        'px-2 py-0.5 rounded-[var(--radius-tag)] cursor-pointer transition-colors',
                        selected
                          ? 'bg-[var(--bg-island)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-control)]'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      ].join(' ')}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {activeIsCsv && activeReady ? (
              <div
                role="group"
                aria-label={t('workbench.csvViewModes')}
                className="inline-flex items-center p-0.5 mr-1 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-xs)]"
              >
                {(
                  [
                    { id: 'table', label: t('workbench.viewTable') },
                    { id: 'source', label: t('workbench.viewSource') },
                  ] as const
                ).map((item) => {
                  const selected = viewMode === 'edit' && csvMode === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-label={t('workbench.csvModeNamed', { mode: item.label })}
                      aria-pressed={selected}
                      onClick={() => {
                        setViewMode('edit');
                        setCsvMode(item.id);
                      }}
                      className={[
                        'px-2 py-0.5 rounded-[var(--radius-tag)] cursor-pointer transition-colors',
                        selected
                          ? 'bg-[var(--bg-island)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-control)]'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      ].join(' ')}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {activeIsHtml && activeReady ? (
              <div className="inline-flex items-center gap-1 mr-1">
                <div
                  role="group"
                  aria-label={t('workbench.htmlViewModes')}
                  className="inline-flex items-center p-0.5 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-xs)]"
                >
                  {(
                    [
                      { id: 'preview', label: t('workbench.viewPreview') },
                      { id: 'source', label: t('workbench.viewSource') },
                      { id: 'split', label: t('workbench.viewSplit') },
                    ] as const
                  ).map((item) => {
                    const selected = viewMode === 'edit' && htmlMode === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-label={t('workbench.htmlModeNamed', { mode: item.label })}
                        aria-pressed={selected}
                        onClick={() => {
                          setViewMode('edit');
                          setHtmlMode(item.id);
                        }}
                        className={[
                          'px-2 py-0.5 rounded-[var(--radius-tag)] cursor-pointer transition-colors',
                          selected
                            ? 'bg-[var(--bg-island)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-control)]'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                        ].join(' ')}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
                {(htmlMode === 'preview' || htmlMode === 'split') ? (
                  <span
                    className="px-1.5 py-0.5 rounded-[var(--radius-tag)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-count)] text-[var(--text-muted)] select-none"
                    title={t('workbench.htmlPreviewSafe')}
                  >
                    {t('workbench.readOnlyPreview')}
                  </span>
                ) : null}
                {onOpenInBrowser && activePath ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={t('workbench.openInBuiltinBrowser')}
                    leftIcon={<Globe className="icon-14" aria-hidden="true" />}
                    onClick={() => onOpenInBrowser(activePath)}
                  >
                    {t('workbench.openInBuiltinBrowser')}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {/* 禁用的按钮不接收指针事件，把提示挂在包裹层上，用户仍能看到禁用原因。 */}
            {formatDisabled ? (
              <span className="inline-flex shrink-0" title={formatLabel}>
                <IconButton label={formatLabel} size="sm" disabled onClick={() => void handleFormat()}>
                  <Wand2 className="icon-16" aria-hidden="true" />
                </IconButton>
              </span>
            ) : (
              <IconButton label={formatLabel} size="sm" onClick={() => void handleFormat()}>
                <Wand2 className="icon-16" aria-hidden="true" />
              </IconButton>
            )}
            <IconButton
              label={t('workbench.editorEditView')}
              size="sm"
              active={viewMode === 'edit'}
              onClick={() => setViewMode('edit')}
            >
              <Pencil className="icon-16" aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('workbench.editorDiffView')}
              size="sm"
              active={viewMode === 'diff'}
              onClick={() => setViewMode('diff')}
            >
              <FileDiff className="icon-16" aria-hidden="true" />
            </IconButton>
            <Button
              size="sm"
              variant="secondary"
              loading={saving || Boolean(activeBuffer?.pendingSave)}
              disabled={!activeReady || !activeEntry?.dirty || saving || Boolean(activeBuffer?.renameConflictPath || activeBuffer?.pendingSave)}
              leftIcon={<Save className="icon-14" aria-hidden="true" />}
              onClick={() => void handleSave()}
            >
              {t('workbench.saveFile')}
            </Button>
          </div>
        ) : null}
      </div>

      {notice ? (
        <div
          role="status"
          className="px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)] border-b border-[var(--border-hairline)]"
        >
          {notice}
        </div>
      ) : null}

      {activeBuffer?.renameConflictPath ? (
        <div className="p-3">
          <ErrorBanner
            error={new Error(t('workbench.editorRenameConflict', { name: fileNameOf(activeBuffer.renameConflictPath) }))}
            onAction={() => closeFile(activeBuffer.path)}
            actionLabel={t('workbench.editorCloseOldCopy')}
          />
        </div>
      ) : null}

      {saveError ? (
        <div className="p-3">
          <ErrorBanner
            error={saveError}
            onDismiss={() => {
              setSaveError(null);
              setConflict(false);
            }}
            onAction={conflict ? () => void reloadFromDisk() : undefined}
            actionLabel={conflict ? t('workbench.editorReloadDisk') : undefined}
            hint={conflict ? t('workbench.editorReloadWarning') : undefined}
          />
        </div>
      ) : null}

      {activeError ? (
        <div className="p-3">
          <ErrorBanner
            error={activeError}
            onDismiss={() => activeEntry && patchEntry(activeEntry.path, { error: null })}
          />
        </div>
      ) : null}

      {activeBlocked ? (
        <div className="flex items-start gap-2 p-3 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          <FileWarning className="icon-16 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
          <span>{activeBlocked}</span>
        </div>
      ) : null}

      {viewMode === 'diff' && activeReady && diffSame === true ? (
        <div
          role="status"
          className="px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-muted)] border-b border-[var(--border-hairline)]"
        >
          {t('workbench.editorSameContent')}
        </div>
      ) : null}

      <div className="relative flex-1 min-h-0 min-w-0 flex flex-row overflow-hidden">
        {activeLoading ? (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            <Loader2 className="icon-16 motion-safe:animate-spin" aria-hidden="true" />
            {t('workbench.fileLoading')}
          </div>
        ) : null}
        {!hasEntries ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-4 text-center">
            <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('workbench.editorNoFile')}
            </span>
            {/*
              全部文件关掉后，外层页签仍指向最后打开的那个文件；再点同一个文件时
              props 不变、面板不会收到新请求。这里给一个就地重开的入口，避免用户卡死。
            */}
            {filePath ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => openFile(filePath)}
                leftIcon={<FileCode2 className="icon-14" aria-hidden="true" />}
              >
                {t('workbench.editorReopen')} {fileNameOf(filePath)}
              </Button>
            ) : null}
          </div>
        ) : null}
        {hasEntries && activeMediaPreview ? (
          <div className="h-full w-full min-w-0 min-h-0">
            <WorkbenchMediaPreviewView sessionId={sessionId} preview={activeMediaPreview} />
          </div>
        ) : null}
        {/* 宿主节点常驻：Monaco 实例绑定在这个 div 上，卸载它会留下失效的编辑器。 */}
        <div
          ref={hostRef}
          className={
            showCodeHost
              ? isSplitView
                ? 'h-full flex-1 min-w-0 overflow-hidden'
                : 'h-full w-full min-w-0 overflow-hidden'
              : 'hidden'
          }
        />
        {showMarkdownPreview && activeEntry ? (
          <div
            aria-label={t('workbench.markdownPreviewRich')}
            className={[
              'h-full min-w-0 min-h-0 overflow-hidden bg-[var(--bg-island)]',
              mdMode === 'split' ? 'flex-1 border-l border-[var(--border-hairline)]' : 'w-full',
            ].join(' ')}
          >
            <MilkdownMarkdownEditor
              key={`${sessionId}\u0000${activeEntry.path}`}
              filePath={activeEntry.path}
              value={activeBufferText}
              externalSyncVersion={richSyncVersion}
              readOnly={!active || Boolean(activeBuffer?.renameConflictPath)}
              onPasteImage={async (image) => {
                const bridge = getBridgeOrNull();
                const paste = bridge?.workbenchPasteMarkdownImage;
                if (!paste) throw new Error(t('workbench.markdownImageFailed'));
                let markdownPath = activeEntry.path.replace(/\\/g, '/');
                if (/^(?:[a-z]:|\/)/i.test(markdownPath)) {
                  const detail = await bridge.getSession?.(sessionId);
                  const root = detail?.session.workspaceRoot.replace(/\\/g, '/').replace(/\/?$/, '/');
                  const windowsPath = /^(?:[a-z]:|\/\/)/i.test(markdownPath);
                  if (!root || !(windowsPath ? markdownPath.toLowerCase().startsWith(root.toLowerCase()) : markdownPath.startsWith(root))) {
                    throw new Error(t('workbench.markdownImageReadOnly'));
                  }
                  markdownPath = markdownPath.slice(root.length);
                }
                if (!mountedRef.current || sessionRef.current !== sessionId || activePathRef.current !== activeEntry.path ||
                    buffersRef.current.get(normalizeEditorPathKey(activeEntry.path))?.renameConflictPath) {
                  throw new Error(t('workbench.markdownImageReadOnly'));
                }
                return paste({ sessionId, markdownPath, ...image });
              }}
              resolveImage={async (relative) => {
                const read = getBridgeOrNull()?.workbenchReadMediaPreview;
                const parent = activeEntry.path.replace(/[^\\/]+$/, '');
                const preview = await read?.({ sessionId, targetPath: parent + relative });
                return preview?.kind === 'image' ? preview.mediaUrl ?? preview.dataUrl ?? null : null;
              }}
              onChange={(next) => handleRichMarkdownChange(activeEntry.path, next)}
              onSave={() => void handleSave()}
              onSwitchToSource={() => setMdMode('source')}
            />
          </div>
        ) : null}
        {showCsvPreview && activeEntry ? (
          <div aria-label={t('workbench.csvPreview')} className="h-full w-full min-w-0 min-h-0">
            <CsvPreviewView filePath={activeEntry.path} content={activeBufferText} />
          </div>
        ) : null}
        {showHtmlPreview && activeEntry ? (
          <div
            aria-label={t('workbench.htmlPreview')}
            className={[
              'h-full min-h-0 flex flex-col overflow-hidden',
              htmlMode === 'split'
                ? 'flex-1 min-w-0 border-l border-[var(--border-hairline)]'
                : 'w-full min-w-0',
            ].join(' ')}
          >
            {htmlMode === 'split' ? (
              <div className="flex items-center justify-between gap-2 px-2.5 py-1 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
                <span className="truncate">{t('workbench.viewPreview')}</span>
                <button
                  type="button"
                  title={t('workbench.closeSplitPreview')}
                  aria-label={t('workbench.closeSplitPreview')}
                  onClick={() => setHtmlMode('source')}
                  className="p-0.5 rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
                >
                  <X className="icon-14" aria-hidden="true" />
                </button>
              </div>
            ) : null}
            <div className="flex-1 min-h-0 min-w-0">
              <HtmlPreviewView
                filePath={activeEntry.path}
                content={activeBufferText}
                onOpenInBrowser={onOpenInBrowser}
              />
            </div>
          </div>
        ) : null}
        <div
          ref={diffHostRef}
          className={hasEntries && viewMode === 'diff' && activeReady ? 'h-full w-full' : 'hidden'}
        />
      </div>

      <ModalDialog
        open={pendingCloseEntry !== null}
        onOpenChange={(open) => {
          if (!open) dismissCloseConfirm();
        }}
        title={
          pendingCloseEntry
            ? t('workbench.editorCloseUnsaved', { name: pendingCloseEntry.name })
            : t('workbench.closeFileQuestion')
        }
        footer={
          <>
            <Button variant="ghost" onClick={dismissCloseConfirm}>
              {t('workbench.shellCancel')}
            </Button>
            <Button variant="danger" onClick={confirmCloseFile}>
              {t('workbench.shellDiscardAndClose')}
            </Button>
          </>
        }
      >
        {null}
      </ModalDialog>
    </div>
  );
};
