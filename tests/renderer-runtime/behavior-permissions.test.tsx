import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import { persistSettingsOrThrow, sanitizeSettings } from '../../src/renderer/src/services/host-bridge';
import {
  DEFAULT_BROWSER_SETTINGS,
  DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
  DEFAULT_EXTERNAL_CLI_SETTINGS,
  DEFAULT_HOST_APP_SETTINGS,
  type AppSettings,
  type AppSettingsPatch,
} from '../../src/shared/desktop';

const project = {
  id: 'project',
  name: '资料项目',
  rootPath: 'F:/Projects/Notes',
  createdAt: '',
  updatedAt: '',
};

function mountBehaviorSettings(initial: Partial<AppSettings> = DEFAULT_HOST_APP_SETTINGS) {
  let stored = sanitizeSettings(initial);
  const updateSettings = vi.fn(async (patch: AppSettingsPatch) => {
    if (patch.permanentExternalRoots?.some(({ path }) => path === 'F:/')) {
      throw new Error('不能永久放行盘符根目录。');
    }
    const merged = { ...stored, ...patch, customTheme: { ...stored.customTheme, ...patch.customTheme } };
    stored = {
      ...merged,
      autoCompact: patch.autoCompact ? { ...stored.autoCompact, ...patch.autoCompact } : stored.autoCompact,
      browser: patch.browser ? { ...DEFAULT_BROWSER_SETTINGS, ...stored.browser, ...patch.browser } : stored.browser,
      desktopAutomation: patch.desktopAutomation
        ? { ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, ...stored.desktopAutomation, ...patch.desktopAutomation }
        : stored.desktopAutomation,
      externalCli: patch.externalCli
        ? { ...DEFAULT_EXTERNAL_CLI_SETTINGS, ...stored.externalCli, ...patch.externalCli }
        : stored.externalCli,
    };
    return stored;
  });
  const pickDirectory = vi.fn();
  const env = new FakeBrowserEnv({ pickDirectory, updateSettings });
  browserFixture.activeEnv = env;

  const SettingsFixture = () => {
    const [settings, setSettings] = React.useState(() => stored);
    const [error, setError] = React.useState<unknown>(null);
    return (
      <SettingsOverlay
        open
        initialSection="agents-behavior"
        settings={settings}
        settingsError={error}
        onUpdateSettings={async (next) => {
          setError(null);
          try {
            setSettings(await persistSettingsOrThrow(next, stored));
            return true;
          } catch (err) {
            setError(err);
            return false;
          }
        }}
        providers={[]}
        modelMetadata={[]}
        appInfo={null}
        projects={[project]}
        onRefreshProviders={async () => undefined}
        onRefreshModels={async () => undefined}
        onClose={() => undefined}
      />
    );
  };

  const mounted = mountReactTree(<SettingsFixture />);
  activeUnmounts.push(mounted.unmount);

  const find = (label: string, role?: string) => findElements(mounted.tree, (element) =>
    element.type === 'button' && (!role || element.props.role === role) &&
    (element.props['aria-label'] === label || extractNodeText(element.props.children as React.ReactNode) === label),
  );
  const button = (label: string, role?: string) => {
    const matches = find(label, role);
    expect(matches, label).toHaveLength(1);
    return matches[0]!;
  };
  const click = (label: string, role?: string) => {
    const trigger = button(label, role);
    expect(trigger.props.disabled).not.toBe(true);
    (trigger.props.onClick as () => void)();
    mounted.flush();
  };
  const input = (label: string) => {
    const matches = findElements(mounted.tree, element =>
      element.type === 'input' && element.props['aria-label'] === label,
    );
    expect(matches, label).toHaveLength(1);
    return matches[0]!;
  };
  const changeInput = (label: string, value: string) => {
    (input(label).props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
    mounted.flush();
  };
  const blurInput = (label: string) => {
    (input(label).props.onBlur as () => void)();
    mounted.flush();
  };
  return {
    button, click, find, input, changeInput, blurInput, pickDirectory, updateSettings,
    settle: () => mounted.settle(env),
    get stored() { return stored; },
    inlineErrors: () => findElements(mounted.tree, (element) =>
      element.type === 'p' && element.props.role === 'alert',
    ).map(extractNodeText),
    statusMessages: () => findElements(mounted.tree, (element) =>
      typeof element.type === 'string' && element.props.role === 'status',
    ).map(extractNodeText),
    textMatches: (text: string) => findElements(mounted.tree, element =>
      typeof element.type === 'string' && extractNodeText(element.props.children as React.ReactNode) === text,
    ),
  };
}

describe('行为与工具的压缩设置', () => {
  it('总开关联动禁用子项，局部保存保留其他压缩字段与设置', async () => {
    const ui = mountBehaviorSettings();
    expect(ui.button('自动上下文压缩', 'switch').props['aria-checked']).toBe(true);
    expect(ui.button('剪枝旧工具输出', 'switch').props.disabled).not.toBe(true);
    expect(ui.updateSettings).not.toHaveBeenCalled();

    ui.click('自动上下文压缩', 'switch');
    await ui.settle();
    expect(ui.button('剪枝旧工具输出', 'switch').props.disabled).toBe(true);
    expect(ui.button('后台预压缩', 'switch').props.disabled).toBe(true);
    expect(ui.input('自动压缩 Token 软上限').props.disabled).toBe(true);
    expect(ui.stored.autoCompact).toEqual({ enabled: false, thresholdRatio: 0.8, softTokenCap: null, prune: true, background: true });
    expect(ui.updateSettings.mock.calls[0]?.[0].autoCompact).toEqual({ enabled: false, thresholdRatio: 0.8, softTokenCap: null, prune: true, background: true });

    ui.click('自动上下文压缩', 'switch');
    await ui.settle();
    expect(ui.button('剪枝旧工具输出', 'switch').props.disabled).not.toBe(true);
    ui.click('剪枝旧工具输出', 'switch');
    await ui.settle();
    expect(ui.stored.autoCompact).toEqual({ enabled: true, thresholdRatio: 0.8, softTokenCap: null, prune: false, background: true });
    expect(ui.updateSettings.mock.calls[2]?.[0].autoCompact).toEqual({ enabled: true, thresholdRatio: 0.8, softTokenCap: null, prune: false, background: true });
    expect(ui.stored.fontSize).toBe(DEFAULT_HOST_APP_SETTINGS.fontSize);
  });

  it('非法软上限不写入，保存失败显示错误并保留宿主原值', async () => {
    const ui = mountBehaviorSettings();
    ui.changeInput('自动压缩 Token 软上限', '3999');
    ui.blurInput('自动压缩 Token 软上限');
    await ui.settle();
    expect(ui.updateSettings).not.toHaveBeenCalled();
    expect(ui.stored.autoCompact.softTokenCap).toBeNull();
    expect(ui.textMatches('至少 4,000，可留空。')).toHaveLength(1);

    ui.changeInput('自动压缩 Token 软上限', '8000');
    ui.updateSettings.mockRejectedValueOnce(new Error('模拟保存失败'));
    ui.blurInput('自动压缩 Token 软上限');
    await ui.settle();
    expect(ui.updateSettings).toHaveBeenCalledTimes(1);
    expect(ui.updateSettings.mock.calls[0]?.[0].autoCompact).toEqual({ enabled: true, thresholdRatio: 0.8, softTokenCap: 8000, prune: true, background: true });
    expect(ui.stored.autoCompact.softTokenCap).toBeNull();
    expect([...ui.inlineErrors(), ...ui.statusMessages()].some(text => text.length > 0)).toBe(true);
    expect(ui.input('自动压缩 Token 软上限').props.value).toBe('');
  });
});

describe('行为与工具的路径权限', () => {
  it('迁移旧目录为只读，经设置下拉切为读写，移除后不把旧路径写回', async () => {
    const ui = mountBehaviorSettings({ extraRoots: ['F:/Legacy'] });
    expect(ui.button('目录权限 F:/Legacy').props.title).toBe('只读');
    expect(ui.updateSettings).not.toHaveBeenCalled();

    ui.click('目录权限 F:/Legacy');
    ui.click('读写', 'menuitem');
    await ui.settle();
    expect(ui.updateSettings).toHaveBeenCalledTimes(1);
    expect(ui.button('目录权限 F:/Legacy').props.title).toBe('读写');
    expect(ui.stored.permanentExternalRoots).toEqual([{ path: 'F:/Legacy', access: 'rw' }]);

    ui.click('移除目录 F:/Legacy');
    await ui.settle();
    expect(ui.updateSettings).toHaveBeenCalledTimes(2);
    expect(ui.updateSettings.mock.calls[1]?.[0].permanentExternalRoots).toEqual([]);
    expect(ui.stored.permanentExternalRoots).toEqual([]);
    expect(ui.find('目录权限 F:/Legacy')).toHaveLength(0);
    expect(ui.stored.extraRoots).toEqual(['F:/Legacy']);
    for (const [patch] of ui.updateSettings.mock.calls) expect(patch).not.toHaveProperty('extraRoots');
  });

  it('从目录选择框和已有项目添加，宿主拒绝就地显示且可以重试', async () => {
    const ui = mountBehaviorSettings();
    ui.pickDirectory.mockResolvedValueOnce({ canceled: true, path: null });
    ui.click('添加目录');
    await ui.settle();
    expect(ui.pickDirectory).toHaveBeenCalledTimes(1);
    expect(ui.updateSettings).not.toHaveBeenCalled();

    ui.pickDirectory.mockResolvedValueOnce({ canceled: false, path: 'F:/' });
    ui.click('添加目录');
    await ui.settle();
    expect(ui.updateSettings.mock.calls[0]?.[0].permanentExternalRoots).toEqual([{ path: 'F:/', access: 'ro' }]);
    expect(ui.inlineErrors()).toEqual(['不能永久放行盘符根目录。']);
    expect(ui.stored.permanentExternalRoots).toEqual([]);
    expect(ui.find('目录权限 F:/')).toHaveLength(0);

    ui.pickDirectory.mockResolvedValueOnce({ canceled: false, path: 'F:/Books' });
    ui.click('添加目录');
    ui.click('从已有项目添加');
    ui.click('资料项目F:/Projects/Notes', 'menuitem');
    await ui.settle();
    expect(ui.inlineErrors()).toEqual([]);
    expect(ui.stored.permanentExternalRoots).toHaveLength(2);
    expect(ui.stored.permanentExternalRoots).toEqual(expect.arrayContaining([
      { path: 'F:/Books', access: 'ro' }, { path: project.rootPath, access: 'ro' },
    ]));
    expect(ui.button('已有项目均已加入').props.disabled).toBe(true);
  });

  it('严格审批与两类保护目录各自保存，连续操作保留其他权限', async () => {
    const ui = mountBehaviorSettings({ permanentExternalRoots: [{ path: 'F:/Public', access: 'rw' }] });
    expect(ui.button('严格外部读取审批').props['aria-checked']).toBe(false);
    ui.pickDirectory.mockResolvedValueOnce({ canceled: false, path: 'F:/Private' });
    ui.click('添加高敏目录');
    ui.click('严格外部读取审批');
    await ui.settle();
    expect(ui.button('严格外部读取审批').props['aria-checked']).toBe(true);
    expect(ui.stored.sensitivePaths).toEqual(['F:/Private']);

    ui.pickDirectory.mockResolvedValueOnce({ canceled: false, path: 'F:/Blocked' });
    ui.click('添加禁用目录');
    await ui.settle();
    expect(ui.stored.deniedPaths).toEqual(['F:/Blocked']);
    ui.click('移除高敏目录 F:/Private');
    ui.click('移除禁用目录 F:/Blocked');
    await ui.settle();
    expect(ui.stored.sensitivePaths).toEqual([]);
    expect(ui.stored.deniedPaths).toEqual([]);
    expect(ui.find('移除高敏目录 F:/Private')).toHaveLength(0);
    expect(ui.find('移除禁用目录 F:/Blocked')).toHaveLength(0);
    expect(ui.stored.strictExternalReadApproval).toBe(true);
    expect(ui.stored.permanentExternalRoots).toEqual([{ path: 'F:/Public', access: 'rw' }]);
    expect(ui.updateSettings).toHaveBeenCalledTimes(5);
  });
});
