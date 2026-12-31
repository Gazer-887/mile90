import { expect, test, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { HardwareMonitor } from '../../src/host/ipc/hardware.js';
import type { AppSettings, HardwareSnapshot } from '../../src/shared/desktop.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

const { HARDWARE_GET_SNAPSHOT, HARDWARE_SUBSCRIBE, HARDWARE_UNSUBSCRIBE, HARDWARE_SNAPSHOT_EVENT } = IPC_CHANNELS;
const gpuSample: NonNullable<HardwareSnapshot['gpu']> = {
  name: '隔离显卡', utilizationPercent: 23, vramUsedBytes: 512, vramTotalBytes: 1024, source: 'dxgi-pdh',
};

function createHardwareFixture(enabled = true) {
  const visible = new Set<number>();
  const gpuSampler = { sample: vi.fn(async (): Promise<HardwareSnapshot['gpu']> => gpuSample), stop: vi.fn() };
  const hardware = new HardwareMonitor({ enabled, isWindowVisible: (id) => visible.has(id), gpuSampler });
  const h = createIpcTestHarness({ hardware });
  visible.add(h.mainEvent.sender.id);
  async function snapshot(): Promise<HardwareSnapshot> {
    const result = await h.invoke<HardwareSnapshot>(HARDWARE_GET_SNAPSHOT);
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  }
  return { h, visible, gpuSampler, snapshot };
}

test('硬件 IPC 只接受受控窗口的顶层无参请求', async () => {
  const { h, gpuSampler, snapshot } = createHardwareFixture();
  try {
    const outsider = { ...h.mainEvent.sender, id: 999 };
    for (const channel of [HARDWARE_GET_SNAPSHOT, HARDWARE_SUBSCRIBE, HARDWARE_UNSUBSCRIBE]) {
      await expect(h.invoke(channel, undefined, { sender: outsider })).resolves.toMatchObject({ ok: false, error: { code: 'APPROVAL_DENIED' } });
      await expect(h.invoke(channel, undefined, { senderFrame: { url: h.mainEvent.sender.getURL() } })).resolves.toMatchObject({ ok: false, error: { code: 'APPROVAL_DENIED' } });
      await expect(h.invoke(channel, { webContentsId: h.mainEvent.sender.id })).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    }
    expect(await snapshot()).toMatchObject({ pollingActive: false, sampleSeq: 0 });
    expect(gpuSampler.sample).not.toHaveBeenCalled();
    await expect(h.invoke(HARDWARE_SUBSCRIBE)).resolves.toMatchObject({ ok: true });
    expect(await snapshot()).toMatchObject({ pollingActive: true, sampleSeq: 0 });
    expect(h.sentEvents.at(-1)).toMatchObject({ channel: HARDWARE_SNAPSHOT_EVENT, payload: { pollingActive: true } });
    expect(gpuSampler.sample).toHaveBeenCalledTimes(1);
    await expect(h.invoke(HARDWARE_UNSUBSCRIBE)).resolves.toMatchObject({ ok: true });
    expect(gpuSampler.stop).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toMatchObject({ pollingActive: false, sampleSeq: 0 });
  } finally {
    h.cleanup();
  }
});

test('最小化与隐藏同步停采，恢复与显示保留序号至下一个采样周期', async () => {
  const { h, visible, gpuSampler, snapshot } = createHardwareFixture(false);
  const gpuInFlight = Promise.withResolvers<HardwareSnapshot['gpu']>();
  gpuSampler.sample.mockReturnValueOnce(gpuInFlight.promise);
  const id = h.mainEvent.sender.id;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await expect(h.invoke(HARDWARE_SUBSCRIBE)).resolves.toMatchObject({ ok: true });
    await expect(h.invoke<AppSettings>(IPC_CHANNELS.SETTINGS_GET)).resolves.toMatchObject({ ok: true, data: { showHardwareStatusBar: false } });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(gpuSampler.sample).not.toHaveBeenCalled();
    expect(await snapshot()).toMatchObject({ sampleSeq: 0, pollingActive: false });

    await expect(h.invoke<AppSettings>(IPC_CHANNELS.SETTINGS_UPDATE, { showHardwareStatusBar: true })).resolves.toMatchObject({ ok: true, data: { showHardwareStatusBar: true } });
    expect(h.runtime.getSettings().showHardwareStatusBar).toBe(true);
    expect(gpuSampler.sample).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    const live = await snapshot();
    expect(live).toMatchObject({ sampleSeq: 1, pollingActive: true, gpu: null });
    expect(live.memoryTotalBytes).toBeGreaterThan(0);
    expect(live.memoryUsedBytes).toBeGreaterThan(0);
    expect(gpuSampler.sample).toHaveBeenCalledTimes(1);
    for (const stopCount of [1, 2]) {
      visible.delete(id);
      h.refreshHardwareVisibility();
      expect(gpuSampler.stop).toHaveBeenCalledTimes(stopCount);
      const paused = await snapshot();
      const eventCount = h.sentEvents.length;
      expect(paused.pollingActive).toBe(false);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(await snapshot()).toEqual(paused);
      expect(h.sentEvents).toHaveLength(eventCount);
      visible.add(id);
      h.refreshHardwareVisibility();
      expect(await snapshot()).toEqual({ ...paused, pollingActive: true });
      expect(h.sentEvents.at(-1)).toMatchObject({ channel: HARDWARE_SNAPSHOT_EVENT, payload: { pollingActive: true, sampleSeq: paused.sampleSeq } });
      gpuInFlight.resolve({ ...gpuSample, name: '迟到的已停止工作进程' });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await snapshot()).toMatchObject({ sampleSeq: paused.sampleSeq + 1, pollingActive: true, gpu: gpuSample });
    }

    await expect(h.invoke<AppSettings>(IPC_CHANNELS.SETTINGS_UPDATE, { showHardwareStatusBar: false })).resolves.toMatchObject({ ok: true, data: { showHardwareStatusBar: false } });
    expect(h.runtime.getSettings().showHardwareStatusBar).toBe(false);
    expect(gpuSampler.stop).toHaveBeenCalledTimes(3);
    const disabled = await snapshot();
    expect(disabled).toMatchObject({ sampleSeq: 3, pollingActive: false });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await snapshot()).toEqual(disabled);
  } finally {
    h.cleanup();
    vi.useRealTimers();
  }
});

test('多窗共享单个采样循环，回收最后一个订阅窗口和销毁路由时同步停采', async () => {
  const { h, visible, gpuSampler, snapshot } = createHardwareFixture();
  const { webContents: peer, sentEvents } = h.addWindow(102);
  const peerEvent = { sender: peer, senderFrame: peer.mainFrame };
  visible.add(peer.id);
  try {
    await expect(h.invoke(HARDWARE_SUBSCRIBE)).resolves.toMatchObject({ ok: true });
    await expect(h.invoke(HARDWARE_SUBSCRIBE, undefined, peerEvent)).resolves.toMatchObject({ ok: true });
    expect(sentEvents.at(-1)).toMatchObject({ channel: HARDWARE_SNAPSHOT_EVENT, payload: { pollingActive: true } });
    expect(gpuSampler.sample).toHaveBeenCalledTimes(1);
    h.cleanupWindow(h.mainEvent.sender.id);
    expect(await snapshot()).toMatchObject({ pollingActive: true });
    expect(gpuSampler.stop).not.toHaveBeenCalled();
    h.cleanupWindow(peer.id);
    expect(await snapshot()).toMatchObject({ pollingActive: false });
    expect(gpuSampler.stop).toHaveBeenCalledTimes(1);
    await expect(h.invoke(HARDWARE_SUBSCRIBE)).resolves.toMatchObject({ ok: true });
    expect(gpuSampler.sample).toHaveBeenCalledTimes(2);
    h.disposeRouter();
    expect(gpuSampler.stop).toHaveBeenCalledTimes(2);
    await expect(h.invoke(HARDWARE_GET_SNAPSHOT)).rejects.toThrow(/未注册 IPC 通道/);
  } finally {
    h.cleanup();
  }
});
