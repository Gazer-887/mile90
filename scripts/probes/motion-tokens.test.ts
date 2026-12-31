import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const tokens = readFileSync(new URL('../../src/renderer/src/styles/tokens.css', import.meta.url), 'utf8');

test('应用减弱动效与系统偏好都将共享时长归零', () => {
  const preference = tokens.match(/\[data-reduced-motion="true"\]\s*\{([^}]+)\}/)?.[1];
  const system = tokens.match(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*:root\s*\{([^}]+)\}/)?.[1];
  for (const scope of [preference, system]) {
    expect(scope).toBeTruthy();
    for (const duration of ['micro', 'popover', 'popover-exit', 'panel', 'slow', 'stage', 'fold', 'theme', 'stage-enter', 'flip']) {
      expect(scope).toContain(`--duration-${duration}: 0ms;`);
    }
  }
});
