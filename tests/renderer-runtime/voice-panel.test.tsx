import { activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree } from './plan18-stage2-ui-harness';
import React from 'react';
import { expect, it, vi } from 'vitest';
import { VoicePanel } from '../../src/renderer/src/components/chat/VoicePanel';

const recording = vi.hoisted(() => ({
  start: vi.fn(async () => ({ mimeType: 'audio/webm' })),
  stop: vi.fn(async () => ({ samples: new Float32Array([0.5]), sampleRate: 16000 })),
  created: vi.fn(),
  autoStop: null as (() => void) | null,
}));
vi.mock('../../src/renderer/src/services/voice-recorder', () => ({
  VoiceRecorder: class {
    start = recording.start;
    stop = recording.stop;
    cancel = vi.fn();
    constructor() { recording.created(); }
    set onAutoStop(handler: () => void) { recording.autoStop = handler; }
  },
}));

it('启动中连点只创建一个录音器，五分钟回调走同一条转写链', async () => {
  let approve!: (grant: { granted: boolean }) => void;
  const grantMicrophone = vi.fn(() => new Promise<{ granted: boolean }>(resolve => { approve = resolve; }));
  const revokeMicrophone = vi.fn(async () => {});
  const invokePlugin = vi.fn(async ({ method }: { method: string }) =>
    method === 'status' ? { installed: true } : { text: '录音转写成功' });
  const env = new FakeBrowserEnv({ grantMicrophone, revokeMicrophone, invokePlugin });
  browserFixture.activeEnv = env;
  const onInsertText = vi.fn();
  const onClose = vi.fn();
  const mounted = mountReactTree(<VoicePanel onInsertText={onInsertText} onClose={onClose} />);
  activeUnmounts.push(() => mounted.unmount());
  await mounted.settle(env);
  const button = (text: string) => findElements(mounted.tree, el => el.type === 'button' && extractNodeText(el) === text)[0];
  const start = button('开始说话');
  expect(start).toBeDefined();
  const press = start!.props.onClick as () => void;
  press();
  press();
  expect(grantMicrophone).toHaveBeenCalledTimes(1);
  approve({ granted: true });
  await mounted.settle(env);
  expect(recording.created).toHaveBeenCalledTimes(1);
  expect(recording.start).toHaveBeenCalledTimes(1);
  expect(button('停止并转写')).toBeDefined();

  expect(recording.autoStop).toBeTypeOf('function');
  recording.autoStop?.();
  recording.autoStop?.();
  await mounted.settle(env);
  expect(recording.stop).toHaveBeenCalledTimes(1);
  expect(invokePlugin).toHaveBeenCalledWith(expect.objectContaining({ method: 'transcribePcm' }));
  expect(revokeMicrophone).toHaveBeenCalled();
  expect(onInsertText).toHaveBeenCalledExactlyOnceWith('录音转写成功');
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(button('停止并转写')).toBeUndefined();
});
