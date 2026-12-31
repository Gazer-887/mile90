import { expect, it, vi } from 'vitest';
import type { DesktopHostActions } from '../../src/host/ipc-router.js';
import { registerDesktopHostActions } from '../../src/main/desktop-host-actions.js';

const { registerIpc } = vi.hoisted(() => ({ registerIpc: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: {} }));
vi.mock('../../src/host/ipc-router.js', () => ({ registerDesktopIpcHandlers: registerIpc }));

it('桌面插件入口限制普通调用并保留磁盘长任务的完整回执', async () => {
  const invoke = vi.fn(async () => ({ ok: true }));
  const runtime = {
    getSettings: () => ({ showHardwareStatusBar: false }),
    layout: { storageDir: 'fixture' },
    waitForPluginsReady: async () => {},
    pluginHost: { invoke },
  };
  registerDesktopHostActions({
    mainWindow: null, runtime: null, dragStager: null, appUpdater: null, isQuitting: false,
  }, { activeRuntime: runtime, system: {} } as unknown as Parameters<typeof registerDesktopHostActions>[1]);
  const { hostActions } = registerIpc.mock.calls[0]?.[0] as { hostActions: DesktopHostActions };
  expect(await hostActions.invokePlugin?.({ pluginId: 'ordinary', method: 'scanDisk' })).toEqual({ ok: true });
  expect(invoke).toHaveBeenLastCalledWith('ordinary', 'scanDisk', undefined, { timeoutMs: 60_000 });
  for (const method of ['scanDisk', 'scanDirectory', 'executeCleanup']) {
    expect(await hostActions.invokePlugin?.({ pluginId: 'disk-cleanup', method })).toEqual({ ok: true });
    expect(invoke).toHaveBeenLastCalledWith('disk-cleanup', method, undefined);
  }
  await hostActions.invokePlugin?.({ pluginId: 'disk-cleanup', method: 'scanStatus' });
  expect(invoke).toHaveBeenLastCalledWith('disk-cleanup', 'scanStatus', undefined, { timeoutMs: 60_000 });
});
