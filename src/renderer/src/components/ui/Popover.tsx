import React from 'react';
import { Popover as RadixPopover } from 'radix-ui';
import { PortalContainerContext } from './PortalContainerContext';

export interface PopoverProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: React.ReactNode;
  virtualAnchor?: React.ComponentProps<typeof RadixPopover.Anchor>['virtualRef'];
  children: React.ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  collisionPadding?: React.ComponentProps<typeof RadixPopover.Content>['collisionPadding'];
  className?: string;
  ariaLabel?: string;
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
  onInteractOutside?: React.ComponentProps<typeof RadixPopover.Content>['onInteractOutside'];
}

export const Popover: React.FC<PopoverProps> = ({
  open,
  onOpenChange,
  trigger,
  virtualAnchor,
  children,
  side = 'top',
  align = 'center',
  sideOffset = 8,
  collisionPadding = 12,
  className = '',
  ariaLabel,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onInteractOutside,
}) => {
  const portalContainer = React.useContext(PortalContainerContext);
  return (
    <RadixPopover.Root open={open} onOpenChange={onOpenChange}>
      {virtualAnchor ? (
        <RadixPopover.Anchor virtualRef={virtualAnchor} />
      ) : (
        <RadixPopover.Trigger asChild>{trigger}</RadixPopover.Trigger>
      )}
      <RadixPopover.Portal container={portalContainer}>
        <RadixPopover.Content
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={collisionPadding}
          aria-label={ariaLabel}
          onCloseAutoFocus={onCloseAutoFocus}
          onInteractOutside={onInteractOutside}
          style={virtualAnchor ? { maxHeight: 'var(--radix-popover-content-available-height)' } : undefined}
          onOpenAutoFocus={onOpenAutoFocus && ((event) => {
            const previousFocus = document.activeElement;
            onOpenAutoFocus(event);
            // 仅保留调用方已放进浮层的焦点，其他情况由 Radix 选取首个焦点。
            const content = event.currentTarget;
            if (content instanceof HTMLElement && document.activeElement !== previousFocus &&
                content.contains(document.activeElement)) {
              event.preventDefault();
            }
          })}
          className={[
            'overlay-anim overlay-paper z-[60] text-[var(--text-primary)]',
            'border border-[var(--border-hairline)] rounded-[var(--radius-panel)]',
            'shadow-[var(--shadow-popover)] p-3 focus:outline-none',
            'max-w-[calc(100vw-24px)] max-h-[calc(100vh-32px)] overflow-y-auto thin-scrollbar',
            className,
          ].join(' ')}
        >
          {children}
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  );
};
