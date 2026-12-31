import React from 'react';
import { DropdownMenu as RadixDropdown, ContextMenu as RadixContextMenu } from 'radix-ui';
import { Check, ChevronRight } from 'lucide-react';
import { PortalContainerContext } from './PortalContainerContext';

/** 浮层内容共用样式：下拉与右键菜单必须长得一模一样。 */
function menuContentClass(size: 'default' | 'wide', className: string): string {
  return [
    'z-[65]',
    size === 'wide'
      ? 'min-w-[300px] max-w-[min(420px,calc(100vw-24px))]'
      : 'min-w-[200px] max-w-[min(340px,calc(100vw-24px))]',
    size === 'wide'
      ? 'max-h-[min(520px,calc(100vh-48px))]'
      : 'max-h-[min(360px,calc(100vh-48px))]',
    'overflow-y-auto thin-scrollbar',
    'overlay-anim bg-[var(--bg-elevated)] text-[var(--text-primary)]',
    'border border-[var(--border-hairline)] rounded-[var(--radius-panel)]',
    'shadow-[var(--shadow-popover)] p-1.5 focus:outline-none',
    className,
  ].join(' ');
}

export interface DropdownMenuProps {
  trigger: React.ReactNode;
  children: React.ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  className?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /**
   * 尺寸档：默认档适合 3–5 条短菜单；`wide` 供「+」这类带副标题的多分组菜单，
   * 一次看全不出现滚动截断（T-8）。
   */
  size?: 'default' | 'wide';
}

export const DropdownMenu: React.FC<DropdownMenuProps> = ({
  trigger,
  children,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  className = '',
  open,
  onOpenChange,
  size = 'default',
}) => {
  const portalContainer = React.useContext(PortalContainerContext);
  return (
    <RadixDropdown.Root open={open} onOpenChange={onOpenChange}>
      <RadixDropdown.Trigger asChild>{trigger}</RadixDropdown.Trigger>
      <RadixDropdown.Portal container={portalContainer}>
        <RadixDropdown.Content
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={12}
          onClick={(e) => e.stopPropagation()}
          className={menuContentClass(size, className)}
        >
          {children}
        </RadixDropdown.Content>
      </RadixDropdown.Portal>
    </RadixDropdown.Root>
  );
};

export const DropdownGroupLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <RadixDropdown.Label className="px-2.5 py-1 text-[length:var(--fs-xs)] font-medium text-[var(--text-muted)] select-none">
    {children}
  </RadixDropdown.Label>
);

export const DropdownSeparator: React.FC = () => (
  <RadixDropdown.Separator className="my-1 h-px bg-[var(--border-hairline)]" />
);

export interface DropdownItemProps {
  onSelect: () => void;
  selected?: boolean;
  checked?: boolean;
  disabled?: boolean;
  icon?: React.ReactNode;
  title: string;
  titleStyle?: React.CSSProperties;
  itemClassName?: string;
  subtitle?: string;
  rightText?: string;
}

export const DropdownItem: React.FC<DropdownItemProps> = ({
  onSelect,
  selected = false,
  checked,
  disabled = false,
  icon,
  title,
  titleStyle,
  itemClassName,
  subtitle,
  rightText,
}) => {
  return (
    <RadixDropdown.Item
      {...(checked === undefined ? {} : { role: 'menuitemradio', 'aria-checked': checked })}
      disabled={disabled}
      onSelect={onSelect}
      className={[
        'flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-[var(--radius-control)]',
        'text-[length:var(--fs-sm)] cursor-pointer select-none outline-none',
        'data-[highlighted]:bg-[var(--bg-hover)] data-[disabled]:opacity-40 data-[disabled]:pointer-events-none',
        itemClassName ?? '',
        selected ? 'bg-[var(--bg-active)] font-medium' : '',
      ].join(' ')}
    >
      <div className="flex items-center gap-2 min-w-0">
        {icon ? <span className="shrink-0 flex items-center">{icon}</span> : null}
        <div className="min-w-0">
          <div style={titleStyle} className="truncate text-[var(--text-primary)]">{title}</div>
          {subtitle ? (
            <div className="truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]">{subtitle}</div>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {rightText ? (
          <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{rightText}</span>
        ) : null}
        {selected ? <Check className="icon-14 text-[var(--text-primary)]" aria-hidden="true" /> : null}
      </div>
    </RadixDropdown.Item>
  );
};

// ---------------------------------------------------------------- 子菜单

/** 子菜单触发器与条目同款排版，右侧多一个箭头（表示还有下一级）。 */
function subTriggerClass(disabled = false): string {
  return [
    'flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-[var(--radius-control)]',
    'text-[length:var(--fs-sm)] cursor-pointer select-none outline-none',
    'data-[highlighted]:bg-[var(--bg-hover)] data-[state=open]:bg-[var(--bg-hover)]',
    'data-[disabled]:opacity-40 data-[disabled]:pointer-events-none',
    disabled ? '' : '',
  ].join(' ');
}

function SubTriggerBody({
  icon,
  title,
}: {
  icon?: React.ReactNode;
  title: string;
}): React.ReactElement {
  return (
    <>
      <div className="flex items-center gap-2 min-w-0">
        {icon ? <span className="shrink-0 flex items-center">{icon}</span> : null}
        <span className="truncate text-[var(--text-primary)]">{title}</span>
      </div>
      <ChevronRight className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
    </>
  );
}

export const DropdownSub: React.FC<{
  title: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  size?: 'default' | 'wide';
  children: React.ReactNode;
}> = ({ title, icon, disabled = false, size = 'default', children }) => {
  const portalContainer = React.useContext(PortalContainerContext);
  return (
    <RadixDropdown.Sub>
      <RadixDropdown.SubTrigger
        disabled={disabled}
        className={subTriggerClass(disabled)}
      >
        <SubTriggerBody icon={icon} title={title} />
      </RadixDropdown.SubTrigger>
      <RadixDropdown.Portal container={portalContainer}>
        <RadixDropdown.SubContent
          sideOffset={4}
          collisionPadding={12}
          onClick={(e) => e.stopPropagation()}
          className={menuContentClass(size, '')}
        >
          {children}
        </RadixDropdown.SubContent>
      </RadixDropdown.Portal>
    </RadixDropdown.Sub>
  );
};

// ---------------------------------------------------------------- 右键菜单

const contextMenuOrigin = {
  '--overlay-origin': 'var(--radix-context-menu-content-transform-origin)',
} as React.CSSProperties;

/**
 * 右键菜单：与下拉菜单共用条目/分组标签/分隔线样式，只是触发方式是右键。
 * 行组件把整行包进 Trigger，右键即在此处弹出。
 */
export const ContextMenuRoot = RadixContextMenu.Root;

export const ContextMenuTrigger: React.FC<{
  children: React.ReactNode;
}> = ({ children }) => (
  <RadixContextMenu.Trigger asChild>{children as React.ReactElement}</RadixContextMenu.Trigger>
);

export const ContextMenuContent: React.FC<{
  size?: 'default' | 'wide';
  className?: string;
  children: React.ReactNode;
}> = ({ size = 'default', className = '', children }) => {
  const portalContainer = React.useContext(PortalContainerContext);
  return (
    <RadixContextMenu.Portal container={portalContainer}>
      <RadixContextMenu.Content
        collisionPadding={12}
        onClick={(e) => e.stopPropagation()}
        style={contextMenuOrigin}
        className={menuContentClass(size, className)}
      >
        {children}
      </RadixContextMenu.Content>
    </RadixContextMenu.Portal>
  );
};

export const ContextMenuLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <RadixContextMenu.Label className="px-2.5 py-1 text-[length:var(--fs-xs)] font-medium text-[var(--text-muted)] select-none">
    {children}
  </RadixContextMenu.Label>
);

export const ContextMenuSeparator: React.FC = () => (
  <RadixContextMenu.Separator className="my-1 h-px bg-[var(--border-hairline)]" />
);

export interface ContextMenuItemProps extends Omit<DropdownItemProps, 'selected'> {
  /** 危险动作（删除）用警示色，防止误点。 */
  tone?: 'default' | 'danger';
}

export const ContextMenuItem: React.FC<ContextMenuItemProps> = ({
  onSelect,
  disabled = false,
  icon,
  title,
  subtitle,
  rightText,
  tone = 'default',
}) => (
  <RadixContextMenu.Item
    disabled={disabled}
    onSelect={onSelect}
    className={[
      'flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-[var(--radius-control)]',
      'text-[length:var(--fs-sm)] cursor-pointer select-none outline-none',
      'data-[highlighted]:bg-[var(--bg-hover)] data-[disabled]:opacity-40 data-[disabled]:pointer-events-none',
      tone === 'danger' ? 'text-[var(--status-danger)]' : '',
    ].join(' ')}
  >
    <div className="flex items-center gap-2 min-w-0">
      {icon ? <span className="shrink-0 flex items-center">{icon}</span> : null}
      <div className="min-w-0">
        <div className={['truncate', tone === 'danger' ? '' : 'text-[var(--text-primary)]'].join(' ')}>
          {title}
        </div>
        {subtitle ? (
          <div className="truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]">{subtitle}</div>
        ) : null}
      </div>
    </div>
    {rightText ? (
      <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)] shrink-0">{rightText}</span>
    ) : null}
  </RadixContextMenu.Item>
);

export const ContextMenuSub: React.FC<{
  title: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  children: React.ReactNode;
}> = ({ title, icon, disabled = false, children }) => {
  const portalContainer = React.useContext(PortalContainerContext);
  return (
    <RadixContextMenu.Sub>
      <RadixContextMenu.SubTrigger disabled={disabled} className={subTriggerClass(disabled)}>
        <SubTriggerBody icon={icon} title={title} />
      </RadixContextMenu.SubTrigger>
      <RadixContextMenu.Portal container={portalContainer}>
        <RadixContextMenu.SubContent
          sideOffset={4}
          collisionPadding={12}
          onClick={(e) => e.stopPropagation()}
          style={contextMenuOrigin}
          className={menuContentClass('default', '')}
        >
          {children}
        </RadixContextMenu.SubContent>
      </RadixContextMenu.Portal>
    </RadixContextMenu.Sub>
  );
};
