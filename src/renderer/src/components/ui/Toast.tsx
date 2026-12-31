import { useI18n } from '@renderer/i18n';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';

/**
 * 轻量 Toast 底座（2026-11-19 新建）。
 *
 * 为什么需要：域 3 核实发现全仓零 Toast。侧栏的每个动作（重命名/归档/删除/复制）
 * 都需要「成功静默、失败明说」，归档还需要「撤销」。没有共用底座，
 * 每个动作只能各写一套提示，或者干脆不给反馈——后者等于让用户不知道操作有没有生效。
 *
 * 设计口径（遵 Design.md）：
 * - 非阻断：不抢焦点、不遮输入台、不拦点击；
 * - 条数上限 3，超出丢弃最旧的（避免连点堆满屏）；
 * - 成功 2.4s 自动消失，失败 5s（给足阅读时间），都可手动关；
 * - 默认堆在底部居中，与「跳转底部」按钮错开；贴便签成功提示在顶栏下方居中；
 * - 尊重减少动效；aria-live 让读屏能听到。
 */
export type ToastTone = 'success' | 'error' | 'info';
type ToastPlacement = 'bottom' | 'top';

export interface ToastAction {
  label: string;
  onSelect: () => void;
}

export interface ToastItem {
  id: string;
  tone: ToastTone;
  message: string;
  placement: ToastPlacement;
  /** 可选操作，例如「撤销」。 */
  action?: ToastAction;
}

export interface ToastContextValue {
  show: (input: { tone?: ToastTone; message: string; action?: ToastAction; durationMs?: number; placement?: ToastPlacement }) => string;
  dismiss: (id: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const MAX_VISIBLE = 3;
const AUTO_DISMISS: Record<ToastTone, number> = {
  success: 2400,
  info: 3200,
  error: 5000,
};

const TONE_ICON: Record<ToastTone, React.ReactNode> = {
  success: <CircleCheck className="icon-14 text-[var(--status-success)]" aria-hidden="true" />,
  error: <CircleAlert className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />,
  info: <Info className="icon-14 text-[var(--status-readonly)]" aria-hidden="true" />,
};

/** 无输入台（设置页、新建会话页之外）时的默认底部边距。 */
export const TOAST_DEFAULT_BOTTOM_INSET = 80;

/**
 * 算提示条的底部避让距离：落在输入台上方 12px。
 *
 * 为什么不写死像素：输入台会因附件区、队列区、报错条、暂停条而长高，写死就会压住
 * 底部的权限与模型选择器（本函数是「不遮输入台」口径的落实）。
 * 输入台不存在、零尺寸或已滚出视口时回落默认边距——那时没有要避让的对象。
 */
export function resolveToastBottomInset(
  viewportHeight: number,
  composerRect: { top: number; height: number } | null,
): number {
  if (!composerRect || composerRect.height <= 0 || composerRect.top >= viewportHeight) {
    return TOAST_DEFAULT_BOTTOM_INSET;
  }
  return Math.max(
    TOAST_DEFAULT_BOTTOM_INSET,
    Math.round(viewportHeight - composerRect.top + 12),
  );
}

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useI18n();
  const [items, setItems] = useState<ToastItem[]>([]);
  const visibleIds = useRef<string[]>([]);
  const timers = useRef<Map<string, number>>(new Map());
  /**
   * 底部避让距离：实测输入台顶边，让提示落在它上方。
   * 不写死像素——输入台会因附件区、队列区、报错条、暂停条而长高，写死就会压住底部
   * 的权限与模型选择器（本条正是「不遮输入台」口径的落实）。
   * 锚点用 `[data-composer-input]` 而非 `.composer-surface`：审批卡与提问卡复用同一皮肤
   * 且排在输入台之前，按类名取首个会量到卡片。
   */
  const [bottomInset, setBottomInset] = useState(TOAST_DEFAULT_BOTTOM_INSET);
  const [centerLeftPx, setCenterLeftPx] = useState<number | null>(null);
  const measureRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    let observed: Element | null = null;
    const measure = () => {
      const surface = document.querySelector('[data-composer-input]');
      const rect = surface?.getBoundingClientRect() ?? null;
      const next = resolveToastBottomInset(
        window.innerHeight,
        rect ? { top: rect.top, height: rect.height } : null,
      );
      const centerInset = Math.min(160, window.innerWidth / 2);
      const nextCenter =
        rect && rect.width > 0 && rect.height > 0 && rect.top < window.innerHeight
          ? Math.round(Math.min(window.innerWidth - centerInset, Math.max(centerInset, rect.left + rect.width / 2)))
          : null;
      // 同值不写 state：Toast 自身增删也会触发下面的 MutationObserver，
      // 无条件 setState 会形成「渲染 → 观察 → 渲染」的自激循环。
      setBottomInset((prev) => (prev === next ? prev : next));
      setCenterLeftPx((prev) => (prev === nextCenter ? prev : nextCenter));
    };
    measureRef.current = measure;
    const rebind = () => {
      const surface = document.querySelector('[data-composer-input]');
      if (surface === observed) return;
      observed = surface;
      resizes.disconnect();
      if (surface) resizes.observe(surface);
      measure();
    };
    const resizes = new ResizeObserver(() => measure());
    // 输入台是条件渲染的（切会话/新建页会换节点），用 MutationObserver 跟住挂载与替换。
    const mutations = new MutationObserver(rebind);
    rebind();
    window.addEventListener('resize', measure);
    mutations.observe(document.body, { childList: true, subtree: true });
    return () => {
      resizes.disconnect();
      mutations.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  // 每条提示出现/消失时重测一次：输入台可能刚因附件区、队列区、报错条改变高度或位置，
  // 而 ResizeObserver 只在尺寸变化时触发——纯位置移动（上方内容增删导致整体下移）不会触发它。
  // 再补一次下一帧复测：附件校验等异步内容会在本帧之后才把输入台撑高。
  useEffect(() => {
    measureRef.current();
    const raf = window.requestAnimationFrame(() => measureRef.current());
    return () => window.cancelAnimationFrame(raf);
  }, [items.length]);

  const dismiss = useCallback((id: string) => {
    visibleIds.current = visibleIds.current.filter((visibleId) => visibleId !== id);
    const timer = timers.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timers.current.delete(id);
    }
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const show = useCallback<ToastContextValue['show']>(
    ({ tone = 'info', message, action, durationMs, placement = 'bottom' }) => {
      const id = `toast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const oldest = visibleIds.current[0];
      if (oldest && visibleIds.current.length >= MAX_VISIBLE) dismiss(oldest);
      visibleIds.current.push(id);
      setItems((prev) => [...prev, { id, tone, message, action, placement }]);
      // 带操作按钮且未显式指定 durationMs 时不自动消失；显式传 durationMs（如 8s 撤销提示）按该时长自动收起。
      if (!action || durationMs !== undefined) {
        const ttl = durationMs ?? AUTO_DISMISS[tone];
        const timer = window.setTimeout(() => dismiss(id), ttl);
        timers.current.set(id, timer);
      }
      return id;
    },
    [dismiss],
  );

  // 卸载时清全部定时器，不留悬挂回调。
  useEffect(
    () => () => {
      for (const timer of timers.current.values()) window.clearTimeout(timer);
      timers.current.clear();
      visibleIds.current = [];
    },
    [],
  );

  const value = useMemo(() => ({ show, dismiss }), [show, dismiss]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div role="region" aria-label={t('workbench.uiNotifications')}>
        {(['bottom', 'top'] as const).map((placement) => {
          const center = placement === 'bottom' ? centerLeftPx : null;
          return (
            <div
              key={placement}
              className="pointer-events-none fixed inset-x-0 z-[75]"
              style={placement === 'bottom' ? { bottom: `${bottomInset}px` } : { top: 'calc(var(--topbar-h) + 12px)' }}
            >
              <div
                className="relative flex w-max -translate-x-1/2 flex-col items-center gap-2 px-4"
                style={{
                  left: center === null ? '50%' : `${center}px`,
                  maxWidth: center === null ? 'min(592px, 100vw)'
                    : `min(592px, ${2 * center}px, calc(200vw - ${2 * center}px))`,
                }}
              >
                {items.filter((item) => item.placement === placement).map((item) => (
                  <div
                    key={item.id}
                    role="status"
                    aria-live={item.tone === 'error' ? 'assertive' : 'polite'}
                    className={[
                      'pointer-events-auto flex max-w-full items-start gap-2',
                      'rounded-[var(--radius-panel)] border border-[var(--border-hairline)]',
                      'bg-[var(--bg-elevated)] px-3 py-2 shadow-[var(--shadow-popover)]',
                      'text-[length:var(--fs-xs)] text-[var(--text-primary)]',
                      'transition-[opacity,transform] duration-[var(--duration-popover)]',
                    ].join(' ')}
                  >
                    <span className="mt-0.5 shrink-0">{TONE_ICON[item.tone]}</span>
                    <span className="min-w-0 flex-1 break-words">{item.message}</span>
                    {item.action ? (
                      <button
                        type="button"
                        data-testid="toast-action"
                        onClick={() => {
                          item.action?.onSelect();
                          dismiss(item.id);
                        }}
                        className="shrink-0 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[length:var(--fs-xs)] text-[var(--accent)] underline underline-offset-2 hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        {item.action.label}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => dismiss(item.id)}
                      aria-label={t('workbench.errorBannerDismiss')}
                      className="shrink-0 rounded-[var(--radius-control)] p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <X className="icon-12" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
};

/**
 * 取 Toast 控制器。未包 Provider 时返回 null（不抛错）——
 * 组件在测试或独立挂载时不该因为缺 Provider 而崩。
 */
export function useToast(): ToastContextValue | null {
  return useContext(ToastContext);
}
