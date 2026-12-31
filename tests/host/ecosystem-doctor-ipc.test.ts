import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import type { EcosystemDoctorReport } from '../../src/shared/desktop.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

test('生态医生从宿主返回六域，磁盘异常可跳转且诊断不传路径或设置秘密', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const { layout, service } = h.runtime;
    const session = service.createSession({ workspaceRoot: layout.defaultWorkspaceDir });
    const dir = path.join(path.dirname(layout.baseDataDir), 'private-project-path');
    fs.mkdirSync(dir);
    const proxyHost = ['internal-fixture', 'example'].join('.');
    h.runtime.updateSettings({ permanentExternalRoots: [{ path: dir, access: 'ro' }],
      proxy: { mode: 'custom', url: `http://${proxyHost}:3128` } });
    const get = async () => {
      const reply = await h.invoke<EcosystemDoctorReport>(IPC_CHANNELS.APP_ECOSYSTEM_DOCTOR, { sessionId: session.id });
      assert.ok(reply.ok, JSON.stringify(reply));
      return reply.data;
    };
    const before = await get();
    assert.deepEqual(before.checks.map((item) => item.category), ['models', 'mcp', 'hooks', 'extensions', 'permissions', 'environment']);
    assert.equal(before.checks.find((item) => item.id === 'permissions')?.status, 'ok');
    fs.rmdirSync(dir);
    const after = await get();
    const changed = after.checks.find((item) => item.id === 'permissions');
    assert.equal(changed?.status, 'warn');
    assert.match(changed.summary, /0\/1/);
    assert.equal(changed.fixAction?.targetSettingsSection, 'agents-behavior');
    const text = JSON.stringify(after);
    assert.ok(!text.includes(path.basename(dir)) && !text.includes(proxyHost));
    assert.deepEqual(h.runtime.getSettings().permanentExternalRoots, [{ path: dir, access: 'ro' }]);
    assert.equal((await h.invoke(IPC_CHANNELS.APP_ECOSYSTEM_DOCTOR, { sessionId: session.id, target: dir })).ok, false);
    assert.deepEqual(await get(), after);
  } finally {
    await h.cleanupAsync();
  }
});
