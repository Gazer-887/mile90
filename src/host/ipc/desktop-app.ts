import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import type {
  PickAttachmentFilesInput,
  PickAttachmentFilesResult,
  SavePastedImageInput,
  SavePastedImageResult,
} from '../../shared/contracts.js';
import type { DesktopAppInfo, EcosystemDoctorReport, PickDirectoryInput, PickDirectoryResult } from '../../shared/desktop.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  copyImageInputSchema,
  copyTextInputSchema,
  openExternalInputSchema,
  pickAttachmentFilesInputSchema,
  pickDirectoryInputSchema,
  savePastedImageInputSchema,
  sessionIdInputSchema,
} from '../ipc-schemas.js';
import type { DesktopHostActions } from '../ipc-router.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

export interface DesktopAppActions {
  getAppInfo(): Promise<DesktopAppInfo> | DesktopAppInfo;
  runEcosystemDoctor?(sessionId?: string): Promise<EcosystemDoctorReport>;
  pickDirectory(input?: PickDirectoryInput): Promise<PickDirectoryResult>;
  /** 选择本地视频壁纸：宿主只回令牌，真实路径留在主进程。 */
  pickWallpaperVideo(): Promise<{ canceled: boolean; token: string | null }>;
  copyText(text: string): Promise<void> | void;
  /** 复制浏览器截图到系统剪贴板（只允许应用自己的截图目录）。 */
  copyImage(input: { path: string }): Promise<void> | void;
  /** 打开外部链接：主进程二次校验协议（http/https/mailto），其余一律拒绝。 */
  openExternal(url: string): Promise<void> | void;
  /** 选择附件文件：只回路径，不复制、不读取。 */
  pickAttachmentFiles(
    input?: PickAttachmentFilesInput,
  ): Promise<PickAttachmentFilesResult>;
  /** 粘贴图片落盘：返回临时文件绝对路径。 */
  savePastedImage(input: SavePastedImageInput): Promise<SavePastedImageResult>;
  /** 按调用窗口授予临时麦克风权限（60s TTL）。 */
  grantMicrophone?(
    webContentsId: number,
  ): Promise<{ granted: true; expiresInMs: number }> | { granted: true; expiresInMs: number };
  /** 撤销调用窗口的临时麦克风权限。 */
  revokeMicrophone?(
    webContentsId: number,
  ): Promise<{ revoked: true }> | { revoked: true };
}

export function registerDesktopAppHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  hostActions: DesktopAppActions,
  routerOptions?: Pick<DesktopAppActions, 'grantMicrophone' | 'revokeMicrophone'>,
): void {
  const grantMicrophone = routerOptions?.grantMicrophone ?? hostActions.grantMicrophone;
  const revokeMicrophone = routerOptions?.revokeMicrophone ?? hostActions.revokeMicrophone;

  registerHandler(IPC_CHANNELS.APP_GET_INFO, () => hostActions.getAppInfo());
  registerHandler(IPC_CHANNELS.APP_ECOSYSTEM_DOCTOR, (_wc, raw) => {
    if (!hostActions.runEcosystemDoctor) throw unsupported(t('errors.host.ecosystemDoctor'));
    const sessionId = raw === undefined ? undefined : parseWithSchema(sessionIdInputSchema, raw).sessionId;
    return hostActions.runEcosystemDoctor(sessionId);
  });
  registerHandler(IPC_CHANNELS.APP_PICK_DIRECTORY, (_wc, raw) => {
    const input = parseWithSchema(pickDirectoryInputSchema, raw);
    return hostActions.pickDirectory(input);
  });
  registerHandler(IPC_CHANNELS.APP_PICK_WALLPAPER_VIDEO, () =>
    hostActions.pickWallpaperVideo(),
  );
  registerHandler(IPC_CHANNELS.APP_COPY_TEXT, (_wc, raw) => {
    const input = parseWithSchema(copyTextInputSchema, raw);
    return hostActions.copyText(input.text);
  });
  registerHandler(IPC_CHANNELS.APP_COPY_IMAGE, (_wc, raw) => {
    const input = parseWithSchema(copyImageInputSchema, raw);
    return hostActions.copyImage(input);
  });
  registerHandler(IPC_CHANNELS.APP_OPEN_EXTERNAL, (_wc, raw) => {
    const input = parseWithSchema(openExternalInputSchema, raw);
    return hostActions.openExternal(input.url);
  });
  registerHandler(IPC_CHANNELS.APP_PICK_FILES, (_wc, raw) => {
    const input = parseWithSchema(pickAttachmentFilesInputSchema, raw);
    return hostActions.pickAttachmentFiles(input);
  });
  registerHandler(IPC_CHANNELS.APP_SAVE_PASTED_IMAGE, (_wc, raw) => {
    const input = parseWithSchema(savePastedImageInputSchema, raw);
    return hostActions.savePastedImage(input);
  });
  registerHandler(IPC_CHANNELS.APP_GRANT_MICROPHONE, (wc) => {
    if (!grantMicrophone) {
      throw unsupported(t('errors.host.microphonePermissions'));
    }
    return grantMicrophone(wc.id);
  });
  registerHandler(IPC_CHANNELS.APP_REVOKE_MICROPHONE, (wc) => {
    if (!revokeMicrophone) {
      throw unsupported(t('errors.host.microphonePermissions'));
    }
    return revokeMicrophone(wc.id);
  });
}

/**
 * 语音引擎状态宿主动作。
 *
 * 用 `Pick` 取根路由既有公开类型，避免同一方法在两处各写一份声明后漂移。
 */
export type VoiceEngineHostActions = Pick<DesktopHostActions, 'getVoiceEngineStatus'>;

/**
 * 语音引擎状态 IPC。
 *
 * 口径：宿主未提供实现时**如实**返回「未安装 + 配置指引」，不返回「已可用」的假状态——
 * 界面据此显示真实可用性，假的「可用」会让用户以为语音输入能用却始终不出字。
 */
export function registerVoiceEngineStatusHandler(
  registerHandler: IpcHandlerRegistrar,
  hostActions: VoiceEngineHostActions,
): void {
  registerHandler(IPC_CHANNELS.APP_VOICE_ENGINE_STATUS, () =>
    hostActions.getVoiceEngineStatus
      ? hostActions.getVoiceEngineStatus()
      : {
          installed: false,
          engineId: null,
          engineLabel: null,
          message: t('errors.host.voiceNotReady'),
        },
  );
}
