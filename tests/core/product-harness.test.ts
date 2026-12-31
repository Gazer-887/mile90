import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { BUILTIN_COMMANDS } from '../../src/core/commands/builtin-commands.js';
import { buildProductCapabilitiesManifest } from '../../src/core/harness/product-manifest.js';
import { BUILTIN_SKILLS } from '../../src/core/skills/builtin-skills.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { PERMISSION_MODES } from '../../src/shared/contracts.js';
import type { InspectAppSnapshot } from '../../src/core/tools/inspect-tools.js';
import { getToolSchemas } from '../../src/core/tools/schemas.js';
import { SETTINGS_SECTIONS } from '../../src/shared/settings-sections.js';
import { SHORTCUTS } from '../../src/shared/shortcuts.js';
import { TOOL_CAPABILITIES, disabledToolNames } from '../../src/shared/tool-capabilities.js';
import { WORKBENCH_TAB_KINDS } from '../../src/shared/workbench-window.js';
import { createIpcTestHarness } from '../host/ipc-test-harness.js';

test('产品能力清单与命令、快捷键、工具、页签、设置及技能注册表一致', () => {
  const manifest = buildProductCapabilitiesManifest();
  expect(manifest.commands).toEqual(BUILTIN_COMMANDS.map(({ command, actionId, argumentHint }) =>
    ({ command, actionId, argumentHint })));
  expect(manifest.commands.map(({ command }) => command)).toEqual(expect.arrayContaining(['help', 'guide', 'review']));
  expect(manifest.shortcuts).toEqual(SHORTCUTS.map(({ id, defaultKey, group }) =>
    ({ id, defaultBinding: defaultKey, category: group })));
  expect(manifest.toolCapabilities).toEqual(TOOL_CAPABILITIES.map(({ id, tools }) => ({ id, tools })));
  expect(manifest.workbenchTabs).toEqual(WORKBENCH_TAB_KINDS);
  expect(manifest.settingsSections).toEqual(SETTINGS_SECTIONS);
  expect(manifest.settingsSections).toContainEqual({ id: 'data-vault', group: 'data' });
  expect(manifest.skills).toEqual(BUILTIN_SKILLS.map(({ slug, category }) => ({ slug, category })));
  expect(manifest.skills).toContainEqual({ slug: 'guide', category: 'meta' });
  expect(manifest.permissionModes.map(({ id }) => id)).toEqual(PERMISSION_MODES);
  const packaging = readFileSync(new URL('../../electron-builder.yml', import.meta.url), 'utf8');
  const officialIds = [...packaging.matchAll(/^\s+to: official-plugins\/([a-z-]+)\s*$/gm)]
    .map(([, id]) => id).sort();
  expect(officialIds).toHaveLength(4);
  expect(manifest.officialPlugins).toEqual(officialIds.map((id) => {
    const plugin = JSON.parse(readFileSync(new URL(`../../plugins/${id}/manifest.json`, import.meta.url), 'utf8'));
    return { id, name: plugin.name };
  }));
  expect(JSON.stringify(manifest).length).toBeLessThan(16_000);
});

test('桌面 inspect_app 返回实时设置和六域体检摘要', async () => {
  const h = createIpcTestHarness();
  try {
    const { runtime } = h;
    const session = runtime.service.createSession({ workspaceRoot: runtime.layout.defaultWorkspaceDir });
    const context = { sessionId: session.id, turnId: 'turn_harness', callId: 'call_harness' };
    runtime.updateSettings({
      locale: 'en-US', theme: 'dark', persistentShell: true, showHardwareStatusBar: true,
      networkAutoApprove: false, autoCompact: { enabled: false, prune: false, background: true },
    });
    const result = await runtime.toolExecutor.executeTool('inspect_app', { section: 'capabilities' }, context);
    expect(result).toMatchObject({
      ok: true,
      capabilities: {
        desktopFeatures: {
          scratchpadWall: expect.any(String), topbarQuickNote: expect.any(String),
          scheduledTasks: expect.any(String), pluginMarket: expect.any(String),
          builtinBrowser: expect.any(String),
          desktopAutomation: expect.any(String), externalCli: expect.any(String),
          credentialVault: expect.any(String),
        },
        commandLine: { entrypoint: 'm90', interfaces: ['CLI', 'TUI'] },
        windowsNativeSandbox: {
          platform: 'win32', activeSetting: 'workspace',
        },
        inspection: { readOnly: true, requiresApproval: false, includesPlaintextCredentials: false },
        settings: {
          locale: 'en-US', theme: 'dark', persistentShell: true, showHardwareStatusBar: true,
          networkAutoApprove: false, orchestratorEnabled: false,
          autoCompact: { enabled: false, prune: false, background: true },
        },
        doctor: {
          status: 'warn',
          domains: [
            { id: 'models', status: 'warn', issueCount: 1 },
            ...['mcp', 'hooks', 'extensions', 'permissions', 'environment'].map((id) =>
              ({ id, status: expect.stringMatching(/^(ok|warn|error)$/), issueCount: expect.any(Number) })),
          ],
        },
      },
    });
    const { capabilities } = result as unknown as InspectAppSnapshot;
    expect(Object.keys(capabilities?.doctor ?? {})).toEqual(['status', 'domains']);
    for (const domain of capabilities?.doctor?.domains ?? []) {
      expect(Object.keys(domain)).toEqual(['id', 'status', 'issueCount']);
    }
    expect(JSON.stringify(capabilities).length).toBeLessThan(16_000);
    expect(JSON.stringify(result).length).toBeLessThan(24_576);
    runtime.updateSettings({ theme: 'light', toolCapabilities: { browser: false } });
    await expect(runtime.toolExecutor.executeTool('inspect_app', { section: 'capabilities' }, context))
      .resolves.toMatchObject({ capabilities: { settings: { theme: 'light' } } });
    const toolResult = await runtime.toolExecutor.executeTool('inspect_app', { section: 'tools' }, context);
    expect(toolResult).toMatchObject({ ok: true });
    const { enabled, disabled } = (toolResult as unknown as InspectAppSnapshot).tools;
    const browserReasons = disabled.filter(({ name }) => name === 'browser_navigate');
    expect(browserReasons).toHaveLength(1);
    expect(browserReasons[0]?.reason).toMatch(/settings|设置/i);
    expect(browserReasons[0]?.reason).toContain('页签');
    expect(enabled).not.toContain('browser_navigate');
  } finally {
    await h.cleanupAsync();
  }
});

test('inspect_app 从实际模型缓存字段读取上下文窗口且不会触发审批', async () => {
  const h = createIpcTestHarness();
  try {
    const { runtime } = h;
    const apiKey = 'opaque-fixture-credential-123';
    await runtime.service.saveProviderConfig({
      id: 'harness-provider', name: '自检供应商', protocol: 'openai-compatible',
      baseUrl: 'https://provider.example.test/v1', defaultModelId: 'harness-model',
    });
    await runtime.service.setProviderKey({ providerId: 'harness-provider', apiKey });
    runtime.updateSettings({ defaultProviderId: 'harness-provider', defaultModelId: 'harness-model' });
    const session = runtime.service.createSession({ workspaceRoot: runtime.layout.defaultWorkspaceDir });
    const context = { sessionId: session.id, turnId: 'turn_metadata', callId: 'call_metadata' };
    const approval = vi.spyOn(runtime.service, 'requestAndAuditApproval');
    runtime.storage.setAppState('model_metadata_cache_v1', {
      version: 1,
      providers: { 'harness-provider': [
        { id: 'harness-model', contextWindow: 999 },
        { providerId: 'harness-provider', modelId: 'another-model', contextWindowTokens: 100 },
        { providerId: 'harness-provider', modelId: 'harness-model', contextWindowTokens: 64_000 },
      ] },
    });
    await expect(runtime.toolExecutor.executeTool('inspect_app', { section: 'model' }, context))
      .resolves.toMatchObject({ ok: true, model: { modelId: 'harness-model', contextWindowTokens: 64_000 } });
    const all = await runtime.toolExecutor.executeTool('inspect_app', { section: 'all' }, context);
    expect(all).toMatchObject({ ok: true });
    expect(JSON.stringify(all)).not.toContain(apiKey);
    expect(approval).not.toHaveBeenCalled();
  } finally {
    await h.cleanupAsync();
  }
});

test('inspect_app 对能力清单中的秘密字段和文本凭证递归脱敏', async () => {
  const h = createIpcTestHarness();
  try {
    const { runtime } = h;
    const session = runtime.service.createSession({ workspaceRoot: runtime.layout.defaultWorkspaceDir });
    const context = { sessionId: session.id, turnId: 'turn_harness', callId: 'call_harness' };
    const snapshot = await runtime.toolExecutor.executeTool('inspect_app', { section: 'all' }, context) as unknown as InspectAppSnapshot;
    const fakeSecret = 'sk' + '-harness-secret-1234567890';
    const executor = createToolExecutor({
      service: runtime.service,
      inspectApp: () => ({
        ...snapshot,
        capabilities: {
          ...snapshot.capabilities,
          injected: { apiKey: 'fixture-value', token: 'opaque-value', note: fakeSecret, [fakeSecret]: 'fixture-key-value' },
        },
      }) as InspectAppSnapshot,
    });
    const result = await executor.executeTool('inspect_app', { section: 'capabilities' }, context);
    expect(result).toMatchObject({ ok: true, capabilities: { injected: { note: '[REDACTED:API_KEY]' } } });
    const serialized = JSON.stringify(result);
    for (const secret of ['apiKey', 'fixture-value', 'opaque-value', fakeSecret, 'fixture-key-value']) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized.length).toBeLessThan(24_576);
  } finally {
    await h.cleanupAsync();
  }
});

test.each([
  { permissionMode: 'readOnly', workMode: 'chat', reason: '只读' },
  { permissionMode: 'full', workMode: 'plan', reason: '计划' },
] as const)('$reason 模式不暴露网页工具且内视说明原因', async ({ permissionMode, workMode, reason }) => {
  const h = createIpcTestHarness();
  try {
    const { runtime } = h;
    const session = runtime.service.createSession({
      workspaceRoot: runtime.layout.defaultWorkspaceDir, permissionMode, workMode,
    });
    const schemas = runtime.toolExecutor.getSchemas({ sessionId: session.id });
    const names = schemas.map(({ name }) => name);
    expect(names).not.toContain('web_search');
    expect(names).not.toContain('fetch_url');
    expect(names).toContain('inspect_app');
    const result = await runtime.toolExecutor.executeTool('inspect_app', { section: 'tools' }, {
      sessionId: session.id, turnId: 'turn_harness', callId: 'call_harness',
    });
    const { disabled } = (result as unknown as InspectAppSnapshot).tools;
    expect(disabled.find(({ name }) => name === 'web_search')?.reason).toContain(reason);
    expect(disabled.find(({ name }) => name === 'fetch_url')?.reason).toContain(reason);
  } finally {
    await h.cleanupAsync();
  }
});

test('浏览器有页签时，模型只看到设置启用的浏览器工具', () => {
  const browserTools = getToolSchemas({ browserAvailable: true, omitTools: ['browser_navigate'] });
  const names = browserTools.map(({ name }) => name);
  expect(names).toContain('browser_snapshot');
  expect(names).not.toContain('browser_navigate');
});

test.each([
  { permissionMode: 'readOnly', workMode: 'chat', reason: '只读' },
  { permissionMode: 'full', workMode: 'plan', reason: '计划' },
] as const)('兜底快照报告 $reason 模式、设置、无浏览器页签和角色限制', async ({ permissionMode, workMode, reason }) => {
  const h = createIpcTestHarness();
  try {
    const { runtime } = h;
    const workspaceRoot = runtime.layout.defaultWorkspaceDir;
    const session = runtime.service.createSession({ workspaceRoot, permissionMode, workMode });
    vi.spyOn(runtime.teamService, 'resolveMemberContext').mockReturnValue({
      teamId: 'team_test', teamTitle: 'Test', memberId: 'member_test', memberName: 'Verifier',
      role: 'verifier', teamReadonly: false, enableWrite: true, enableMcp: true, enableSubagent: false,
      spawnedByMemberId: null, workspacePath: workspaceRoot, workspaceMode: 'inherit',
    });
    const executor = createToolExecutor({
      service: runtime.service,
      team: runtime.teamService,
      omitTools: () => ['write_file', 'browser_navigate'],
    });
    const context = { sessionId: session.id, turnId: 'turn_harness', callId: 'call_harness' };
    const result = await executor.executeTool('inspect_app', { section: 'all' }, context);
    expect(result).toMatchObject({ ok: true, capabilities: { workbenchTabs: WORKBENCH_TAB_KINDS } });
    const { enabled, disabled } = (result as unknown as InspectAppSnapshot).tools;
    const reasons = new Map(disabled.map(({ name, reason }) => [name, reason]));
    expect(reasons.size).toBe(disabled.length);
    expect(reasons.get('write_file')).toContain('设置');
    expect(reasons.get('write_file')).toContain(reason);
    expect(reasons.get('write_file')).toContain('角色');
    expect(reasons.get('browser_navigate')).toContain('设置');
    expect(reasons.get('browser_navigate')).toContain('页签');
    expect(reasons.get('send_message')).toContain('角色');
    expect(enabled).toContain('inspect_app');
    expect(enabled.filter((name) => reasons.has(name))).toEqual([]);
  } finally {
    await h.cleanupAsync();
  }
});

test('inspect_app 对凭证工具在启用、只读、计划、关闭浏览器及不可用下报告准确且互斥的状态', async () => {
  const h = createIpcTestHarness();
  try {
    const { runtime } = h;
    const workspaceRoot = runtime.layout.defaultWorkspaceDir;
    const vaultPort = {
      isAvailable: () => true,
      listForOrigin: async () => ({ ok: true }),
      requestCredential: async () => ({ ok: true }),
      fillSecret: async () => ({ ok: true }),
    };
    const makeExecutor = (opts?: { vaultAvailable?: boolean; browserAvailable?: boolean; omit?: string[] }) =>
      createToolExecutor({
        service: runtime.service,
        browser: { available: opts?.browserAvailable ?? true },
        vault: opts?.vaultAvailable === false ? { ...vaultPort, isAvailable: () => false } : vaultPort,
        omitTools: () => opts?.omit ?? [],
      } as unknown as Parameters<typeof createToolExecutor>[0]);

    const inspectTools = async (
      executor: ReturnType<typeof createToolExecutor>,
      sessionId: string,
    ) => {
      const res = await executor.executeTool('inspect_app', { section: 'tools' }, {
        sessionId, turnId: 'turn_vault_inspect', callId: 'call_vault_inspect',
      });
      const { enabled, disabled } = (res as unknown as InspectAppSnapshot).tools;
      const disabledMap = new Map(disabled.map((d) => [d.name, d]));
      expect(enabled.filter((name) => disabledMap.has(name))).toEqual([]);
      return { enabled, disabledMap };
    };

    const fullSession = runtime.service.createSession({ workspaceRoot, permissionMode: 'full', workMode: 'chat' });
    const fullState = await inspectTools(makeExecutor({ vaultAvailable: true, browserAvailable: true }), fullSession.id);
    for (const tool of ['vault_list', 'vault_request_credential', 'browser_fill_secret']) {
      expect(fullState.enabled).toContain(tool);
      expect(fullState.disabledMap.has(tool)).toBe(false);
    }

    const noBrowser = await inspectTools(makeExecutor({ vaultAvailable: true, browserAvailable: false }), fullSession.id);
    expect(noBrowser.enabled).toEqual(expect.arrayContaining(['vault_list', 'vault_request_credential']));
    expect(noBrowser.enabled).not.toContain('browser_fill_secret');
    expect(noBrowser.disabledMap.get('browser_fill_secret')?.code).toBe('desktop_only');

    const browserDisabled = await inspectTools(
      makeExecutor({ vaultAvailable: true, browserAvailable: true, omit: disabledToolNames({ browser: false }) }),
      fullSession.id,
    );
    expect(browserDisabled.enabled).toEqual(expect.arrayContaining(['vault_list', 'vault_request_credential']));
    expect(browserDisabled.disabledMap.get('browser_fill_secret')?.code).toBe('disabled_in_settings');

    const offlineVault = await inspectTools(makeExecutor({ vaultAvailable: false, browserAvailable: true }), fullSession.id);
    for (const tool of ['vault_list', 'vault_request_credential', 'browser_fill_secret']) {
      expect(offlineVault.enabled).not.toContain(tool);
      expect(offlineVault.disabledMap.get(tool)?.code).toBe('desktop_only');
    }

    const readOnlySession = runtime.service.createSession({ workspaceRoot, permissionMode: 'readOnly', workMode: 'chat' });
    const roState = await inspectTools(makeExecutor(), readOnlySession.id);
    for (const tool of ['vault_list', 'vault_request_credential', 'browser_fill_secret']) {
      expect(roState.enabled).not.toContain(tool);
      expect(roState.disabledMap.get(tool)?.code).toBe('readonly_mode');
    }

    const planSession = runtime.service.createSession({ workspaceRoot, permissionMode: 'full', workMode: 'plan' });
    const planState = await inspectTools(makeExecutor(), planSession.id);
    for (const tool of ['vault_list', 'vault_request_credential', 'browser_fill_secret']) {
      expect(planState.enabled).not.toContain(tool);
      expect(planState.disabledMap.get(tool)?.code).toBe('requires_plan_mode');
    }
  } finally {
    await h.cleanupAsync();
  }
});

test('inspect_app 与模型声明在桌面工具七种状态下互斥且一致', async () => {
  const h = createIpcTestHarness();
  try {
    const { service, layout } = h.runtime;
    const workspaceRoot = layout.defaultWorkspaceDir;
    const main = service.createSession({ workspaceRoot, permissionMode: 'full' });
    const side = service.storage.createSession({ workspaceRoot, title: 'Side', kind: 'side', parentSessionId: main.id });
    const ro = service.createSession({ workspaceRoot, permissionMode: 'readOnly' });
    const plan = service.createSession({ workspaceRoot, workMode: 'plan' });
    for (const [session, code] of [[main, null], [main, 'disabled_in_settings'], [main, 'desktop_only'],
      [ro, 'readonly_mode'], [plan, 'requires_plan_mode'], [main, 'unavailable'], [side, 'main_session_only']] as const) {
      const listSpy = vi.fn(async () => []);
      const desktopFillSpy = vi.fn(async () => ({ ok: true, status: 'filled', submitted: false, handedOver: true }));
      const executor = createToolExecutor({
        service: Object.assign(Object.create(service), {
          orchestration: { phase: () => code === 'unavailable' ? 'execute' : null, handoff: () => false },
        }),
        vault: { isAvailable: () => true, listForOrigin: vi.fn(), requestCredential: vi.fn(), fillSecret: vi.fn(), fillDesktopSecret: desktopFillSpy },
        desktopAutomation: code === 'desktop_only' ? undefined : {
          isEnabled: () => code !== 'disabled_in_settings', listWindows: listSpy,
          inspectWindow: vi.fn(), actWindow: vi.fn(),
        },
      });
      const sessionId = session.id;
      const schemas = executor.getSchemas({ sessionId }).map(s => s.name);
      const result = await executor.executeTool('inspect_app', { section: 'tools' },
        { sessionId, turnId: 'turn_desktop', callId: 'call_desktop' }) as unknown as InspectAppSnapshot;
      const { enabled, disabled } = result.tools;
      expect(enabled.filter(name => disabled.some(d => d.name === name))).toEqual([]);
      for (const name of ['desktop_list_windows','desktop_inspect_window','desktop_act_window','desktop_fill_secret']) {
        expect(schemas.some(n => n === name)).toBe(!code);
        expect(enabled.includes(name)).toBe(!code);
        expect(disabled.find(d => d.name === name)?.code).toBe(code ?? undefined);
      }
      const ctx = { sessionId, turnId: 'turn_desktop', callId: `call_dispatch_${code ?? 'ok'}` };
      if (!code) {
        await expect(executor.executeTool('desktop_list_windows', {}, ctx)).resolves.toEqual({ windows: [] });
        expect(listSpy).toHaveBeenCalledTimes(1);
      } else if (code === 'desktop_only' || code === 'main_session_only') {
        await expect(executor.executeTool('desktop_list_windows', {}, ctx)).resolves.toMatchObject({ ok: false, code: 'UNSUPPORTED' });
        expect(listSpy).not.toHaveBeenCalled();
      } else {
        await expect(executor.executeTool('desktop_list_windows', {}, ctx)).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
        expect(listSpy).not.toHaveBeenCalled();
      }
      const fillArgs = { ref: 'vault_ref_00000000-1111-2222-3333-444444444444', hwnd: '0x10', passwordNodeId: 'p' };
      if (!code) {
        await expect(executor.executeTool('desktop_fill_secret', fillArgs, ctx)).resolves.toMatchObject({ ok: true });
        expect(desktopFillSpy).toHaveBeenCalledTimes(1);
      } else if (code === 'desktop_only' || code === 'main_session_only') {
        await expect(executor.executeTool('desktop_fill_secret', fillArgs, ctx)).resolves.toMatchObject({ ok: false, code: 'UNSUPPORTED' });
        expect(desktopFillSpy).not.toHaveBeenCalled();
      } else {
        await expect(executor.executeTool('desktop_fill_secret', fillArgs, ctx)).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
        expect(desktopFillSpy).not.toHaveBeenCalled();
      }
    }

    // vaultPort 不可用而桌面开关开启时，同样按 desktop_only 隐藏并硬拒
    const noVaultFillSpy = vi.fn(async () => ({ ok: true }));
    const noVault = createToolExecutor({
      service,
      vault: { isAvailable: () => false, listForOrigin: vi.fn(), requestCredential: vi.fn(), fillSecret: vi.fn(), fillDesktopSecret: noVaultFillSpy },
      desktopAutomation: { isEnabled: () => true, listWindows: vi.fn(), inspectWindow: vi.fn(), actWindow: vi.fn() },
    });
    expect(noVault.getSchemas({ sessionId: main.id }).some(s => s.name === 'desktop_fill_secret')).toBe(false);
    const noVaultState = await noVault.executeTool('inspect_app', { section: 'tools' },
      { sessionId: main.id, turnId: 't', callId: 'c' }) as unknown as InspectAppSnapshot;
    expect(noVaultState.tools.enabled).not.toContain('desktop_fill_secret');
    expect(noVaultState.tools.disabled.find(d => d.name === 'desktop_fill_secret')?.code).toBe('desktop_only');
    await expect(noVault.executeTool('desktop_fill_secret',
      { ref: 'vault_ref_00000000-1111-2222-3333-444444444444', hwnd: '0x10', passwordNodeId: 'p' },
      { sessionId: main.id, turnId: 't', callId: 'c2' })).resolves.toMatchObject({ ok: false, code: 'UNSUPPORTED' });
    expect(noVaultFillSpy).not.toHaveBeenCalled();
  } finally { await h.cleanupAsync(); }
});
