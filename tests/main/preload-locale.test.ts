import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import type { DesktopBridge } from '../../src/shared/desktop.js';

const bridgeMock = vi.hoisted(() => ({
  expose: vi.fn<(name: string, bridge: unknown) => void>(),
  invoke: vi.fn(),
}));
const ipc = new EventEmitter();
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridgeMock.expose },
  ipcRenderer: Object.assign(ipc, { invoke: bridgeMock.invoke }),
  webUtils: { getPathForFile: () => '' },
}));

test('预加载桥接先用窗口 URL 的语言，再跟随主进程切换', async () => {
  vi.stubGlobal('location', new URL('file:///index.html?theme=dark&locale=en-US'));
  try {
    await import('../../src/preload/index.js');
    const bridge = bridgeMock.expose.mock.calls.find(([key]) => key === 'jiushililu')?.[1] as DesktopBridge;
    expect(() => bridge.workbenchPtySubscribe('', () => {})).toThrow('ptyId is required');

    const settingsChanged = vi.fn();
    const unsubscribe = bridge.onThemeSettingsChanged!(settingsChanged);
    ipc.emit(IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT, {}, 'zh-CN');
    expect(settingsChanged).toHaveBeenNthCalledWith(1, 'zh-CN');
    expect(() => bridge.workbenchPtySubscribe('', () => {})).toThrow('ptyId 不能为空');

    ipc.emit(IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT, {}, 'invalid');
    expect(settingsChanged).toHaveBeenNthCalledWith(2, undefined);
    expect(() => bridge.workbenchPtySubscribe('', () => {})).toThrow('ptyId 不能为空');
    unsubscribe();
    ipc.emit(IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT, {}, 'en-US');
    expect(settingsChanged).toHaveBeenCalledTimes(2);
    expect(() => bridge.workbenchPtySubscribe('', () => {})).toThrow('ptyId is required');
    expect(bridgeMock.invoke).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
