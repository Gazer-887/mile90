import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements,
  makeMessage, makeTurn, mountReactTree,
} from './plan18-stage2-ui-harness';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TimelineList } from '../../src/renderer/src/components/chat/TimelineList';
import { BehaviorSettingsPane } from '../../src/renderer/src/components/settings/sections/BehaviorSettingsPane';
import { persistSettingsOrThrow, retryCommandDirect, sanitizeSettings } from '../../src/renderer/src/services/host-bridge';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettingsPatch, type RetryCommandDirectResult } from '../../src/shared/desktop';

function button(mounted: ReturnType<typeof mountReactTree>, label: string, role?: string) {
  const matches = findElements(mounted.tree, (element) => element.type === 'button' &&
    (!role || element.props.role === role) &&
    (element.props['aria-label'] === label || extractNodeText(element.props.children as React.ReactNode) === label));
  expect(matches, label).toHaveLength(1);
  return matches[0]! as React.ReactElement<React.ButtonHTMLAttributes<HTMLButtonElement>>;
}

describe('命令沙箱设置与直跑重试', () => {
  it('旧设置默认使用工作区沙箱，两个选项都立即写回宿主', async () => {
    let stored = sanitizeSettings({});
    const updateSettings = vi.fn(async (patch: AppSettingsPatch) => {
      stored = sanitizeSettings({ ...stored, commandSandboxMode: patch.commandSandboxMode ?? stored.commandSandboxMode });
      return stored;
    });
    const env = new FakeBrowserEnv({ updateSettings });
    browserFixture.activeEnv = env;
    const Pane = () => {
      const [settings, setSettings] = React.useState(stored);
      return <BehaviorSettingsPane settings={settings} updateSettingsLatest={async (update) => {
        setSettings(await persistSettingsOrThrow(update(stored), stored));
        return true;
      }} />;
    };
    const mounted = mountReactTree(<Pane />);
    activeUnmounts.push(mounted.unmount);
    const choose = async (label: string) => {
      (button(mounted, '命令执行沙箱').props.onClick as () => void)();
      mounted.flush();
      (button(mounted, label, 'menuitem').props.onClick as () => void)();
      await mounted.settle(env);
    };

    expect(DEFAULT_HOST_APP_SETTINGS.commandSandboxMode).toBe('workspace');
    expect(extractNodeText(button(mounted, '命令执行沙箱').props.children)).toContain('工作区沙箱（默认）');
    await choose('直跑兼容');
    expect(updateSettings).toHaveBeenNthCalledWith(1, expect.objectContaining({ commandSandboxMode: 'direct' }));
    expect(extractNodeText(button(mounted, '命令执行沙箱').props.children)).toContain('直跑兼容');
    await persistSettingsOrThrow({ ...stored, fontSize: 18 }, stored);
    expect(updateSettings.mock.calls[1]?.[0]).not.toHaveProperty('commandSandboxMode');
    expect(stored.commandSandboxMode).toBe('direct');
    await choose('工作区沙箱（默认）');
    expect(updateSettings).toHaveBeenNthCalledWith(3, expect.objectContaining({ commandSandboxMode: 'workspace' }));
    expect(stored.commandSandboxMode).toBe('workspace');
  });

  it('展开完成轮次后露出被拦命令，只把会话与消息 ID 交给宿主并回显结果', async () => {
    const { promise, resolve } = Promise.withResolvers<RetryCommandDirectResult>();
    const invoke = vi.fn(() => promise);
    const env = new FakeBrowserEnv({ retryCommandDirect: invoke });
    browserFixture.activeEnv = env;
    const turn = makeTurn('turn', 'session');
    const output = { ok: false, sandboxed: true, sandboxMode: 'workspace', sandboxBlocked: true };
    const blocked = makeMessage({
      id: 'blocked', sessionId: 'session', turnId: turn.id, role: 'tool', toolName: 'run_command',
      content: JSON.stringify({ phase: 'result', toolName: 'run_command', input: { command: 'echo blocked' }, output }),
    });
    const ordinary = { ...blocked, id: 'ordinary', content: JSON.stringify({ output: { ...output, sandboxBlocked: false } }) };
    const mounted = mountReactTree(<TimelineList sessionId="session" turns={[turn]}
      messages={[blocked, ordinary]} fileChanges={[]} approvalAudits={[]}
      onOpenFileDiff={vi.fn()} onRetryCommandDirect={retryCommandDirect} />);
    activeUnmounts.push(mounted.unmount);

    expect(extractNodeText(mounted.tree)).toContain('工作区沙箱拦截');
    expect(extractNodeText(mounted.tree)).not.toContain('直跑重试（仅本次）');
    const [processToggle] = findElements(mounted.tree, (element) => element.type === 'button' &&
      element.props['aria-expanded'] === false && extractNodeText(element.props.children as React.ReactNode).includes('工作区沙箱拦截'));
    expect(processToggle).toBeDefined();
    (processToggle!.props.onClick as () => void)();
    const retry = button(mounted, '直跑重试（仅本次）');
    expect(retry.props.disabled).not.toBe(true);
    (retry.props.onClick as () => void)();
    mounted.flush();
    expect(invoke).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session', messageId: 'blocked' });
    expect(button(mounted, '正在直跑重试…').props.disabled).toBe(true);
    resolve({ ok: true, output: '直接运行的输出', exitCode: 0, stdout: '直接运行的输出', stderr: '', durationMs: 12, sandboxed: false, sandboxMode: 'direct' });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('直接运行的输出');
    expect(extractNodeText(mounted.tree)).toContain('退出码 0');
  });
});
