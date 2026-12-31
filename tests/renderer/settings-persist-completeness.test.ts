import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings } from '../../src/shared/desktop.js';
import { appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';

/**
 * P0-3 防复发门禁（board #254/#258/#259）：设置页保存静默失败的根因是
 * `persistSettingsOrThrow` 手写白名单漏字段（approvalModelOverride / toolCapabilities /
 * extraRoots / smartApprovalTuning 都没进 payload）——宿主收到不含改动的 patch，
 * 返回旧值，界面弹回原值却提示「已保存」。
 *
 * 根治后 payload 改为「sanitized 剔除 updatedAt 全量传」。这条门禁钉住两件事：
 * 1. **字段完整性**：AppSettings 的每个键（除 updatedAt）都必须真实出现在
 *    传给 bridge.updateSettings 的 payload 里——新增设置字段忘接线会立刻红；
 * 2. **宿主 schema 接受**：整份 payload 必须能过宿主 zod strict（单一真源），
 *    否则「全量传」会在宿主侧被拒，等于另一种静默失败。
 *
 * 为什么用 mock bridge 断言入参而不是只断言返回值：返回值经过 sanitizeSettings，
 * 漏掉的字段会被默认值补上，从返回值看不出「宿主到底收没收到」——必须看入参。
 *
 * 为什么放 tests/renderer 且用动态 import：host-bridge 是渲染层模块（web 类型域，
 * 用 window / @shared 别名），静态 import 进 node 类型域的测试会挂 typecheck。
 * 本目录既有惯例（renderer-logic.test.ts）就是 pathToFileURL + 动态 import 加载渲染层
 * 模块、以结构化类型断言其导出；宿主 zod schema 属 node 域可静态 import。两者各归其域。
 */

const RENDERER_ROOT = path.resolve(process.cwd(), 'src', 'renderer');

interface WindowStub {
  jiushililu?: unknown;
  localStorage: { setItem: (key: string, value: string) => void };
}

function installWindowStub(updateSettings: (patch: unknown) => Promise<AppSettings>): {
  calls: unknown[];
  restore: () => void;
} {
  const calls: unknown[] = [];
  const stub: WindowStub = {
    jiushililu: {
      updateSettings: async (patch: unknown) => {
        calls.push(patch);
        return updateSettings(patch);
      },
    },
    localStorage: { setItem: () => {} },
  };
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = stub;
  return {
    calls,
    restore: () => {
      if (previous === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = previous;
      }
    },
  };
}

async function loadPersist(): Promise<(next: AppSettings, previous?: AppSettings) => Promise<AppSettings>> {
  const bridgeUrl = pathToFileURL(
    path.join(RENDERER_ROOT, 'src', 'services', 'host-bridge.ts'),
  ).href;
  const mod = (await import(/* @vite-ignore */ bridgeUrl)) as {
    persistSettingsOrThrow: (next: AppSettings, previous?: AppSettings) => Promise<AppSettings>;
  };
  return mod.persistSettingsOrThrow;
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe('persistSettingsOrThrow 字段完整性（P0-3 根治门禁）', () => {
  it('用旧缓存改字号或切换模式时，保留宿主后来保存的代理附加项', async () => {
    const persistSettings = await loadPersist();
    const previous: AppSettings = { ...DEFAULT_HOST_APP_SETTINGS, proxy: { mode: 'system', directCnModels: false } };
    const extras = {
      directCnModels: true,
      allowTunFakeIp: true,
      syncToTerminal: true,
      proxyBypassRules: 'localhost',
      providerOverrides: { deepseek: { networkMode: 'direct' as const } },
    };
    const host: AppSettings = { ...previous, proxy: { mode: 'system', ...extras } };
    const { calls, restore } = installWindowStub(async raw => {
      const patch = raw as Partial<AppSettings>;
      return { ...host, ...patch, proxy: { ...host.proxy, ...patch.proxy } as AppSettings['proxy'] };
    });
    try {
      const resized = await persistSettings({ ...previous, fontSize: 18 }, previous);
      expect(calls[0]).not.toHaveProperty('proxy');
      expect(resized).toMatchObject({ fontSize: 18, proxy: { mode: 'system', ...extras } });
      const direct = await persistSettings({ ...previous, proxy: { ...previous.proxy, mode: 'direct' } }, previous);
      expect(calls[1]).toHaveProperty('proxy', { mode: 'direct' });
      expect(direct.proxy).toEqual({ mode: 'direct', ...extras });
    } finally {
      restore();
    }
  });

  it('宿主回读失败后，用旧缓存改字号也会保留宿主已保存的语言', async () => {
    const persistSettings = await loadPersist();
    const previous: AppSettings = { ...DEFAULT_HOST_APP_SETTINGS, locale: 'auto' };
    const hostSettings: AppSettings = { ...DEFAULT_HOST_APP_SETTINGS, locale: 'en-US' };
    const { calls, restore } = installWindowStub(async (patch) => ({ ...hostSettings, ...(patch as AppSettings) }));
    try {
      const saved = await persistSettings({ ...previous, fontSize: 18 }, previous);
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toHaveProperty('locale');
      expect(saved).toMatchObject({ locale: 'en-US', fontSize: 18 });
      await persistSettings({ ...saved, locale: 'zh-CN' }, saved);
      expect(calls[1]).toHaveProperty('locale', 'zh-CN');
    } finally {
      restore();
    }
  });
  it('AppSettings 全部键（除 updatedAt）都真实传给 bridge.updateSettings', async () => {
    const persistSettingsOrThrow = await loadPersist();
    // 给每个字段一个「与默认值不同」的值，确保断言对差异敏感：
    // 若某字段被漏传，宿主回读默认值，这里能立刻分辨。
    const next: AppSettings = {
      ...DEFAULT_HOST_APP_SETTINGS,
      theme: 'dark',
      autoCompact: { enabled: false, thresholdRatio: 0.75, softTokenCap: 6000, prune: false, background: false },
      compressionModelOverride: { providerId: 'compress', modelId: 'small' },
      modelRouteGroups: [{ id: 'work', name: '工作模型', members: [{ providerId: 'deepseek', modelId: 'deepseek-flash' }], strategy: 'priority-fallback', cooldownSec: 90 }],
      orchestrator: { enabled: true, planner: { routeGroupId: 'work' }, executor: { providerId: 'deepseek', modelId: 'deepseek-flash' }, maxConsecutiveExecutorFailures: 3 },
      fontSize: 16,
      fontFamily: 'Test Sans',
      monoFontFamily: 'Test Mono',
      reducedMotion: true,
      reasoningSliderEffect: 'minimal',
      accentColor: '#22c55e',
      defaultProviderId: 'deepseek',
      defaultModelId: 'deepseek-flash',
      defaultReasoningEffort: 'high',
      defaultShell: 'git-bash',
      networkAutoApprove: false,
      networkAllowedProviders: ['deepseek@https://api.deepseek.com/anthropic'],
      approvalModelOverride: { providerId: 'deepseek', modelId: 'deepseek-flash' },
      toolCapabilities: { command: false, browser: false },
      permanentExternalRoots: [{ path: 'D:/some/allowed/dir', access: 'rw' }],
      sensitivePaths: ['D:/sensitive'],
      deniedPaths: ['D:/denied'],
      strictExternalReadApproval: true,
      smartApprovalTuning: { maxFileMiB: 7, maxEditsPerTurn: 42 },
      subagentDefaultRelation: 'team',
      showTodoCardInTimeline: false,
      showHardwareStatusBar: true,
      locale: 'en-US',
      desktopNotifications: false,
      desktopNotificationSound: false,
      defaultWorkspaceDir: 'D:/custom/default-workspace',
      closeToTray: false,
      autoDownloadUpdate: true,
      updateFeedUrl: 'https://updates.example.com/latest.json',
      customTheme: { ...DEFAULT_HOST_APP_SETTINGS.customTheme, enabled: true, blurPx: 12 },
      updatedAt: '2026-11-21T00:00:00.000Z',
    };

    const { calls, restore } = installWindowStub(async (patch) => ({
      ...(patch as AppSettings),
      updatedAt: '2026-11-21T00:00:01.000Z',
    }));
    try {
      await persistSettingsOrThrow(next);
    } finally {
      restore();
    }

    expect(calls.length).toBe(1);
    const payload = calls[0] as Record<string, unknown>;

    // ① 字段完整性：每个可写键都必须出现（缺一即红）。
    const expectedKeys = Object.keys(DEFAULT_HOST_APP_SETTINGS).filter((k) => k !== 'updatedAt' && k !== 'extraRoots');
    for (const key of expectedKeys) {
      expect(payload, `设置字段「${key}」必须传给宿主（漏传=静默失败）`).toHaveProperty(key);
    }

    // ② updatedAt 不得传（宿主 zod strict 拒收；它是回读时间戳，不是可写设置）。
    expect(payload).not.toHaveProperty('updatedAt');

    // ③ 四个历史漏传字段的值必须如实到达（不是被默认值顶替）。
    expect(payload.toolCapabilities).toEqual({ command: false, browser: false });
    expect(payload).not.toHaveProperty('extraRoots');
    expect(payload.permanentExternalRoots).toEqual(next.permanentExternalRoots);
    expect(payload.sensitivePaths).toEqual(next.sensitivePaths);
    expect(payload.deniedPaths).toEqual(next.deniedPaths);
    expect(payload.strictExternalReadApproval).toBe(true);
    expect(payload.smartApprovalTuning).toEqual({ maxFileMiB: 7, maxEditsPerTurn: 42 });
    expect(payload.approvalModelOverride).toEqual({
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
    });
    expect(payload.defaultWorkspaceDir).toBe('D:/custom/default-workspace');
    expect(payload.autoCompact).toEqual(next.autoCompact);
    expect(payload.compressionModelOverride).toEqual(next.compressionModelOverride);
    expect(payload.closeToTray).toBe(false);
    expect(payload.showHardwareStatusBar).toBe(true);
    expect(payload.locale).toBe('en-US');
    expect(payload.autoDownloadUpdate).toBe(true);
    expect(payload.updateFeedUrl).toBe('https://updates.example.com/latest.json');
  });

  it('整份 payload 能过宿主 zod strict（单一真源，不被 strip/拒收）', async () => {
    const persistSettingsOrThrow = await loadPersist();
    const next: AppSettings = {
      ...DEFAULT_HOST_APP_SETTINGS,
      toolCapabilities: { command: false },
      extraRoots: ['D:/allowed'],
      smartApprovalTuning: { maxFileMiB: 7, maxEditsPerTurn: 42 },
      approvalModelOverride: { providerId: 'deepseek', modelId: 'deepseek-flash' },
    };
    const { calls, restore } = installWindowStub(async (patch) => patch as AppSettings);
    try {
      await persistSettingsOrThrow(next);
    } finally {
      restore();
    }
    const parsed = appSettingsPatchSchema.safeParse(calls[0]);
    expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true);
  });

  it('显示设置保存保留宿主最新永久目录；显式移除发送空列表', async () => {
    const persist = await loadPersist();
    const granted = [{ path: 'D:/new-external', access: 'rw' as const }];
    const previous = DEFAULT_HOST_APP_SETTINGS;
    const { calls, restore } = installWindowStub(async (patch) => ({
      ...previous, permanentExternalRoots: granted, ...(patch as Partial<AppSettings>),
    }));
    try {
      const saved = await persist({ ...previous, fontSize: 16 }, previous);
      expect(calls[0]).not.toHaveProperty('permanentExternalRoots');
      expect(saved.permanentExternalRoots).toEqual(granted);
      const removed = await persist({ ...saved, permanentExternalRoots: [] }, saved);
      expect(calls[1]).toHaveProperty('permanentExternalRoots', []);
      expect(removed.permanentExternalRoots).toEqual([]);
    } finally {
      restore();
    }
  });

  it('源码门禁：persistSettingsOrThrow 不得再退回手写字段白名单', () => {
    // 根治方案是「sanitized 剔除 updatedAt 全量传」。若有人改回逐字段手列，
    // 新增设置字段又会漏——这条源码断言钉住解构全量传的写法不被替换。
    const raw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'services', 'host-bridge.ts'),
      'utf8',
    );
    const fnStart = raw.indexOf('export async function persistSettingsOrThrow');
    expect(fnStart).toBeGreaterThanOrEqual(0);
    const fnBody = raw.slice(fnStart, raw.indexOf('\n}', fnStart));
    expect(fnBody).toContain('...patch');
    expect(fnBody).toContain('updatedAt');
    // 不得出现「theme: sanitized.theme」这类逐字段手列（白名单回归的特征）。
    expect(fnBody).not.toContain('theme: sanitized.theme');
  });
});
