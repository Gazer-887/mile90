import { expect, it } from 'vitest';
import { runEcosystemDoctor } from '../../src/host/ecosystem-doctor.js';
import { getLocale, setActiveLocale, translate } from '../../src/shared/i18n/index.js';

type ToolFlags = { conda: boolean; nvm: boolean; pyenv: boolean; uv: boolean };

async function environmentDetail(enabled: boolean, tools?: Partial<ToolFlags>) {
  const runtime = {
    layout: { baseDataDir: process.cwd() },
    getSettings: () => ({
      developmentEnvironment: { enabled, conda: true, nvm: true, pyenv: true, uv: true, ...tools },
      proxy: { mode: 'direct' },
      defaultPermissionMode: 'ask', permanentExternalRoots: [], sensitivePaths: [], deniedPaths: [],
    }),
    service: { listProviderConfigs: async () => [] },
    mcpManager: { listOverview: () => ({ servers: [], issues: [], toolCount: 0 }) },
    hookEngine: { listOverview: () => ({ enabledHookCount: 0, untrustedHookCount: 0 }) },
    skillRegistry: { listOverview: () => ({ effectiveSkillCount: 0 }) },
    commandRegistry: { listOverview: () => ({ effectiveCommandCount: 0 }) },
    getPathPolicy: () => ({ permanentExternalRoots: [] }),
    listAvailableShells: () => ['pwsh'],
  } as unknown as Parameters<typeof runEcosystemDoctor>[0];
  const report = await runEcosystemDoctor(runtime);
  return report.checks.find(check => check.category === 'environment')?.detail ?? '';
}

function toolListSuffix(detail: string, locale: string): string {
  return locale.toLowerCase().startsWith('zh') ? (detail.split('：').at(-1) ?? '') : (detail.split(': ').at(-1) ?? '');
}

it.each([
  ['zh-CN', 'conda、nvm、pyenv、uv'],
  ['en-US', 'conda, nvm, pyenv, uv'],
] as const)('%s 体检按语言分隔工具名，关闭探测时不列工具', async (locale, expected) => {
  const previous = getLocale();
  try {
    setActiveLocale(locale);
    const detail = await environmentDetail(true);
    expect(detail).toContain(expected);
    expect(toolListSuffix(detail, locale)).toBe(expected);
    expect(detail).not.toContain('condanvmpyenvuv');
    expect(await environmentDetail(false)).toBe(
      translate(locale, 'errors.doctor.detectionOff', { proxy: translate(locale, 'errors.doctor.direct') }),
    );
  } finally {
    setActiveLocale(previous);
  }
});

// 注：i18n 字典 Locale 仅含 zh-CN / en-US；单独 setActiveLocale('zh') 会让全局 translate 查表失败，
// 故 zh 短码不在全局 i18n 切换层伪造，本测试覆盖 zh-CN 各工具数量与 en-US 分支。
it('zh-CN 单项与部分组合、en-US 单项与组合、空工具集均输出正确分隔且无粘连残留', async () => {
  const previous = getLocale();
  try {
    setActiveLocale('zh-CN');
    expect(toolListSuffix(await environmentDetail(true, { nvm: false, pyenv: false, uv: false }), 'zh-CN')).toBe('conda');
    expect(toolListSuffix(await environmentDetail(true, { nvm: false, pyenv: false }), 'zh-CN')).toBe('conda、uv');

    setActiveLocale('en-US');
    expect(toolListSuffix(await environmentDetail(true, { conda: false, nvm: false, pyenv: false }), 'en-US')).toBe('uv');
    expect(toolListSuffix(await environmentDetail(true, { nvm: false, pyenv: false }), 'en-US')).toBe('conda, uv');

    for (const locale of ['zh-CN', 'en-US'] as const) {
      setActiveLocale(locale);
      const offExpected = translate(locale, 'errors.doctor.detectionOff', { proxy: translate(locale, 'errors.doctor.direct') });
      // 成对断言：开启探测且有工具时确实列出工具，空列表或关闭探测时走关闭文案且不含工具名。
      expect(await environmentDetail(true)).toContain('conda');
      for (const detail of [await environmentDetail(true, { conda: false, nvm: false, pyenv: false, uv: false }), await environmentDetail(false)]) {
        expect(detail).toBe(offExpected);
        expect(detail).not.toContain('conda');
      }
    }
  } finally {
    setActiveLocale(previous);
  }
});
