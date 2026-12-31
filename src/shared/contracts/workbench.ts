export const MAX_PTY_WRITE_BYTES = 64 * 1024;

export interface WorkbenchReadFileInput {
  sessionId: string;
  path: string;
}

export interface WorkbenchFileContent {
  path: string;
  content: string;
  encoding: string;
  truncated: boolean;
  sizeBytes: number;
  /** 原始文件内容哈希；编辑器保存时作为 before-hash 乐观锁。 */
  sha256: string;
  /** 返回内容是否被脱敏（含密钥片段）。原文通道恒为 false。 */
  redacted: boolean;
}

/** 编辑器专用原文读取：不脱敏，但仍走同一套路径守卫（Vault/受保护/跨工作区照旧拦截）。 */
export interface WorkbenchReadFileRawInput {
  sessionId: string;
  path: string;
}

export const MAX_MARKDOWN_IMAGE_BYTES = 10 * 1024 * 1024;
export const MARKDOWN_IMAGE_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
} as const;

export interface WorkbenchPasteMarkdownImageInput {
  sessionId: string;
  markdownPath: string;
  mimeType: keyof typeof MARKDOWN_IMAGE_EXTENSIONS;
  bytes: Uint8Array;
}

export interface WorkbenchWriteFileInput {
  sessionId: string;
  path: string;
  content: string;
  /** 读取时拿到的 sha256；与磁盘当前内容不一致则拒绝写入。 */
  expectedBeforeHash: string;
}

export interface WorkbenchReadTreeInput {
  sessionId: string;
  rootPath?: string;
  maxDepth?: number;
}

export interface WorkbenchTreeNode {
  name: string;
  path: string;
  kind: 'file' | 'directory';
  childrenLoaded: boolean;
  children: WorkbenchTreeNode[];
}

export interface WorkbenchDiffInput {
  sessionId: string;
  turnId?: string;
  path?: string;
}

export interface WorkbenchCreateFileInput {
  sessionId: string;
  dirPath: string;
  name: string;
}

export interface WorkbenchCreateDirInput {
  sessionId: string;
  dirPath: string;
  name: string;
}

export interface WorkbenchRenamePathInput {
  sessionId: string;
  targetPath: string;
  newName: string;
}

export interface WorkbenchTargetPathInput {
  sessionId: string;
  targetPath: string;
}

export interface WorkbenchImportPathsInput {
  requestId: string;
  sessionId: string;
  /** 导入落地的工作区目录。 */
  targetDir: string;
  /** 操作系统里拖进来的文件/文件夹绝对路径（仅复制，不移动、不覆盖）。 */
  sourcePaths: string[];
}

export interface WorkbenchImportProgress {
  requestId: string;
  processedItems: number;
  totalItems: number;
  copiedBytes: number;
}

export interface WorkbenchImportResult {
  imported: Array<{ name: string; path: string; kind: 'file' | 'directory' }>;
  changed: boolean;
  canceled: boolean;
  /** 已在目标目录留下内容、但没有完整复制的顶层项目。 */
  partialNames: string[];
  skipped: Array<{ name: string; reason: string }>;
  /** 跳过总数（skipped 只保留前若干条用于展示）。 */
  skippedCount: number;
}

export type WorkbenchMediaPreviewKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'font'
  | 'office'
  | 'sqlite'
  | 'archive'
  | 'binary';

export interface WorkbenchMediaPreview {
  path: string;
  kind: WorkbenchMediaPreviewKind;
  mimeType: string;
  sizeBytes: number;
  dataUrl: string | null;
  /** 主进程按令牌流式提供的受控本地媒体地址（`jiushililu-media://file/<token>`）。 */
  mediaUrl?: string | null;
}

export interface WorkbenchOfficeDocxBlock {
  kind: 'heading' | 'paragraph' | 'table';
  level?: number;
  text?: string;
  rows?: string[][];
}

export interface WorkbenchOfficeXlsxSheet {
  name: string;
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

export interface WorkbenchOfficePptxSlide {
  index: number;
  title: string;
  paragraphs: string[];
}

export interface WorkbenchOfficePreviewResult {
  path: string;
  format: 'docx' | 'xlsx' | 'pptx' | 'legacy';
  readOnlyNotice: string;
  sizeBytes: number;
  truncated: boolean;
  docx?: { blocks: WorkbenchOfficeDocxBlock[] };
  xlsx?: { sheets: WorkbenchOfficeXlsxSheet[] };
  pptx?: { slides: WorkbenchOfficePptxSlide[] };
}

export interface WorkbenchSqlitePreviewInput {
  sessionId: string;
  targetPath: string;
  table?: string;
  limit?: number;
  offset?: number;
}

export interface WorkbenchSqliteTableInfo {
  name: string;
  type: 'table' | 'view';
  rowCount: number | null;
}

export interface WorkbenchSqlitePreviewResult {
  path: string;
  sizeBytes: number;
  readOnlyNotice: string;
  tables: WorkbenchSqliteTableInfo[];
  selectedTable: string | null;
  columns: string[];
  redactedColumns: string[];
  rows: Array<Record<string, string | number | null>>;
  totalRows: number;
  offset: number;
  limit: number;
  /** 多取一行（limit + 1）判断是否还有下一页，包含 SQLite 视图。 */
  hasMore?: boolean;
}

export interface WorkbenchArchiveEntry {
  name: string;
  isDirectory: boolean;
  compressedBytes: number;
  uncompressedBytes: number;
  modifiedAt: string | null;
}

export interface WorkbenchArchiveListResult {
  path: string;
  sizeBytes: number;
  totalEntries: number;
  totalCompressedBytes: number;
  totalUncompressedBytes: number;
  truncated: boolean;
  entries: WorkbenchArchiveEntry[];
}

export interface WorkbenchArchiveExtractInput {
  sessionId: string;
  targetPath: string;
  mode: 'here' | 'subfolder';
}

export interface WorkbenchArchiveExtractResult {
  archivePath: string;
  outputDir: string;
  extractedFiles: number;
  extractedDirs: number;
}

export interface WorkbenchArchiveCompressInput {
  sessionId: string;
  targetPath: string;
}

export interface WorkbenchArchiveCompressResult {
  sourcePath: string;
  archivePath: string;
  entryCount: number;
  sizeBytes: number;
}

export interface WorkbenchServeHtmlResult {
  path: string;
  url: string;
  title: string;
}

export interface WorkbenchPtyCreateInput {
  sessionId: string;
  cwd?: string;
  shell?: 'powershell' | 'git-bash';
  cols?: number;
  rows?: number;
}

export interface WorkbenchPtySessionInfo {
  ptyId: string;
  sessionId: string;
  shell: string;
  cwd: string;
  /**
   * 实际终端后端。Windows 上 ConPTY 不可用时会回退 winpty（功能可用、排版略降）；
   * 其它平台为 pty。界面据此如实标注「兼容模式」，不假装一切正常。
   */
  backend?: 'conpty' | 'winpty' | 'pty';
}

export type WorkbenchPtyEvent =
  | {
      type: 'data';
      ptyId: string;
      data: string;
    }
  | {
      type: 'exit';
      ptyId: string;
      exitCode: number;
      signal: number | null;
    }
  | {
      /** 回放边界标记：仅在单个订阅回调内成对投递，不进回放环、不分发给其他订阅者。 */
      type: 'replay';
      ptyId: string;
      phase: 'start' | 'end';
      cols: number;
      rows: number;
    };
