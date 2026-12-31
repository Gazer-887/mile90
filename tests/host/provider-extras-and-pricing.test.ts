import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import {
  probeProviderProtocolsInputSchema,
  saveProviderConfigInputSchema,
  testProviderConnectionInputSchema,
  verifyProviderModelsInputSchema,
} from '../../src/host/ipc-schemas.js';
import { fetchProviderFavicon, ProviderExtrasStore, validateCustomIcon } from '../../src/host/runtime/provider-extras-store.js';
import { estimateUsageCostUsd, findCatalogPricing, resolveModelPricing } from '../../src/shared/model-pricing.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

const catalogAlias = 'models/anthropic/claude-sonnet-4-5-20250929';
const apiPricing = { currency: 'USD' as const, inputPerMillion: 2, cacheHitInputPerMillion: 1, outputPerMillion: 3 };
const free = { currency: 'USD' as const, inputPerMillion: 0, cacheHitInputPerMillion: 0, outputPerMillion: 0, updatedAt: '2026-12-05T00:00:00Z' };
const geminiFace = { protocol: 'gemini' as const, baseUrl: 'https://generativelanguage.googleapis.com', authMode: 'x-goog-api-key' as const };
const config = { ...geminiFace, id: 'vertex-draft', name: 'Gemini', defaultModelId: 'gemini-2.5-flash' };
const customHeaders = { 'X-Provider-Workspace': 'test-secret-workspace' };
const customIcon = { kind: 'builtin' as const, value: '  sparkle  ' };

describe('model reference pricing', () => {
  it('picks one source in precedence order and preserves the reference', () => {
    const alias = { ...free, inputPerMillion: null, cacheHitInputPerMillion: null, outputPerMillion: null, catalogAlias };
    const modelId = 'openai/gpt-4.1-mini-2025-04-14';
    expect(resolveModelPricing('p', modelId, { apiPricing, override: { ...free, catalogAlias } }))
      .toMatchObject({ source: 'override', effective: { inputPerMillion: 0 }, reference: { catalogId: 'claude-sonnet-4-5' }, isEstimated: true });
    expect(resolveModelPricing('p', modelId, { apiPricing, override: alias })).toMatchObject({ source: 'catalog-alias', effective: { catalogId: 'claude-sonnet-4-5' } });
    expect(resolveModelPricing('p', modelId, { apiPricing })).toMatchObject({ source: 'api', effective: apiPricing, reference: { catalogId: 'gpt-4.1-mini' } });
    expect(resolveModelPricing('p', modelId)).toMatchObject({ source: 'catalog-match', effective: { catalogId: 'gpt-4.1-mini' } });
    expect(resolveModelPricing('p', 'gpt-51-mock')).toEqual({ source: 'none', effective: null, reference: null, isEstimated: true });
    expect(findCatalogPricing('google/models/gemini-2.5-flash-lite-preview-09-2025')?.catalogId).toBe('gemini-2.5-flash-lite');
    expect(findCatalogPricing('openai/gpt-5.2')).toBeNull();
  });

  it('prices uncached input, cache reads, and output, converting explicit CNY rates', () => {
    const usage = { inputTokens: 1_000_000, cacheReadTokens: 500_000, outputTokens: 1_000_000, reasoningTokens: 100_000 };
    expect(estimateUsageCostUsd(usage, apiPricing)).toBe(4.5);
    expect(estimateUsageCostUsd(usage, { ...apiPricing, currency: 'CNY' }, 9)).toBe(0.5);
    expect(estimateUsageCostUsd(usage, { ...apiPricing, cacheHitInputPerMillion: null })).toBe(5);
    expect(estimateUsageCostUsd(usage, { ...apiPricing, outputPerMillion: null })).toBeNull();
    expect(estimateUsageCostUsd(usage, { ...apiPricing, currency: 'CNY' })).toBeNull();
    expect(estimateUsageCostUsd(usage, free)).toBe(0);
    expect(estimateUsageCostUsd({}, apiPricing)).toBeNull();
  });
});

describe('provider extras', () => {
  it('keeps header values in the secret store across instances and deletes all extras', async () => {
    const state = new Map<string, unknown>();
    const storage = { getAppState: (key: string) => state.get(key), setAppState: (key: string, value: unknown) => { state.set(key, value); } };
    const secretValues = new Map<string, string>();
    const secrets = {
      getSecret: async (key: string) => secretValues.get(key) ?? null,
      setSecret: async (key: string, value: string) => { secretValues.set(key, value); },
      deleteSecret: async (key: string) => { secretValues.delete(key); },
    };
    const saved = { ...config, hasApiKey: true, updatedAt: free.updatedAt };
    const first = new ProviderExtrasStore(storage, secrets);
    await first.saveProviderExtras(config.id, { customHeaders, customIcon });
    first.saveModelPricingOverride(config.id, config.defaultModelId, free);
    expect(state.get('provider_extras_v1')).toEqual({ icons: { [config.id]: { kind: 'builtin', value: 'sparkle' } }, headerKeys: { [config.id]: Object.keys(customHeaders) } });
    expect(JSON.stringify([...state])).not.toContain(customHeaders['X-Provider-Workspace']);
    expect(JSON.parse(secretValues.get(`provider-custom-headers:${config.id}`)!)).toEqual(customHeaders);
    const reopened = new ProviderExtrasStore(storage, secrets);
    expect(await reopened.hydrateProvidersWithExtras([saved])).toMatchObject([{ customHeaders, customIcon: { value: 'sparkle' } }]);
    expect(reopened.listModelPricingOverrides()).toEqual({ [`${config.id}::${config.defaultModelId}`]: free });
    await reopened.deleteProviderExtras(config.id);
    expect(await reopened.hydrateProvidersWithExtras([saved])).toEqual([saved]);
    expect(reopened.listModelPricingOverrides()).toEqual({});
    expect(secretValues.size).toBe(0);
  });

  it('rejects SVG scripting and unsafe favicon destinations, and accepts a public image', async () => {
    const svg = (markup: string) => ({ kind: 'data-url' as const, value: `data:image/svg+xml;base64,${Buffer.from(markup).toString('base64')}` });
    for (const markup of ['<svg><script/></svg>', '<svg onload = "x"/>', '<svg><foreignObject/></svg>', '<svg><a href="javascript:foo"/></svg>']) {
      expect(() => validateCustomIcon(svg(markup))).toThrow();
    }
    const icon = svg('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const fetchImpl = vi.fn(async () => new Response(Buffer.from(icon.value.split(',')[1], 'base64'), { headers: { 'content-type': 'image/svg+xml' } }));
    for (const host of ['127.7.0.1', '10.0.1.2', '172.31.2.3', '192.168.0.2', '169.254.169.254', '100.100.100.200', '[::1]', '[::ffff:127.0.0.1]', '[fc00::2]', '[fe80::3]', 'localhost.', 'router.local']) {
      expect(await fetchProviderFavicon(`http://${host}/v1`, fetchImpl)).toMatchObject({ ok: false });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await fetchProviderFavicon('https://1.1.1.1/v1', fetchImpl)).toEqual({ ok: true, icon: { ...icon, kind: 'favicon' } });
    expect(fetchImpl).toHaveBeenCalledWith('https://1.1.1.1/favicon.ico', expect.objectContaining({ redirect: 'manual' }));
  });

  it('bounds streamed favicon bytes and converts a bitmap ICO to a storable PNG', async () => {
    const overLimit = async () => new Response(new Uint8Array(65_537), { headers: { 'content-type': 'image/png' } });
    expect(await fetchProviderFavicon('https://1.1.1.1', overLimit)).toEqual({ ok: false, error: 'FAVICON_TOO_LARGE' });
    const ico = Buffer.alloc(70);
    ico.writeUInt16LE(1, 2);
    ico.writeUInt16LE(1, 4);
    ico[6] = ico[7] = 1;
    ico.writeUInt32LE(48, 14);
    ico.writeUInt32LE(22, 18);
    ico.writeUInt32LE(40, 22);
    ico.writeInt32LE(1, 26);
    ico.writeInt32LE(2, 30);
    ico.writeUInt16LE(1, 34);
    ico.writeUInt16LE(32, 36);
    ico.set([1, 2, 3, 255], 62);
    const result = await fetchProviderFavicon('https://1.1.1.1', async () => new Response(ico, { headers: { 'content-type': 'image/x-icon' } }));
    expect(result).toMatchObject({ ok: true, icon: { value: expect.stringMatching(/^data:image\/png;base64,iVBORw0KGgo/) } });
  });
});

describe('provider IPC', () => {
  it('accepts Gemini drafts and rejects incompatible auth and unexpected keys', () => {
    expect(saveProviderConfigInputSchema.safeParse({ ...config, customHeaders, customIcon }).success).toBe(true);
    expect(testProviderConnectionInputSchema.safeParse({ ...geminiFace, providerId: config.id, customHeaders }).success).toBe(true);
    expect(probeProviderProtocolsInputSchema.safeParse({ providerId: config.id, faces: [geminiFace], trialModelId: config.defaultModelId, customHeaders }).success).toBe(true);
    expect(verifyProviderModelsInputSchema.safeParse({ draft: { ...geminiFace, customHeaders }, modelIds: [config.defaultModelId] }).success).toBe(true);
    expect(verifyProviderModelsInputSchema.safeParse({ draft: { ...geminiFace, unexpected: true }, modelIds: [config.defaultModelId] }).success).toBe(false);
    expect(saveProviderConfigInputSchema.safeParse({ ...config, authMode: 'x-api-key' }).success).toBe(false);
    expect(testProviderConnectionInputSchema.safeParse({ ...geminiFace, protocol: 'openai-responses', providerId: config.id }).success).toBe(false);
  });

  it('persists encrypted headers and pricing and uses saved or draft credentials through desktop IPC', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => (
      String(url).endsWith(':generateContent')
        ? Response.json({ candidates: [{ finishReason: 'STOP' }] })
        : Response.json({ models: [{ name: `models/${config.defaultModelId}` }] })
    ));
    const harness = createIpcTestHarness();
    try {
      const { invoke, runtime } = harness;
      const withExtras = { ...config, customHeaders, customIcon };
      expect(await invoke(IPC_CHANNELS.PROVIDER_CONFIG_SAVE, withExtras)).toMatchObject({ ok: true, data: { id: config.id, customHeaders, customIcon: { value: 'sparkle' } } });
      const credentialFiles = fs.readdirSync(runtime.layout.credentialsDir).filter((name) => name.endsWith('.cred.json'));
      expect(credentialFiles).toHaveLength(1);
      expect(fs.readFileSync(path.join(runtime.layout.credentialsDir, credentialFiles[0]), 'utf8')).not.toContain(customHeaders['X-Provider-Workspace']);
      expect(await invoke(IPC_CHANNELS.PROVIDER_CONFIG_SAVE, config)).toMatchObject({ ok: true, data: { customHeaders } });
      expect(await invoke(IPC_CHANNELS.MODEL_PRICING_SAVE, { providerId: config.id, modelId: config.defaultModelId, override: free })).toMatchObject({ ok: true });
      expect(await invoke(IPC_CHANNELS.MODEL_PRICING_LIST)).toEqual({ ok: true, data: { overrides: { [`${config.id}::${config.defaultModelId}`]: free } } });
      const verifyInput = { providerId: config.id, modelIds: [config.defaultModelId] };
      expect(await invoke(IPC_CHANNELS.PROVIDER_VERIFY_MODELS, verifyInput)).toMatchObject({ ok: true, data: { results: [{ modelId: config.defaultModelId, protocol: 'gemini', ok: false }] } });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(await invoke(IPC_CHANNELS.PROVIDER_KEY_SET, { providerId: config.id, apiKey: 'test-saved-key' })).toMatchObject({ ok: true });
      expect(await invoke(IPC_CHANNELS.PROVIDER_VERIFY_MODELS, verifyInput)).toMatchObject({ ok: true, data: { results: [{ protocol: 'gemini', ok: true, status: 200 }] } });
      const endpoint = `${config.baseUrl}/v1beta/models/${config.defaultModelId}:generateContent`;
      expect(fetchSpy).toHaveBeenLastCalledWith(
        endpoint,
        expect.objectContaining({ headers: expect.objectContaining({ 'x-goog-api-key': 'test-saved-key', ...customHeaders }) }),
        expect.objectContaining({ providerId: config.id, protocol: 'gemini' }),
      );
      const draft = { ...geminiFace, apiKey: 'test-draft-key', customHeaders: { 'X-Provider-Workspace': 'draft-workspace' } };
      expect(await invoke(IPC_CHANNELS.PROVIDER_VERIFY_MODELS, { ...verifyInput, draft })).toMatchObject({ ok: true, data: { results: [{ ok: true }] } });
      expect(fetchSpy).toHaveBeenLastCalledWith(
        endpoint,
        expect.objectContaining({ headers: expect.objectContaining({ 'x-goog-api-key': 'test-draft-key', ...draft.customHeaders }) }),
        expect.objectContaining({ providerId: config.id, protocol: 'gemini' }),
      );
      expect(await invoke(IPC_CHANNELS.PROVIDER_REFRESH_MODELS, { providerId: config.id })).toMatchObject({ ok: true, data: { ok: true } });
      expect(fetchSpy).toHaveBeenLastCalledWith(
        `${config.baseUrl}/v1beta/models`,
        expect.objectContaining({ headers: expect.objectContaining(customHeaders) }),
      );
      expect(await invoke(IPC_CHANNELS.PROVIDER_FETCH_FAVICON, { baseUrl: 'http://127.0.0.1' })).toMatchObject({ ok: true, data: { ok: false } });
      expect(await invoke(IPC_CHANNELS.PROVIDER_CONFIG_DELETE, { providerId: config.id })).toMatchObject({ ok: true, data: { deleted: true } });
      const listed = await invoke<Array<{ id: string }>>(IPC_CHANNELS.PROVIDER_CONFIG_LIST);
      expect(listed.ok && listed.data.every(({ id }) => id !== config.id)).toBe(true);
      expect(await invoke(IPC_CHANNELS.MODEL_PRICING_LIST)).toEqual({ ok: true, data: { overrides: {} } });
      expect(fs.readdirSync(runtime.layout.credentialsDir)).toEqual([]);
    } finally {
      await harness.cleanupAsync();
      fetchSpy.mockRestore();
    }
  });
});
