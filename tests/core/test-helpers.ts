import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClockPort } from '../../src/core/clock.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';

export class MutableClock implements ClockPort {
  private currentMs: number;

  constructor(initialMs = Date.parse('2026-11-13T10:00:00.000Z')) {
    this.currentMs = initialMs;
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }

  advanceMs(deltaMs: number): void {
    this.currentMs += deltaMs;
  }
}

export interface IsolatedTestContext {
  rootDir: string;
  dataDir: string;
  workspaceDir: string;
  cleanup(): void;
}

export function createIsolatedTestContext(prefix = 'jiushililu-core-'): IsolatedTestContext {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(rootDir, 'storage');
  const workspaceDir = path.join(rootDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'isolated-test\n', 'utf8');

  return {
    rootDir,
    dataDir,
    workspaceDir,
    cleanup() {
      // Windows 上 sqlite/文件句柄释放有延迟，并行跑用例时偶发 EPERM；
      // 清理失败不应当让用例判红（临时目录在 os.tmpdir 下，系统会回收）。
      try {
        fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // 忽略清理抖动
      }
    },
  };
}
