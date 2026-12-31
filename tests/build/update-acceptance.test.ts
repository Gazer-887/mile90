import { expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

it('拒绝绕过调度器直接执行更新验收', () => {
  const result = spawnSync(process.execPath, ['scripts/acceptance/update-acceptance.mjs', '--suite'], {
    encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('只允许调度器');
});

it('更新验收必须从取消走到同一份交接的重试，每次点击独立启动一次', async () => {
  const runtime = '../../scripts/acceptance/suite-runtime.mjs';
  const { verifyUpdate } = await import(runtime);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-test-'));
  try {
    const packet = randomUUID();
    const digest = (s: string) => createHash('sha256').update(s).digest('hex');
    const packageHash = digest('package');
    const manifestHash = digest('manifest');
    const resources = [
      { pid: 1, ports: [10, 11] },
      { pid: 2, ports: [12] },
      { pid: 3, ports: [] },
      { pid: 4, ports: [13] },
      { pid: 5, ports: [] },
    ];
    const stages = ['light', 'dark'].map((theme, i) => {
      fs.writeFileSync(path.join(dir, theme + '.png'), theme);
      const nonce = randomUUID();
      return {
        theme,
        nonce,
        passed: true,
        pid: 2 + 2 * i,
        exitCode: 0,
        packageHash,
        manifestHash,
        requests: i ? [] : ['/latest.json', '/setup.exe', '/setup.exe'],
        checks: i ? ['interrupted', 'launch'] : ['progress', 'cancel', 'retry', 'busy', 'launch'],
        before: i ? digest('light') : null,
        after: digest(theme),
        screenshot: digest(theme),
        launches: [{ packet, nonce, pid: 3 + 2 * i, hash: packageHash }],
      };
    });
    const report = {
      packet,
      passed: true,
      partial: false,
      failed: 0,
      skipped: 0,
      consoleErrors: 0,
      packageHash,
      manifestHash,
      stages,
    };
    const check = (data: typeof report) => verifyUpdate(data, packet, dir, resources);
    check(report);
    const [light, dark] = stages;
    for (const broken of [[dark], [dark, light], [light, light], []])
      expect(() => check({ ...report, stages: broken })).toThrow('阶段缺失或乱序');
    for (const launches of [[...dark.launches, ...dark.launches], []])
      expect(() => check({ ...report, stages: [light, { ...dark, launches }] })).toThrow('恰好启动一次');
    expect(() => check({ ...report, stages: [light, { ...dark, after: light.after }] })).toThrow(
      '复用旧交接',
    );
    expect(() => check({ ...report, stages: [light, { ...dark, launches: light.launches }] })).toThrow();
    expect(() => check({ ...report, stages: [light, { ...dark, requests: ['/latest.json'] }] })).toThrow(
      '重复下载',
    );
    expect(() => check({ ...report, partial: true })).toThrow('未完整通过');
    fs.writeFileSync(path.join(dir, 'dark.png'), 'old');
    expect(() => check(report)).toThrow('截图不匹配');
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
