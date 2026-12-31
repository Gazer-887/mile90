import React from 'react';
import { Tooltip as RadixTooltip } from 'radix-ui';
import { PortalContainerContext } from './PortalContainerContext';

export const TooltipProvider: React.FC<{
  children: React.ReactNode;
  delayDuration?: number;
  skipDelayDuration?: number;
}> = ({ children, delayDuration = 120, skipDelayDuration = 80 }) => (
  <RadixTooltip.Provider delayDuration={delayDuration} skipDelayDuration={skipDelayDuration}>
    {children}
  </RadixTooltip.Provider>
);

export interface TooltipProps {
  content: React.ReactNode;
  children: React.ReactNode;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  className?: string;
}

export const Tooltip: React.FC<TooltipProps> = ({
  content,
  children,
  side = 'top',
  align = 'center',
  sideOffset = 8,
  className = '',
}) => {
  const portalContainer = React.useContext(PortalContainerContext);
  return (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal container={portalContainer}>
        <RadixTooltip.Content
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={12}
          className={[
            'z-[70] bg-[var(--bg-elevated)] text-[var(--text-primary)]',
            'border border-[var(--border-hairline)] rounded-[var(--radius-panel)]',
            'shadow-[var(--shadow-popover)] p-3 focus:outline-none',
            'max-w-[calc(100vw-24px)]',
            className,
          ].join(' ')}
        >
          {content}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  );
};
