import type * as React from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index';
import { ChartView } from '../../src/renderer/src/components/genui/Charts';
import { EMPTY_INTERACTION_STATE, type GenuiActionContext } from '../../src/renderer/src/components/genui/RenderNode';
import { createHookRuntime, findElementNode, setActiveHookRuntime, type HookRuntime } from '../renderer-runtime/_helpers/headless-react-harness';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof React>();
  const { createMockedReactModule } = await import('../renderer-runtime/_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

it('语言订阅更新已显示的图表提示，并保留选中状态和动作载荷', () => {
  const previous = getLocale();
  const hooks = createHookRuntime();
  const onAction = vi.fn();
  const ctx: GenuiActionContext = {
    state: EMPTY_INTERACTION_STATE,
    registry: { members: new Map() },
    blockId: 'chart-locale-test',
    onAction,
    setField: () => undefined,
    setAnswer: () => undefined,
    toggleMulti: () => undefined,
    lock: () => undefined,
    resetGroups: () => undefined,
    setCellEdit: () => undefined,
  };
  const node = {
    kind: 'bars', action: 'select-data',
    series: [
      { data: [{ label: '原始项目', value: 1 }, { label: '其他项目', value: 3 }] },
      { label: '原始系列', data: [{ label: '原始项目', value: 2 }] },
    ],
  };
  let tree: ReturnType<typeof ChartView> = null;
  let unsubscribe: (() => void) | undefined;
  const onLocaleChange = vi.fn(() => renderChart());
  const useSyncExternalStore: HookRuntime['useSyncExternalStore'] = (subscribe, getSnapshot) => {
    unsubscribe ??= subscribe(onLocaleChange);
    return getSnapshot();
  };

  function renderChart() {
    hooks.beginRender();
    setActiveHookRuntime({ ...hooks.runtime, useSyncExternalStore });
    try {
      tree = ChartView({ node, ctx });
    } finally {
      setActiveHookRuntime(null);
    }
  }

  try {
    setActiveLocale('zh-CN');
    renderChart();
    const bar = findElementNode(tree, (element) => element.type === 'rect');
    expect(bar).not.toBeNull();
    (bar!.props.onMouseEnter as () => void)();
    (bar!.props.onClick as () => void)();
    renderChart();
    expect(renderToString(tree as React.ReactNode)).toContain('系列 1：');
    expect(onAction).toHaveBeenCalledTimes(1);

    setActiveLocale('en-US');
    expect(onLocaleChange).toHaveBeenCalledTimes(1);
    const html = renderToString(tree as React.ReactNode);
    expect(html).toContain('Series 1:');
    expect(html).not.toContain('系列 1：');
    expect(html).toContain('原始系列:');
    expect(html).toContain('原始项目');
    expect(html).toContain('opacity="0.45"');

    const englishBar = findElementNode(tree, (element) => element.type === 'rect');
    (englishBar!.props.onClick as () => void)();
    const payload = {
      type: 'chart', kind: 'bars',
      selection: [
        { series: '系列 1', label: '原始项目', value: 1 },
        { series: '原始系列', label: '原始项目', value: 2 },
      ],
    };
    expect(onAction.mock.calls).toEqual([['select-data', payload], ['select-data', payload]]);
  } finally {
    unsubscribe?.();
    setActiveLocale(previous);
  }
});
