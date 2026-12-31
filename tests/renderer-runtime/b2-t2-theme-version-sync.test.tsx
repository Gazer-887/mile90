import { activeUnmounts, browserFixture, FakeBrowserEnv, mountReactTree } from './plan18-stage2-ui-harness';
import React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '@renderer/types/bridge';
import { applyAppearanceSettings } from '@renderer/hooks/useThemeAndWindowSync';
import { TerminalPane } from '@renderer/components/workbench/TerminalPane';
import { DetachedWorkbenchWindow } from '@renderer/components/workbench/DetachedWorkbenchWindow';
import { DetachedConversationWindow } from '@renderer/components/chat/DetachedConversationWindow';
import {
  __resetEffectiveThemeVersionForTests, getEffectiveThemeVersion, subscribeEffectiveThemeVersion,
} from '@renderer/utils/theme-version';

const terminals = vi.hoisted(() => [] as Array<{ theme?: { background?: string; foreground?: string } }>);
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    constructor(public options: { theme?: { background?: string; foreground?: string } }) {
      terminals.push(options);
    }
    open() {}
    loadAddon() {}
    dispose() {}
    focus() {}
    onData() { return { dispose() {} }; }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));

beforeEach(() => {
  __resetEffectiveThemeVersionForTests();
  terminals.length = 0;
});

function appearance(surfaceColor = '#efe9dd', foregroundColor = '#302820') {
  return {
    ...DEFAULT_APP_SETTINGS, theme: 'light' as const,
    customTheme: { ...DEFAULT_APP_SETTINGS.customTheme, enabled: true, surfaceColor, foregroundColor },
  };
}

function install(bridge: Record<string, unknown> = {}) {
  const env = new FakeBrowserEnv(bridge, '?windowId=win_test&theme=custom&baseTheme=dark');
  browserFixture.activeEnv = env;
  const values = new Map<string, string>([['--bg-window-frame', '#eeeeee']]);
  const root = document.documentElement;
  Object.assign(root.style, {
    backgroundColor: '#ffffff',
    setProperty: (key: string, value: string) => values.set(key, value),
    removeProperty: (key: string) => values.delete(key),
    getPropertyValue: (key: string) => values.get(key) ?? '',
  });
  Object.assign(document, { querySelector: () => null });
  Object.assign(window, { getComputedStyle: () => root.style });
  return { env, root };
}

it('浅色模式仅换自定义底色与前景色，已挂载终端立即重读 CSS 且不重建 PTY', async () => {
  const subscribe = vi.fn(() => () => {});
  const { env, root } = install({ listSessions: async () => [], workbenchPtySubscribe: subscribe, workbenchPtyResize: async () => {} });
  const apply = (settings: ReturnType<typeof appearance>) =>
    applyAppearanceSettings(root, settings, { resolvedBaseTheme: 'light' });
  apply(appearance());
  expect(root.dataset.themeVersion).toBe('1');
  const mounted = mountReactTree(
    <TerminalPane sessionId="s" workspaceRoot="F:/workspace" themeMode="light" tabId="tab" ptyId="pty" />,
  );
  activeUnmounts.push(() => mounted.unmount());
  await mounted.settle(env);
  expect(terminals[0]?.theme).toMatchObject({ background: '#efe9dd', foreground: '#302820' });
  const observed: string[] = [];
  const stop = subscribeEffectiveThemeVersion(() => observed.push(root.style.getPropertyValue('--custom-fg')));
  apply(appearance('#e2ece9', '#123456'));
  expect(observed).toEqual(['#123456']);
  expect(getEffectiveThemeVersion()).toBe(2);
  expect(root.dataset.themeVersion).toBe('2');
  expect(terminals[0]?.theme).toMatchObject({ background: '#e2ece9', foreground: '#123456' });
  apply(appearance('#e2ece9', '#123456'));
  expect(getEffectiveThemeVersion()).toBe(2);
  expect(observed).toHaveLength(1);
  expect(terminals).toHaveLength(1);
  expect(subscribe).toHaveBeenCalledTimes(1);
  stop();
});

it('非文档根（如外观预览容器）调用 applyAppearanceSettings 不污染全局版本，随后主根同签名仍刷新终端', async () => {
  const subscribe = vi.fn(() => () => {});
  const { env, root } = install({ listSessions: async () => [], workbenchPtySubscribe: subscribe, workbenchPtyResize: async () => {} });
  applyAppearanceSettings(root, appearance('#efe9dd', '#302820'), { resolvedBaseTheme: 'light' });
  const mounted = mountReactTree(
    <TerminalPane sessionId="s" workspaceRoot="F:/workspace" themeMode="light" tabId="tab" ptyId="pty" />,
  );
  activeUnmounts.push(() => mounted.unmount());
  await mounted.settle(env);
  expect(root.dataset.themeVersion).toBe('1');
  const beforePreviewTheme = terminals[0]?.theme;
  const beforePreviewBg = terminals[0]?.theme?.background;

  const previewRoot = document.createElement('div');
  applyAppearanceSettings(previewRoot, appearance('#abcdef', '#111111'), { resolvedBaseTheme: 'light' });
  expect(getEffectiveThemeVersion()).toBe(1);
  expect(root.dataset.themeVersion).toBe('1');
  expect(previewRoot.dataset.themeVersion).toBeUndefined();
  expect(terminals[0]?.theme).toBe(beforePreviewTheme);

  applyAppearanceSettings(root, appearance('#abcdef', '#111111'), { resolvedBaseTheme: 'light' });
  expect(getEffectiveThemeVersion()).toBe(2);
  expect(root.dataset.themeVersion).toBe('2');
  expect(terminals[0]?.theme?.background).toBe('#abcdef');
  expect(terminals[0]?.theme?.background).not.toBe(beforePreviewBg);
  expect(terminals).toHaveLength(1);
  expect(subscribe).toHaveBeenCalledTimes(1);
});

it('相同生效设置不跳号，系统基底变化会通知，单个监听器抛错不阻断后续通知', () => {
  const { root } = install();
  const listener = vi.fn();
  subscribeEffectiveThemeVersion(() => { throw new Error('fixture'); });
  const stop = subscribeEffectiveThemeVersion(listener);
  for (const resolvedBaseTheme of ['light', 'light', 'dark'] as const) {
    applyAppearanceSettings(root, { ...appearance(), theme: 'system' }, { resolvedBaseTheme });
  }
  expect(listener).toHaveBeenCalledTimes(2);
  expect(root.dataset.themeVersion).toBe('2');
  stop();
  applyAppearanceSettings(root, appearance(), { resolvedBaseTheme: 'light' });
  expect(listener).toHaveBeenCalledTimes(2);
});

it.each(['工作台', '对话'])('独立%s窗先按 URL 设首帧，再响应外观广播并跟帧更新标题栏', async kind => {
  let refresh: (() => void) | undefined;
  let current = appearance();
  const overlay = vi.fn(async () => {});
  const { env, root } = install({
    getSettings: async () => current,
    onThemeSettingsChanged: (listener: () => void) => {
      refresh = listener;
      return () => { refresh = undefined; };
    },
    setTitleBarOverlayColors: overlay,
  });
  const mounted = mountReactTree(kind === '对话' ? <DetachedConversationWindow /> : <DetachedWorkbenchWindow />);
  activeUnmounts.push(() => mounted.unmount());
  expect(root.dataset).toMatchObject({ theme: 'custom', baseTheme: 'dark', pack: 'neutral' });
  await mounted.settle(env);
  expect(root.dataset.themeVersion).toBe('1');
  expect(root.style.getPropertyValue('--custom-surface-base')).toBe('#efe9dd');
  expect(overlay).toHaveBeenCalledTimes(2);
  current = appearance('#e2ece9', '#123456');
  expect(refresh).toBeTypeOf('function');
  refresh!();
  await mounted.settle(env);
  expect(root.dataset).toMatchObject({ theme: 'custom', baseTheme: 'light', themeVersion: '2' });
  expect(root.style.getPropertyValue('--custom-surface-base')).toBe('#e2ece9');
  expect(root.style.getPropertyValue('--custom-fg')).toBe('#123456');
  expect(overlay).toHaveBeenCalledTimes(4);
  refresh!();
  await vi.waitFor(() => expect(overlay).toHaveBeenCalledTimes(5));
  expect(env.rafCallbacks.size).toBeGreaterThan(0);
  mounted.unmount();
  env.flushRaf();
  expect(overlay).toHaveBeenCalledTimes(5);
  expect(refresh).toBeUndefined();
});
