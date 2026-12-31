import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import {
  FakeBrowserEnv,
  activeUnmounts,
  browserFixture,
  extractNodeText,
  findElements,
  mountReactTree,
} from './plan18-stage2-ui-harness';
import { ExternalCliProgressCard } from '../../src/renderer/src/components/chat/ExternalCliProgressCard';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import type { ExternalCliTaskSummary } from '../../src/shared/desktop.js';

afterEach(() => {
  while (activeUnmounts.length > 0) {
    activeUnmounts.pop()?.();
  }
  browserFixture.activeEnv = null;
  setActiveLocale('zh-CN');
});

function task(overrides: Partial<ExternalCliTaskSummary> = {}): ExternalCliTaskSummary {
  return {
    taskId: 'ext_1',
    profileId: 'claude',
    name: 'Claude Code',
    rolePreset: 'reviewer',
    mode: 'read_only',
    delivery: 'worker',
    status: 'running',
    startedAt: new Date(Date.now() - 3000).toISOString(),
    finishedAt: null,
    durationMs: 3000,
    worktreePath: null,
    branchName: null,
    externalSessionId: null,
    supportsResume: true,
    ptyId: null,
    usage: null,
    lastLine: 'building the answer',
    error: null,
    changedFilesCount: 0,
    ...overrides,
  };
}

function clickByText(tree: React.ReactNode, label: string): void {
  const button = findElements(
    tree,
    (element) => element.type === 'button' && extractNodeText(element).trim() === label,
  )[0];
  expect(button, `button ${label}`).toBeTruthy();
  (button!.props.onClick as () => void)();
}

describe('外援进度迷你卡', () => {
  it('展示外援名、状态、耗时、关键进度，并能看实况 / 停', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const onOpenLive = vi.fn();
    const onStop = vi.fn();
    const mounted = mountReactTree(
      <ExternalCliProgressCard task={task()} onOpenLive={onOpenLive} onStop={onStop} />,
    );
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const text = extractNodeText(mounted.tree);
    expect(text).toContain('外援进程');
    expect(text).toContain('Claude Code');
    expect(text).toContain('运行中');
    expect(text).toContain('building the answer');

    clickByText(mounted.tree, '看实况');
    expect(onOpenLive).toHaveBeenCalledWith('ext_1');
    clickByText(mounted.tree, '停');
    expect(onStop).toHaveBeenCalledWith('ext_1');
  });

  it('500ms 内连续更新被合并，到窗口后才刷新最后一帧', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const setterRef: { current: ((next: ExternalCliTaskSummary) => void) | null } = { current: null };
    const Wrapper = () => {
      const [current, set] = React.useState(task({ lastLine: 'first line' }));
      setterRef.current = set;
      return <ExternalCliProgressCard task={current} throttleMs={500} />;
    };
    const mounted = mountReactTree(<Wrapper />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('first line');

    setterRef.current?.(task({ lastLine: 'second line' }));
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('first line');
    expect(extractNodeText(mounted.tree)).not.toContain('second line');

    await new Promise((resolve) => setTimeout(resolve, 560));
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('second line');
  });

  it('已完成的任务不再显示停止，单次 tokens 来自任务摘要', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const onStop = vi.fn();
    const mounted = mountReactTree(
      <ExternalCliProgressCard
        task={task({
          status: 'completed',
          finishedAt: new Date().toISOString(),
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          lastLine: 'done',
        })}
        onStop={onStop}
      />,
    );
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const text = extractNodeText(mounted.tree);
    expect(text).toContain('已完成');
    expect(text).toContain('15 tokens');
    const stop = findElements(
      mounted.tree,
      (element) => element.type === 'button' && extractNodeText(element).trim() === '停',
    );
    expect(stop).toHaveLength(0);
  });

  it('F09: handoff 完成工作树任务保留变更汇总且可点击关闭（知道了）', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const onDismiss = vi.fn();
    const mounted = mountReactTree(
      <ExternalCliProgressCard
        task={task({
          delivery: 'handoff',
          mode: 'worktree',
          status: 'completed',
          changedFilesCount: 3,
          lastLine: null,
        })}
        onDismiss={onDismiss}
      />,
    );
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const text = extractNodeText(mounted.tree);
    expect(text).toContain('已完成 · 3 个变更文件');
    clickByText(mounted.tree, '知道了');
    expect(onDismiss).toHaveBeenCalledWith('ext_1');
  });
});