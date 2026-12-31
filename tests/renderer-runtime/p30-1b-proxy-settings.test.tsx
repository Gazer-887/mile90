import {
  activeUnmounts, browserFixture, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import { persistSettingsOrThrow, sanitizeSettings } from '../../src/renderer/src/services/host-bridge';
import {
  DEFAULT_HOST_APP_SETTINGS,
  mergeAppProxySettings,
  type AppSettings,
  type AppSettingsPatch,
} from '../../src/shared/desktop';

afterEach(() => {
  while (activeUnmounts.length > 0) {
    activeUnmounts.pop()?.();
  }
  browserFixture.activeEnv = null;
});

function mountGeneralSettings(initial: Partial<AppSettings> = DEFAULT_HOST_APP_SETTINGS) {
  let stored = sanitizeSettings(initial);
  const receivedPatches: AppSettingsPatch[] = [];
  let saveError: Error | undefined;
  const updateSettings = vi.fn(async (patch: AppSettingsPatch) => {
    receivedPatches.push(patch);
    if (saveError) throw saveError;
    stored = {
      ...stored,
      proxy: patch.proxy ? mergeAppProxySettings(stored.proxy, patch.proxy) : stored.proxy,
    };
    return stored;
  });
  const env = new FakeBrowserEnv({ updateSettings });
  browserFixture.activeEnv = env;

  const Fixture = () => {
    const [settings, setSettings] = React.useState(() => stored);
    return (
      <SettingsOverlay
        open
        initialSection="general"
        settings={settings}
        onUpdateSettings={async (next) => {
          try {
            const saved = await persistSettingsOrThrow(next, stored);
            setSettings(saved);
            return true;
          } catch {
            return false;
          }
        }}
        providers={[]}
        modelMetadata={[]}
        appInfo={null}
        onRefreshProviders={async () => undefined}
        onRefreshModels={async () => undefined}
        onClose={() => undefined}
      />
    );
  };

  const mounted = mountReactTree(<Fixture />);
  activeUnmounts.push(mounted.unmount);
  const findSwitch = (label: string) => {
    const matches = findElements(
      mounted.tree,
      (el) => el.type === 'button' && el.props.role === 'switch' && el.props['aria-label'] === label,
    );
    expect(matches, label).toHaveLength(1);
    return matches[0]!;
  };
  const clickSwitch = async (label: string) => {
    const sw = findSwitch(label);
    (sw.props.onClick as () => void)();
    mounted.flush();
    await mounted.settle(env);
  };
  const notices = () => findElements(mounted.tree, el => el.props.role === 'status').map(el => el.props.children);
  return {
    findSwitch, clickSwitch, updateSettings, receivedPatches, notices, getStored: () => stored,
    setSaveError: (error: Error | undefined) => { saveError = error; },
  };
}

describe('P30-1B: 代理附加配置保留与设置页即时生效（3.0-SWM-1 / 3.0-R8-3）', () => {
  it('sanitizeSettings 在 system / direct / custom 三种模式下完整保留代理 5 个附加子字段', () => {
    const extras = {
      proxyBypassRules: 'localhost;*.corp.internal',
      directCnModels: true,
      syncToTerminal: true,
      allowTunFakeIp: true,
      providerOverrides: {
        deepseek: { networkMode: 'direct' as const },
      },
    };

    const sys = sanitizeSettings({ proxy: { mode: 'system', ...extras } });
    expect(sys.proxy).toEqual({ mode: 'system', ...extras });

    const direct = sanitizeSettings({ proxy: { mode: 'direct', ...extras } });
    expect(direct.proxy).toEqual({ mode: 'direct', ...extras });

    const custom = sanitizeSettings({ proxy: { mode: 'custom', url: 'http://127.0.0.1:7890', ...extras } });
    expect(custom.proxy).toEqual({ mode: 'custom', url: 'http://127.0.0.1:7890', ...extras });

    const invalid = sanitizeSettings({
      proxy: { mode: 'direct', providerOverrides: { deepseek: { proxyUrl: 'file:///proxy' } } },
    });
    expect(invalid.proxy).toEqual({ mode: 'direct' });
  });

  it('保存被宿主拒绝时保留旧值，重试成功后刷新值和提示', async () => {
    const ui = mountGeneralSettings();
    const label = '兼容 TUN 代理 Fake-IP';
    ui.setSaveError(new Error('fixture save failure'));
    await ui.clickSwitch(label);
    expect(ui.updateSettings).toHaveBeenCalledTimes(1);
    expect(ui.findSwitch(label).props['aria-checked']).toBe(false);
    expect(ui.getStored().proxy.allowTunFakeIp).toBeUndefined();
    expect(ui.notices()).toContain('保存代理设置失败，请稍后重试。');
    ui.setSaveError(undefined);
    await ui.clickSwitch(label);
    expect(ui.findSwitch(label).props['aria-checked']).toBe(true);
    expect(ui.getStored().proxy.allowTunFakeIp).toBe(true);
    expect(ui.notices()).toContain('代理设置已保存。');
  });

  it('在系统与网络页点击「国内模型直连」与「兼容 TUN 代理 Fake-IP」后，开关立即翻面并落入宿主补丁', async () => {
    const { findSwitch, clickSwitch, updateSettings, receivedPatches, getStored } = mountGeneralSettings();

    expect(findSwitch('国内常见模型端点自动直连').props['aria-checked']).toBe(false);
    expect(findSwitch('兼容 TUN 代理 Fake-IP').props['aria-checked']).toBe(false);

    await clickSwitch('国内常见模型端点自动直连');
    expect(findSwitch('国内常见模型端点自动直连').props['aria-checked']).toBe(true);
    expect(getStored().proxy.directCnModels).toBe(true);

    await clickSwitch('兼容 TUN 代理 Fake-IP');
    expect(findSwitch('兼容 TUN 代理 Fake-IP').props['aria-checked']).toBe(true);
    expect(getStored().proxy.allowTunFakeIp).toBe(true);
    expect(getStored().proxy.directCnModels).toBe(true);
    expect(updateSettings).toHaveBeenCalledTimes(2);
    expect(receivedPatches.at(-1)?.proxy).toMatchObject({
      allowTunFakeIp: true,
    });
    expect(receivedPatches.at(-1)?.proxy).not.toHaveProperty('directCnModels');
  });
});
