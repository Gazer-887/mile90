import { z } from 'zod';
import { unsupported, validationError } from '../../core/errors.js';
import type {
  DesktopAutomationAllowedWindow,
  DesktopAutomationDriverStatus,
  DesktopAutomationRunState,
  DesktopAutomationSelfCheckResult,
  DesktopAutomationWindowInfo,
} from '../../shared/desktop.js';
import { normalizeWindowProcessName, normalizeWindowTitle, td } from '../../shared/i18n/desktop-automation.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

/**
 * 「电脑操作」IPC 通道表（Wave 4 P4-A）。
 *
 * 与 `external-cli.ts` 同构：通道常量由本域模块导出，路由层（`ipc-router.ts`）
 * 与 `ipc-channels.ts` 对齐注册，`preload` 按同名通道暴露给渲染层。
 */
export const DESKTOP_AUTOMATION_CHANNELS = {
  GET_DRIVER_STATUS: 'jiushililu:desktopAutomation:getDriverStatus',
  INSTALL_DRIVER: 'jiushililu:desktopAutomation:installDriver',
  CANCEL_DRIVER_INSTALL: 'jiushililu:desktopAutomation:cancelDriverInstall',
  UNINSTALL_DRIVER: 'jiushililu:desktopAutomation:uninstallDriver',
  SELF_CHECK: 'jiushililu:desktopAutomation:selfCheck',
  LIST_WINDOWS: 'jiushililu:desktopAutomation:listWindows',
  GET_STATUS: 'jiushililu:desktopAutomation:getStatus',
  AUTHORIZE_WINDOW: 'jiushililu:desktopAutomation:authorizeWindow',
  REVOKE_WINDOW: 'jiushililu:desktopAutomation:revokeWindow',
  TAKEOVER: 'jiushililu:desktopAutomation:takeover',
  SET_PIP_DETACHED: 'jiushililu:desktopAutomation:setPipDetached',
  HANDBACK_CONTINUE: 'jiushililu:desktopAutomation:handbackContinue',
  HANDBACK: 'jiushililu:desktopAutomation:handback',
  EMERGENCY_STOP: 'jiushililu:desktopAutomation:emergencyStop',
  TEST_HOTKEY: 'jiushililu:desktopAutomation:testHotkey',
  EVENT: 'jiushililu:desktopAutomation:event',
} as const;

const emptyDriverInput = z.object({}).strict().nullish();
const driverInstallInput = z.object({
  mirrorBaseUrl: z.string().url().refine(value => {
    try {
      const url = new URL(value);
      return /^https:\/\/[^/@?#\\]+(?:[/?]|$)/i.test(value) && !url.username && !url.password && !value.includes('#');
    } catch {
      return false;
    }
  }).optional(),
}).strict().nullish();

const handbackInputSchema = z.union([
  z.undefined(), z.null(), z.object({ resume: z.boolean().optional() }).strict(),
]);
const setPipDetachedInputSchema = z.union([
  z.boolean(), z.object({ detached: z.boolean() }).strict(),
]);
const takeoverInputSchema = z.union([
  z.undefined(), z.null(),
  z.string().trim().min(1).max(128),
  z.object({ sessionId: z.string().trim().min(1).max(128) }).strict(),
]);

const authorizeWindowInputSchema = z
  .object({
    processName: z.string().trim().min(1).max(1024),
    title: z.string().max(4096),
    scope: z.enum(['session', 'persistent']),
    sessionId: z.string().trim().min(1).max(128).nullable().optional(),
    hwnd: z.string().trim().min(1).max(64).nullable().optional(),
    pid: z.number().int().positive().nullable().optional(),
    className: z.string().trim().min(1).max(256).nullable().optional(),
  })
  .strict();

const listWindowsInputSchema = z
  .union([
    z.undefined(),
    z.null(),
    z.string().trim().min(1).max(128),
    z.object({ sessionId: z.string().trim().min(1).max(128).nullable().optional() }).strict(),
  ]);

const hotkeyOnlySchema = z.string().trim().min(1).max(64);
const testHotkeyInputSchema = z.union([
  hotkeyOnlySchema,
  z.object({ hotkey: hotkeyOnlySchema }).strict(),
]);

const idOnlySchema = z.string().trim().min(1).max(512);
const revokeWindowInputSchema = z.union([
  idOnlySchema,
  z.object({ idOrProcessName: idOnlySchema }).strict(),
]);

export interface DesktopAutomationActions {
  getDriverStatus?(): Promise<DesktopAutomationDriverStatus>;
  installDriver?(options?: { mirrorBaseUrl?: string }): Promise<DesktopAutomationDriverStatus>;
  cancelDriverInstall?(): boolean;
  uninstallDriver?(): Promise<DesktopAutomationDriverStatus>;
  selfCheck?(): Promise<DesktopAutomationSelfCheckResult> | DesktopAutomationSelfCheckResult;
  listWindows?(sessionId?: string | null): Promise<DesktopAutomationWindowInfo[]> | DesktopAutomationWindowInfo[];
  getStatus?(): Promise<DesktopAutomationRunState> | DesktopAutomationRunState;
  authorizeWindow?(input: {
    processName: string;
    title: string;
    scope: 'session' | 'persistent';
    sessionId?: string | null;
    hwnd?: string | null;
    pid?: number | null;
    className?: string | null;
  }):
    | Promise<{ ok: boolean; allowedWindows?: DesktopAutomationAllowedWindow[]; error?: string }>
    | { ok: boolean; allowedWindows?: DesktopAutomationAllowedWindow[]; error?: string };
  revokeWindow?(idOrProcessName: string):
    | Promise<{ ok: boolean; allowedWindows?: DesktopAutomationAllowedWindow[]; error?: string }>
    | { ok: boolean; allowedWindows?: DesktopAutomationAllowedWindow[]; error?: string };
  testHotkey?(hotkey: string):
    | Promise<{ ok: boolean; normalized: string | null; error?: string }>
    | { ok: boolean; normalized: string | null; error?: string };
  takeover?(sessionId?: string | null): Promise<DesktopAutomationRunState> | DesktopAutomationRunState;
  setPipDetached?(detached: boolean): Promise<DesktopAutomationRunState> | DesktopAutomationRunState;
  handback?(options?: { resume?: boolean }): Promise<DesktopAutomationRunState> | DesktopAutomationRunState;
  emergencyStop?(): Promise<DesktopAutomationRunState> | DesktopAutomationRunState;
  subscribe?(listener: (state: DesktopAutomationRunState) => void): () => void;
}

export interface RegisterDesktopAutomationHandlersResult {
  dispose(): void;
}

function requireAction<K extends keyof DesktopAutomationActions>(
  actions: DesktopAutomationActions,
  key: K,
): NonNullable<DesktopAutomationActions[K]> {
  const fn = actions[key];
  if (typeof fn !== 'function') {
    throw unsupported(td('bridgeUnavailable'));
  }
  return fn as NonNullable<DesktopAutomationActions[K]>;
}

export function registerDesktopAutomationHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  actions: DesktopAutomationActions,
  getWindowWebContents?: () => IpcTargetWebContents | IpcTargetWebContents[] | null,
): RegisterDesktopAutomationHandlersResult {
  const broadcast = (payload: DesktopAutomationRunState): void => {
    if (!getWindowWebContents) return;
    const targets = getWindowWebContents();
    if (!targets) return;
    const list = Array.isArray(targets) ? targets : [targets];
    for (const target of list) {
      if (!target || target.isDestroyed?.()) continue;
      try {
        target.send(DESKTOP_AUTOMATION_CHANNELS.EVENT, payload);
      } catch {
        // 关窗与状态推送并发时静默跳过
      }
    }
  };

  const unsubscribe = actions.subscribe?.(broadcast) ?? null;

  for (const [channel, action] of [
    [DESKTOP_AUTOMATION_CHANNELS.GET_DRIVER_STATUS, 'getDriverStatus'],
    [DESKTOP_AUTOMATION_CHANNELS.CANCEL_DRIVER_INSTALL, 'cancelDriverInstall'],
    [DESKTOP_AUTOMATION_CHANNELS.UNINSTALL_DRIVER, 'uninstallDriver'],
  ] as const) {
    registerHandler(channel, async (_wc, raw) => {
      parseWithSchema(emptyDriverInput, raw);
      return requireAction(actions, action)();
    });
  }
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.INSTALL_DRIVER, (_wc, raw) =>
    requireAction(actions, 'installDriver')(parseWithSchema(driverInstallInput, raw) ?? undefined),
  );
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.SELF_CHECK, () =>
    requireAction(actions, 'selfCheck')(),
  );
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.LIST_WINDOWS, (_wc, raw) => {
    const parsed = parseWithSchema(listWindowsInputSchema, raw);
    const sessionId = typeof parsed === 'string' ? parsed : parsed?.sessionId ?? null;
    return requireAction(actions, 'listWindows')(sessionId);
  });
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.GET_STATUS, () =>
    requireAction(actions, 'getStatus')(),
  );
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.AUTHORIZE_WINDOW, (_wc, raw) => {
    const input = parseWithSchema(authorizeWindowInputSchema, raw);
    const processName = normalizeWindowProcessName(input.processName);
    const title = normalizeWindowTitle(input.title);
    if (!processName) {
      throw validationError(td('errorInvalidWindowId'));
    }
    return requireAction(actions, 'authorizeWindow')({
      processName,
      title,
      scope: input.scope,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.hwnd !== undefined ? { hwnd: input.hwnd } : {}),
      ...(input.pid !== undefined ? { pid: input.pid } : {}),
      ...(input.className !== undefined ? { className: input.className } : {}),
    });
  });
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.REVOKE_WINDOW, (_wc, raw) => {
    const parsed = parseWithSchema(revokeWindowInputSchema, raw);
    const id = typeof parsed === 'string' ? parsed : parsed.idOrProcessName;
    return requireAction(actions, 'revokeWindow')(id);
  });
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.TAKEOVER, (_wc, raw) => {
    const parsed = parseWithSchema(takeoverInputSchema, raw);
    const sessionId = typeof parsed === 'string' ? parsed : parsed?.sessionId ?? undefined;
    return requireAction(actions, 'takeover')(sessionId);
  });
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.HANDBACK, (_wc, raw) => {
    const parsed = parseWithSchema(handbackInputSchema, raw);
    return requireAction(actions, 'handback')(parsed ? { resume: parsed.resume === true } : undefined);
  });
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.SET_PIP_DETACHED, (_wc, raw) => {
    const parsed = parseWithSchema(setPipDetachedInputSchema, raw);
    return requireAction(actions, 'setPipDetached')(typeof parsed === 'boolean' ? parsed : parsed.detached);
  });
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.EMERGENCY_STOP, () =>
    requireAction(actions, 'emergencyStop')(),
  );
  registerHandler(DESKTOP_AUTOMATION_CHANNELS.TEST_HOTKEY, (_wc, raw) => {
    const parsed = parseWithSchema(testHotkeyInputSchema, raw);
    const hotkey = typeof parsed === 'string' ? parsed : parsed.hotkey;
    return requireAction(actions, 'testHotkey')(hotkey);
  });

  return {
    dispose() {
      unsubscribe?.();
    },
  };
}
