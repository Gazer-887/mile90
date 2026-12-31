import React, { type ComponentProps } from 'react';
import type * as ReactModule from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS, type EcosystemDoctorReport } from '@shared/desktop';
import { ModelSettingsPane } from '@renderer/components/settings/ModelSettingsPane';
import { SettingsOverlay, type SettingsOverlayProps } from '@renderer/components/settings/SettingsOverlay';
import { EcosystemDoctorPane } from '@renderer/components/settings/sections/EcosystemDoctorPane';
import { SettingsNavigation } from '@renderer/components/settings/sections/SettingsNavigation';
import { Button } from '@renderer/components/ui/Button';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async (importActual) => {
  const actual = await importActual<typeof ReactModule>();
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount<Props>(component: React.FC<Props>) {
  const hooks = createHookRuntime();
  cleanups.push(hooks.cleanupEffects);
  return (props: Props) => {
    setActiveHookRuntime(hooks.runtime);
    try {
      hooks.beginRender();
      const tree = component(props);
      if (tree instanceof Promise) throw new Error('无头夹具只支持同步组件');
      hooks.flushEffects();
      return tree;
    } finally {
      setActiveHookRuntime(null);
    }
  };
}

function installHost(bridge: object) {
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    jiushililu: bridge,
    matchMedia: () => new EventTarget(),
    setTimeout,
    clearTimeout,
  }));
}

const report: EcosystemDoctorReport = {
  checks: [
    { id: 'model', category: 'models', status: 'warn', title: '模型与供应商', summary: '尚未选择模型',
      detail: '测试细节 C:\\Users\\Example\\private，密钥 fixture-private-secret',
      fixAction: { label: '前往模型设置', targetSettingsSection: 'models' } },
    { id: 'mcp', category: 'mcp', status: 'error', title: '外部工具服务器', summary: '有一台服务器异常',
      fixAction: { label: '未知入口', targetSettingsSection: 'unknown' } },
    { id: 'hook', category: 'hooks', status: 'ok', title: '钩子', summary: '已检查' },
    { id: 'extension', category: 'extensions', status: 'ok', title: '技能、命令与插件', summary: '已检查' },
    { id: 'permission', category: 'permissions', status: 'ok', title: '权限与安全', summary: '已检查' },
    { id: 'environment', category: 'environment', status: 'ok', title: '运行环境与存储', summary: '已检查',
      fixAction: { label: '正常项无需跳转', targetSettingsSection: 'data' } },
  ],
};

const htmlOf = (tree: React.ReactNode) => renderToString(tree).replaceAll('<!-- -->', '');

function click(tree: React.ReactNode, attribute: string, value: string) {
  const control = findElementNode(tree, (element) => element.type === Button && element.props[attribute] === value);
  expect(control).not.toBeNull();
  expect(control?.props.disabled).not.toBe(true);
  expect(control?.props.loading).not.toBe(true);
  (control!.props.onClick as () => void)();
}

describe('设置中的生态医生', () => {
  it('从设置导航开启六域体检，复制真实计数并跳到模型设置', async () => {
    const response = Promise.withResolvers<EcosystemDoctorReport>();
    const runEcosystemDoctor = vi.fn(() => response.promise);
    const copyText = vi.fn().mockRejectedValueOnce(new Error('CLIPBOARD_TEST_DENIED')).mockResolvedValueOnce(undefined);
    const onSectionChange = vi.fn();
    const onUpdateSettings = vi.fn().mockResolvedValue(true);
    installHost({ runEcosystemDoctor, copyText });
    const props: SettingsOverlayProps = {
      open: true, initialSection: 'general', activeSessionId: 'current-session',
      settings: DEFAULT_HOST_APP_SETTINGS, providers: [], modelMetadata: [], appInfo: null,
      onUpdateSettings, onRefreshProviders: async () => {}, onRefreshModels: async () => {},
      onClose: vi.fn(), onSectionChange,
    };
    const renderOverlay = mount(SettingsOverlay);
    const nav = findElementNode(renderOverlay(props), (element) => element.type === SettingsNavigation);
    expect(nav).not.toBeNull();
    const navTree = mount(SettingsNavigation)(nav!.props as unknown as ComponentProps<typeof SettingsNavigation>);
    const entry = findElementNode(navTree, (element) => element.type === 'button' && htmlOf(element).includes('生态医生'));
    expect(entry).not.toBeNull();
    (entry!.props.onClick as () => void)();
    expect(onSectionChange).toHaveBeenCalledExactlyOnceWith('ecosystem-doctor');
    const activeOverlay = renderOverlay(props);
    const pane = findElementNode(activeOverlay, (element) => element.type === EcosystemDoctorPane);
    expect(pane?.props.sessionId).toBe('current-session');
    expect(htmlOf(<SettingsOverlay {...props} initialSection="ecosystem-doctor" />)).toMatch(/<h1[^>]*>生态医生<\/h1>/);

    const renderPane = mount(EcosystemDoctorPane);
    const paneProps = pane!.props as unknown as ComponentProps<typeof EcosystemDoctorPane>;
    expect(htmlOf(renderPane(paneProps))).toContain('正在体检…');
    expect(runEcosystemDoctor).toHaveBeenCalledExactlyOnceWith('current-session');
    response.resolve(report);
    await vi.waitFor(() => expect(htmlOf(renderPane(paneProps))).toContain('异常 1 项'));
    const view = renderPane(paneProps);
    const html = htmlOf(view);
    expect(html).toContain('正常 4 项');
    expect(html).toContain('需留意 1 项');
    expect([...html.matchAll(/data-doctor-category="([^"]+)"/g)].map((match) => match[1])).toEqual([
      'models', 'mcp', 'hooks', 'extensions', 'permissions', 'environment',
    ]);
    expect(html).toContain('尚未选择模型');
    expect(html).toContain('fixture-private-secret');
    expect(html).not.toMatch(/未知入口|正常项无需跳转/);
    click(view, 'data-testid', 'ecosystem-doctor-copy');
    await vi.waitFor(() => expect(htmlOf(renderPane(paneProps))).toContain('无法写入剪贴板，请重试复制。'));
    expect(htmlOf(renderPane(paneProps))).not.toMatch(/CLIPBOARD_TEST_DENIED|已复制诊断摘要/);
    click(renderPane(paneProps), 'data-testid', 'ecosystem-doctor-copy');
    await vi.waitFor(() => expect(htmlOf(renderPane(paneProps))).toContain('已复制诊断摘要'));
    expect(copyText).toHaveBeenCalledTimes(2);
    expect(copyText).toHaveBeenLastCalledWith([
      '生态医生 · 脱敏诊断摘要',
      '正常 4 项 · 需留意 1 项 · 异常 1 项',
      '模型与供应商：正常 0 项 · 需留意 1 项 · 异常 0 项',
      '外部工具服务器：正常 0 项 · 需留意 0 项 · 异常 1 项',
      '生命周期钩子：正常 1 项 · 需留意 0 项 · 异常 0 项',
      '技能、命令与插件：正常 1 项 · 需留意 0 项 · 异常 0 项',
      '权限与安全：正常 1 项 · 需留意 0 项 · 异常 0 项',
      '运行环境与存储：正常 1 项 · 需留意 0 项 · 异常 0 项',
    ].join('\n'));
    click(renderPane(paneProps), 'data-doctor-target', 'models');
    expect(onSectionChange.mock.calls).toEqual([['ecosystem-doctor'], ['models']]);
    const target = renderOverlay(props);
    expect(findElementNode(target, (element) => element.type === ModelSettingsPane)).not.toBeNull();
    expect(findElementNode(target, (element) => element.type === EcosystemDoctorPane)).toBeNull();
    expect(onUpdateSettings).not.toHaveBeenCalled();
  });

  it('失败后重新体检并区分空结果，旧宿主显示不可用', async () => {
    const runEcosystemDoctor = vi.fn()
      .mockRejectedValueOnce(new Error('INTERNAL_DOCTOR_ERROR'))
      .mockResolvedValueOnce({ checks: [] });
    installHost({ runEcosystemDoctor });
    const render = mount(EcosystemDoctorPane);
    const props = { onNavigateSection: vi.fn() };
    render(props);
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain('暂时无法取得体检结果'));
    expect(htmlOf(render(props))).not.toMatch(/INTERNAL_DOCTOR_ERROR|无检查结果|正常 0 项/);
    click(render(props), 'data-testid', 'ecosystem-doctor-rerun');
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain('本次体检没有返回检查结果'));
    expect(runEcosystemDoctor.mock.calls).toEqual([[undefined], [undefined]]);
    expect(htmlOf(render(props))).not.toContain('体检结果统计');

    installHost({});
    const renderOldHost = mount(EcosystemDoctorPane);
    renderOldHost(props);
    expect(htmlOf(renderOldHost(props))).toContain('当前版本暂不支持体检');
  });

  it('等待超时可重新体检，迟到回执不会覆盖新结果', async () => {
    vi.useFakeTimers();
    const stale = Promise.withResolvers<EcosystemDoctorReport>();
    const runEcosystemDoctor = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ checks: [] });
    installHost({ runEcosystemDoctor });
    const render = mount(EcosystemDoctorPane);
    const props = { onNavigateSection: vi.fn() };
    expect(htmlOf(render(props))).toContain('正在体检…');
    await vi.advanceTimersToNextTimerAsync();
    expect(htmlOf(render(props))).toContain('体检等待超时');
    click(render(props), 'data-testid', 'ecosystem-doctor-rerun');
    render(props);
    await vi.advanceTimersByTimeAsync(0);
    expect(htmlOf(render(props))).toContain('本次体检没有返回检查结果');
    expect(runEcosystemDoctor).toHaveBeenCalledTimes(2);
    stale.resolve(report);
    await vi.advanceTimersByTimeAsync(0);
    expect(htmlOf(render(props))).not.toContain('尚未选择模型');
    expect(htmlOf(render(props))).toContain('本次体检没有返回检查结果');
  });
});
