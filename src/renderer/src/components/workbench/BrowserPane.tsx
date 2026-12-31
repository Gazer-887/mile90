import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { translate } from '@shared/i18n/index.js';
import {
  KeyRound,
  ArrowLeft,
  ArrowRight,
  Camera,
  Code2,
  Globe,
  MonitorSmartphone,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eraser,
  ExternalLink,
  Hand,
  Loader2,
  MoreHorizontal,
  MousePointerClick,
  TextSelect,
  MousePointerSquareDashed,
  Plus,
  RefreshCw,
  RotateCw,
  Trash2,
  Type,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  describeAnnotations,
  MAX_ELEMENT_COMMENTS,
  type BrowserAnnotation,
  type BrowserCapture,
  type BrowserElementComment,
  type BrowserCommentPickMode,
  type BrowserCaptureAttachment,
  type BrowserCaptureDraft,
  type BrowserHostEvent,
  type BrowserPageErrorDetail,
  type BrowserPageId,
  type BrowserPageSummary,
  type BrowserTakeoverSummary,
  type BrowserViewport,
} from '@shared/browser';
import type { BrowserSettings } from '@shared/desktop';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { DropdownGroupLabel, DropdownItem, DropdownMenu, DropdownSeparator } from '@renderer/components/ui/DropdownMenu';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';
import { IconButton } from '@renderer/components/ui/IconButton';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { useToast } from '@renderer/components/ui/Toast';
import { normalizeBridgeError, requireBridge } from '@renderer/services/host-bridge';
import { getBrowserBridge } from '@renderer/services/browser-bridge';
import {
  annotationToCropRect,
  buildCaptureReviewText,
  normalizeBrowserStartShortcut,
  resolveOmniboxInput,
  shouldShowNativeView,
} from '@renderer/components/workbench/browser-pane-logic';
import { BrowserVaultStrip } from './BrowserVaultStrip';
import { BrowserStartPage } from './BrowserStartPage';

/**
 * 内置浏览器面板。
 *
 * 关键约束（决定了本组件的形状）：网页由主进程 `WebContentsView` 承载，它**永远盖在
 * 渲染层之上**。因此这里不渲染网页本身，只做三件事：
 * 1. 提供一块「视图占位区」，把它的窗口坐标同步给主进程（`setBounds`），原生视图贴在这块区域；
 * 2. 协调显隐：页签不可见、或任何浮层（设置/下拉/对话框）打开时，立刻隐藏原生视图，
 *    否则浮层控件会被原生视图盖住、点不到；
 * 3. 承载地址栏、截图批注与发送前核对（截图必须先把视图藏起来，再在冻结帧上画）。
 *
 * 页面内容是不可信数据：这里只把它当字符串展示，不解释、不执行。
 */

export interface BrowserPaneProps {
  onHandbackContinue?: (id: string) => void;
  /** 所属会话：域名级授权与接管摘要按会话隔离（面板本身不直接使用，由主进程记录）。 */
  sessionId: string;
  paneId?: string;
  /** 该页签是否当前可见（工作台切走时由外层传 false）。 */
  active?: boolean;
  /** 页签标题变化时通知外层（外层负责更新页签文字）。 */
  onTitleChange?: (title: string) => void;
  /**
   * 把核对通过的截图与批注交给输入台。
   * 外层负责把 text 填进草稿、把 attachments 记为待发送附件；本组件不直接发送。
   */
  onInsertToComposer?: (payload: {
    sessionId: string;
    text: string;
    attachments: BrowserCaptureAttachment[];
    /** 截图批注来源；元素评论插入时没有截图。 */
    capture?: BrowserCapture;
  }) => boolean;
  /** 页面标题与地址（外层可用于页签副标题）。 */
  initialUrl?: string;
  /** 每次由外部显式请求打开新地址时递增，区分「重复打开同一 URL」与「无新请求」。 */
  navigationNonce?: number;
  browserSettings?: BrowserSettings;
}

type AnnotationTool = 'none' | 'rect' | 'arrow' | 'text';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const browserBridge = () => getBrowserBridge();

export function startBrowserLayoutPolling(active: boolean, syncView: () => void) {
  if (!active) return () => {};
  let timer: number | undefined;
  const update = () => {
    window.clearInterval(timer);
    if (document.visibilityState === 'hidden') return;
    timer = window.setInterval(syncView, 1_000);
  };
  const onVisibility = () => {
    update();
    if (document.visibilityState === 'visible') syncView();
  };
  update();
  const canListen = typeof document !== 'undefined' && typeof document.addEventListener === 'function';
  if (canListen) document.addEventListener('visibilitychange', onVisibility);
  return () => {
    if (canListen && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVisibility);
    window.clearInterval(timer);
  };
}

/** 判断是否有浮层打开：Radix 的浮层与对话框都带这些标记。 */
function hasOpenOverlay(): boolean {
  return [...document.querySelectorAll(
    '[data-radix-popper-content-wrapper], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [data-long-text-tooltip], [data-testid="message-selection-popover"], [data-overlay-open]:not([data-overlay-open="false"]), .settings-enter[role="dialog"], [role="menu"][data-state="open"], [role="tooltip"][data-state="open"]',
  )].some((element) => !element.closest('[inert], [hidden], [aria-hidden="true"]'));
}

export const BrowserPane: React.FC<BrowserPaneProps> = ({
  sessionId,
  onHandbackContinue,
  paneId: layoutPaneId,
  active = true,
  onTitleChange,
  onInsertToComposer,
  initialUrl,
  navigationNonce,
  browserSettings,
}) => {
  const { locale, t } = useI18n();
  const [vaultOpen, setVaultOpen] = useState(0);
  const vaultButton = useRef<HTMLButtonElement>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [fallbackPaneId] = useState(() => crypto.randomUUID());
  const paneId = layoutPaneId ?? fallbackPaneId;
  const [page, setPage] = useState<BrowserPageSummary | null>(null);
  const [pages, setPages] = useState<BrowserPageSummary[]>([]);
  const [address, setAddress] = useState('');
  const [recentUrls, setRecentUrls] = useState<string[]>([]);
  const [viewportOpen, setViewportOpen] = useState(false);
  const [customWidth, setCustomWidth] = useState('1280');
  const [customHeight, setCustomHeight] = useState('720');
  const [customViewportOpen, setCustomViewportOpen] = useState(false);
  /** 页面缩放档位（B-4）：浏览器自己的 zoom，不是应用界面缩放。 */
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState<unknown>(null);
  const [captureRejected, setCaptureRejected] = useState(false);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  const [draft, setDraft] = useState<BrowserCaptureDraft | null>(null);
  const [annotations, setAnnotations] = useState<BrowserAnnotation[]>([]);
  const [tool, setTool] = useState<AnnotationTool>('rect');
  const [crop, setCrop] = useState<Rect | null>(null);
  const [pendingText, setPendingText] = useState('');
  const [committed, setCommitted] = useState<BrowserCapture | null>(null);
  /** 复制图片的短暂反馈：success / failure，1.8s 后复位。 */
  const [copyFeedback, setCopyFeedback] = useState<'ok' | 'fail' | null>(null);
  /** 最近一次加载失败的结构化原因与建议；成功导航后清空。 */
  const [pageErrorDetail, setPageErrorDetail] = useState<BrowserPageErrorDetail | null>(null);
  /** Agent 最近一次在页面上的动作（4s 后自动隐去）。 */
  const [lastAgentAction, setLastAgentAction] = useState<string | null>(null);
  /** 元素评论：点选得到的元素 + 用户写的正文；不落库，关了面板即释放。 */
  const [elementComments, setElementComments] = useState<BrowserElementComment[]>([]);
  const [commentsOpen, setCommentsOpen] = useState(true);
  const [picking, setPicking] = useState<BrowserCommentPickMode | null>(null);
  const [focusedCommentId, setFocusedCommentId] = useState<string | null>(null);
  const [commentDeleteTarget, setCommentDeleteTarget] = useState<BrowserElementComment | null>(null);
  const [takeoverSummary, setTakeoverSummary] = useState<BrowserTakeoverSummary | null>(null);

  const pageIdRef = useRef<BrowserPageId | null>(null);
  const pageUrlRef = useRef('');
  const shouldShowRef = useRef(false);
  const pickRequestRef = useRef<{ pageId: BrowserPageId; opener: HTMLButtonElement } | null>(null);
  const newCommentInput = useRef<HTMLTextAreaElement>(null);
  const pendingPickFocus = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (focusedCommentId) newCommentInput.current?.focus();
  }, [focusedCommentId]);
  const moreMenuOpenRef = useRef(false);
  const draftOpen = draft !== null;
  const lastTitleRef = useRef<string>('');
  const agentActionTimerRef = useRef<number | null>(null);
  const lastConsumedNavKeyRef = useRef<string | null>(null);

  const cancelCommentPick = useCallback((restoreFocus = false) => {
    const request = pickRequestRef.current;
    if (!request) return;
    pickRequestRef.current = null;
    setPicking(null);
    if (restoreFocus) pendingPickFocus.current = request.opener;
    void browserBridge()?.cancelPickElement(request.pageId).catch(() => undefined);
  }, []);

  const showPage = useCallback((next: BrowserPageSummary | null) => {
    const previousId = pageIdRef.current;
    if (previousId !== next?.pageId) {
      cancelCommentPick();
      setLastAgentAction(null);
      if (agentActionTimerRef.current !== null) window.clearTimeout(agentActionTimerRef.current);
      if (previousId) void browserBridge()?.setVisible(previousId, false).catch(() => undefined);
    }
    pageIdRef.current = next?.pageId ?? null;
    setPage(next);
    pageUrlRef.current = next?.url ?? '';
    setAddress(pageUrlRef.current);
    const detail = next?.errorDetail ?? null;
    setPageErrorDetail(detail);
    setError(detail ? { code: 'BROWSER_LOAD_FAILED', message: detail.message, detail: detail.raw } : null);
  }, [cancelCommentPick]);

  // ---------------------------------------------------------------- 宿主事件

  useEffect(() => {
    const bridge = browserBridge();
    if (!bridge) return;
    const unsubscribe = bridge.subscribe((event: BrowserHostEvent) => {
      if (event.type === 'vault-login-focus') {
        if (event.pageId === pageIdRef.current && window.jiushililu?.vaultListForPage) setVaultOpen(v => v + 1);
        return;
      }
      if (event.type === 'data-cleared') {
        if (event.scope !== 'cache') setRecentUrls([]);
      } else if (event.type === 'page-state' || event.type === 'page-created') {
        if (event.page.paneId !== paneId) return;
        setPages((prev) => prev.some((item) => item.pageId === event.page.pageId)
          ? prev.map((item) => item.pageId === event.page.pageId ? event.page : item)
          : [...prev, event.page]);
        if (event.page.pageId !== pageIdRef.current) {
          if (event.page.active && pageIdRef.current) showPage(event.page);
          return;
        }
        setPage(event.page);
        if (pageUrlRef.current !== event.page.url) {
          pageUrlRef.current = event.page.url;
          setAddress(event.page.url);
        }
        if (event.page.title && event.page.title !== lastTitleRef.current) {
          lastTitleRef.current = event.page.title;
          onTitleChange?.(event.page.title);
        }
        if (event.page.error) {
          const detail = event.page.errorDetail;
          setPageErrorDetail(detail);
          // 有分类时优先显示用户能看懂的那句；原始码折叠在「详情」里。
          setError(
            detail
              ? { code: 'BROWSER_LOAD_FAILED', message: detail.message, detail: detail.raw }
              : new Error(event.page.error),
          );
        } else {
          setPageErrorDetail(null);
        }
      } else if (event.type === 'page-closed') {
        setPages((prev) => prev.filter((item) => item.pageId !== event.pageId));
        if (event.pageId === pageIdRef.current) {
          showPage(event.nextPage?.paneId === paneId ? event.nextPage : null);
        }
      } else if (event.pageId !== pageIdRef.current) {
        return;
      } else if (event.type === 'download-blocked') {
        setError(new Error(t('workbench.browserDownloadBlocked', { url: event.url, reason: event.reason })));
      } else if (event.type === 'download-saved') {
        const fileName = event.path.split('\\').pop()?.split('/').pop() ?? event.path;
        toast?.show({ tone: 'success', message: t('workbench.browserDownloadSaved', { name: fileName }) });
      } else if (event.type === 'agent-action') {
        // 高频事件：只保留最近一条，4 秒后自动隐去，不堆 Toast。
        setLastAgentAction(event.label);
        if (agentActionTimerRef.current !== null) {
          window.clearTimeout(agentActionTimerRef.current);
        }
        agentActionTimerRef.current = window.setTimeout(() => {
          setLastAgentAction(null);
          agentActionTimerRef.current = null;
        }, 4000);
      } else if (event.type === 'popup-blocked') {
        setError(new Error(t('workbench.browserPopupBlocked', { url: event.url })));
      } else if (event.type === 'navigation-blocked') {
        setError(new Error(t('workbench.browserNavigationBlocked', { url: event.url })));
      }
    });
    return unsubscribe;
  }, [onTitleChange, paneId, showPage, toast]);

  // ---------------------------------------------------------------- 建立页面

  useEffect(() => {
    const bridge = browserBridge();
    if (!bridge) {
      setError(new Error(t('workbench.browserUnavailable')));
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const existing = (await bridge.listPages()).filter((item) => item.paneId === paneId);
        if (cancelled) return;
        const existingPage = existing.find((item) => item.active) ?? existing[0];
        const hasValidInitialUrl = Boolean(initialUrl && /^https?:\/\//i.test(initialUrl));
        let created = existingPage ?? await bridge.createPage(initialUrl, { sessionId, paneId });
        if (cancelled) {
          if (!existingPage) void bridge.closePage(created.pageId).catch(() => undefined);
          return;
        }
        if (existingPage && hasValidInitialUrl && initialUrl && existingPage.url !== initialUrl) {
          created = await bridge.navigate(existingPage.pageId, initialUrl);
          if (cancelled) return;
        }
        if (hasValidInitialUrl && initialUrl) {
          lastConsumedNavKeyRef.current = `${navigationNonce ?? 0}::${initialUrl}`;
        }
        pageIdRef.current = created.pageId;
        pageUrlRef.current = created.url;
        setPage(created);
        setAddress(created.url);
        setPages(
          existingPage
            ? existing.map((item) => (item.pageId === created.pageId ? created : item))
            : [created],
        );
        setReady(true);
      } catch (err) {
        if (!cancelled) setError(normalizeBridgeError(err));
      }
    })();
    return () => {
      cancelled = true;
      const id = pageIdRef.current;
      pageIdRef.current = null;
      if (id) {
        const bridge = browserBridge();
        // 立即隐藏：原生视图不随 React 卸载消失，等到延迟释放触发前会一直盖在界面上
        // （工作台关掉后仍能看到网页浮在别处）。隐藏与释放是两个动作，必须先隐藏。
        void bridge?.setVisible(id, false).catch(() => undefined);
        // 延迟释放：StrictMode 会「挂载→卸载→再挂载」，立即关闭会让第二次挂载拿不到视图。
        void bridge?.releasePage(id, 1200).catch(() => undefined);
      }
    };
    // initialUrl 只在首次挂载时生效：后续地址变化走地址栏与导航，不重建页面。
    // 依赖刻意为空：重建页面会丢掉当前浏览状态与授权上下文。
  }, []);

  useEffect(() => {
    if (!picking && pendingPickFocus.current) {
      pendingPickFocus.current.focus({ preventScroll: true });
      pendingPickFocus.current = null;
    }
  }, [picking]);

  // ---------------------------------------------------------------- 视图坐标与显隐协调

  const syncView = useCallback(() => {
    const bridge = browserBridge();
    const el = hostRef.current;
    const pageId = pageIdRef.current;
    if (!bridge || !el || !pageId) return;

    const overlayOpen = moreMenuOpenRef.current || draftOpen || hasOpenOverlay();

    const rect = el.getBoundingClientRect();
    // checkVisibility 会同时考虑 display:none、visibility:hidden 与 content-visibility，
    // 工作台切走页签用的是 visibility:hidden，普通 getBoundingClientRect 查不出来。
    const cssVisible =
      el.isConnected && !el.closest('[inert]') && el.checkVisibility({ checkVisibilityCSS: true, contentVisibilityAuto: true });

    const visible = shouldShowNativeView({
      connected: el.isConnected,
      cssVisible,
      width: rect.width,
      height: rect.height,
      overlayOpen,
      active: active && Boolean(page?.url),
    });

    shouldShowRef.current = visible;
    if (!visible) {
      void bridge.setVisible(pageId, false).catch(() => undefined);
      return;
    }
    void bridge
      .setBounds(pageId, {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })
      .then(() => shouldShowRef.current && pageIdRef.current === pageId ? bridge.setVisible(pageId, true) : undefined)
      .catch(() => undefined);
  }, [active, draftOpen, page?.url]);

  useEffect(() => {
    if (!ready) return;
    syncView();
    // 页签文本或地址变化都会重排工具栏；立即同步一次，避免原生视图滞后于布局。
    const el = hostRef.current;
    if (!el) return;
    const raf = window.requestAnimationFrame(() => syncView());

    const observer = new ResizeObserver(() => syncView());
    observer.observe(el);

    // 布局变化（分栏拖动、侧栏开合、全屏切换、窗口缩放）都会改变占位区坐标。
    const handle = () => syncView();
    const workbench = el.closest('.workbench-enter');
    workbench?.addEventListener('transitionend', handle);
    window.addEventListener('resize', handle);
    window.addEventListener('scroll', handle, true);

    // 浮层出现/消失：Radix 把浮层挂到 body/portal，监听整棵树的增删即可。
    const mutation = new MutationObserver(() => syncView());
    mutation.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert', 'hidden', 'data-overlay-open', 'data-state'] });

    // visibility 变化不触发 ResizeObserver，用低频轮询兜住（页签切换、全屏切换）。
    const stopPolling = startBrowserLayoutPolling(active, syncView);

    return () => {
      observer.disconnect();
      mutation.disconnect();
      workbench?.removeEventListener('transitionend', handle);
      window.removeEventListener('resize', handle);
      window.removeEventListener('scroll', handle, true);
      stopPolling();
      window.cancelAnimationFrame(raf);
    };
  }, [ready, syncView, active]);
  useEffect(() => { setVaultOpen(0); }, [page?.pageId, page?.url, page?.loading, page?.takenOver]);
  useEffect(() => { if (ready) syncView(); }, [ready, syncView, vaultOpen, page?.takenOver]);

  // 卸载或切走后必须显式隐藏：原生视图不随 React 卸载而消失。
  // 同时收掉可能还在进行的元素点选——高亮框挂在页面上，切走就该消失。
  useEffect(() => {
    if (active) return;
    const id = pageIdRef.current;
    if (!id) return;
    const bridge = browserBridge();
    void bridge?.setVisible(id, false).catch(() => undefined);
    cancelCommentPick();
  }, [active, cancelCommentPick]);

  useEffect(() => () => cancelCommentPick(), [cancelCommentPick]);

  // ---------------------------------------------------------------- 导航动作

  const runNavigation = useCallback(async (fn: (bridge: NonNullable<ReturnType<typeof browserBridge>>, id: string) => Promise<BrowserPageSummary>) => {
    const bridge = browserBridge();
    const id = pageIdRef.current;
    if (!bridge || !id) return;
    setBusy(true);
    setError(null);
    setPageErrorDetail(null);
    try {
      const next = await fn(bridge, id);
      if (pageIdRef.current === id) {
        setPage(next);
        setAddress(next?.url ?? '');
      }
    } catch (err) {
      if (pageIdRef.current === id) setError(normalizeBridgeError(err));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!ready || !pageIdRef.current) return;
    if (!initialUrl || !/^https?:\/\//i.test(initialUrl)) return;
    const navKey = `${navigationNonce ?? 0}::${initialUrl}`;
    if (lastConsumedNavKeyRef.current === navKey) return;
    lastConsumedNavKeyRef.current = navKey;
    void runNavigation((b, id) => b.navigate(id, initialUrl));
  }, [ready, initialUrl, navigationNonce, runNavigation]);

  /** 调缩放（B-4）：钳到 0.5–2.0，与主进程 schema 一致。 */
  const changeZoom = useCallback(async (delta: number) => {
    const bridge = browserBridge();
    const id = pageIdRef.current;
    if (!bridge || !id) return;
    const next = Math.min(2, Math.max(0.5, Math.round((zoom + delta) * 100) / 100));
    try {
      const res = await bridge.setZoom(id, next);
      setZoom(res.zoom);
    } catch {
      // 缩放失败不阻断浏览：保持原档位，下一次点再试。
    }
  }, [zoom]);

  /** 清缓存（B-4）：只清 HTTP 缓存，保留 Cookie 与登录态。 */
  const handleClearCache = useCallback(async () => {
    const bridge = browserBridge();
    const id = pageIdRef.current;
    if (!bridge || !id) return;
    try {
      await bridge.clearCache(id);
      // 清完刷新一次，让用户看到「确实生效了」。
      await runNavigation((b, pid) => b.reload(pid));
    } catch {
      // 失败时保持页面原状，不假装成功（不加提示条以免喧宾夺主）。
    }
  }, [runNavigation]);

  /** 在默认浏览器打开（B-4）：协议校验在主进程做，非 http/https 会被拒。 */
  const handleOpenExternal = useCallback(async () => {
    const bridge = browserBridge();
    const id = pageIdRef.current;
    if (!bridge || !id) return;
    try {
      await bridge.openExternal(id);
    } catch {
      // 打不开时不影响内置浏览器本身。
    }
  }, []);

  const handleNavigate = useCallback(() => {
    const bridge = browserBridge();
    const id = pageIdRef.current;
    if (!bridge || !id) return;
    // 地址栏归一化与协议判定共用同一份纯逻辑（可单测），避免 UI 与主进程口径不一致。
    const target = resolveOmniboxInput(address, browserSettings);
    if (!target) {
      setError(new Error(t('workbench.browserInvalidAddress')));
      return;
    }
    void runNavigation((b, pageId) => b.navigate(pageId, target));
  }, [address, browserSettings, runNavigation]);

  const handleTakeover = useCallback(async (resume = false) => {
    const bridge = browserBridge();
    const id = pageIdRef.current;
    if (!bridge || !id) return;
    try {
      if (page?.takenOver) {
        const summary = await bridge.setTakeover(id, false);
        if (pageIdRef.current !== id || !summary) return;
        if (resume) onHandbackContinue?.(sessionId);
        setTakeoverSummary(summary);
        setPage((prev) => (prev ? { ...prev, takenOver: false } : prev));
      } else {
        await bridge.setTakeover(id, true);
        setPage((prev) => (prev ? { ...prev, takenOver: true } : prev));
      }
    } catch (err) {
      setError(normalizeBridgeError(err));
    }
  }, [page?.takenOver, sessionId, onHandbackContinue]);

  // ---------------------------------------------------------------- 截图与批注

  const openCapture = useCallback(async () => {
    const bridge = browserBridge();
    const id = pageIdRef.current;
    if (!bridge || !id) return;
    setError(null);
    setBusy(true);
    try {
      // 先隐藏原生视图，否则冻结帧会被真实网页盖住，用户看到的还是活页面。
      await bridge.setVisible(id, false);
      const next = await bridge.captureDraft(id);
      setDraft(next);
      setAnnotations([]);
      setCrop(null);
      setCommitted(null);
      setTool('rect');
    } catch (err) {
      setError(normalizeBridgeError(err));
      syncView();
    } finally {
      setBusy(false);
    }
  }, [syncView]);

  const closeCapture = useCallback(() => {
    const bridge = browserBridge();
    if (draft && bridge) void bridge.discardCapture(draft.captureId).catch(() => undefined);
    setDraft(null);
    setCaptureRejected(false);
    setAnnotations([]);
    setCrop(null);
    setCommitted(null);
    setPendingText('');
  }, [draft]);

  const commitCapture = useCallback(async () => {
    const bridge = browserBridge();
    const id = pageIdRef.current;
    if (!bridge || !id || !draft) return;
    setBusy(true);
    setError(null);
    try {
      const result = await bridge.commitCapture({
        pageId: id,
        captureId: draft.captureId,
        crop: crop
          ? annotationToCropRect(crop, draft.width, draft.height)
          : null,
        annotations,
      });
      setCommitted(result);
    } catch (err) {
      setError(normalizeBridgeError(err));
    } finally {
      setBusy(false);
    }
  }, [annotations, crop, draft]);

  /** 发送前核对卡的正文：截图、批注、标题、网址全部写清楚。 */
  const reviewText = useMemo(() => {
    if (!committed) return '';
    return buildCaptureReviewText({
      title: committed.title,
      url: committed.url,
      name: committed.name,
      width: committed.width,
      height: committed.height,
      sizeBytes: committed.sizeBytes,
      annotations: committed.annotations,
    });
  }, [committed]);

  const handlePickElement = async (mode: BrowserCommentPickMode, opener: HTMLButtonElement) => {
    const bridge = browserBridge();
    const id = pageIdRef.current;
    if (!bridge || !id || pickRequestRef.current || elementComments.length >= MAX_ELEMENT_COMMENTS) return;
    const request = { pageId: id, opener };
    pickRequestRef.current = request;
    setPicking(mode);
    setError(null);
    try {
      const result = await bridge.pickElement(id, mode);
      if (pickRequestRef.current !== request || pageIdRef.current !== id) return;
      if (!result.ok) {
        if (result.reason === 'timeout') setError(new Error(t('workbench.browserPickTimeout')));
        if (result.reason === 'busy') setError(new Error(t('workbench.browserPickBusy')));
        pendingPickFocus.current = opener;
        return;
      }
      const pick = result.pick;
      const commentId = crypto.randomUUID();
      setElementComments((prev) => prev.length >= MAX_ELEMENT_COMMENTS ? prev : [...prev, {
        id: commentId,
        mode: pick.mode,
        selector: pick.selector,
        tag: pick.tag,
        text: pick.text,
        comment: '',
        url: pick.url,
        title: pick.title,
        createdAt: new Date().toISOString(),
      }]);
      setCommentsOpen(true);
      setFocusedCommentId(commentId);
    } catch (err) {
      if (pickRequestRef.current === request) setError(normalizeBridgeError(err));
    } finally {
      if (pickRequestRef.current === request) {
        pickRequestRef.current = null;
        setPicking(null);
      }
    }
  };

  const removeElementComment = (id: string) => {
    const target = elementComments.find((item) => item.id === id);
    if (target && target.comment.trim()) {
      setCommentDeleteTarget(target);
      return;
    }
    setElementComments((prev) => prev.filter((item) => item.id !== id));
  };

  const updateElementComment = (id: string, comment: string) => {
    setElementComments((prev) =>
      prev.map((item) => (item.id === id ? { ...item, comment } : item)),
    );
  };

  const filledComments = elementComments.filter((item) => item.comment.trim().length > 0);

  /**
   * UX-24：把网页元素/文字选区评论格式化为干净的人类可读 Markdown 引用，
   * 不再把 `{"source":"page","untrusted":true,"selector":...}` 原始 JSON 倒进用户草稿框。
   */
  const formatCleanElementQuotes = (comments: readonly BrowserElementComment[]): string =>
    comments
      .map((item) => {
        const title = item.title.trim();
        const url = item.url.trim();
        const selectedText =
          item.text.replace(/\s+/g, ' ').trim() || item.tag || item.selector || '页面元素';
        const userComment = item.comment.trim();
        return `> 网页引用（${title || url}）：「${selectedText}」\n${userComment}`;
      })
      .join('\n\n');

  /** 把写好正文的元素评论拼成干净的 Markdown 引用，交给输入台草稿。 */
  const insertCommentsToComposer = () => {
    if (!onInsertToComposer || filledComments.length === 0) return;
    const inserted = onInsertToComposer({
      sessionId,
      text: formatCleanElementQuotes(filledComments),
      attachments: [],
    });
    if (!inserted) {
      setError(new Error(t('workbench.browserCommentWrongSession')));
      return;
    }
    setElementComments((prev) => prev.filter((item) => !filledComments.includes(item)));
  };

  /** 新建页签：空白页，建好后立即激活。 */
  const handleNewTab = async () => {
    const bridge = browserBridge();
    if (!bridge) return;
    setBusy(true);
    try {
      const created = await bridge.createPage(undefined, { sessionId, paneId });
      showPage(await bridge.activatePage(created.pageId));
    } catch (err) {
      setError(normalizeBridgeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCloseTab = async (targetPageId: BrowserPageId) => {
    const bridge = browserBridge();
    if (!bridge) return;
    setBusy(true);
    try {
      await bridge.closePage(targetPageId);
    } catch (err) {
      setError(normalizeBridgeError(err));
    } finally {
      setBusy(false);
    }
  };

  const retryLoad = () => {
    const target = page?.url || address.trim();
    if (target && !busy) void runNavigation((bridge, id) => bridge.navigate(id, target));
  };

  /** 把已确认的截图写进系统剪贴板（主进程校验路径必须位于截图目录）。 */
  const copyCommittedImage = async () => {
    if (!committed) return;
    try {
      await requireBridge().copyImage({ path: committed.path });
      setCopyFeedback('ok');
      window.setTimeout(() => setCopyFeedback(null), 1800);
    } catch (err) {
      setCopyFeedback('fail');
      setError(normalizeBridgeError(err));
      window.setTimeout(() => setCopyFeedback(null), 2400);
    }
  };

  const insertToComposer = useCallback(() => {
    if (!committed || !onInsertToComposer) return;
    const annotationText = committed.annotations
      .filter((item) => item.type === 'text' && (item.text ?? '').trim())
      .map((item) => `- ${(item.text ?? '').trim()}`)
      .join('\n');
    const text = annotationText ? `${reviewText}\n批注文字：\n${annotationText}` : reviewText;
    const inserted = onInsertToComposer({
      sessionId,
      text,
      attachments: [
        {
          id: `att_${committed.captureId}`,
          kind: 'image',
          path: committed.path,
          name: committed.name,
          sha256: committed.sha256,
          sizeBytes: committed.sizeBytes,
          mimeType: committed.mimeType,
          createdAt: committed.createdAt,
        },
      ],
      capture: committed,
    });
    if (inserted) closeCapture();
    else setCaptureRejected(true);
  }, [closeCapture, committed, onInsertToComposer, reviewText, sessionId]);

  // ---------------------------------------------------------------- 批注绘制

  const drawingRef = useRef<{ startX: number; startY: number; pointerId: number } | null>(null);

  const toNormalized = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): { x: number; y: number } => {
      const rect = event.currentTarget.getBoundingClientRect();
      return {
        x: Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width))),
        y: Math.min(1, Math.max(0, (event.clientY - rect.top) / Math.max(1, rect.height))),
      };
    },
    [],
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (tool === 'none') return;
      event.currentTarget.setPointerCapture(event.pointerId);
      const point = toNormalized(event);
      if (tool === 'text') {
        setAnnotations((prev) => [
          ...prev,
          {
            id: `a${prev.length + 1}`,
            type: 'text',
            x: point.x,
            y: point.y,
            // 截图和插入草稿共用这段文字，保留已有模型载荷。
            text: pendingText.trim() || translate('zh-CN', 'workbench.browserAnnotation'),
          },
        ]);
        setPendingText('');
        return;
      }
      drawingRef.current = { startX: point.x, startY: point.y, pointerId: event.pointerId };
    },
    [pendingText, toNormalized, tool],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const start = drawingRef.current;
      if (!start) return;
      const point = toNormalized(event);
      const next: Rect = {
        x: Math.min(start.startX, point.x),
        y: Math.min(start.startY, point.y),
        width: Math.abs(point.x - start.startX),
        height: Math.abs(point.y - start.startY),
      };
      // 框选工具同时用于「裁剪范围」：先画出来，松开时落到 crop。
      if (tool === 'rect') setCrop(next);
    },
    [toNormalized, tool],
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const start = drawingRef.current;
      drawingRef.current = null;
      if (!start) return;
      const point = toNormalized(event);
      if (tool === 'rect') {
        const rect: Rect = {
          x: Math.min(start.startX, point.x),
          y: Math.min(start.startY, point.y),
          width: Math.abs(point.x - start.startX),
          height: Math.abs(point.y - start.startY),
        };
        if (rect.width < 0.01 || rect.height < 0.01) {
          setCrop(null);
          return;
        }
        setCrop(rect);
        setAnnotations((prev) => [
          ...prev,
          { id: `a${prev.length + 1}`, type: 'rect', x: rect.x, y: rect.y, x2: rect.x + rect.width, y2: rect.y + rect.height },
        ]);
        return;
      }
      if (tool === 'arrow') {
        setAnnotations((prev) => [
          ...prev,
          { id: `a${prev.length + 1}`, type: 'arrow', x: start.startX, y: start.startY, x2: point.x, y2: point.y },
        ]);
      }
    },
    [toNormalized, tool],
  );

  const undoAnnotation = useCallback(() => {
    setAnnotations((prev) => prev.slice(0, -1));
  }, []);

  const clearAnnotations = useCallback(() => {
    setAnnotations([]);
    setCrop(null);
  }, []);

  // ---------------------------------------------------------------- 渲染

  const visitedUrl = !page || page.ephemeral || page.loading || page.error ? null : normalizeBrowserStartShortcut(page.url);
  useEffect(() => {
    if (!visitedUrl) return;
    setRecentUrls((urls) => urls[0] === visitedUrl ? urls : [visitedUrl, ...urls.filter((url) => url !== visitedUrl)].slice(0, 6));
  }, [visitedUrl]);

  if (!browserBridge()) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2 p-6 text-center">
        <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">{t('workbench.browserUnavailable')}</div>
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.browserUseDesktop')}
        </div>
      </div>
    );
  }

  const loadFailure = error && (error as { code?: string }).code === 'BROWSER_LOAD_FAILED'
    ? pageErrorDetail
    : null;
  const canGoBack = page?.canGoBack === true;
  const canGoForward = page?.canGoForward === true;
  const commentPickDisabled = busy || !page?.url || page.loading || page.takenOver || draftOpen ||
    !onInsertToComposer || picking !== null || elementComments.length >= MAX_ELEMENT_COMMENTS;

  const updateViewport = (viewport: BrowserViewport | null) => {
    const id = pageIdRef.current;
    if (!id) return;
    void browserBridge()?.setViewport?.(id, viewport).catch((err) => setError(normalizeBridgeError(err)));
  };

  return (
    <div className="h-full flex flex-col min-h-0 @container/browser-pane">
      {/* 网页子页签与工作台页签分层。 */}
      <div className="shrink-0 px-2 h-7 bg-[var(--bg-subtle)]">
        <div
          onWheel={handleHorizontalWheel}
          className="flex h-full min-w-0 items-end gap-1 overflow-x-auto no-scrollbar-x"
        >
          {pages.map((item) => {
            const isActive = item.pageId === page?.pageId;
            const tabTitle = item.url || item.loading ? item.title || item.url || t('common.workbenchTab.menu') : t('workbench.browserBlankTab');
            return (
              <div
                key={item.pageId}
                className={[
                  'shrink-0 flex items-center gap-0.5 pl-2 pr-0.5 h-6 rounded-t-[var(--radius-control)] max-w-[200px]',
                  isActive
                    ? 'bg-[var(--bg-island)] text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                ].join(' ')}
              >
                <button
                  type="button"
                  onClick={() => {
                    const bridge = browserBridge();
                    if (!bridge) return;
                    void bridge
                      .activatePage(item.pageId)
                      .then(showPage)
                      .catch((err) => setError(normalizeBridgeError(err)));
                  }}
                  className="min-w-0 truncate text-[length:var(--fs-xs)] cursor-pointer"
                  disabled={busy}
                  aria-current={isActive ? 'page' : undefined}
                  title={tabTitle}
                >
                  {item.ephemeral && <span className="mr-1 text-[var(--text-secondary)]">{t('workbench.vaultTemp')}</span>}
                  {item.loading ? <Loader2 className="icon-14 inline mr-1 motion-safe:animate-spin" aria-hidden="true" /> :
                    item.faviconUrl ? <img key={item.faviconUrl} src={item.faviconUrl} referrerPolicy="no-referrer" alt="" className="inline size-3.5 mr-1" onError={(event) => {
                      event.currentTarget.classList.replace('inline', 'hidden');
                      event.currentTarget.nextElementSibling?.classList.replace('hidden', 'inline');
                    }} /> : null}
                  {!item.loading ? <Globe className={'icon-14 mr-1 ' + (item.faviconUrl ? 'hidden' : 'inline')} aria-hidden="true" /> : null}
                  {tabTitle}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t('workbench.closeTabNamed', { title: tabTitle })}
                  onClick={() => void handleCloseTab(item.pageId)}
                  className="w-5 h-5 shrink-0 flex items-center justify-center rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <X className="icon-12" aria-hidden="true" />
                </button>
              </div>
            );
          })}
          <IconButton
            label={t('workbench.browserNewTab')}
            size="sm"
            className="w-6 h-6 shrink-0"
            disabled={busy}
            onClick={() => void handleNewTab()}
          >
            <Plus className="icon-14" aria-hidden="true" />
          </IconButton>
        </div>
      </div>
      {/* 工具栏先让地址栏让出宽度，分栏极窄时仍能横向滚到全部操作。 */}
      <div
        onWheel={handleHorizontalWheel}
        className="shrink-0 flex items-center gap-1 px-2 py-1.5 overflow-x-auto no-scrollbar-x border-b border-[var(--border-hairline)] bg-[var(--bg-island)] @max-[360px]/browser-pane:gap-px @max-[360px]/browser-pane:px-0.5 @max-[360px]/browser-pane:[&>button]:w-6"
      >
        <IconButton
          label={t('workbench.browserBack')}
          size="sm"
          disabled={!canGoBack || busy}
          onClick={() => void runNavigation((b, id) => b.goBack(id))}
        >
          <ArrowLeft className="icon-16" aria-hidden="true" />
        </IconButton>
        <IconButton
          label={t('workbench.browserForward')}
          size="sm"
          disabled={!canGoForward || busy}
          onClick={() => void runNavigation((b, id) => b.goForward(id))}
        >
          <ArrowRight className="icon-16" aria-hidden="true" />
        </IconButton>
        <IconButton
          label={t('workbench.browserRefresh')}
          size="sm"
          disabled={busy}
          onClick={() => void runNavigation((b, id) => b.reload(id))}
        >
          {busy ? (
            <Loader2 className="icon-16 animate-spin" aria-hidden="true" />
          ) : (
            <RotateCw className="icon-16" aria-hidden="true" />
          )}
        </IconButton>
        <form
          className="flex-1 min-w-12"
          onSubmit={(event) => {
            event.preventDefault();
            handleNavigate();
          }}
        >
          <input
            type="text"
            inputMode="url"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            aria-label={t('workbench.browserAddress')}
            placeholder={t('workbench.browserEnterAddress')}
            spellCheck={false}
            className="w-full h-8 px-2.5 rounded-[var(--radius-control)] bg-[var(--bg-island)] border border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-primary)] focus-visible:outline-none focus-visible:border-[var(--focus-ring)] focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)] @max-[360px]/browser-pane:px-0.5"
          />
        </form>
        {browserBridge()?.setViewport ? (
          <IconButton label={t('workbench.browserViewport')} size="sm" disabled={!page} active={viewportOpen} onClick={() => setViewportOpen((open) => !open)}>
            <MonitorSmartphone className="icon-16" aria-hidden="true" />
          </IconButton>
        ) : null}
        {browserBridge()?.openDevTools ? (
          <IconButton label={t('workbench.browserDevTools')} size="sm" disabled={!page?.url} onClick={() => {
            const id = pageIdRef.current;
            if (id) void browserBridge()?.openDevTools?.(id).catch((err) => setError(normalizeBridgeError(err)));
          }}>
            <Code2 className="icon-16" aria-hidden="true" />
          </IconButton>
        ) : null}
        {page?.url.startsWith('https://') && typeof window !== 'undefined' && window.jiushililu?.vaultListForPage && (
          <IconButton ref={vaultButton} label={t('workbench.vaultKey')} size="sm" active={!!vaultOpen}
            disabled={page.takenOver || page.loading} onClick={() => setVaultOpen(v => v ? 0 : 1)}>
            <KeyRound className="icon-16" aria-hidden="true" />
          </IconButton>
        )}
        <IconButton
          label={page?.takenOver ? t('workbench.browserGiveBack') : t('workbench.browserTakeOver')}
          size="sm"
          active={page?.takenOver === true}
          onClick={() => void handleTakeover()}
        >
          <Hand className="icon-16" aria-hidden="true" />
        </IconButton>
        <IconButton
          label={t('workbench.browserCapture')}
          size="sm"
          disabled={busy || !page?.url || picking !== null}
          onClick={() => void openCapture()}
        >
          <Camera className="icon-16" aria-hidden="true" />
        </IconButton>
        <IconButton
          label={
            picking === 'element'
              ? t('workbench.browserPickElementActive')
              : elementComments.length >= MAX_ELEMENT_COMMENTS
                ? t('workbench.browserCommentLimit', { count: MAX_ELEMENT_COMMENTS })
                : t('workbench.browserPickElement')
          }
          size="sm"
          active={picking === 'element'}
          disabled={commentPickDisabled}
          onClick={(event) => void handlePickElement('element', event.currentTarget)}
        >
          <MousePointerClick className="icon-16" aria-hidden="true" />
        </IconButton>
        <IconButton
          label={t('workbench.browserPickText')}
          size="sm"
          active={picking === 'selection'}
          disabled={commentPickDisabled}
          onClick={(event) => void handlePickElement('selection', event.currentTarget)}
        >
          <TextSelect className="icon-16" aria-hidden="true" />
        </IconButton>
        <DropdownMenu
          align="end"
          open={moreMenuOpen}
          onOpenChange={(open) => {
            // 先同步原生视图，再提交浮层状态。退场时由现有观察器等到浮层移除后恢复。
            moreMenuOpenRef.current = open;
            syncView();
            setMoreMenuOpen(open);
          }}
          trigger={
            <IconButton label={t('workbench.browserMore')} size="sm">
              <MoreHorizontal className="icon-16" aria-hidden="true" />
            </IconButton>
          }
        >
          <DropdownGroupLabel>{t('workbench.browserPageZoom')} {Math.round(zoom * 100)}%</DropdownGroupLabel>
          <DropdownItem
            title={t('workbench.browserZoomOut')}
            icon={<ZoomOut className="icon-16" aria-hidden="true" />}
            disabled={!page || zoom <= 0.5}
            onSelect={() => void changeZoom(-0.1)}
          />
          <DropdownItem
            title={t('workbench.browserZoomIn')}
            icon={<ZoomIn className="icon-16" aria-hidden="true" />}
            disabled={!page || zoom >= 2}
            onSelect={() => void changeZoom(0.1)}
          />
          <DropdownSeparator />
          <DropdownItem
            title={t('workbench.browserHardReload')}
            icon={<RefreshCw className="icon-16" aria-hidden="true" />}
            disabled={busy}
            onSelect={() => void runNavigation((b, id) => b.reloadIgnoringCache(id))}
          />
          <DropdownItem
            title={t('workbench.browserClearCache')}
            icon={<Eraser className="icon-16" aria-hidden="true" />}
            disabled={!page}
            onSelect={() => void handleClearCache()}
          />
          <DropdownItem
            title={t('workbench.browserOpenExternal')}
            icon={<ExternalLink className="icon-16" aria-hidden="true" />}
            disabled={!page}
            onSelect={() => void handleOpenExternal()}
          />
        </DropdownMenu>
      </div>

      {/* Agent 动作提示：高频事件只留最近一条，4s 自动消失 */}
      {lastAgentAction ? (
        <div
          className="shrink-0 px-3 py-1 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 text-[length:var(--fs-count)] text-[var(--text-muted)] truncate"
          title={lastAgentAction}
        >
          {t('workbench.browserAssistantAction', { action: lastAgentAction })}
        </div>
      ) : null}

      {takeoverSummary ? (
        <div className="shrink-0 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 text-[length:var(--fs-xs)] text-[var(--text-secondary)] flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-[var(--text-primary)]">{t('workbench.browserTakeoverHistory')}</div>
            <div className="text-[var(--text-muted)]">
              {takeoverSummary.navigations.length > 0
                ? t('workbench.browserVisitedCount', { count: takeoverSummary.navigations.length })
                : t('workbench.browserNoNavigation')}
              {takeoverSummary.blockedAgentActions.length > 0
                ? t('workbench.browserPausedActionCount', { count: takeoverSummary.blockedAgentActions.length })
                : ''}
            </div>
          </div>
          <IconButton label={t('workbench.browserDismissHistory')} size="sm" onClick={() => setTakeoverSummary(null)}>
            <X className="icon-14" aria-hidden="true" />
          </IconButton>
        </div>
      ) : null}

      {error ? (
        <div className="shrink-0 px-2 py-1">
          <ErrorBanner
            error={loadFailure ? {
              code: 'BROWSER_LOAD_FAILED',
              message: t(`errors.browserNet.${loadFailure.kind}.message`),
              detail: loadFailure.raw,
            } : error}
            title={loadFailure ? t('workbench.browserLoadFailed') : undefined}
            hint={loadFailure ? t(`errors.browserNet.${loadFailure.kind}.hint`) : undefined}
            actionLabel={loadFailure ? t('workbench.boundaryRetry') : undefined}
            onAction={loadFailure ? retryLoad : undefined}
            onDismiss={() => {
              setError(null);
              setPageErrorDetail(null);
            }}
          />
        </div>
      ) : null}

      {viewportOpen ? (
        <form className="flex flex-wrap items-center gap-2 px-2 py-1 border-b border-[var(--border-hairline)]" onSubmit={(event) => {
          event.preventDefault();
          updateViewport({ width: Number(customWidth), height: Number(customHeight) });
        }}>
          <SelectMenu
            className="w-auto!"
            ariaLabel={t('workbench.browserViewport')}
            value={customViewportOpen ? 'custom' : page?.viewport ? String(page.viewport.width) + 'x' + page.viewport.height : 'fit'}
            options={[
              { value: 'fit', label: t('workbench.browserFitWindow') },
              { value: '1280x720', label: '1280 × 720' },
              { value: '1440x900', label: '1440 × 900' },
              { value: '768x1024', label: 'iPad' },
              { value: '390x844', label: 'iPhone' },
              { value: 'custom', label: t('workbench.browserCustomViewport') },
            ]}
            onValueChange={(value) => {
              setCustomViewportOpen(value === 'custom');
              if (value === 'custom') return;
              if (value === 'fit') { updateViewport(null); return; }
              const [width, height] = value.split('x').map(Number);
              updateViewport({ width, height, mobile: width === 390 || width === 768 });
            }}
          />
          {customViewportOpen ? (
            <>
              <input type="number" min={100} max={4096} required value={customWidth} aria-label={t('workbench.browserViewportWidth')} onChange={(event) => setCustomWidth(event.target.value)} className="w-20 rounded border border-[var(--border-strong)] bg-[var(--bg-island)] px-1" />
              <input type="number" min={100} max={4096} required value={customHeight} aria-label={t('workbench.browserViewportHeight')} onChange={(event) => setCustomHeight(event.target.value)} className="w-20 rounded border border-[var(--border-strong)] bg-[var(--bg-island)] px-1" />
              <Button type="submit" size="sm">{t('workbench.browserApplyViewport')}</Button>
            </>
          ) : null}
        </form>
      ) : null}

      {page && (page.takenOver || vaultOpen > 0) && (
        <BrowserVaultStrip key={page.pageId} page={page} refresh={vaultOpen}
          onCollapse={() => { setVaultOpen(0); vaultButton.current?.focus(); }}
          onHandback={handleTakeover} onClose={() => handleCloseTab(page.pageId)} />
      )}
      {/* 原生视图占位区：真正的网页由主进程贴在这块矩形上，这里只画边框与空态提示。 */}
      <div className="flex-1 min-h-[96px] relative">
        <div
          ref={hostRef}
          className="absolute inset-0 bg-[var(--bg-island)]"
          aria-label={t('workbench.browserPageRegion')}
        />
        {ready && !page?.url && !draftOpen ? (
          <BrowserStartPage
            address={address}
            busy={busy}
            recentUrls={recentUrls}
            onChangeAddress={setAddress}
            onSubmitAddress={handleNavigate}
            onNavigate={(url) => void runNavigation((bridge, id) => bridge.navigate(id, url))}
            onRemoveRecent={(url) => setRecentUrls((urls) => urls.filter((item) => item !== url))}
            onClearHistory={() => setRecentUrls([])}
          />
        ) : null}

        {/* 批注工作区：原生视图已隐藏，这里是冻结帧 + 矢量批注层。 */}
        {draft ? (
          <div className="absolute inset-0 z-10 bg-[var(--bg-canvas)] flex flex-col min-h-0">
            {captureRejected ? <p role="alert" className="px-2 py-1 text-[var(--status-warning)]">{t('workbench.browserCaptureRejected')}</p> : null}
            <div className="shrink-0 flex items-center gap-1 px-2 py-1.5 border-b border-[var(--border-hairline)] flex-wrap">
              <IconButton
                label={t('workbench.browserCrop')}
                size="sm"
                active={tool === 'rect'}
                onClick={() => setTool('rect')}
              >
                <MousePointerSquareDashed className="icon-16" aria-hidden="true" />
              </IconButton>
              <IconButton label={t('workbench.browserArrow')} size="sm" active={tool === 'arrow'} onClick={() => setTool('arrow')}>
                <ArrowRight className="icon-16" aria-hidden="true" />
              </IconButton>
              <IconButton label={t('workbench.browserAddAnnotation')} size="sm" active={tool === 'text'} onClick={() => setTool('text')}>
                <Type className="icon-16" aria-hidden="true" />
              </IconButton>
              {tool === 'text' ? (
                <input
                  type="text"
                  value={pendingText}
                  onChange={(event) => setPendingText(event.target.value)}
                  placeholder={t('workbench.browserAnnotationClick')}
                  aria-label={t('workbench.browserAnnotationText')}
                  className="h-7 px-2 rounded-[var(--radius-control)] bg-[var(--bg-island)] border border-[var(--border-hairline)] text-[length:var(--fs-xs)] w-40"
                />
              ) : null}
              <div className="flex-1" />
              <IconButton label={t('workbench.browserUndoAnnotation')} size="sm" disabled={annotations.length === 0} onClick={undoAnnotation}>
                <ArrowLeft className="icon-16" aria-hidden="true" />
              </IconButton>
              <IconButton label={t('workbench.browserClearAnnotations')} size="sm" disabled={annotations.length === 0 && !crop} onClick={clearAnnotations}>
                <Trash2 className="icon-16" aria-hidden="true" />
              </IconButton>
              <IconButton label={t('workbench.browserCancelCapture')} size="sm" onClick={closeCapture}>
                <X className="icon-16" aria-hidden="true" />
              </IconButton>
            </div>

            <div className="flex-1 min-h-0 overflow-auto thin-scrollbar p-3">
              <div
                data-drag-handle=""
                className="relative mx-auto select-none touch-none"
                style={{ maxWidth: '100%', cursor: tool === 'none' ? 'default' : 'crosshair' }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
              >
                <img
                  src={draft.dataUrl}
                  alt={t('workbench.browserCaptureImage')}
                  className="block max-w-full h-auto rounded-[var(--radius-control)] border border-[var(--border-hairline)]"
                  draggable={false}
                />
                <svg
                  className="absolute inset-0 w-full h-full pointer-events-none"
                  viewBox="0 0 1 1"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {annotations.map((item) => {
                    if (item.type === 'rect') {
                      const x = Math.min(item.x, item.x2 ?? item.x);
                      const y = Math.min(item.y, item.y2 ?? item.y);
                      const w = Math.abs((item.x2 ?? item.x) - item.x);
                      const h = Math.abs((item.y2 ?? item.y) - item.y);
                      return (
                        <rect
                          key={item.id}
                          x={x}
                          y={y}
                          width={w}
                          height={h}
                          // 用令牌 + 透明度而不是写死 rgba：强调色会随主题/自定义外观变化。
                          fill="var(--focus-ring)"
                          fillOpacity={0.12}
                          stroke="var(--focus-ring)"
                          strokeWidth={0.004}
                          vectorEffect="non-scaling-stroke"
                        />
                      );
                    }
                    if (item.type === 'arrow') {
                      return (
                        <line
                          key={item.id}
                          x1={item.x}
                          y1={item.y}
                          x2={item.x2 ?? item.x}
                          y2={item.y2 ?? item.y}
                          stroke="var(--focus-ring)"
                          strokeWidth={0.004}
                          vectorEffect="non-scaling-stroke"
                        />
                      );
                    }
                    return null;
                  })}
                </svg>
                {annotations
                  .filter((item) => item.type === 'text')
                  .map((item) => (
                    <span
                      key={item.id}
                      className="absolute px-1 py-0.5 rounded-[var(--radius-tag)] bg-[var(--bg-elevated)] border border-[var(--focus-ring)] text-[length:var(--fs-xs)] text-[var(--text-primary)] max-w-[240px]"
                      style={{ left: `${item.x * 100}%`, top: `${item.y * 100}%` }}
                    >
                      {item.text}
                    </span>
                  ))}
              </div>
            </div>

            {/* 发送前核对：截图、批注、页面标题、网址逐项列出，用户确认后才落盘。 */}
            <div className="shrink-0 border-t border-[var(--border-hairline)] px-3 py-2 space-y-2">
              <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)] space-y-0.5">
                <div className="truncate" title={draft.title}>
                  {t('workbench.browserCaptureTitle', { title: draft.title || t('workbench.browserUntitled') })}
                </div>
                <div className="truncate" title={draft.url}>
                  {t('workbench.browserCaptureUrl', { url: draft.url || t('workbench.browserBlankTab') })}
                </div>
                <div>
                  {t('workbench.browserCaptureAnnotations', { annotations: annotations.length > 0 ? new Intl.ListFormat(locale, { type: 'unit' }).format(describeAnnotations(annotations, locale)) : t('workbench.browserNoAnnotations') })}
                  {crop ? t('workbench.browserCropSelected') : ''}
                </div>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <Button size="sm" variant="secondary" onClick={() => void commitCapture()} disabled={busy}>
                  <Check className="icon-14" aria-hidden="true" />
                  {t('workbench.browserConfirmCapture')}
                </Button>
                {committed ? (
                  <>
                    <span className="text-[length:var(--fs-xs)] text-[var(--status-success)]">
                      {t('workbench.browserCaptureSaved')} {committed.name}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void copyCommittedImage()}
                      disabled={copyFeedback === 'ok'}
                    >
                      <Copy className="icon-14" aria-hidden="true" />
                      {copyFeedback === 'ok'
                        ? t('workbench.errorBannerCopied')
                        : copyFeedback === 'fail'
                          ? t('workbench.markdownClipboardFailed')
                          : t('workbench.browserCopyImage')}
                    </Button>
                    {onInsertToComposer ? (
                      <Button size="sm" variant="primary" onClick={insertToComposer}>
                        <Download className="icon-14" aria-hidden="true" />
                        {t('workbench.browserInsertDraft')}
                      </Button>
                    ) : null}
                  </>
                ) : null}
                <div className="flex-1" />
                <Button size="sm" variant="ghost" onClick={closeCapture}>
                  {t('workbench.shellCancel')}
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {/* 元素点选进行中的提示：操作发生在原生页面上，这里给退出说明 */}
      {picking ? (
        <div className="shrink-0 px-3 py-1 border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 text-[length:var(--fs-xs)] text-[var(--text-secondary)] flex items-center gap-2">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--status-readonly)] animate-pulse-subtle" aria-hidden="true" />
          <span role="status" className="flex-1">
            {picking === 'selection' ? t('workbench.browserPickTextInstructions') : t('workbench.browserPickElementInstructions')}
          </span>
          <Button size="sm" variant="ghost" onClick={() => cancelCommentPick(true)}>{t('workbench.browserCancelPick')}</Button>
        </div>
      ) : null}

      {/* 元素评论：点选结果 + 用户正文，发送前可核对 */}
      {elementComments.length > 0 ? (
        <div className="shrink-0 border-t border-[var(--border-hairline)] px-2 py-1.5 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-expanded={commentsOpen}
              onClick={() => setCommentsOpen((v) => !v)}
              className="flex items-center gap-1 text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {commentsOpen ? (
                <ChevronDown className="icon-12" aria-hidden="true" />
              ) : (
                <ChevronRight className="icon-12" aria-hidden="true" />
              )}
              {t('workbench.browserWebComments')} {elementComments.length}/{MAX_ELEMENT_COMMENTS}
            </button>
            <div className="flex-1" />
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                if (filledComments.length > 0) setCommentDeleteTarget({ id: '__all__', mode: 'element', selector: '', tag: '', text: '', comment: t('workbench.browserFilledComments', { count: filledComments.length }), url: '', title: '', createdAt: '' });
                else setElementComments([]);
              }}
            >
              {t('workbench.browserClearComments')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={filledComments.length === 0 || !onInsertToComposer}
              title={
                filledComments.length === 0
                  ? t('workbench.browserFillCommentFirst')
                  : undefined
              }
              onClick={insertCommentsToComposer}
            >
              <Download className="icon-14" aria-hidden="true" />
              {t('workbench.browserInsertDraft')}
            </Button>
          </div>
          {commentsOpen ? (
            <div className="space-y-1.5 max-h-[min(190px,22dvh)] overflow-y-auto thin-scrollbar pr-0.5">
              {elementComments.map((item) => (
                <div
                  key={item.id}
                  className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 p-1.5 space-y-1"
                >
                  <div className="flex items-baseline gap-1.5 min-w-0">
                    <span
                      className="shrink-0 max-w-[45%] truncate font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-primary)]"
                      title={item.selector}
                    >
                      {item.mode === 'selection' ? t('workbench.browserSelectedText') : item.tag || t('workbench.browserPageElement')}
                    </span>
                    <div className="flex-1" />
                    <IconButton
                      label={t('workbench.browserRemoveComment')}
                      size="sm"
                      className="w-6 h-6 shrink-0"
                      onClick={() => removeElementComment(item.id)}
                    >
                      <Trash2 className="icon-12" aria-hidden="true" />
                    </IconButton>
                  </div>
                  <div className="truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]" title={item.url}>
                    {item.title ? `${item.title} · ` : ''}{item.url}
                  </div>
                  {item.text ? (
                    <blockquote className="max-h-24 overflow-auto border-l border-[var(--border-strong)] pl-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                      {item.text}
                    </blockquote>
                  ) : null}
                  <textarea
                    ref={focusedCommentId === item.id ? newCommentInput : undefined}
                    value={item.comment}
                    onChange={(event) => updateElementComment(item.id, event.target.value)}
                    rows={2}
                    aria-label={t('workbench.browserCommentFor', { source: item.mode === 'selection' ? t('workbench.browserSelectedText') : item.tag || t('workbench.browserPageElement') })}
                    placeholder={t('workbench.browserEnterComment')}
                    className="w-full resize-y min-h-[44px] px-2 py-1 rounded-[var(--radius-tag)] bg-[var(--bg-island)] border border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-primary)] focus-visible:outline-none focus-visible:border-[var(--focus-ring)]"
                  />
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <ModalDialog
        open={commentDeleteTarget !== null}
        onOpenChange={(open) => { if (!open) setCommentDeleteTarget(null); }}
        title={t('workbench.browserDeleteComments')}
        description={commentDeleteTarget?.id === '__all__'
          ? t('workbench.browserClearCommentsWarning', { count: elementComments.length })
          : t('workbench.browserDeleteCommentWarning')}
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setCommentDeleteTarget(null)}>{t('workbench.shellCancel')}</Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => {
                if (commentDeleteTarget?.id === '__all__') setElementComments([]);
                else setElementComments((prev) => prev.filter((item) => item.id !== commentDeleteTarget?.id));
                setCommentDeleteTarget(null);
              }}
            >
              {t('workbench.deleteAction')}
            </Button>
          </>
        }
      >
        {null}
      </ModalDialog>


    </div>
  );
};
