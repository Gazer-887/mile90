import React from 'react';
import { renderToString } from 'react-dom/server';
import { DropdownMenu as RadixDropdown } from 'radix-ui';
import { expect, it, vi } from 'vitest';
import { DropdownItem, DropdownMenu } from '@renderer/components/ui/DropdownMenu';
import { PortalContainerContext } from '@renderer/components/ui/PortalContainerContext';
import {
  SelectMenu, resolveSelectMenuDisplay, SELECT_MENU_CONTENT_CLASS, SELECT_MENU_TRIGGER_CLASS,
} from '@renderer/components/ui/SelectMenu';
import { FIELD_INPUT } from '@renderer/components/settings/utils/settings-prefs';
import { findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async (importActual) => {
  const actual = await importActual<typeof React>();
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const OPTIONS = [
  { value: 'low', label: '低' },
  { value: 'mid', label: '中' },
  { value: 'high', label: '高' },
  { value: 'legacy', label: '已下线的档位', disabled: true },
];
const defaults = { options: OPTIONS, value: 'mid', onValueChange: () => undefined, ariaLabel: '推理等级' };

function menu(overrides: Partial<React.ComponentProps<typeof SelectMenu>> = {}) {
  setActiveHookRuntime({
    useId: () => 'selected-value',
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  });
  try {
    const tree = SelectMenu({ ...defaults, ...overrides });
    expect(React.isValidElement<React.ComponentProps<typeof DropdownMenu>>(tree) && tree.type).toBe(DropdownMenu);
    return (tree as React.ReactElement<React.ComponentProps<typeof DropdownMenu>>).props;
  } finally {
    setActiveHookRuntime(null);
  }
}

function optionsOf(menuProps: ReturnType<typeof menu>) {
  return React.Children.toArray(menuProps.children)
    .filter((node): node is React.ReactElement<React.ComponentProps<typeof DropdownItem>> => React.isValidElement(node) && node.type === DropdownItem)
    .map((node) => node.props);
}

it('用按钮承载字段名与当前值，样式与设置输入框对齐', () => {
  const trigger = findElementNode(menu().trigger, (node) => node.type === 'button');
  expect(trigger?.props).toMatchObject({ type: 'button', disabled: false, 'aria-label': '推理等级', title: '中' });
  expect(String(trigger?.props.className)).toContain(SELECT_MENU_TRIGGER_CLASS);
  const driftedTokens = new Set([
    'w-full',
    'border-[var(--border-hairline)]',
    'focus:border-[var(--focus-ring)]',
  ]);
  for (const token of FIELD_INPUT.split(' ').filter((token) => !driftedTokens.has(token))) {
    expect(SELECT_MENU_TRIGGER_CLASS.split(' ')).toContain(token);
  }
  expect(String(trigger?.props.className)).toContain('select-menu-trigger');
  expect(SELECT_MENU_TRIGGER_CLASS).toContain('border-[var(--border-strong)]');
  expect(SELECT_MENU_TRIGGER_CLASS).toContain('focus:border-[var(--accent)]');
  const value = findElementNode(trigger, (node) => node.props.id === trigger?.props['aria-describedby']);
  expect(value?.props.children).toBe('中');
});

it('带外部固定宽度的触发器不会再叠加 w-full', () => {
  const trigger = findElementNode(menu({ className: 'w-[132px] shrink-0' }).trigger, (node) => node.type === 'button');
  expect(String(trigger?.props.className).split(' ')).toContain('w-[132px]');
  expect(String(trigger?.props.className).split(' ')).not.toContain('w-full');
});

it('失效的值用次要色显示占位文字', () => {
  const placeholder = findElementNode(menu({ value: 'missing', placeholder: '沿用默认' }).trigger,
    (node) => node.props.children === '沿用默认');
  expect(placeholder?.props.className).toContain('text-[var(--text-muted)]');
  expect(resolveSelectMenuDisplay(OPTIONS, 'missing')).toEqual({ label: '请选择', isPlaceholder: true });
  expect(resolveSelectMenuDisplay(OPTIONS, 'high')).toEqual({ label: '高', isPlaceholder: false });
});

it('禁用态由原生按钮拦截，闭合时不会渲染条目', () => {
  const html = renderToString(<SelectMenu {...defaults} disabled />);
  expect(html).toMatch(/<button\b[^>]*\sdisabled=""/);
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain('role="menuitemradio"');
});

it('菜单浮层消费当前 Portal 容器并跟随触发器宽度', () => {
  const props = menu();
  const container = {} as HTMLElement;
  setActiveHookRuntime({ useContext: <T,>(context: React.Context<T>) => {
    expect(context).toBe(PortalContainerContext);
    return container as T;
  } });
  try {
    const portal = findElementNode(DropdownMenu(props), (node) => node.type === RadixDropdown.Portal);
    expect(portal?.props.container).toBe(container);
    const content = findElementNode(portal, (node) => node.type === RadixDropdown.Content);
    expect(content?.props.className).toContain(SELECT_MENU_CONTENT_CLASS);
    expect(SELECT_MENU_CONTENT_CLASS).toContain('var(--radix-dropdown-menu-trigger-width)');
    expect(content?.props.side).toBe('bottom');
  } finally {
    setActiveHookRuntime(null);
  }
});

it('所有选项都可读，只有当前项被标记选中', () => {
  const items = optionsOf(menu());
  expect(items.map((item) => item.title)).toEqual(OPTIONS.map((option) => option.label));
  expect(items.filter((item) => item.selected).map((item) => item.title)).toEqual(['中']);
  expect(DropdownItem(items[1])).toMatchObject({ props: { role: 'menuitemradio', 'aria-checked': true } });
});

it('选中可用新值时回调，禁用项和当前项不回调', () => {
  const onValueChange = vi.fn();
  const items = optionsOf(menu({ onValueChange }));
  expect(items[3]?.disabled).toBe(true);
  items[3].onSelect();
  items[1].onSelect();
  expect(onValueChange).not.toHaveBeenCalled();
  items[2].onSelect();
  expect(onValueChange).toHaveBeenCalledExactlyOnceWith('high');
});

it('无选项时只显示简洁空态', () => {
  const props = menu({ options: [], value: '' });
  expect(optionsOf(props)).toEqual([]);
  expect(renderToString(<>{props.children}</>)).toContain('暂无可选项');
});

it('上下方向、回车与取消委托给 Radix', () => {
  const props = menu();
  expect(findElementNode(props.trigger, (node) => node.type === 'button')?.props.onKeyDown).toBeUndefined();
  const disabled = DropdownItem(optionsOf(props)[3]);
  expect(React.isValidElement(disabled) && disabled.type).toBe(RadixDropdown.Item);
  expect(disabled).toMatchObject({ props: { disabled: true } });
});

it('真实 React 渲染时触发器有可访问名，关闭时不泄露菜单内容', () => {
  const html = renderToString(<SelectMenu {...defaults} />);
  expect(html).toContain('aria-label="推理等级"');
  expect(html).toContain('aria-haspopup="menu"');
  expect(html).toContain('min-h-[32px]');
  expect(html).toContain('中');
  expect(html).not.toContain('已下线的档位');
});
