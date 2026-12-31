import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';

const electron = vi.hoisted(() => ({ close: vi.fn(), fromPartition: vi.fn(() => ({
  setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
  clearStorageData: vi.fn(async () => {}), clearCache: vi.fn(async () => {}),
})) }));

vi.mock('electron', () => ({
  session: { fromPartition: electron.fromPartition },
  WebContentsView: class {
    webContents = { close: electron.close };
    setBackgroundColor() {}
    setVisible() {}
  },
}));

import { BrowserService } from '../../src/main/browser-service.js';

test('面板关闭后，等待网络配置的新页面会销毁，即使关闭流程已返回', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave1-browser-'));
  const attached = Promise.withResolvers<void>();
  const emit = vi.fn();
  const detach = vi.fn();
  const browser = new BrowserService({ dataDir, getWindow: () => null, emit,
    attachNetworkSession: () => attached.promise, detachNetworkSession: detach });
  try {
    const opening = browser.createPage({ paneId: 'pane' });
    const result = expect(opening).rejects.toThrow('browser_pane_closed');
    await browser.closePane('pane');
    attached.resolve();
    await result;
    expect(detach).toHaveBeenCalledOnce();
    expect(electron.close).toHaveBeenCalledOnce();
    expect(browser.listPages()).toEqual([]);
    expect(emit).not.toHaveBeenCalled();
  } finally {
    await browser.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
