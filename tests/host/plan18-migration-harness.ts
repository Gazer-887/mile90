import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import type { HostAppRuntime } from '../../src/host/app-runtime.js';

export const tempRoots: string[] = [];

const activeRuntimes: HostAppRuntime[] = [];

export function retryOnWinBusy<T>(fn: () => T, attempts = 60, delayMs = 25): T {
  const sleepArr = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < attempts; i += 1) {
    try {
      return fn();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && i < attempts - 1) {
        Atomics.wait(sleepArr, 0, 0, delayMs);
        continue;
      }
      throw err;
    }
  }
  return fn();
}

export function createIsolatedDir(prefix = 'jsll-plan18-1c-'): {
  root: string;
  sourceDir: string;
  targetDir: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  const sourceDir = path.join(root, 'source-data');
  const targetDir = path.join(root, 'target-data');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, TEST_DIR_MARKER_FILE), 'test\n', 'utf8');
  return { root, sourceDir, targetDir };
}

export function trackRuntime(runtime: HostAppRuntime): HostAppRuntime {
  activeRuntimes.push(runtime);
  return runtime;
}

afterEach(() => {
  while (activeRuntimes.length > 0) {
    const rt = activeRuntimes.pop()!;
    try {
      rt.dispose();
    } catch {
      // ignore dispose error in test cleanup
    }
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});
