import React from 'react';
import { SlidingIndicator } from './SlidingIndicator';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';

export interface TabsItem {
  value: string;
  label: string;
  icon?: React.ReactNode;
  suffix?: React.ReactNode;
}

export interface TabsProps {
  items: ReadonlyArray<TabsItem>;
  value: string;
  onValueChange: (value: string) => void;
  /** 页签条的可访问名称；调用方必须给一句用户能看懂的中文（如「团队看板视图」「工作台页签」）。 */
  ariaLabel: string;
  className?: string;
  renderItem?: (item: TabsItem, trigger: React.ReactElement, active: boolean) => React.ReactNode;
}

const TAB_NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

/**
 * 键盘导航目标：左右方向键循环切换，Home / End 取首尾；当前值不在选项里时按方向落到首/尾。
 * 返回 null 表示这个按键不属于页签导航，调用方不拦截。
 */
export function resolveAdjacentTabValue(
  items: ReadonlyArray<TabsItem>,
  value: string,
  key: string,
): string | null {
  if (items.length === 0 || !TAB_NAV_KEYS.has(key)) return null;
  if (key === 'Home') return items[0].value;
  if (key === 'End') return items[items.length - 1].value;
  const current = items.findIndex((item) => item.value === value);
  if (current < 0) return key === 'ArrowRight' ? items[0].value : items[items.length - 1].value;
  const delta = key === 'ArrowRight' ? 1 : -1;
  return items[(current + delta + items.length) % items.length].value;
}

/**
 * 共享页签条：滑块指示（`SlidingIndicator`）+ 隐藏水平滚动条（`no-scrollbar-x`）+ 滚轮横向滚动
 * （`handleHorizontalWheel`），键盘左右 / Home / End 切换并把焦点带到新页签。
 *
 * - 只负责页签条本身，面板由调用方按 `value` 自行渲染（不设 `aria-controls`，避免指向不存在的面板）。
 * - 点击与方向键都会回报 `onValueChange`（与 Radix Tabs 口径一致）；需要幂等的调用方自行判等。
 * - 当前值不在 `items` 里时，焦点仍可进入第一个页签（不会整条不可达）。
 */
export const Tabs: React.FC<TabsProps> = ({ items, value, onValueChange, ariaLabel, className = '', renderItem }) => {
  const buttonsRef = React.useRef<Record<string, HTMLButtonElement | null>>({});
  const activeExists = items.some((item) => item.value === value);
  const focusableValue = activeExists ? value : items[0]?.value;

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button');
    if (button && button.getAttribute('role') !== 'tab') return;
    const next = resolveAdjacentTabValue(items, button?.value ?? value, event.key);
    if (!next) return;
    event.preventDefault();
    onValueChange(next);
    // 新页签的按钮始终已挂载，父级状态是否已跟上都不影响焦点落点。
    buttonsRef.current[next]?.focus?.();
  };

  return (
    <div
      role="tablist"
      aria-orientation="horizontal"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      onWheel={handleHorizontalWheel}
      className={[
        'relative isolate flex min-w-0 items-center gap-1 overflow-x-auto no-scrollbar-x',
        className,
      ].join(' ')}
    >
      <SlidingIndicator className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] shadow-[var(--shadow-control)] forced-colors:hidden" />
      {items.map((item) => {
        const active = item.value === value;
        const trigger = (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={item.value === focusableValue ? 0 : -1}
            data-sliding-active={active && !renderItem ? 'true' : undefined}
            value={item.value}
            title={item.label}
            ref={(node) => {
              buttonsRef.current[item.value] = node;
            }}
            onClick={() => onValueChange(item.value)}
            className={[
              'relative z-10 flex min-h-[32px] max-w-[220px] shrink-0 items-center gap-1.5 px-2.5',
              'rounded-[var(--radius-control)] text-[length:var(--fs-sm)] cursor-pointer select-none transition-colors',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              active
                ? 'font-medium text-[var(--text-primary)] forced-colors:[outline:1px_solid_Highlight]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            ].join(' ')}
          >
            {item.icon ? (
              <span className="flex shrink-0 items-center" aria-hidden="true">
                {item.icon}
              </span>
            ) : null}
            <span className="min-w-0 truncate">{item.label}</span>
            {item.suffix}
          </button>
        );
        return renderItem ? <React.Fragment key={item.value}>{renderItem(item, trigger, active)}</React.Fragment> : trigger;
      })}
    </div>
  );
};
