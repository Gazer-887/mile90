import React from 'react';
import { ModalAbovePopoverContext } from '@renderer/components/ui/Dialog';
import { Popover } from '@renderer/components/ui/Popover';

/**
 * 上下两栏 7 个详情浮层的统一壳体。
 *
 * 规格（外端不得自由发挥）：
 * - 宽 `332–348px`、`max-width: calc(100vw - 20px)`、`max-height: min(48vh, 340px)`；
 * - **100% 不透明实色** `--bg-elevated` + `1px solid var(--border-strong)`，壁纸态也不透底；
 * - 三段式：顶栏 / 可滚正文 / 底栏，细线分隔；
 * - 单卡互斥（打开一张必关另一张）、`Esc` / 外点关闭。
 *
 * 互斥由 `TwinRailPopoverGroup` 的 `openKey` 统一托管；本组件只负责壳体与三段结构。
 */
export interface TwinRailPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ariaLabel: string;
  trigger: React.ReactNode;
  /** 顶栏：左标题 + 右侧元信息。 */
  header?: React.ReactNode;
  /** 底栏：真实动作（零假按钮）。 */
  footer?: React.ReactNode;
  children: React.ReactNode;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'bottom';
  widthClass?: string;
  testId?: string;
  onOpenAutoFocus?: (event: Event) => void;
}

export const TwinRailPopover: React.FC<TwinRailPopoverProps> = ({
  open,
  onOpenChange,
  ariaLabel,
  trigger,
  header,
  footer,
  children,
  align = 'end',
  side = 'top',
  widthClass = 'w-[344px]',
  testId,
  onOpenAutoFocus,
}) => (
  <Popover
    open={open}
    onOpenChange={onOpenChange}
    side={side}
    align={align}
    sideOffset={8}
    ariaLabel={ariaLabel}
    onOpenAutoFocus={onOpenAutoFocus}
    className={[
      'twin-rail-popover !p-0 !max-w-[calc(100vw-20px)]',
      widthClass,
    ].join(' ')}
    trigger={trigger}
  >
    <ModalAbovePopoverContext.Provider value>
    <div
      data-testid={testId}
      data-twin-rail-popover="true"
      className="twin-rail-popover-layout flex max-h-[min(48vh,340px)] flex-col text-[length:var(--fs-xs)] text-[var(--text-primary)]"
    >
      {header ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-2">
          {header}
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar px-3 py-2">{children}</div>
      {footer ? (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border-hairline)] px-3 py-2">
          {footer}
        </div>
      ) : null}
    </div>
    </ModalAbovePopoverContext.Provider>
  </Popover>
);

/**
 * 单卡互斥宿主：只允许一张浮层开着。
 *
 * 为什么需要：Radix 各自管自己的 `open`，同屏会出现「上下两栏同时开两张」；
 * 这里把 `openKey` 统一托管，打开任一张即关闭其余。
 */
export interface TwinRailPopoverController {
  openKey: string | null;
  isOpen: (key: string) => boolean;
  setOpen: (key: string | null) => void;
  onOpenChange: (key: string) => (open: boolean) => void;
}

export const TwinRailPopoverContext = React.createContext<TwinRailPopoverController | null>(null);

export function useTwinRailPopoverController(): TwinRailPopoverController {
  const [openKey, setOpenKey] = React.useState<string | null>(null);
  const isOpen = React.useCallback((key: string) => openKey === key, [openKey]);
  const onOpenChange = React.useCallback(
    (key: string) => (open: boolean) => setOpenKey(open ? key : (current) => (current === key ? null : current)),
    [],
  );
  return { openKey, isOpen, setOpen: setOpenKey, onOpenChange };
}

/** 浮层内的一个分隔小节标题。 */
export const TwinRailSectionTitle: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="mb-1 text-[length:var(--fs-count)] font-medium text-[var(--text-secondary)]">{children}</div>
);
