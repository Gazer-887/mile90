import { isElementFocusable, restoreDialogFocus, shouldYieldEscapeForLayer } from '@renderer/services/overlay-escape';
import { useI18n } from '@renderer/i18n';
import React from 'react';
import { Dialog as RadixDialog } from 'radix-ui';
import { X } from 'lucide-react';
import { IconButton } from './IconButton';
import { PortalContainerContext } from './PortalContainerContext';

export const ModalAbovePopoverContext = React.createContext(false);

export interface ModalDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  maxWidthClass?: string;
  /**
   * `light`：无遮罩、无模糊的右侧轻抽屉，用于选择/预览这类非高危操作。
   * 背景仍可交互（`modal=false`），不把整个工作区锁住。
   */
  variant?: 'modal' | 'light';
  getReturnFocus?: () => HTMLElement | null;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  onAfterClose?: () => void;
  placement?: 'center' | 'top';
  hideTitle?: boolean;
  initialFocus?: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

export const ModalDialog: React.FC<ModalDialogProps> = ({
  open,
  onOpenChange,
  title,
  description,
  maxWidthClass = 'max-w-[480px]',
  variant = 'modal',
  getReturnFocus,
  onKeyDown,
  onAfterClose,
  placement = 'center',
  hideTitle = false,
  initialFocus,
  children,
  footer,
}) => {
  const { t } = useI18n();
  const light = variant === 'light';
  const portalContainer = React.useContext(PortalContainerContext);
  const abovePopover = React.useContext(ModalAbovePopoverContext);
  // Radix 模态默认把焦点归还 Dialog.Trigger；本组件由外部按钮受控打开、不使用 Trigger，
  // 须在打开瞬间记录焦点来源，关闭时显式归还（设计规范要求关闭后返回触发位置）。
  // 渲染期读取：早于 Radix 的自动聚焦 effect，拿到的才是触发元素。
  const previouslyFocusedRef = React.useRef<HTMLElement | null>(null);
  const prevOpenRef = React.useRef(false);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const enteredFromMenu = React.useRef<HTMLElement | null>(null);
  const dismissedOutside = React.useRef(false);
  if (open && !prevOpenRef.current) {
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
    if (light) {
      enteredFromMenu.current = previouslyFocusedRef.current?.closest<HTMLElement>('[role="menu"]') ?? null;
      dismissedOutside.current = false;
    }
  }
  prevOpenRef.current = open;

  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange} modal={!light}>
      <RadixDialog.Portal container={portalContainer}>
        {light ? null : (
          <RadixDialog.Overlay
            className={`fixed inset-x-0 bottom-0 top-[var(--topbar-h)] bg-[var(--bg-scrim)] backdrop-blur-[2px] ${abovePopover ? 'z-[65]' : 'z-[55]'}`}
            style={{
              transitionDuration: 'var(--duration-popover)',
              ...(placement === 'center' ? null : { backdropFilter: 'none' }),
            }}
          />
        )}
        <RadixDialog.Content
          ref={light ? contentRef : undefined}
          aria-label={title}
          onKeyDown={onKeyDown}
          onOpenAutoFocus={initialFocus ? (event) => {
            event.preventDefault();
            initialFocus();
          } : undefined}
          onEscapeKeyDown={event => { if (shouldYieldEscapeForLayer(event, 'dialog')) event.preventDefault(); }}
          onInteractOutside={light ? (event) => {
            // 菜单退场时焦点可能先回到菜单，再回到它的触发按钮。
            const menu = enteredFromMenu.current;
            const target = event.target;
            const trigger = getReturnFocus?.();
            if (menu && event.detail.originalEvent.type === 'focusin' &&
                (target === trigger || (target instanceof Node && menu.dataset.state === 'closed' && menu.contains(target)))) {
              if (target === trigger) enteredFromMenu.current = null;
              event.preventDefault();
              queueMicrotask(() => {
                if (document.activeElement === target && contentRef.current?.dataset.state === 'open') {
                  contentRef.current.querySelector('button')?.focus();
                }
              });
              return;
            }
            dismissedOutside.current = true;
          } : undefined}
          onCloseAutoFocus={(event) => {
            if (onAfterClose) queueMicrotask(onAfterClose);
            const target = previouslyFocusedRef.current;
            const explicitTarget = getReturnFocus?.();
            event.preventDefault();
            const active = document.activeElement;
            if (light && active instanceof HTMLElement && isElementFocusable(active) &&
                !contentRef.current?.contains(active) && (dismissedOutside.current || active !== target)) return;
            restoreDialogFocus(explicitTarget, target?.closest('[role="menu"]') ? null : target, event.currentTarget as Element | null);
          }}
          className={[
            light
              ? 'fixed bottom-[12px] right-[12px] top-[calc(var(--topbar-h)+12px)] w-[min(420px,calc(100vw-24px))] origin-right'
              : placement === 'top'
                ? 'fixed left-1/2 top-[max(12vh,calc(var(--topbar-h)+12px))] w-[calc(100vw-32px)] -translate-x-1/2'
                : 'fixed left-1/2 top-[calc(var(--topbar-h)+(100vh-var(--topbar-h))/2)] w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2',
            abovePopover ? 'z-[66]' : 'z-[55]',
            light ? 'overlay-paper' : `bg-[var(--bg-elevated)] ${maxWidthClass}`,
            'overlay-anim-dialog text-[var(--text-primary)] border border-[var(--border-hairline)]',
            'rounded-[var(--radius-island)] shadow-[var(--shadow-popover)] p-5',
            light ? '' : placement === 'top'
              ? 'max-h-[min(calc(88vh-12px),calc(100vh-var(--topbar-h)-24px))]'
              : 'max-h-[calc(100vh-var(--topbar-h)-32px)]',
            'flex flex-col gap-4 focus:outline-none',
          ].join(' ')}
        >
          <div className={hideTitle ? 'sr-only' : 'flex items-start justify-between gap-3'}>
            <div className="min-w-0">
              <RadixDialog.Title
                className={`min-w-0 [overflow-wrap:anywhere] text-[length:var(--fs-md)] font-semibold leading-[var(--lh-tight)]${light ? ' line-clamp-2' : ''}`}
                title={light ? title : undefined}
              >
                {title}
              </RadixDialog.Title>
              {description ? (
                <RadixDialog.Description className="mt-1 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
                  {description}
                </RadixDialog.Description>
              ) : (
                <RadixDialog.Description className="sr-only">{title}</RadixDialog.Description>
              )}
            </div>
            {!hideTitle ? (
              <RadixDialog.Close asChild>
                <IconButton label={t('workbench.uiCloseDialog')} size="sm">
                  <X className="icon-16" aria-hidden="true" />
                </IconButton>
              </RadixDialog.Close>
            ) : null}
          </div>
          <div
            className={`min-h-0 overflow-y-auto overflow-x-hidden thin-scrollbar${light ? ' flex-1' : ''}`}
            tabIndex={light ? 0 : undefined}
          >
            {children}
          </div>
          {footer ? <div className="flex flex-wrap items-center justify-end gap-2 pt-1">{footer}</div> : null}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
};
