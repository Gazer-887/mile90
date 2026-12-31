import { t } from '../shared/i18n/index.js';
/**
 * 浏览器 IPC 通道。
 *
 * 为什么单独成文件：`ipc-router.ts` 由并行批次（多窗）同时修改，这里把浏览器通道整体
 * 收拢在本文件，`main/index.ts` 只做一次注册调用，避免与其它批次的写区冲突。
 *
 * 鉴权：复用 `assertAuthorizedIpcSender`（与主路由同一套受控窗口集合与来源白名单），
 * 不另造一套判断，避免出现「一条通道鉴权更松」的口子。
 */

import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { approvalDenied } from '../core/errors.js';
import { serializeSafeError } from './ipc-schemas.js';
import {
  assertAuthorizedIpcSender,
  type AllowedRendererOriginConfig,
  type IpcWebContentsLike,
} from './ipc-security.js';
import type { IpcEnvelope } from './ipc-channels.js';
import {
  BROWSER_IPC_CHANNELS,
  type BrowserAnnotation,
  type BrowserBounds,
  type BrowserBridge,
  type BrowserViewport,
  type BrowserCapture,
  type BrowserCaptureDraft,
  type BrowserCommentPickMode,
  type BrowserElementPickResult,
  type BrowserHostEvent,
  type BrowserPageId,
  type BrowserPageSummary,
  type BrowserTakeoverSummary,
} from '../shared/browser.js';
import type { BrowserPageCreateOptions, BrowserPort } from '../core/browser-port.js';

type BrowserIpcService = Readonly<Pick<BrowserPort,
  'listPages' | 'getPage' | 'activatePage' | 'navigate' | 'goBack' | 'goForward' | 'reload'
> & {
  createPage(options?: BrowserPageCreateOptions): Promise<BrowserPageSummary>;
  closePage(pageId: BrowserPageId): Promise<void>;
  reloadIgnoringCache: BrowserPort['reload'];
  setZoom(pageId: BrowserPageId, level: number): Promise<{ zoom: number }>;
  getZoom(pageId: BrowserPageId): { zoom: number };
  setAgentNavigationOwner?(pageId: BrowserPageId, owner: null): void;
  clearData?: NonNullable<BrowserBridge['clearData']>;
  openDevTools?(pageId: BrowserPageId): boolean;
  setViewport?(pageId: BrowserPageId, viewport: BrowserViewport | null): void;
  clearCache(pageId: BrowserPageId): Promise<{ cleared: boolean }>;
  openExternal(pageId: BrowserPageId): Promise<{ opened: boolean; url: string }>;
  setVisible(pageId: BrowserPageId, visible: boolean): void;
  setBounds(pageId: BrowserPageId, bounds: BrowserBounds): void;
  captureDraft(pageId: BrowserPageId): Promise<BrowserCaptureDraft>;
  commitCapture(input: { pageId: BrowserPageId; captureId: string; crop: BrowserBounds | null; annotations: BrowserAnnotation[] }): Promise<BrowserCapture>;
  discardCapture(captureId: string): void;
  pickElement(pageId: BrowserPageId, mode?: BrowserCommentPickMode): Promise<BrowserElementPickResult>;
  cancelPickElement(pageId: BrowserPageId): void;
  setTakeover(pageId: BrowserPageId, active: boolean): void;
  takeTakeoverSummary(pageId: BrowserPageId): Omit<BrowserTakeoverSummary, 'pageId'> | null;
  revokeDomainGrants(sessionId: string): void;
}>;

export interface BrowserIpcTargetWebContents extends IpcWebContentsLike {
  send(channel: string, payload: unknown): void;
  isDestroyed?(): boolean;
}

export interface RegisterBrowserIpcOptions {
  ipcMain: IpcMain;
  service: BrowserIpcService;
  getWindowWebContents: () =>
    | BrowserIpcTargetWebContents
    | BrowserIpcTargetWebContents[]
    | null;
  allowedOriginConfig: AllowedRendererOriginConfig;
  canUsePane: (paneId: string, sessionId?: string | null) => boolean;
}

const pageIdSchema = z.string().trim().min(1).max(128);
const urlSchema = z.string().trim().min(1).max(4096);

const boundsSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().min(0),
    height: z.number().finite().min(0),
  })
  .strict();

const annotationSchema = z
  .object({
    id: z.string().max(64),
    type: z.enum(['rect', 'arrow', 'text']),
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    x2: z.number().finite().min(0).max(1).optional(),
    y2: z.number().finite().min(0).max(1).optional(),
    text: z.string().max(500).optional(),
  })
  .strict();

export interface RegisteredBrowserIpc {
  /** 主进程 → 渲染层推送浏览器事件；窗口不可用或已销毁时静默丢弃。 */
  emit(event: BrowserHostEvent): void;
  dispose(): void;
}

export function registerBrowserIpcHandlers(
  options: RegisterBrowserIpcOptions,
): RegisteredBrowserIpc {
  const { ipcMain, service, getWindowWebContents, allowedOriginConfig } = options;
  const channels: string[] = [];
  // 延迟隐藏定时器按页面记账：同页再次被显示或定位时取消挂起的隐藏，
  // 否则「关面板→马上重开」时旧定时器会把新挂载的网页又藏起来（真机约 1/5 复现 0×0）。
  const pendingRelease = new Map<string, NodeJS.Timeout>();
  const cancelPendingRelease = (pageId: string): void => {
    const timer = pendingRelease.get(pageId);
    if (!timer) return;
    clearTimeout(timer);
    pendingRelease.delete(pageId);
  };

  const emit = (event: BrowserHostEvent): void => {
    const target = getWindowWebContents();
    const list = Array.isArray(target) ? target : target ? [target] : [];
    for (const wc of list) {
      if (!wc || wc.isDestroyed?.()) continue;
      try {
        wc.send(BROWSER_IPC_CHANNELS.EVENT, event);
      } catch {
        // 推送是旁路，失败不影响浏览器操作本身
      }
    }
  };

  const register = <T>(
    channel: string,
    handler: (sender: BrowserIpcTargetWebContents, raw: unknown) => Promise<T> | T,
  ): void => {
    channels.push(channel);
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, raw: unknown): Promise<IpcEnvelope<T>> => {
      try {
        const expected = getWindowWebContents();
        assertAuthorizedIpcSender(event, expected as never, allowedOriginConfig);
        const data = await handler(event.sender as unknown as BrowserIpcTargetWebContents, raw);
        return { ok: true, data };
      } catch (err) {
        return { ok: false, error: serializeSafeError(err) };
      }
    });
  };

  register(BROWSER_IPC_CHANNELS.PAGE_LIST, () => service.listPages());

  register(BROWSER_IPC_CHANNELS.PAGE_CREATE, (_wc, raw) => {
    const input = z
      .object({
        url: urlSchema.optional(),
        sessionId: z.string().max(128).nullable().optional(),
        paneId: pageIdSchema.optional(),
      })
      .strict()
      .parse(raw ?? {});
    if (input.paneId && !options.canUsePane(input.paneId, input.sessionId)) {
      throw approvalDenied(t('errors.runtime.browserPanelMissing'));
    }
    return service.createPage(input);
  });

  register(BROWSER_IPC_CHANNELS.PAGE_CLOSE, (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    return service.closePage(pageId).then(() => null);
  });

  register(BROWSER_IPC_CHANNELS.PAGE_ACTIVATE, (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    return service.activatePage(pageId);
  });

  register(BROWSER_IPC_CHANNELS.PAGE_RELEASE, (_wc, raw) => {
    const { pageId, delayMs } = z
      .object({ pageId: pageIdSchema, delayMs: z.number().int().min(0).max(5000).optional() })
      .strict()
      .parse(raw);
    // 不阻塞 IPC：延迟隐藏只是兜底（面板卸载时已立即隐藏），没必要让调用方等。
    // StrictMode 会「挂载→卸载→再挂载」，延迟是为了不误伤第二次挂载。
    const delay = delayMs ?? 1500;
    cancelPendingRelease(pageId);
    const timer = setTimeout(() => {
      pendingRelease.delete(pageId);
      service.setVisible(pageId, false);
    }, delay);
    timer.unref?.();
    pendingRelease.set(pageId, timer);
    return null;
  });

  register(BROWSER_IPC_CHANNELS.NAVIGATE, (_wc, raw) => {
    const input = z
      .object({ pageId: pageIdSchema, url: urlSchema, timeoutMs: z.number().int().min(1000).max(60000).optional() })
      .strict()
      .parse(raw);
    service.setAgentNavigationOwner?.(input.pageId, null);
    return service.navigate(input).then(() => service.getPage(input.pageId));
  });

  register(BROWSER_IPC_CHANNELS.GO_BACK, (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    service.setAgentNavigationOwner?.(pageId, null);
    return service.goBack(pageId).then(() => service.getPage(pageId));
  });

  register(BROWSER_IPC_CHANNELS.GO_FORWARD, (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    service.setAgentNavigationOwner?.(pageId, null);
    return service.goForward(pageId).then(() => service.getPage(pageId));
  });

  register(BROWSER_IPC_CHANNELS.RELOAD, (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    service.setAgentNavigationOwner?.(pageId, null);
    return service.reload(pageId).then(() => service.getPage(pageId));
  });

  register(BROWSER_IPC_CHANNELS.RELOAD_IGNORING_CACHE, (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    service.setAgentNavigationOwner?.(pageId, null);
    return service.reloadIgnoringCache(pageId).then(() => service.getPage(pageId));
  });

  register(BROWSER_IPC_CHANNELS.SET_ZOOM, (_wc, raw) => {
    const { pageId, level } = z
      .object({ pageId: pageIdSchema, level: z.number().min(0.5).max(2) })
      .strict()
      .parse(raw);
    return service.setZoom(pageId, level);
  });

  register(BROWSER_IPC_CHANNELS.GET_ZOOM, (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    return service.getZoom(pageId);
  });

  register(BROWSER_IPC_CHANNELS.CLEAR_CACHE, (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    return service.clearCache(pageId);
  });

  register(BROWSER_IPC_CHANNELS.CLEAR_DATA, (_wc, raw) => {
    const { scope } = z.object({ scope: z.enum(['cache', 'history', 'all']) }).strict().parse(raw);
    if (!service.clearData) throw new Error('browser_unavailable');
    return service.clearData(scope);
  });

  register(BROWSER_IPC_CHANNELS.OPEN_DEV_TOOLS, (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    if (!service.openDevTools) throw new Error('browser_unavailable');
    return service.openDevTools(pageId);
  });

  register(BROWSER_IPC_CHANNELS.SET_VIEWPORT, (_wc, raw) => {
    const dimension = z.number().int().min(100).max(4096);
    const { pageId, viewport } = z.object({
      pageId: pageIdSchema,
      viewport: z.object({ width: dimension, height: dimension, mobile: z.boolean().optional() }).strict().nullable(),
    }).strict().parse(raw);
    if (!service.setViewport) throw new Error('browser_unavailable');
    service.setViewport(pageId, viewport);
    return null;
  });

  register(BROWSER_IPC_CHANNELS.OPEN_EXTERNAL, (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    return service.openExternal(pageId);
  });

  register(BROWSER_IPC_CHANNELS.SET_BOUNDS, (_wc, raw) => {
    const input = z.object({ pageId: pageIdSchema, bounds: boundsSchema }).strict().parse(raw);
    cancelPendingRelease(input.pageId);
    service.setBounds(input.pageId, input.bounds as BrowserBounds);
    return null;
  });

  register(BROWSER_IPC_CHANNELS.SET_VISIBLE, (_wc, raw) => {
    const input = z
      .object({ pageId: pageIdSchema, visible: z.boolean() })
      .strict()
      .parse(raw);
    if (input.visible) cancelPendingRelease(input.pageId);
    service.setVisible(input.pageId, input.visible);
    return null;
  });

  register(BROWSER_IPC_CHANNELS.CAPTURE_DRAFT, async (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    const draft: BrowserCaptureDraft = await service.captureDraft(pageId);
    return draft;
  });

  register(BROWSER_IPC_CHANNELS.CAPTURE_COMMIT, async (_wc, raw) => {
    const input = z
      .object({
        pageId: pageIdSchema,
        captureId: z.string().trim().min(1).max(128),
        crop: boundsSchema.nullable(),
        annotations: z.array(annotationSchema).max(50),
      })
      .strict()
      .parse(raw);
    return service.commitCapture({
      pageId: input.pageId,
      captureId: input.captureId,
      crop: input.crop,
      annotations: input.annotations as BrowserAnnotation[],
    });
  });

  register(BROWSER_IPC_CHANNELS.CAPTURE_DISCARD, (_wc, raw) => {
    const { captureId } = z
      .object({ captureId: z.string().trim().min(1).max(128) })
      .strict()
      .parse(raw);
    service.discardCapture(captureId);
    return null;
  });

  register(BROWSER_IPC_CHANNELS.PICK_ELEMENT, (_wc, raw) => {
    const { pageId, mode } = z
      .object({ pageId: pageIdSchema, mode: z.enum(['element', 'selection']).optional() })
      .strict().parse(raw);
    const page = service.getPage(pageId);
    if (page?.paneId && !options.canUsePane(page.paneId)) {
      throw approvalDenied(t('errors.runtime.browserPanelMissing'));
    }
    return service.pickElement(pageId, mode);
  });

  register(BROWSER_IPC_CHANNELS.CANCEL_PICK_ELEMENT, async (_wc, raw) => {
    const { pageId } = z.object({ pageId: pageIdSchema }).strict().parse(raw);
    await service.cancelPickElement(pageId);
    return null;
  });

  register(BROWSER_IPC_CHANNELS.SET_TAKEOVER, (_wc, raw) => {
    const input = z
      .object({ pageId: pageIdSchema, active: z.boolean() })
      .strict()
      .parse(raw);
    if (input.active) {
      service.setTakeover(input.pageId, true);
      return null;
    }
    // 交还：取出摘要并同时解除接管。
    const summary = service.takeTakeoverSummary(input.pageId);
    return summary
      ? {
          pageId: input.pageId,
          startedAt: summary.startedAt,
          endedAt: summary.endedAt,
          navigations: summary.navigations,
          blockedAgentActions: summary.blockedAgentActions,
          title: summary.title,
          url: summary.url,
        }
      : null;
  });

  register(BROWSER_IPC_CHANNELS.REVOKE_GRANTS, (_wc, raw) => {
    const { sessionId } = z.object({ sessionId: z.string().trim().min(1).max(128) }).strict().parse(raw);
    service.revokeDomainGrants(sessionId);
    return null;
  });

  return {
    emit,
    dispose() {
      for (const channel of channels) {
        try {
          ipcMain.removeHandler(channel);
        } catch {
          // 已移除
        }
      }
    },
  };
}

export type { BrowserPageId };
