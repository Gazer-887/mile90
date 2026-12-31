import type {
  AppSettings,
  AppSettingsPatch,
  AppearancePackId,
  CustomSurfaceStyle,
  CustomThemeConfig,
  DesktopAppInfo,
  DesktopBridge,
  DesktopSendMessageInput,
  DesktopShellId,
  ModelMetadata,
  PickDirectoryResult,
  ProbeProviderProtocolsInput,
  ProbeProviderProtocolsResult,
  TestProviderConnectionInput,
  TestProviderConnectionResult,
  ThemeMode,
  WallpaperPaletteVariant,
} from '@shared/desktop';
import { DEFAULT_HOST_APP_SETTINGS } from '@shared/desktop';
import type { ApprovalRequest } from '@shared/contracts';

export type {
  AppSettings,
  AppSettingsPatch,
  AppearancePackId,
  CustomSurfaceStyle,
  CustomThemeConfig,
  DesktopAppInfo,
  DesktopBridge,
  DesktopSendMessageInput,
  DesktopShellId,
  ModelMetadata,
  PickDirectoryResult,
  ProbeProviderProtocolsInput,
  ProbeProviderProtocolsResult,
  TestProviderConnectionInput,
  TestProviderConnectionResult,
  ThemeMode,
  WallpaperPaletteVariant,
};

export const DEFAULT_APP_SETTINGS: AppSettings = DEFAULT_HOST_APP_SETTINGS;

export type { VaultQuickFillListResult, VaultQuickFillInput, VaultQuickFillResult, VaultEntry, VaultStatus, VaultPatch, VaultResult, VaultUsagePolicy } from '@shared/vault';

export interface DesktopHostExtensions {
  getPendingApprovals?: (sessionId: string) => Promise<ApprovalRequest[]>;
  copyText?: (text: string) => Promise<void>;
  /** 打开外部链接（主进程只放行 http/https/mailto）。 */
  openExternal?: (url: string) => Promise<void>;
  /** 选择附件文件：只回路径，不复制。 */
  pickAttachmentFiles?: (input?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; paths: string[]; error?: string | null }>;
  /** 粘贴图片落盘：返回临时文件绝对路径。 */
  savePastedImage?: (input: {
    dataUrl: string;
    suggestedName?: string;
  }) => Promise<{ path: string | null; error?: string | null }>;
  /**
   * 取拖拽文件的真实路径（preload 用 webUtils；Electron 44 下 `File.path` 已不可用）。
   * 拿不到时返回 null，调用方应提示用户改用「+」选择文件。
   */
  getPathForFile?: (file: File) => string | null;
  /** 自绘标题栏的窗口控制。 */
  minimizeWindow?: () => Promise<void>;
  toggleMaximizeWindow?: () => Promise<boolean>;
  closeWindow?: () => Promise<void>;
  isWindowMaximized?: () => Promise<boolean>;
  setTitleBarOverlayColors?: (input: { color: string; symbolColor: string }) => Promise<void>;
  /** 选择本地视频壁纸：宿主只回令牌，路径留在主进程。 */
  pickWallpaperVideo?: () => Promise<{ canceled: boolean; token: string | null }>;
}

export type RendererHostBridge = Partial<DesktopBridge> & DesktopHostExtensions;

declare global {
  interface Window {
    jiushililu?: RendererHostBridge;
  }
}

const LOCAL_NS = 'jiushililu' + '.ui-prefs';
export const NEW_SESSION_DRAFT_STORAGE_KEY = `${LOCAL_NS}/new-session-draft`;
export const MAX_NEW_SESSION_DRAFT_LENGTH = 20000;

// 页签类型只认共享真源，不在渲染层再抄一份（抄一份就会漂移：T-13 漏 browser 同源）。
import type { WorkbenchTabKind } from '@shared/workbench-window';
export type { WorkbenchTabKind };

export interface WorkbenchTab {
  id: string;
  kind: WorkbenchTabKind;
  title: string;
  pane: 'primary' | 'secondary';
  selectedFilePath?: string | null;
  selectedTurnId?: string | null;
  /**
   * 页签所属会话。侧边对话里点开的更改/文件用自己的会话 id 取差异与记录归属，
   * 不借用主会话；缺省（undefined）表示跟随当前主会话。
   */
  sessionId?: string | null;
}
