import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AppSettingsStore, appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';
import { updateSettingsInputSchema } from '../../src/host/ipc-schemas.js';
import {
  DEFAULT_OUTPUT_MOTION, OUTPUT_MOTION_PRESETS, resolveOutputMotion, type AppSettingsPatch,
} from '../../src/shared/desktop.js';

function fixture(cleanup: (fn: () => void) => void) {
  const root = mkdtempSync(join(tmpdir(), 'g5-output-'));
  cleanup(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'settings.json');
  return { file, store: new AppSettingsStore(file) };
}

it('旧存档仅在内存补默认组合', ({ onTestFinished }) => {
  const { file, store } = fixture(onTestFinished);
  const original = JSON.stringify({ ...store.update({ theme: 'dark' }), outputMotion: undefined }, null, 2);
  writeFileSync(file, original);
  expect(store.load()).toMatchObject({ theme: 'dark', outputMotion: OUTPUT_MOTION_PRESETS.balanced });
  expect(readFileSync(file, 'utf8')).toBe(original);
  expect(resolveOutputMotion({ preset: 'bad' })).toEqual(DEFAULT_OUTPUT_MOTION);
  expect(resolveOutputMotion({ bubbleEnter: 'bad', waitingIndicator: 'dot' }))
    .toEqual({ ...DEFAULT_OUTPUT_MOTION, preset: 'custom', waitingIndicator: 'dot' });
});

it.for([...Object.values(OUTPUT_MOTION_PRESETS),
  { ...DEFAULT_OUTPUT_MOTION, preset: 'custom', waitingIndicator: 'dot' } as const,
])('保存后新实例读回 $preset', (outputMotion, { onTestFinished }) => {
  const { file, store } = fixture(onTestFinished);
  store.update({ outputMotion });
  expect(new AppSettingsStore(file).load().outputMotion).toEqual(outputMotion);
});

it('局部更新保留同级字段，非法写入不改变原字节', ({ onTestFinished }) => {
  const { store, file } = fixture(onTestFinished);
  store.update({ outputMotion: { preset: 'minimal' } });
  const partial = appSettingsPatchSchema.parse({ outputMotion: { waitingIndicator: 'dot' } });
  expect(partial).toEqual({ outputMotion: { waitingIndicator: 'dot' } });
  expect(partial).not.toHaveProperty('outputMotionPatch');
  store.update(partial);
  expect(appSettingsPatchSchema.safeParse({ outputMotionPatch: { waitingIndicator: 'dot' } }).success).toBe(false);
  expect(store.load().outputMotion).toEqual({
    ...OUTPUT_MOTION_PRESETS.minimal, preset: 'custom', waitingIndicator: 'dot',
  });
  const original = readFileSync(file);
  expect(original.length).toBeGreaterThan(0);
  for (const key of [...Object.keys(DEFAULT_OUTPUT_MOTION), 'extra']) {
    expect(() => store.update({ outputMotion: { [key]: 'bad' } } as AppSettingsPatch)).toThrow();
    expect(readFileSync(file)).toEqual(original);
  }
  for (const bad of [
    { outputMotion: { bubbleEnter: 'fly' } },
    { outputMotion: { waitingIndicator: 'rainbow' } },
    { outputMotion: { preset: 'unknown' } },
    { outputMotion: null },
    { outputMotion: { streamTextFade: 'soft', extra: true } },
  ]) {
    expect(appSettingsPatchSchema.safeParse(bad).success).toBe(false);
    expect(updateSettingsInputSchema.safeParse(bad).success).toBe(false);
    expect(() => store.update(bad as unknown as AppSettingsPatch)).toThrow();
    expect(readFileSync(file)).toEqual(original);
  }
});

it('磁盘 outputMotion 子字段或整体脏污时 load 逐字段收敛且不写盘、不拖垮其他设置', ({ onTestFinished }) => {
  const { store, file } = fixture(onTestFinished);
  const seed = { ...store.update({ theme: 'dark', fontSize: 18 }), outputMotion: undefined };
  const cases: Array<[unknown, ReturnType<typeof resolveOutputMotion>]> = [
    [
      { preset: 'balanced', bubbleEnter: 'fly', waitingIndicator: 'dot', extra: 1 },
      { ...OUTPUT_MOTION_PRESETS.balanced, preset: 'custom', waitingIndicator: 'dot' },
    ],
    ['corrupted-string', DEFAULT_OUTPUT_MOTION],
    [null, DEFAULT_OUTPUT_MOTION],
    [{ preset: 'status-only' }, OUTPUT_MOTION_PRESETS['status-only']],
  ];
  for (const [stored, expected] of cases) {
    const rawText = JSON.stringify({ ...seed, outputMotion: stored }, null, 2);
    writeFileSync(file, rawText);
    const loaded = store.load();
    expect(loaded.theme).toBe('dark');
    expect(loaded.fontSize).toBe(18);
    expect(loaded.outputMotion).toEqual(expected);
    expect(readFileSync(file, 'utf8')).toBe(rawText);
  }
});

it('IPC updateSettingsInputSchema 单字段动效原样输出且落盘正确', ({ onTestFinished }) => {
  const { store, file } = fixture(onTestFinished);
  const parsed = updateSettingsInputSchema.parse({ outputMotion: { artifactReady: 'none' } });
  expect(parsed).toEqual({ outputMotion: { artifactReady: 'none' } });
  store.update(parsed);
  expect(new AppSettingsStore(file).load().outputMotion).toEqual({
    ...DEFAULT_OUTPUT_MOTION, preset: 'custom', artifactReady: 'none',
  });
});
