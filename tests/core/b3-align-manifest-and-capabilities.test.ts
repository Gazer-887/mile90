import { expect, test, vi } from 'vitest';
import { buildProductCapabilitiesManifest } from '../../src/core/harness/product-manifest.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import {
  inspectCapabilityState, runInspectAppTool, sanitizeInspectSnapshot, type InspectAppSnapshot,
} from '../../src/core/tools/inspect-tools.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import { DEFAULT_WORKBENCH_PINNED_CARDS } from '../../src/shared/workbench-window.js';

const EXPECTED_SETTINGS_KEYS = [
  'aceReliabilityMode', 'autoCompact', 'desktopAutomationEnabled', 'locale', 'networkAutoApprove',
  'orchestratorEnabled', 'outputMotionPreset', 'persistentShell', 'sessionOpenMode',
  'showHardwareStatusBar', 'stepAutoCollapse', 'stepDisplayLevel', 'theme', 'workbenchPinnedCardCount',
  'workbenchPinnedCards',
].sort();

test('旧设置解析桌面默认值，非法模式和卡片不会进入清单', () => {
  const settings = {
    ...DEFAULT_HOST_APP_SETTINGS, orchestratorEnabled: false, sessionOpenMode: undefined,
    stepDisplayLevel: undefined, stepAutoCollapse: undefined, workbenchPinnedCards: undefined,
    outputMotion: undefined, desktopAutomation: undefined,
  };
  const manifest = buildProductCapabilitiesManifest({ settings, aceReliabilityMode: 'unknown' as never });
  expect(manifest.settings).toMatchObject({
    sessionOpenMode: 'tabs', stepDisplayLevel: 'standard', stepAutoCollapse: 'on-complete',
    outputMotionPreset: 'balanced', desktopAutomationEnabled: false,
    workbenchPinnedCards: DEFAULT_WORKBENCH_PINNED_CARDS,
    workbenchPinnedCardCount: DEFAULT_WORKBENCH_PINNED_CARDS.length,
  });
  expect(manifest.settings, 'MUT_ACE_VALID: 非法模式不得进入清单').not.toHaveProperty('aceReliabilityMode');
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, stepDisplayLevel: 'expanded', workbenchPinnedCards: ['invalid' as never] },
  }).settings).toMatchObject({ stepAutoCollapse: 'manual', workbenchPinnedCards: [], workbenchPinnedCardCount: 0 });
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, outputMotion: { preset: 'balanced', bubbleEnter: 'none' } },
  }).settings?.outputMotionPreset, 'outputMotionPreset 必须来自 resolveOutputMotion 派生而非原始 preset').toBe('custom');
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, outputMotion: { preset: 'bogus' as never } },
  }).settings?.outputMotionPreset).toBe('balanced');
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, outputMotion: undefined, outputMotionPreset: 'minimal' },
  }).settings?.outputMotionPreset).toBe('minimal');
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, workbenchPinnedCards: [] },
  }).settings).toMatchObject({ workbenchPinnedCards: [], workbenchPinnedCardCount: 0 });
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, workbenchPinnedCards: ['team', 'team', 'invalid' as never, 'review'] },
  }).settings).toMatchObject({ workbenchPinnedCards: ['team', 'review'], workbenchPinnedCardCount: 2 });
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, sessionOpenMode: 'single' },
  }).settings?.sessionOpenMode, 'MUT_OPEN_MODE: sessionOpenMode 须透传真实 single').toBe('single');
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, sessionOpenMode: 'bogus' as never },
  }).settings?.sessionOpenMode).toBe('tabs');
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, stepDisplayLevel: 'bogus' as never },
  }).settings?.stepDisplayLevel, 'MUT_STEP_LEVEL: 非法档位须经 resolveStepDisplayLevel 收敛').toBe('standard');
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, stepDisplayLevel: 'expanded', stepAutoCollapse: 'on-complete' },
  }).settings?.stepAutoCollapse).toBe('on-complete');
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, desktopAutomation: { enabled: false } as never, desktopAutomationEnabled: true },
  }).settings?.desktopAutomationEnabled).toBe(false);
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, desktopAutomation: { enabled: true } as never, desktopAutomationEnabled: false },
  }).settings?.desktopAutomationEnabled).toBe(true);
  expect(buildProductCapabilitiesManifest({
    settings: { ...settings, aceReliabilityMode: 'legacy' as const },
  }).settings?.aceReliabilityMode).toBe('legacy');
});

test('桌面与兜底执行器实时读取 ACE，账号按配置计数，凭据端口按挂载状态报告', async () => {
  const { createIpcTestHarness } = await import('../host/ipc-test-harness.js');
  const h = createIpcTestHarness();
  try {
    const { runtime } = h;
    const { storage, memoryService, service } = runtime;
    const session = service.createSession({ workspaceRoot: runtime.layout.defaultWorkspaceDir });
    const context = { sessionId: session.id, turnId: 'turn_align', callId: 'call_align' };
    const inspect = (executor = runtime.toolExecutor) =>
      executor.executeTool('inspect_app', { section: 'capabilities' }, context);
    runtime.updateSettings({
      sessionOpenMode: 'single', stepDisplayLevel: 'detailed', stepAutoCollapse: 'manual',
      outputMotion: { preset: 'minimal' }, workbenchPinnedCards: ['team', 'review'],
      desktopAutomation: { enabled: true },
    });
    storage.saveProviderConfig({
      id: 'b3-align-unmigrated', name: 'B3未迁移池供应商标记', protocol: 'openai-compatible',
      baseUrl: 'https://b3-unmigrated-domain.invalid/v1', defaultModelId: 'b3-model',
    });
    const providers = storage.listProviderConfigs();
    expect(providers.length).toBeGreaterThanOrEqual(2);
    const pooledProvider = providers.find(p => p.id !== 'b3-align-unmigrated')!;
    const accounts = ['default', 'acct_12345678'].map((id, priority) => ({
      id, label: `B3私有账号标签-${id}`, priority, enabled: priority === 0, usesLegacySlot: false,
      keyFingerprint: null, updatedAt: new Date().toISOString(),
    }));
    storage.setAppState('provider_accounts_v1', {
      version: 1, pools: { [pooledProvider.id]: { legacyRetired: true, accounts } },
    });
    await expect(inspect()).resolves.toMatchObject({ capabilities: {
      settings: {
        sessionOpenMode: 'single', stepDisplayLevel: 'detailed', stepAutoCollapse: 'manual',
        outputMotionPreset: 'minimal', workbenchPinnedCardCount: 2, workbenchPinnedCards: ['team', 'review'],
        desktopAutomationEnabled: true, aceReliabilityMode: 'enhanced',
      },
      accountPools: { configuredProviderCount: providers.length, totalAccountCount: providers.length + 1 },
      vault: { available: false },
    } });
    const desktopCaps = (await inspect() as unknown as { capabilities: Record<string, unknown> }).capabilities;
    const desktopSettings = desktopCaps.settings as Record<string, unknown>;
    expect(Object.keys(desktopSettings).sort()).toEqual(EXPECTED_SETTINGS_KEYS);
    expect(Object.keys(desktopSettings.autoCompact as Record<string, unknown>).sort())
      .toEqual(['background', 'enabled', 'prune']);
    expect(Object.keys(desktopCaps.accountPools as Record<string, unknown>).sort())
      .toEqual(['configuredProviderCount', 'totalAccountCount']);
    expect(Object.keys(desktopCaps.vault as Record<string, unknown>)).toEqual(['available']);
    const serializedDesktop = JSON.stringify(desktopCaps);
    for (const account of accounts) expect(serializedDesktop).not.toContain(account.label);
    for (const provider of providers) {
      if (provider.baseUrl && provider.baseUrl.length >= 8) expect(serializedDesktop).not.toContain(provider.baseUrl);
    }
    expect(serializedDesktop).not.toContain('b3-align-unmigrated');
    expect(serializedDesktop).not.toContain('B3未迁移池供应商标记');
    expect(serializedDesktop).not.toContain('b3-unmigrated-domain.invalid');

    const forbidden = vi.fn(async () => { throw new Error('不可读取凭据'); });
    const port = {
      isAvailable: () => true, listForOrigin: forbidden, requestCredential: forbidden,
      fillSecret: forbidden, fillDesktopSecret: forbidden,
    };
    let mounted = true;
    const fallback = createToolExecutor({ service, memory: memoryService, vault: () => mounted ? port : null });
    for (const [mode, nextMounted] of [
      ['legacy', true], ['enhanced', false], ['legacy', true],
    ] as const) {
      mounted = nextMounted;
      memoryService.setAceReliabilityMode(mode);
      await expect(inspect()).resolves.toMatchObject({ capabilities: { settings: { aceReliabilityMode: mode } } });
      await expect(inspect(fallback)).resolves.toMatchObject({ capabilities: {
        settings: { aceReliabilityMode: mode }, vault: { available: mounted },
      } });
    }
    mounted = false;
    const fallbackCaps = (await inspect(fallback) as unknown as { capabilities: Record<string, unknown> }).capabilities;
    expect(fallbackCaps.vault).toEqual({ available: false });
    expect(fallbackCaps.settings).toEqual({ aceReliabilityMode: 'legacy' });
    expect(fallbackCaps).not.toHaveProperty('accountPools');
    expect(forbidden).not.toHaveBeenCalled();

    memoryService.setAceReliabilityMode('enhanced');
    await expect(runtime.toolExecutor.executeTool('inspect_app', { section: 'all' }, context))
      .resolves.toMatchObject({ ok: true, capabilities: {
        settings: { aceReliabilityMode: 'enhanced', sessionOpenMode: 'single', stepDisplayLevel: 'detailed' },
        accountPools: { configuredProviderCount: providers.length, totalAccountCount: providers.length + 1 },
        vault: { available: false },
      } });
    const modelOnly = await runtime.toolExecutor.executeTool('inspect_app', { section: 'model' }, context);
    expect(modelOnly).toMatchObject({ ok: true });
    expect(modelOnly).not.toHaveProperty('capabilities');

    storage.setAppState('provider_accounts_v1', {
      version: 1, pools: { [pooledProvider.id]: { legacyRetired: true, accounts: [] } },
    });
    await expect(inspect()).resolves.toMatchObject({
      ok: true,
      capabilities: { accountPools: { configuredProviderCount: providers.length, totalAccountCount: providers.length - 1 } },
    });
    storage.setAppState('provider_accounts_v1', { version: -1 });
    const degraded = await inspect();
    expect(degraded).toMatchObject({ ok: true, capabilities: { settings: { aceReliabilityMode: 'enhanced' } } });
    expect(degraded).not.toHaveProperty('capabilities.accountPools');
  } finally {
    await h.cleanupAsync();
  }
});

test('清单只选公开字段，快照和 inspect_app 各自移除嵌套凭据与文本密钥', async () => {
  const secrets = { note: 'sk' + '-align-secret-1234567890', password: 'fixture-pass-713', token: 'fixture-auth-843' };
  const capabilities = buildProductCapabilitiesManifest({
    settings: { ...DEFAULT_HOST_APP_SETTINGS, orchestratorEnabled: false, ...secrets },
    accountPools: { configuredProviderCount: 1, totalAccountCount: 2, ...secrets },
    vault: { available: true, ...secrets },
  });
  const snapshot = {
    appVersion: 'test', sessionId: 'test', capabilities: { ...capabilities, injected: secrets },
    model: { providerId: null, modelId: null, contextWindowTokens: null, usedTokens: null, utilizationRatio: null },
    modes: { permissionMode: null, workMode: null }, tools: { enabled: [], disabled: [] },
    workspace: { workspaceRoot: null, extraRoots: [] }, team: null,
    backgroundTasks: { runningCount: 0, totalCount: 0, tasks: [] },
  } satisfies InspectAppSnapshot & { capabilities: { injected: typeof secrets } };
  const result = await runInspectAppTool(() => snapshot, { section: 'capabilities' }, { sessionId: 'test' });
  const clean = sanitizeInspectSnapshot(snapshot);
  for (const value of Object.values(secrets)) {
    expect(JSON.stringify(snapshot)).toContain(value);
    for (const output of [capabilities, clean, result]) {
      expect(JSON.stringify(output), 'MUT_SANITIZE: 快照与 inspect_app 出口均不得含秘密值').not.toContain(value);
    }
  }
  for (const output of [clean, result]) {
    expect(output).toMatchObject({ capabilities: {
      injected: { note: '[REDACTED:API_KEY]' }, vault: { available: true },
      accountPools: { configuredProviderCount: 1, totalAccountCount: 2 },
    } });
  }
});

test('清单字段守卫拒绝非法计数与布尔，输出严格白名单且说明文案对齐枚举', () => {
  const base = buildProductCapabilitiesManifest();
  expect(base.settings).toBeUndefined();
  expect(base.accountPools).toBeUndefined();
  expect(base.vault).toBeUndefined();
  expect(base.commandLine).toEqual({ entrypoint: 'm90', interfaces: ['CLI', 'TUI'] });
  expect(base.inspection).toEqual({ readOnly: true, requiresApproval: false, includesPlaintextCredentials: false });
  expect(base.desktopFeatures.interaction.length).toBeGreaterThan(0);
  expect(base.desktopFeatures.ace).toContain('enhanced');
  expect(base.desktopFeatures.ace).toContain('legacy');

  const invalidPools = [
    { configuredProviderCount: -1, totalAccountCount: 2 },
    { configuredProviderCount: 1, totalAccountCount: -1 },
    { configuredProviderCount: 1.5, totalAccountCount: 2 },
    { configuredProviderCount: 2, totalAccountCount: 1.25 },
    { configuredProviderCount: Number.NaN, totalAccountCount: 1 },
    { configuredProviderCount: 1, totalAccountCount: Number.POSITIVE_INFINITY },
    { configuredProviderCount: Number.MAX_SAFE_INTEGER + 1, totalAccountCount: 2 },
    { configuredProviderCount: '1', totalAccountCount: 2 },
  ];
  for (const accountPools of invalidPools) {
    expect(buildProductCapabilitiesManifest({ accountPools: accountPools as never }).accountPools, 'MUT_POOL_GUARD: 非法账号池计数不得进入清单').toBeUndefined();
  }
  for (const vault of [
    { available: 'true' }, { available: 1 }, {}, { available: null },
  ]) {
    expect(buildProductCapabilitiesManifest({ vault: vault as never }).vault).toBeUndefined();
  }

  const secretApi = 'sk' + '-unit-whitelist-secret-135792468';
  const fullSettings = {
    ...DEFAULT_HOST_APP_SETTINGS,
    orchestratorEnabled: true,
    sessionOpenMode: 'single' as const,
    stepDisplayLevel: 'detailed' as const,
    stepAutoCollapse: 'manual' as const,
    outputMotion: { preset: 'status-only' as const },
    workbenchPinnedCards: ['team', 'review'] as Array<'team' | 'review'>,
    desktopAutomation: { enabled: true } as never,
    apiKey: secretApi,
    baseUrl: 'https://private-endpoint.invalid/v1',
  };
  const manifest = buildProductCapabilitiesManifest({
    settings: fullSettings,
    aceReliabilityMode: 'legacy',
    accountPools: { configuredProviderCount: 1, totalAccountCount: 2, extra: secretApi } as never,
    vault: { available: true, origin: 'https://vault-domain.invalid' } as never,
  });
  expect(manifest.settings).toEqual({
    locale: DEFAULT_HOST_APP_SETTINGS.locale,
    theme: DEFAULT_HOST_APP_SETTINGS.theme,
    persistentShell: DEFAULT_HOST_APP_SETTINGS.persistentShell,
    showHardwareStatusBar: DEFAULT_HOST_APP_SETTINGS.showHardwareStatusBar,
    networkAutoApprove: DEFAULT_HOST_APP_SETTINGS.networkAutoApprove,
    orchestratorEnabled: true,
    sessionOpenMode: 'single',
    stepDisplayLevel: 'detailed',
    stepAutoCollapse: 'manual',
    outputMotionPreset: 'status-only',
    workbenchPinnedCards: ['team', 'review'],
    workbenchPinnedCardCount: 2,
    desktopAutomationEnabled: true,
    aceReliabilityMode: 'legacy',
    autoCompact: {
      enabled: DEFAULT_HOST_APP_SETTINGS.autoCompact.enabled,
      prune: DEFAULT_HOST_APP_SETTINGS.autoCompact.prune,
      background: DEFAULT_HOST_APP_SETTINGS.autoCompact.background,
    },
  });
  expect(manifest.accountPools).toEqual({ configuredProviderCount: 1, totalAccountCount: 2 });
  expect(manifest.vault).toEqual({ available: true });
  expect(buildProductCapabilitiesManifest({
    accountPools: { configuredProviderCount: 0, totalAccountCount: 0 },
    vault: { available: false },
  })).toMatchObject({ accountPools: { configuredProviderCount: 0, totalAccountCount: 0 }, vault: { available: false } });
  const json = JSON.stringify(manifest);
  expect(json).not.toContain(secretApi);
  expect(json).not.toContain('private-endpoint.invalid');
  expect(json).not.toContain('vault-domain.invalid');
});

test('inspectCapabilityState 实时读取 ACE、只按挂载判 vault 且异常时省略未知状态', () => {
  let mode = 'legacy';
  const getAceReliabilityMode = vi.fn(() => mode);
  const memory = { getAceReliabilityMode };
  expect(inspectCapabilityState({ memory: memory as never }).aceReliabilityMode, 'MUT_ACE_LIVE: 必须实时读取 memory.getAceReliabilityMode').toBe('legacy');
  mode = 'enhanced';
  expect(inspectCapabilityState({ memory: memory as never }).aceReliabilityMode).toBe('enhanced');
  expect(getAceReliabilityMode).toHaveBeenCalledTimes(2);

  const portSpies = {
    isAvailable: vi.fn(() => true),
    listForOrigin: vi.fn(),
    requestCredential: vi.fn(),
    fillSecret: vi.fn(),
    fillDesktopSecret: vi.fn(),
  };
  expect(inspectCapabilityState({ vault: portSpies }).vault).toEqual({ available: true });
  expect(inspectCapabilityState({ vault: () => portSpies }).vault).toEqual({ available: true });
  expect(inspectCapabilityState({ vault: () => null }).vault, 'MUT_VAULT_MOUNT: 未挂载 vaultPort 时 available 必须为 false').toEqual({ available: false });
  expect(inspectCapabilityState({ vault: undefined }).vault).toEqual({ available: false });
  for (const spy of Object.values(portSpies)) expect(spy).not.toHaveBeenCalled();

  let poolCount = 1;
  const accountPools = () => ({ configuredProviderCount: 1, totalAccountCount: poolCount });
  expect(inspectCapabilityState({ accountPools }).accountPools).toEqual({ configuredProviderCount: 1, totalAccountCount: 1 });
  poolCount = 4;
  expect(inspectCapabilityState({ accountPools }).accountPools).toEqual({ configuredProviderCount: 1, totalAccountCount: 4 });
  expect(inspectCapabilityState({}).accountPools).toBeUndefined();
  expect(inspectCapabilityState({ memory: {} as never }).aceReliabilityMode).toBeUndefined();

  const degraded = inspectCapabilityState({
    memory: { getAceReliabilityMode: () => { throw new Error('memory state locked'); } } as never,
    vault: () => { throw new Error('vault factory failed'); },
    accountPools: () => { throw new Error('provider_accounts_v1 invalid'); },
  });
  expect(degraded.aceReliabilityMode).toBeUndefined();
  expect(degraded.vault).toBeUndefined();
  expect(degraded.accountPools).toBeUndefined();
  const manifest = buildProductCapabilitiesManifest(degraded);
  expect(manifest.vault).toBeUndefined();
  expect(manifest.accountPools).toBeUndefined();
  expect(manifest.settings ?? {}).not.toHaveProperty('aceReliabilityMode');
});

test('快照深层凭证键、文本密钥与敏感键名经 sanitize 和 runInspectAppTool 脱敏且保留真字段', async () => {
  const skText = 'sk' + '-b3-nested-text-abcdef123456';
  const keyNameSecret = 'sk' + '-b3-keyname-fedcba654321';
  const opaque = {
    api: 'ak' + '-opaque-api-998877',
    client: 'cs' + '-opaque-client-998877',
    pass: 'pw' + '-opaque-pass-998877',
    tok: 'tok' + '-opaque-token-998877',
    pk: 'pk' + '-opaque-private-998877',
    keyValue: 'kv' + '-opaque-keyname-value-556677',
  };
  const allSecrets = [skText, keyNameSecret, ...Object.values(opaque)];
  const base = buildProductCapabilitiesManifest({
    settings: { ...DEFAULT_HOST_APP_SETTINGS, orchestratorEnabled: false, sessionOpenMode: 'single' },
    accountPools: { configuredProviderCount: 2, totalAccountCount: 3 },
    vault: { available: true },
  });
  const snapshot = {
    appVersion: 'test', sessionId: 'test',
    capabilities: {
      ...base,
      settings: {
        ...base.settings!,
        apiKey: opaque.api,
        Client_Secret: opaque.client,
        note: `前文 ${skText} 后文`,
      },
      accountPools: { ...base.accountPools!, password: opaque.pass },
      vault: { ...base.vault!, token: opaque.tok },
      injectedList: [{ credentials: { private_key: opaque.pk }, api_key: opaque.api, refreshToken: opaque.tok }],
      [keyNameSecret]: opaque.keyValue,
    },
    model: { providerId: null, modelId: null, contextWindowTokens: null, usedTokens: null, utilizationRatio: null },
    modes: { permissionMode: null, workMode: null }, tools: { enabled: [], disabled: [] },
    workspace: { workspaceRoot: null, extraRoots: [] }, team: null,
    backgroundTasks: { runningCount: 0, totalCount: 0, tasks: [] },
  } as unknown as InspectAppSnapshot;

  const rawJson = JSON.stringify(snapshot);
  for (const secret of allSecrets) expect(rawJson, '前提校准：脱敏前快照必须真含注入秘密').toContain(secret);

  const clean = sanitizeInspectSnapshot(snapshot);
  const resultAll = await runInspectAppTool(() => snapshot, { section: 'all' }, { sessionId: 'test' });
  const resultCaps = await runInspectAppTool(() => snapshot, { section: 'capabilities' }, { sessionId: 'test' });
  for (const output of [clean, resultAll, resultCaps]) {
    const serialized = JSON.stringify(output);
    for (const secret of allSecrets) expect(serialized, 'MUT_SANITIZE_DEEP: 脱敏出口不得含秘密值').not.toContain(secret);
    for (const key of ['apiKey', 'api_key', 'Client_Secret', 'password', 'token', 'credentials', 'private_key', 'refreshToken']) {
      expect(serialized, 'MUT_SANITIZE_DEEP: 脱敏出口不得含敏感键名').not.toContain(key);
    }
    expect(output).toMatchObject({ capabilities: {
      settings: { sessionOpenMode: 'single', note: '前文 [REDACTED:API_KEY] 后文' },
      accountPools: { configuredProviderCount: 2, totalAccountCount: 3 },
      vault: { available: true },
    } });
  }
  const cleanCaps = clean.capabilities!;
  expect(cleanCaps.accountPools).toEqual({ configuredProviderCount: 2, totalAccountCount: 3 });
  expect(cleanCaps.vault).toEqual({ available: true });
  expect(cleanCaps.settings).not.toHaveProperty('apiKey');
  expect(cleanCaps.settings).not.toHaveProperty('Client_Secret');
  expect(resultCaps).toMatchObject({ ok: true, capabilities: { vault: { available: true } } });
});
