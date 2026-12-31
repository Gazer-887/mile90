import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AppUpdateInstallStateStore,
  createUpdateInstallState,
  UPDATE_INSTALL_STATE_FILENAME,
} from '../../src/main/app-update-install-state.js';
import {
  computeUpdateSignerKeyId,
  serializeUpdateManifestPayload,
  type UpdateManifest,
} from '../../src/shared/update-manifest.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-update-state-'));
  tempDirs.push(dir);
  return dir;
}

async function makeManifest(): Promise<UpdateManifest> {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const manifest: UpdateManifest = {
    schemaVersion: 1,
    keyId: await computeUpdateSignerKeyId(publicKey),
    version: '0.2.0',
    platform: process.platform as UpdateManifest['platform'],
    arch: process.arch as UpdateManifest['arch'],
    artifact: 'setup',
    size: 1024,
    sha256: 'a'.repeat(64),
    url: 'https://example.invalid/setup.exe',
    releaseNotes: null,
    signature: '',
  };
  manifest.signature = crypto
    .sign(null, Buffer.from(serializeUpdateManifestPayload(manifest)), privateKey)
    .toString('base64');
  return manifest;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('AppUpdateInstallStateStore', () => {
  it('私有状态可写、可读、可清理，且只记录相对文件名', async () => {
    const dir = makeTempDir();
    const store = new AppUpdateInstallStateStore(dir);
    const manifest = await makeManifest();
    const installerPath = path.join(dir, 'jiushililu-0.2.0-setup.exe');
    const state = createUpdateInstallState({
      manifest, installerPath, downloadDir: dir, phase: 'launched', launchedAt: '2026-12-11T03:00:00+08:00',
    });
    store.write(state);
    expect(store.read()).toEqual(state);
    expect(store.read()?.installerFileName).toBe('jiushililu-0.2.0-setup.exe');
    expect(fs.existsSync(path.join(dir, UPDATE_INSTALL_STATE_FILENAME))).toBe(true);
    store.clear();
    expect(store.read()).toBeNull();
  });

  it('拒绝路径穿越、字段篡改与安装器目录外路径', async () => {
    const dir = makeTempDir();
    const store = new AppUpdateInstallStateStore(dir);
    const manifest = await makeManifest();
    const installerPath = path.join(dir, 'jiushililu-0.2.0-setup.exe');
    const state = createUpdateInstallState({
      manifest, installerPath, downloadDir: dir, phase: 'launched', launchedAt: '2026-12-11T03:00:00+08:00',
    });
    expect(() => createUpdateInstallState({
      manifest, installerPath: path.join(dir, '..', 'jiushililu-0.2.0-setup.exe'),
      downloadDir: dir, phase: 'launched', launchedAt: state.launchedAt,
    })).toThrow('安装器必须位于更新下载目录');

    store.write({ ...state, installerFileName: '../jiushililu-0.2.0-setup.exe' });
    expect(store.read()).toBeNull();
    store.write({ ...state, installerFileName: 'unrelated.exe' });
    expect(store.read()).toBeNull();
    store.write({ ...state, sha256: 'b'.repeat(64) });
    expect(store.read()).toBeNull();
  });
});
