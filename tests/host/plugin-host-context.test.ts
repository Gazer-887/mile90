import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PluginHost } from '../../src/host/plugin-host.js';
import type { PluginActivateContext } from '../../src/shared/plugin.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function writeCapabilityPlugin(root: string, id: string): void {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: '宿主上下文夹具',
      version: '1.0.0',
      kind: 'capability',
      description: '验证插件宿主安全边界注入',
      slots: ['workbench.tab'],
      entry: 'index.mjs',
      capabilities: ['agent:tools'],
      permissions: ['filesystem:read'],
      agentTools: [
        {
          name: 'probe_context',
          description: '读取宿主注入的上下文',
          invokeMethod: 'probeContext',
          parameters: { type: 'object' },
        },
        {
          name: 'hang_until_aborted',
          description: '悬挂直到宿主中止调用',
          invokeMethod: 'hangUntilAborted',
          parameters: { type: 'object' },
        },
      ],
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'index.mjs'),
    `
export function activate(context) {
  globalThis.__pluginHostContextProbe = context;
}

export function probeContext(args, runtime) {
  return {
    ok: true,
    args,
    hasSignal: Boolean(runtime && runtime.signal),
    aborted: Boolean(runtime && runtime.signal && runtime.signal.aborted),
  };
}

export function hangUntilAborted(_args, runtime) {
  return new Promise(() => {
    runtime.signal.addEventListener('abort', () => undefined, { once: true });
  });
}
`,
    'utf8',
  );
}

function createHost(
  pluginsDir: string,
  overrides: {
    baseDataDir?: string;
    protectedRoots?: string[];
    trashPath?: (absPath: string) => Promise<void>;
    getDiskCleanupProtectedRoots?: () => readonly string[];
  } = {},
): PluginHost {
  return new PluginHost({
    pluginsDirs: [pluginsDir],
    appVersion: '9.9.9-test',
    readEnabled: () => false,
    writeEnabled: () => undefined,
    ...overrides,
  });
}

describe('DC-1b 插件宿主安全边界注入与打包资源', () => {
  it('capability 插件 activate 收到 baseDataDir / protectedRoots / trashPath', async () => {
    const ctx = createIsolatedTestContext('jsll-plugin-host-context-');
    const pluginsDir = path.join(ctx.dataDir, 'plugins');
    const protectedRoots = [ctx.dataDir, path.join(ctx.dataDir, 'storage')];
    const trashed: string[] = [];
    const trashTarget = path.join(ctx.rootDir, 'trash-probe.tmp');
    try {
      writeCapabilityPlugin(pluginsDir, 'context-probe');
      const host = createHost(pluginsDir, {
        baseDataDir: ctx.dataDir,
        protectedRoots,
        trashPath: async (absPath) => {
          trashed.push(absPath);
        },
      });

      await host.scanAndLoad();
      await host.setEnabled('context-probe', true);

      const activation = (globalThis as Record<string, unknown>)
        .__pluginHostContextProbe as PluginActivateContext | undefined;
      expect(activation, 'activate(context) 应被实际调用').toBeDefined();
      expect(activation?.pluginId).toBe('context-probe');
      expect(activation?.appVersion).toBe('9.9.9-test');
      expect(activation?.dataDir).toContain(path.join('context-probe'));
      expect(activation?.baseDataDir).toBe(ctx.dataDir);
      expect(activation?.protectedRoots).toEqual(protectedRoots);
      expect(typeof activation?.trashPath).toBe('function');

      await activation!.trashPath!(trashTarget);
      expect(trashed).toEqual([trashTarget]);

      await host.disposeAll();
    } finally {
      delete (globalThis as Record<string, unknown>).__pluginHostContextProbe;
      ctx.cleanup();
    }
  });

  it('invokePluginTool 透传自定义 timeoutMs，并按 1s–120s 收敛、缺省 15s', async () => {
    const ctx = createIsolatedTestContext('jsll-plugin-host-timeout-');
    const pluginsDir = path.join(ctx.dataDir, 'plugins');
    try {
      writeCapabilityPlugin(pluginsDir, 'context-probe');
      const host = createHost(pluginsDir);
      await host.scanAndLoad();
      await host.setEnabled('context-probe', true);

      // 正常路径：自定义 30s 时限不影响立即返回的工具，且信号已注入。
      await expect(
        host.invokePluginTool('context-probe', 'probe_context', { n: 1 }, { timeoutMs: 30_000 }),
      ).resolves.toEqual({ ok: true, args: { n: 1 }, hasSignal: true, aborted: false });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const expectTimeoutAfter = async (
          timeoutMs: number | undefined,
          advanceMs: number,
          expectedMessage: string,
        ): Promise<void> => {
          let settled = false;
          const pending = host
            .invokePluginTool(
              'context-probe',
              'hang_until_aborted',
              {},
              timeoutMs === undefined ? undefined : { timeoutMs },
            )
            .then(
              (value) => ({ value, error: null }),
              (error: unknown) => ({ value: null, error }),
            );
          pending.then(() => {
            settled = true;
          });

          await vi.advanceTimersByTimeAsync(advanceMs - 1);
          expect(settled, `${expectedMessage} 不应提前触发`).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          const outcome = await pending;
          expect(outcome.error).toBeInstanceOf(DOMException);
          expect(String(outcome.error)).toContain(expectedMessage);
          expect(vi.getTimerCount()).toBe(0);
        };

        // 自定义 30s 被原样采用（未被压回默认 15s）。
        await expectTimeoutAfter(30_000, 30_000, '超时（30000 毫秒）');
        // 缺省值 15s。
        await expectTimeoutAfter(undefined, 15_000, '超时（15000 毫秒）');
        // 下限收敛：500ms 抬到 1000ms。
        await expectTimeoutAfter(500, 1_000, '超时（1000 毫秒）');
        // 上限收敛：200000ms 压到 120000ms。
        await expectTimeoutAfter(200_000, 120_000, '超时（120000 毫秒）');
      } finally {
        vi.useRealTimers();
      }

      await host.disposeAll();
    } finally {
      ctx.cleanup();
    }
  }, 30_000);

  it('electron-builder.yml 将 plugins/disk-cleanup 映射到 official-plugins/disk-cleanup', () => {
    const yml = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const entryStart = yml.indexOf('from: plugins/disk-cleanup');
    expect(entryStart, '缺少 plugins/disk-cleanup 打包源').toBeGreaterThanOrEqual(0);
    expect(yml).toContain('to: official-plugins/disk-cleanup');

    const entryEnd = yml.indexOf('\nwin:', entryStart);
    const entry = yml.slice(entryStart, entryEnd === -1 ? undefined : entryEnd);
    expect(entry).toContain('- "*.mjs"');
    expect(entry).toContain('- "manifest.json"');
  });

  it('官方插件的 RPC 和 Agent 执行都复核扫描后新增的宿主保护路径', async () => {
    const ctx = createIsolatedTestContext('jsll-plugin-live-protection-');
    const plugins = path.join(ctx.dataDir, 'plugins');
    const cleanupId = 'disk-cleanup';
    const cache = path.join(ctx.workspaceDir, '.vite');
    const sentinel = path.join(cache, 'sentinel.txt');
    let roots: string[] = [];
    const trashPath = vi.fn(async (_target: string) => undefined);
    const host = createHost(plugins, { getDiskCleanupProtectedRoots: () => roots, trashPath });
    try {
      fs.cpSync(path.join(REPO_ROOT, 'plugins', cleanupId), path.join(plugins, cleanupId), { recursive: true });
      fs.mkdirSync(cache);
      fs.writeFileSync(sentinel, 'keep');
      await host.scanAndLoad();
      await host.setEnabled(cleanupId, true);
      const plan = await host.invoke(cleanupId, 'scanDirectory', { targetDir: ctx.workspaceDir }) as {
        planId: string;
        items: { id: string; selectable: boolean }[];
      };
      expect(plan.items).toMatchObject([{ selectable: true }]);
      roots = [sentinel];
      const args = { planId: plan.planId, itemIds: [plan.items[0]!.id], protectedRoots: [] };
      await expect(host.invoke(cleanupId, 'executeCleanup', args))
        .resolves.toMatchObject({ results: [{ status: 'rejected', reason: 'protected' }] });
      await expect(host.invokePluginTool(cleanupId, 'clean_disk_plan', args))
        .resolves.toMatchObject({ results: [{ status: 'rejected', reason: 'protected' }] });
      expect(trashPath).not.toHaveBeenCalled();
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
    } finally {
      await host.disposeAll();
      ctx.cleanup();
    }
  });
});
