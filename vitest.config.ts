import os from 'node:os';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Windows 的 CLI/PTY/数据目录迁移用例会争抢句柄与临时目录；两个 worker 才能稳定跑完整门禁。
const defaultMaxWorkers = Math.min(2, Math.max(1, Math.floor(os.cpus().length / 2)));

// Windows 默认临时目录属于 LocalAppData。用隔离测试根模拟普通工作区和外部目录。
const testTempRoot = resolve('node_modules/.cache/jiushililu-test-temp');
if (process.platform === 'win32') fs.mkdirSync(testTempRoot, { recursive: true });

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve('src/shared'),
      '@core': resolve('src/core'),
      '@renderer': resolve('src/renderer/src')
    }
  },
  test: {
    environment: 'node',
    env: process.platform === 'win32' ? {
      TEMP: testTempRoot,
      TMP: testTempRoot,
      // 临时项目可自行建仓，空目录不得向上探测到测试宿主的仓库。
      GIT_CEILING_DIRECTORIES: testTempRoot,
    } : {},
    passWithNoTests: false,
    include: [
      'tests/**/*.test.ts',
      'tests/**/*.test.tsx',
      'scripts/probes/**/*.test.ts'
    ],
    exclude: [
      '**/node_modules/**',
      '**/out/**',
      '**/dist/**',
      '**/release/**',
      '**/_scratch/**',
      '**/evidence/**'
    ],
    maxWorkers: defaultMaxWorkers,
    testTimeout: 30000
  }
});
