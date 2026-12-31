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
import {
  ExternalCliSettingsPane,
  OFFICIAL_PRESET_META,
  createPresetProfile,
  normalizeImportedProfiles,
  serializeExternalCliRegistry,
  type ExternalCliSettingsPaneProps,
} from '../../src/renderer/src/components/settings/sections/ExternalCliSettingsPane';
import { DEFAULT_HOST_APP_SETTINGS, DEFAULT_EXTERNAL_CLI_SETTINGS } from '../../src/shared/desktop';
import type { AppSettings, ExternalCliAgentProfile, ExternalCliScanItem } from '../../src/shared/desktop';
import { setActiveLocale } from '../../src/shared/i18n/index.js';

afterEach(() => {
  while (activeUnmounts.length > 0) {
    activeUnmounts.pop()?.();
  }
  browserFixture.activeEnv = null;
  setActiveLocale('zh-CN');
});

const scanItems: ExternalCliScanItem[] = [
  { id: 'codex', name: 'Codex CLI', executable: 'codex', resolvedPath: null, detected: false, official: true },
  { id: 'claude', name: 'Claude Code', executable: 'claude', resolvedPath: 'C:/npm/claude.cmd', detected: true, official: true },
];

function makeSettings(externalCli = DEFAULT_EXTERNAL_CLI_SETTINGS): AppSettings {
  return { ...DEFAULT_HOST_APP_SETTINGS, externalCli };
}

function mountPane(initial: AppSettings): {
  mounted: ReturnType<typeof mountReactTree>;
  update: ReturnType<typeof vi.fn>;
  getSettings: () => AppSettings;
} {
  let current = initial;
  let setSettingsExternal: ((updater: (prev: AppSettings) => AppSettings) => void) | null = null;
  const update = vi.fn(async (updater: (prev: AppSettings) => AppSettings) => {
    setSettingsExternal?.(updater);
    return true;
  });
  const Fixture = (props: ExternalCliSettingsPaneProps) => {
    const [settings, setSettings] = React.useState(props.settings);
    setSettingsExternal = setSettings;
    current = settings;
    return <ExternalCliSettingsPane settings={settings} onUpdateSettings={update} />;
  };
  const mounted = mountReactTree(<Fixture settings={initial} onUpdateSettings={update} />);
  activeUnmounts.push(mounted.unmount);
  return { mounted, update, getSettings: () => current };
}

function clickByText(tree: React.ReactNode, label: string): void {
  const button = findElements(
    tree,
    (element) => element.type === 'button' && extractNodeText(element).trim() === label,
  )[0];
  expect(button, `button ${label}`).toBeTruthy();
  (button!.props.onClick as () => void)();
}

describe('外援设置专页', () => {
  it('渲染七个官方预设、安全红线与扫描结果（已检测置顶）', async () => {
    const env = new FakeBrowserEnv({ externalCliScanInstalled: vi.fn(async () => scanItems) });
    browserFixture.activeEnv = env;
    const { mounted } = mountPane(makeSettings());
    await mounted.settle(env);

    const text = extractNodeText(mounted.tree);
    expect(text).toContain('外援 · 外部官方 CLI');
    expect(text).toContain('不读第三方登录凭据');
    expect(text).toContain('/status');
    expect(text).toContain('已检测');
    for (const meta of OFFICIAL_PRESET_META) {
      expect(text).toContain(meta.name);
    }
    // 已检测的 Claude 排在未检测的 Codex 前面。
    expect(text.indexOf('Claude Code')).toBeLessThan(text.indexOf('Codex CLI'));
  });

  it('添加官方预设写入设置，按钮变成已添加', async () => {
    const env = new FakeBrowserEnv({ externalCliScanInstalled: vi.fn(async () => scanItems) });
    browserFixture.activeEnv = env;
    const { mounted, update, getSettings } = mountPane(makeSettings());
    await mounted.settle(env);

    clickByText(mounted.tree, '添加');
    await mounted.settle(env);

    expect(update).toHaveBeenCalled();
    const profiles = getSettings().externalCli?.profiles ?? [];
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ id: 'preset_claude', presetId: 'claude' });
    expect(profiles[0]?.rolePreset).toBeUndefined();
    expect(extractNodeText(mounted.tree)).toContain('已添加');
  });

  it('安全开关落到真设置字段（外发脱敏 / 凭证剥离）', async () => {
    const env = new FakeBrowserEnv({ externalCliScanInstalled: vi.fn(async () => scanItems) });
    browserFixture.activeEnv = env;
    const { mounted, getSettings } = mountPane(makeSettings());
    await mounted.settle(env);

    const switchByLabel = (label: string) => findElements(
      mounted.tree,
      (element) => element.type === 'button' && element.props.role === 'switch' && element.props['aria-label'] === label,
    )[0];

    (switchByLabel('外发脱敏')!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(getSettings().externalCli?.outboundRedaction).toBe(false);

    (switchByLabel('剥离宿主凭证环境变量')!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(getSettings().externalCli?.stripHostCredentials).toBe(false);
  });

  it('新增档案表单：缺名称或可执行文件时保存按钮禁用', async () => {
    const env = new FakeBrowserEnv({ externalCliScanInstalled: vi.fn(async () => scanItems) });
    browserFixture.activeEnv = env;
    const { mounted } = mountPane(makeSettings());
    await mounted.settle(env);

    clickByText(mounted.tree, '新增档案');
    await mounted.settle(env);

    const save = findElements(
      mounted.tree,
      (element) => element.type === 'button' && extractNodeText(element).trim() === '保存档案',
    )[0];
    expect(save).toBeTruthy();
    expect(save!.props.disabled).toBe(true);

    const executable = findElements(
      mounted.tree,
      (element) => element.type === 'input' && element.props.placeholder === 'my-cli',
    )[0];
    expect(executable).toBeTruthy();
    (executable!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '/usr/local/bin/my-cli' } });
    await mounted.settle(env);

    const saveAfter = findElements(
      mounted.tree,
      (element) => element.type === 'button' && extractNodeText(element).trim() === '保存档案',
    )[0];
    expect(saveAfter!.props.disabled).toBe(true);
  });

  it('导入 JSON：合法档案进入设置，非法 JSON 如实报错', async () => {
    const env = new FakeBrowserEnv({ externalCliScanInstalled: vi.fn(async () => scanItems) });
    browserFixture.activeEnv = env;
    const { mounted, getSettings } = mountPane(makeSettings());
    await mounted.settle(env);

    clickByText(mounted.tree, '导入 JSON');
    await mounted.settle(env);
    const textarea = findElements(mounted.tree, (element) => element.type === 'textarea')[0];
    expect(textarea).toBeTruthy();
    (textarea!.props.onChange as (event: { target: { value: string } }) => void)({
      target: {
        value: JSON.stringify({
          profiles: [{ name: 'My CLI', executable: 'my-cli', rolePreset: 'researcher', extraArgs: ['--json'] }],
        }),
      },
    });
    await mounted.settle(env);
    clickByText(mounted.tree, '导入');
    await mounted.settle(env);

    const profiles = getSettings().externalCli?.profiles ?? [];
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ name: 'My CLI', executable: 'my-cli', rolePreset: 'researcher' });
    expect(extractNodeText(mounted.tree)).toContain('已导入 1 个档案。');

    // 非法 JSON：要点出错误、且设置不能被写坏。
    clickByText(mounted.tree, '导入 JSON');
    await mounted.settle(env);
    const badArea = findElements(mounted.tree, (element) => element.type === 'textarea')[0];
    (badArea!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '{ not json' } });
    await mounted.settle(env);
    clickByText(mounted.tree, '导入');
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toMatch(/JSON/);
    expect(getSettings().externalCli?.profiles ?? []).toHaveLength(1);
  });

  it('导出注册表时只带档案并遮掉参数里的密钥形状', () => {
    const profiles: ExternalCliAgentProfile[] = [
      {
        ...createPresetProfile(OFFICIAL_PRESET_META[1]!, true),
        extraArgs: ['--api-key=sk-abcdefghijklmnop', '--endpoint', 'postgres://user:{{PASSWORD_cn4wg5lm}}@db/app'],
      },
    ];
    const text = serializeExternalCliRegistry(profiles);
    expect(text).toContain('"version": 1');
    expect(text).toContain('claude');
    expect(text).not.toContain('sk-abcdefghijklmnop');
    expect(text).not.toContain('{{PASSWORD_cn4wg5lm}}');
    expect(text).toContain('[REDACTED]');
  });

  it('导入校验：接受数组 / {profiles} / {externalCli:{profiles}}，拒绝坏形状', () => {
    const single = { name: 'X', executable: 'x', rolePreset: 'custom' };
    expect(normalizeImportedProfiles([single])).toHaveLength(1);
    expect(normalizeImportedProfiles({ profiles: [single] })).toHaveLength(1);
    expect(normalizeImportedProfiles({ externalCli: { profiles: [single] } })).toHaveLength(1);
    expect(normalizeImportedProfiles({ profiles: [single] })[0]).toMatchObject({
      name: 'X',
      executable: 'x',
      supportsResume: false,
      enabled: true,
    });
    expect(() => normalizeImportedProfiles({})).toThrow();
    expect(() => normalizeImportedProfiles({ profiles: [{ name: 'X' }] })).toThrow();
    expect(() => normalizeImportedProfiles('nope')).toThrow();
  });
});