import React from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { SlidingIndicator } from '@renderer/components/ui/SlidingIndicator';
import { Tabs, resolveAdjacentTabValue, type TabsItem } from '@renderer/components/ui/Tabs';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';
import tabsSource from '../../src/renderer/src/components/ui/Tabs.tsx?raw';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async (importActual) => {
  const actual = await importActual<typeof React>();
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const ITEMS: TabsItem[] = [
  { value: 'overview', label: '概览' }, { value: 'feed', label: '留言板' }, { value: 'members', label: '成员' },
];
const defaults = { items: ITEMS, value: 'feed', onValueChange: () => undefined, ariaLabel: '团队看板视图' };

function mount(overrides: Partial<React.ComponentProps<typeof Tabs>> = {}) {
  const hooks = createHookRuntime();
  const props = { ...defaults, ...overrides };
  const focus = vi.fn();
  function render() {
    hooks.beginRender();
    setActiveHookRuntime(hooks.runtime);
    try {
      return Tabs({ ...props, onValueChange: (next) => { props.value = next; props.onValueChange(next); } });
    } finally {
      setActiveHookRuntime(null);
    }
  }
  const buttons = () => React.Children.toArray(findElementNode(render(), (node) => node.props.role === 'tablist')?.props.children as React.ReactNode)
    .filter((node): node is React.ReactElement<React.ComponentPropsWithRef<'button'>> => React.isValidElement(node) && node.type === 'button');
  for (const button of buttons()) {
    (button.props.ref as React.RefCallback<HTMLButtonElement>)({ focus: () => focus(button.props.value) } as HTMLButtonElement);
  }
  const press = (key: string) => {
    const onKeyDown = findElementNode(render(), (node) => node.props.role === 'tablist')?.props.onKeyDown as React.KeyboardEventHandler;
    const preventDefault = vi.fn();
    onKeyDown({ key, preventDefault } as unknown as React.KeyboardEvent);
    return preventDefault.mock.calls.length > 0;
  };
  return { render, buttons, focus, press };
}

it('页签条带可访问名、隐藏水平滚动条并消费横向滚轮', () => {
  const list = findElementNode(mount().render(), (node) => node.props.role === 'tablist');
  expect(list?.props).toMatchObject({ 'aria-label': '团队看板视图', 'aria-orientation': 'horizontal', onWheel: handleHorizontalWheel });
  for (const token of ['no-scrollbar-x', 'overflow-x-auto', 'relative', 'isolate']) expect(list?.props.className).toContain(token);
});

it('复用滑块指示器和控件级投影令牌', () => {
  const indicator = findElementNode(mount().render(), (node) => node.type === SlidingIndicator);
  expect(indicator?.props.className).toContain('shadow-[var(--shadow-control)]');
  expect(renderToString(<Tabs {...defaults} />)).toContain('aria-hidden="true"');
});

it('选中态、滑动锚点和完整标题跟随同一页签值', () => {
  const buttons = mount().buttons();
  expect(buttons.map((tab) => tab.props.title)).toEqual(ITEMS.map((item) => item.label));
  expect(buttons.map((tab) => tab.props['aria-selected'])).toEqual([false, true, false]);
  expect(buttons.filter((tab) => 'true' === Reflect.get(tab.props, 'data-sliding-active')).map((tab) => tab.props.value)).toEqual(['feed']);
  expect(buttons.every((tab) => tab.props.type === 'button')).toBe(true);
});

it('Tab 键进入当前页签，失效值时仍可以进入首项', () => {
  expect(mount().buttons().map((tab) => tab.props.tabIndex)).toEqual([-1, 0, -1]);
  const unknown = mount({ value: 'missing' }).buttons();
  expect(unknown.map((tab) => tab.props.tabIndex)).toEqual([0, -1, -1]);
  expect(unknown.some((tab) => tab.props['aria-selected'])).toBe(false);
});

it('点页签后回报真实页签值', () => {
  const onValueChange = vi.fn();
  const mounted = mount({ onValueChange });
  const members = mounted.buttons().find((tab) => tab.props.value === 'members');
  expect(members?.props.onClick).toBeTypeOf('function');
  members?.props.onClick?.({} as React.MouseEvent<HTMLButtonElement>);
  expect(onValueChange).toHaveBeenCalledExactlyOnceWith('members');
});

it('左右方向与首尾键更新选中页签，并将焦点移到同一页签', () => {
  const onValueChange = vi.fn();
  const mounted = mount({ value: 'overview', onValueChange });
  for (const [key, value] of [
    ['ArrowRight', 'feed'], ['ArrowLeft', 'overview'], ['ArrowLeft', 'members'], ['Home', 'overview'], ['End', 'members'],
  ]) {
    expect(mounted.press(key)).toBe(true);
    expect(onValueChange).toHaveBeenLastCalledWith(value);
    expect(mounted.focus).toHaveBeenLastCalledWith(value);
    expect(mounted.buttons().find((tab) => tab.props['aria-selected'])?.props.value).toBe(value);
  }
  expect(onValueChange).toHaveBeenCalledTimes(5);
});

it('非页签导航键保持原行为', () => {
  const onValueChange = vi.fn();
  const mounted = mount({ onValueChange });
  expect(mounted.press('ArrowDown')).toBe(false);
  expect(mounted.press('a')).toBe(false);
  expect(onValueChange).not.toHaveBeenCalled();
  expect(mounted.focus).not.toHaveBeenCalled();
});

it('装饰图标不替代页签文字', () => {
  const mounted = mount({ items: [{ value: 'graph', label: '关系图', icon: <span data-icon="network" /> }] });
  const tab = mounted.buttons()[0];
  expect(tab.props.title).toBe('关系图');
  expect(findElementNode(tab, (node) => node.props['aria-hidden'] === 'true')?.props.className).toContain('shrink-0');
});

it('空页签条可渲染，方向键无切换目标', () => {
  const mounted = mount({ items: [] });
  expect(findElementNode(mounted.render(), (node) => node.props.role === 'tablist')).not.toBeNull();
  expect(mounted.buttons()).toEqual([]);
  expect(resolveAdjacentTabValue([], '', 'ArrowRight')).toBeNull();
});

it('真实 React 输出含页签条、标签和滑块', () => {
  const html = renderToString(<Tabs {...defaults} />);
  for (const expected of ['role="tablist"', 'aria-label="团队看板视图"', '留言板', 'sliding-indicator']) expect(html).toContain(expected);
});

it('样式无硬编码颜色或原生滚动条覆写', () => {
  expect(tabsSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b|scrollbar-width|::-webkit-scrollbar/);
});
