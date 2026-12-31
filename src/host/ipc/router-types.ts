import type { SessionService } from '../../core/session-service.js';
import type { HardwareMonitor } from './hardware.js';
import type { AllowedRendererOriginConfig, IpcInvokeEventLike } from '../ipc-security.js';
import type { DesktopAppActions } from './desktop-app.js';
import type {
  DesktopHostActions,
  DesktopMemoryActions,
  DesktopSubagentActions,
  DesktopTeamActions,
} from './host-actions.js';
import type { DesktopHookActions } from './hooks.js';
import type { DesktopExternalCliActions } from './external-cli.js';
import type { DesktopAutomationActions } from './desktop-automation.js';
import type { DesktopReviewActions } from './review.js';
import type { McpManagementActions } from './mcp.js';
import type { IpcTargetWebContents } from './registration.js';

export interface IpcMainLike {
  handle(
    channel: string,
    listener: (event: IpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown,
  ): void;
  removeHandler?(channel: string): void;
}

export interface RegisterDesktopIpcOptions {
  onSessionListChanged?: () => void;
  ipcMain: IpcMainLike;
  service: SessionService;
  hostActions: DesktopHostActions;
  /** 按窗口授予/撤销临时麦克风权限（P0-1：走统一鉴权路由）。 */
  grantMicrophone?: DesktopAppActions['grantMicrophone'];
  revokeMicrophone?: DesktopAppActions['revokeMicrophone'];
  /**
   * 团队能力（M4 切片 6）。缺省 = 宿主未接团队：所有 TEAM_* 通道报 UNSUPPORTED，
   * TEAM_EVENT 订阅报 UNSUPPORTED，渲染层据此显示「当前宿主未提供团队能力」。
   */
  team?: DesktopTeamActions;
  /**
   * 子代理能力（G4 三层子代理）。缺省时尝试从 `service` 关联的运行时表读取，仍无则报 UNSUPPORTED。
   */
  subagent?: DesktopSubagentActions;
  /** 记忆系统能力（M5）。缺省时尝试从 `service` 关联的运行时表读取，仍无则报 UNSUPPORTED。 */
  memory?: DesktopMemoryActions;
  /** 生命周期钩子能力（M6-3）。缺省时尝试从 `service` 关联的运行时表读取，仍无则报 UNSUPPORTED。 */
  hooks?: DesktopHookActions;
  /** 独立代码审查能力；缺省时尝试从 service 的运行时绑定读取。 */
  review?: DesktopReviewActions;
  externalCli?: DesktopExternalCliActions;
  desktopAutomation?: DesktopAutomationActions;
  mcp?: McpManagementActions;
  hardware?: HardwareMonitor;
  /**
   * 受控窗口集合：主窗 + 拖出的页签窗口。返回 null/空数组表示当前没有可用窗口。
   * 单窗场景传单个 webContents 也能工作（内部统一按数组处理）。
   */
  getWindowWebContents: () =>
    | IpcTargetWebContents
    | IpcTargetWebContents[]
    | null;
  allowedOriginConfig: AllowedRendererOriginConfig;
}

export type IpcRouterOptions = RegisterDesktopIpcOptions;

export interface RegisteredIpcRouter {
  cleanupWebContentsSubscriptions(webContentsId: number): void;
  cleanupHardwareSubscription(webContentsId: number): void;
  refreshHardwareVisibility(): void;
  dispose(): void;
  disposeAsync?(): Promise<void>;
}
