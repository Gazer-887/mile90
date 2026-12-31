import { t as translate } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React from 'react';
import { ChevronDown } from 'lucide-react';
import { DropdownItem, DropdownMenu } from './DropdownMenu';

export interface SelectMenuOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectMenuProps {
  options: ReadonlyArray<SelectMenuOption>;
  value: string;
  onValueChange: (value: string) => void;
  /** 触发器的可访问名称；调用方必须给一句用户能看懂的中文（如「推理等级」「选择要加入的模型」）。 */
  ariaLabel: string;
  disabled?: boolean;
  /** 当前值不在选项里时显示的占位文字；不给则回落「请选择」。 */
  placeholder?: string;
  className?: string;
}

/**
 * 与设置输入框共享尺寸和底色。默认宽度来自组件层，调用方的宽度工具类可以覆盖。
 */
export const SELECT_MENU_TRIGGER_CLASS = [
  'min-h-[32px] rounded-[var(--radius-control)] border border-[var(--border-strong)]',
  'bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)]',
  'focus:border-[var(--accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
].join(' ');

/**
 * 菜单宽度下限：Radix 在菜单内容元素上给出 `--radix-dropdown-menu-trigger-width`，
 * 用 `!` 压过共享菜单自带的 `min-w-[200px]`，保证「菜单不窄于触发器」。
 * CSS 里 min-width 优先于 max-width，所以宽触发器也不会被共享菜单的 340px 上限裁窄。
 */
export const SELECT_MENU_CONTENT_CLASS =
  'min-w-[max(200px,var(--radix-dropdown-menu-trigger-width))]!';

/** 当前值在选项里就显示选项名，否则显示占位文字（都不给时回落「请选择」）。 */
export function resolveSelectMenuDisplay(
  options: ReadonlyArray<SelectMenuOption>,
  value: string,
  placeholder?: string,
): { label: string; isPlaceholder: boolean } {
  const matched = options.find((option) => option.value === value);
  if (matched) return { label: matched.label, isPlaceholder: false };
  return { label: placeholder ?? translate('workbench.uiSelectPlaceholder'), isPlaceholder: true };
}

/**
 * 统一的下拉选择器（替换全站原生 `<select>`）。
 *
 * - 键盘上下 / 回车 / Esc 由 Radix 菜单接管：本组件**不加任何按键拦截**，
 *   触发器是原生 `<button>`、条目是共享 `DropdownItem`（Radix Item），焦点与 Esc 关闭都走 Radix。
 * - 浮层走共享 `DropdownMenu`，容器取 `PortalContainerContext`（跟随触发区域的令牌作用域）。
 * - **原生网页视图的显隐仍由调用方既有逻辑负责**（菜单打开时必须先隐藏原生视图，否则控件点不到）。
 */
export const SelectMenu: React.FC<SelectMenuProps> = ({
  options,
  value,
  onValueChange,
  ariaLabel,
  disabled = false,
  placeholder,
  className = '',
}) => {
  const { t } = useI18n();
  const valueId = React.useId();
  const display = resolveSelectMenuDisplay(options, value, placeholder);

  return (
    <DropdownMenu
      className={SELECT_MENU_CONTENT_CLASS}
      trigger={
        <button
          type="button"
          aria-label={ariaLabel}
          aria-describedby={valueId}
          title={display.label}
          disabled={disabled}
          className={[
            SELECT_MENU_TRIGGER_CLASS,
            'select-menu-trigger flex items-center justify-between gap-2 text-left cursor-pointer',
            'disabled:cursor-not-allowed disabled:opacity-50',
            className,
          ].join(' ')}
        >
          <span
            id={valueId}
            className={[
              'min-w-0 flex-1 truncate',
              display.isPlaceholder ? 'text-[var(--text-muted)]' : '',
            ].join(' ')}
          >
            {display.label}
          </span>
          <ChevronDown className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        </button>
      }
    >
      {options.length === 0 ? (
        <div className="px-2.5 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('workbench.uiNoOptions')}
        </div>
      ) : (
        options.map((option) => (
          <DropdownItem
            key={option.value}
            title={option.label}
            disabled={option.disabled}
            selected={option.value === value}
            checked={option.value === value}
            onSelect={() => {
              // 禁用项与「重选当前值」都不回报：与原生 <select> 的 change 语义一致，
              // 也让迁移批即便绕过 Radix 直接触发回调时仍然选不动禁用项。
              if (option.disabled || option.value === value) return;
              onValueChange(option.value);
            }}
          />
        ))
      )}
    </DropdownMenu>
  );
};
