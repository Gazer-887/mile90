import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { FIRECRAWL_CREDENTIAL_ID } from '../../src/core/tools/web-tools.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

test('受鉴权设置 IPC 只回传状态，搜索密钥加密保存且不被模型端口读取', async () => {
  const h = createIpcTestHarness();
  try {
    const status = () => h.invoke(IPC_CHANNELS.SETTINGS_FIRECRAWL_KEY_STATUS);
    const key = 'local-search-test-only';
    const location = path.join(h.runtime.layout.credentialsDir, FIRECRAWL_CREDENTIAL_ID + '.cred.json');
    expect(await status()).toEqual({ ok: true, data: false });
    expect(await h.invoke(IPC_CHANNELS.SETTINGS_FIRECRAWL_KEY_SET, key, { senderFrame: null })).toMatchObject({ ok: false });
    expect(fs.existsSync(location)).toBe(false);
    expect(await h.invoke(IPC_CHANNELS.SETTINGS_FIRECRAWL_KEY_SET, 'not\na\nkey')).toMatchObject({ ok: false });
    expect(await h.invoke(IPC_CHANNELS.SETTINGS_FIRECRAWL_KEY_SET, key)).toEqual({ ok: true, data: true });
    expect(await status()).toEqual({ ok: true, data: true });
    const wrote = fs.readFileSync(location, 'utf8');
    expect(wrote).not.toContain(key);
    const envelope = JSON.parse(wrote) as { cipherBase64: string };
    expect(Buffer.from(envelope.cipherBase64, 'base64').toString('utf8')).toBe(`enc:${key}`);
    h.runtime.updateSettings({ fontSize: 16 });
    expect(fs.readFileSync(h.runtime.layout.configPath, 'utf8')).not.toContain(key);
    await expect(h.runtime.credentialPort.getKey(FIRECRAWL_CREDENTIAL_ID)).rejects.toThrow(/网页搜索凭证/);
    expect(await h.invoke(IPC_CHANNELS.SETTINGS_FIRECRAWL_KEY_SET, null)).toEqual({ ok: true, data: false });
    expect(fs.existsSync(location)).toBe(false);
  } finally {
    h.cleanup();
  }
});
