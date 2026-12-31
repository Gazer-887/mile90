import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';

import React from 'react';
import { expect, it, vi } from 'vitest';
import { SessionTimerBar } from '../../src/renderer/src/components/chat/SessionTimerBar';

const stamp = '2026-12-04T00:00:00.000Z';

function mount(over: Partial<Parameters<typeof SessionTimerBar>[0]['timers']> = {}) {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const cancel = vi.fn(async () => undefined);
  const wakeNow = vi.fn(async () => undefined);
  const timers = {
    available: true,
    pending: {
      id: 'st_1', sessionId: 'sess_1', prompt: '回来看构建结果',
      reason: '等 CI 跑完', fireAt: stamp, status: 'pending' as const,
    },
    remainingSeconds: 125,
    busy: false,
    cancel,
    wakeNow,
    refresh: vi.fn(async () => undefined),
    ...over,
  };
  const mounted = mountReactTree(<SessionTimerBar timers={timers} />);
  activeUnmounts.push(mounted.unmount);
  return { mounted, timers, cancel, wakeNow };
}

const buttonByText = (tree: React.ReactNode, label: string) =>
  findElements(tree, (element) => element.type === 'button' &&
    extractNodeText(element.props.children as React.ReactNode) === label)[0];

it('有定时器时显示剩余时间与理由，两个动作各发一次请求', () => {
  const { mounted, cancel, wakeNow } = mount();
  const text = extractNodeText(mounted.tree);
  expect(text).toContain('2 分 5 秒后唤醒');
  expect(text).toContain('等 CI 跑完');
  expect(text).not.toContain('st_1');

  const wake = buttonByText(mounted.tree, '立即唤醒');
  expect(wake).toBeDefined();
  (wake.props.onClick as () => void)();
  expect(wakeNow).toHaveBeenCalledTimes(1);

  const cancelButton = buttonByText(mounted.tree, '取消');
  (cancelButton.props.onClick as () => void)();
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('没有待触发定时器或宿主不支持时整条不渲染（平时不占输入台上方空间）', () => {
  expect(extractNodeText(mount({ pending: null }).mounted.tree)).toBe('');
  expect(extractNodeText(mount({ available: false }).mounted.tree)).toBe('');
});

it('忙碌时两个按钮都禁用并标 aria-busy；到点显示「即将唤醒」', () => {
  const busy = mount({ busy: true, remainingSeconds: 0 });
  const text = extractNodeText(busy.mounted.tree);
  expect(text).toContain('即将唤醒');
  for (const label of ['立即唤醒', '取消']) {
    const button = buttonByText(busy.mounted.tree, label);
    expect(button.props.disabled).toBe(true);
    if (label === '立即唤醒') expect(button.props['aria-busy']).toBe(true);
  }
});

it('没有理由时只显示时间，不留空的「·」尾巴', () => {
  const { mounted } = mount({
    pending: { id: 'st_2', sessionId: 's', prompt: '  ', reason: null, fireAt: stamp, status: 'pending' },
    remainingSeconds: 45,
  });
  const text = extractNodeText(mounted.tree);
  expect(text).toContain('45 秒后唤醒');
  expect(text).not.toContain('·');
});

it('长理由截断不撑破：给 title 留全文，容器限宽', () => {
  const long = '因为构建还在跑，而且我需要等它跑完再决定下一步要不要改配置';
  const { mounted } = mount({
    pending: { id: 'st_3', sessionId: 's', prompt: long, reason: long, fireAt: stamp, status: 'pending' },
  });
  const paragraph = findElements(mounted.tree, (element) => element.type === 'p')[0];
  expect(String(paragraph.props.className)).toContain('truncate');
  expect(String(paragraph.props.className)).toContain('min-w-0');
  expect(paragraph.props.title).toBe(long);
});
