import type * as ReactModule from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeneralSettingsPane } from '../../src/renderer/src/components/settings/sections/GeneralSettingsPane';
import { Button } from '../../src/renderer/src/components/ui/Button';
import { DEFAULT_APP_SETTINGS } from '../../src/renderer/src/types/bridge';
import type { AppUpdateStatus } from '../../src/shared/desktop';
import {
  createHookRuntime,
  findElementNode,
  setActiveHookRuntime,
} from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const baseStatus: AppUpdateStatus = {
  state: 'idle',
  currentVersion: '0.1.0',
  availableVersion: null,
  releaseNotes: null,
  downloadProgress: null,
  installerPath: null,
  sha256: null,
  feedUrl: null,
  lastCheckedAt: null,
  message: null,
  signerKeyId: null,
  verificationState: null,
  canCancelDownload: false,
  installState: 'none',
};

let restoreWindow: (() => void) | null = null;
afterEach(() => {
  restoreWindow?.();
  restoreWindow = null;
});

async function renderStatus(status: AppUpdateStatus, hasCancel = true) {
  const previous = (globalThis as { window?: unknown }).window;
  const cancelDownload = vi.fn(async () => ({ ...status, state: 'cancelled' as const, canCancelDownload: false }));
  const apply = vi.fn(async (input?: { force?: boolean }) =>
    ({ started: !!input?.force, blockedReason: input?.force ? null : 'busy', activeTaskCount: 1 }));
  const downloadUpdate = vi.fn(async () => status);
  (globalThis as { window?: unknown }).window = {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 1280,
    innerHeight: 800,
    jiushililu: {
      listAvailableShells: async () => ['powershell'],
      updaterGetStatus: async () => status,
      updaterCancelDownload: hasCancel ? cancelDownload : undefined,
      updaterApply: apply,
      updaterDownload: downloadUpdate,
      onUpdaterStatus: () => () => {},
    },
  };
  restoreWindow = () => {
    if (previous === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previous;
  };
  const hooks = createHookRuntime();
  setActiveHookRuntime(hooks.runtime);
  hooks.beginRender();
  GeneralSettingsPane({
    visible: true,
    open: true,
    settings: { ...DEFAULT_APP_SETTINGS },
    appInfo: null,
    updateSettingsLatest: async () => true,
  });
  hooks.flushEffects();
  await Promise.resolve();
  await Promise.resolve();
  hooks.beginRender();
  const render = () => GeneralSettingsPane({
    visible: true,
    open: true,
    settings: { ...DEFAULT_APP_SETTINGS },
    appInfo: null,
    updateSettingsLatest: async () => true,
  });
  const updated = render();
  hooks.flushEffects();
  return { tree: updated, hooks, cancelDownload, downloadUpdate, render, apply };
}

function buttonByText(tree: unknown, text: string) {
  return findElementNode(tree, (node) => node.type === Button && node.props.children === text);
}

describe('通用设置页更新状态', () => {
  it('仅在忙时弹窗明确确认后强制交接', async () => {
    const { tree, hooks, render, apply } = await renderStatus({ ...baseStatus, state: 'downloaded' });
    try {
      (buttonByText(tree, '重启并安装')!.props.onClick as () => void)();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(apply.mock.calls).toEqual([[]]);
      hooks.beginRender();
      const modal = findElementNode(render(), node => node.props.open === true && !!node.props.footer);
      (buttonByText(modal!.props.footer, '强制重启安装')!.props.onClick as () => void)();
      expect(apply.mock.calls).toEqual([[], [{ force: true }]]);
    } finally { hooks.cleanupEffects(); }
  });

  it('下载中显示进度条与取消按钮，点击走真实取消桥', async () => {
    const status: AppUpdateStatus = {
      ...baseStatus,
      state: 'downloading',
      availableVersion: '0.2.0',
      downloadProgress: 42,
      canCancelDownload: true,
      message: '正在下载 0.2.0…',
    };
    const { tree, hooks, cancelDownload } = await renderStatus(status);
    try {
      const progress = findElementNode(tree, (node) => node.props.role === 'progressbar');
      expect(progress?.props['aria-valuenow']).toBe(42);
      const cancel = buttonByText(tree, '取消');
      expect(cancel).not.toBeNull();
      expect(cancel!.props.disabled).not.toBe(true);
      (cancel!.props.onClick as () => void)();
      await Promise.resolve();
      await Promise.resolve();
      expect(cancelDownload).toHaveBeenCalledTimes(1);
    } finally {
      hooks.cleanupEffects();
    }
  });

  it('取消后显示重试，恢复中断显示重启安装', async () => {
    const cancelled = await renderStatus({
      ...baseStatus, state: 'cancelled', availableVersion: '0.2.0', message: null,
    });
    try {
      expect(buttonByText(cancelled.tree, '重试')).not.toBeNull();
    } finally {
      cancelled.hooks.cleanupEffects();
    }

    const interrupted = await renderStatus({
      ...baseStatus,
      state: 'downloaded',
      availableVersion: '0.2.0',
      installerPath: 'C:/DemoRepo-Work/updates/jiushililu-0.2.0-setup.exe',
      downloadProgress: 100,
      installState: 'interrupted',
      message: '上次更新未完成，可以重试。',
    });
    try {
      expect(buttonByText(interrupted.tree, '重启并安装')).not.toBeNull();
      expect(findElementNode(interrupted.tree, (node) => node.props.role === 'status')).not.toBeNull();
    } finally {
      interrupted.hooks.cleanupEffects();
    }
  });

  it.each(['installing', 'restart-required'] as const)('交接阶段 %s 显示宿主状态并禁止再次操作', async (state) => {
    const message = state === 'installing' ? '正在启动安装程序' : '安装程序已启动，应用即将退出';
    const { tree, hooks } = await renderStatus({ ...baseStatus, state, message, installState: 'pending' });
    try {
      const status = findElementNode(tree, (node) => node.props.role === 'status');
      expect(status?.props.children).toContain(message);
      expect(buttonByText(tree, '检查更新')?.props.disabled).toBe(true);
      expect(buttonByText(tree, '重启并安装')).toBeNull();
    } finally {
      hooks.cleanupEffects();
    }
  });

  it('旧宿主缺少取消方法和安装状态字段时仍显示进度', async () => {
    const { tree, hooks } = await renderStatus({
      ...baseStatus, state: 'downloading', downloadProgress: 42, canCancelDownload: undefined, installState: undefined,
    }, false);
    try {
      const progress = findElementNode(tree, (node) => node.props.role === 'progressbar');
      expect(progress?.props['aria-valuenow']).toBe(42);
      expect(buttonByText(tree, '取消')).toBeNull();
    } finally {
      hooks.cleanupEffects();
    }
  });
});
