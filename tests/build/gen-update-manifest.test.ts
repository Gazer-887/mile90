import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { serializeUpdateManifestPayload, updateManifestSchema, verifyUpdateManifest } from '../../src/shared/update-manifest.js';

const tempDirs: string[] = [];
const scriptPath = path.resolve('scripts/build/gen-update-manifest.mjs');

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-update-manifest-'));
  tempDirs.push(dir);
  return dir;
}

function runGenerator(args: string[]) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return result;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('gen-update-manifest CLI', () => {
  it('从受控真实文件生成可由共享验签函数接受的清单，且不落私钥', async () => {
    const dir = makeTempDir();
    const artifactPath = path.join(dir, 'setup fixture.exe');
    const payload = crypto.randomBytes(256 * 1024 + 1);
    fs.writeFileSync(artifactPath, payload);
    const outputPath = path.join(dir, 'latest.json');
    const publicKeyPath = path.join(dir, 'fixture.pub.pem');

    const result = runGenerator([
      '--fixture',
      '--artifact', artifactPath,
      '--version', '1.0.0',
      '--platform', 'win32',
      '--arch', 'x64',
      '--artifact-kind', 'setup',
      '--url', 'https://example.invalid/setup.exe',
      '--release-notes', '隔离签发夹具',
      '--output', outputPath,
      '--public-key-out', publicKeyPath,
    ]);

    expect(result.status, result.stderr).toBe(0);
    const manifest = updateManifestSchema.parse(JSON.parse(fs.readFileSync(outputPath, 'utf8')));
    const publicKeyPem = fs.readFileSync(publicKeyPath, 'utf8');
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      version: '1.0.0',
      platform: 'win32',
      arch: 'x64',
      artifact: 'setup',
      size: payload.length,
      sha256: crypto.createHash('sha256').update(payload).digest('hex'),
      url: 'https://example.invalid/setup.exe',
      releaseNotes: '隔离签发夹具',
    });
    const keyId = crypto.createHash('sha256').update(publicKeyPem.trim()).digest('hex').slice(0, 16);
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const expectedPayload = Buffer.from(
      `jsll-update-manifest:v1:{"schemaVersion":1,"keyId":"${keyId}","version":"1.0.0",` +
      `"platform":"win32","arch":"x64","artifact":"setup","size":${payload.length},` +
      `"sha256":"${sha256}","url":"https://example.invalid/setup.exe","releaseNotes":"隔离签发夹具"}`,
      'utf8',
    );
    expect(Buffer.from(serializeUpdateManifestPayload(manifest))).toEqual(expectedPayload);
    expect(crypto.verify(null, expectedPayload, publicKeyPem, Buffer.from(manifest.signature, 'base64'))).toBe(true);
    await expect(verifyUpdateManifest(manifest, [publicKeyPem])).resolves.toMatchObject({
      valid: true,
      reason: 'verified',
    });
    expect(fs.readdirSync(dir).sort()).toEqual([
      'fixture.pub.pem',
      'latest.json',
      'setup fixture.exe',
    ]);
  });

  it('篡改已签清单版本后共享验签失败', async () => {
    const dir = makeTempDir();
    const artifactPath = path.join(dir, 'setup.exe');
    fs.writeFileSync(artifactPath, Buffer.from('controlled-installer'));
    const outputPath = path.join(dir, 'latest.json');
    const publicKeyPath = path.join(dir, 'fixture.pub.pem');
    const generated = runGenerator([
      '--fixture',
      '--artifact', artifactPath,
      '--output', outputPath,
      '--public-key-out', publicKeyPath,
    ]);
    expect(generated.status, generated.stderr).toBe(0);

    const manifest = JSON.parse(fs.readFileSync(outputPath, 'utf8')) as Record<string, unknown>;
    const publicKeyPem = fs.readFileSync(publicKeyPath, 'utf8');
    await expect(verifyUpdateManifest(manifest, [publicKeyPem])).resolves.toMatchObject({ valid: true });
    await expect(
      verifyUpdateManifest({ ...manifest, version: '1.0.1' }, [publicKeyPem]),
    ).resolves.toMatchObject({ valid: false, reason: 'invalid-signature' });
  });

  it('拒绝非法 SemVer 与非 HTTPS 地址', () => {
    const dir = makeTempDir();
    const artifactPath = path.join(dir, 'setup.exe');
    fs.writeFileSync(artifactPath, Buffer.from('controlled-installer'));
    const outputPath = path.join(dir, 'latest.json');
    const publicKeyPath = path.join(dir, 'fixture.pub.pem');

    const invalidVersion = runGenerator([
      '--fixture',
      '--artifact', artifactPath,
      '--version', 'v1.0.0',
      '--output', outputPath,
      '--public-key-out', publicKeyPath,
    ]);
    expect(invalidVersion.status).not.toBe(0);
    expect(invalidVersion.stderr).toContain('非法严格 SemVer');

    const invalidUrl = runGenerator([
      '--fixture',
      '--artifact', artifactPath,
      '--url', 'http://example.invalid/setup.exe',
      '--output', outputPath,
      '--public-key-out', publicKeyPath,
    ]);
    expect(invalidUrl.status).not.toBe(0);
    expect(invalidUrl.stderr).toContain('必须是 HTTPS');
    expect(fs.readdirSync(dir)).toEqual(['setup.exe']);
  });

  it('夹具参数不完整或输出冲突时保留磁盘原样', () => {
    const dir = makeTempDir();
    const artifactPath = path.join(dir, 'setup.exe');
    const payload = 'controlled-installer';
    fs.writeFileSync(artifactPath, payload);
    const outputPath = path.join(dir, 'latest.json');
    const args = ['--fixture', '--artifact', artifactPath, '--output', outputPath];
    const missing = runGenerator(args);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('--public-key-out');
    expect(fs.readdirSync(dir)).toEqual(['setup.exe']);

    const collision = runGenerator([...args, '--public-key-out', artifactPath]);
    expect(collision.status).toBe(1);
    expect(fs.readFileSync(artifactPath, 'utf8')).toBe(payload);
    expect(fs.readdirSync(dir)).toEqual(['setup.exe']);

    fs.mkdirSync(outputPath);
    const keyPath = path.join(dir, 'fixture.pub.pem');
    const badDestination = runGenerator([...args, '--public-key-out', keyPath]);
    expect(badDestination.status).toBe(1);
    expect(badDestination.stderr).toContain('输出路径必须是普通文件');
    expect(fs.existsSync(keyPath)).toBe(false);
  });

  it('非夹具签发只输出清单，公私钥不匹配时不改写清单', async () => {
    const dir = makeTempDir();
    const artifactPath = path.join(dir, 'setup.exe');
    const privateKeyPath = path.join(dir, 'signer.pem');
    const publicKeyPath = path.join(dir, 'signer.pub.pem');
    const outputPath = path.join(dir, 'latest.json');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    fs.writeFileSync(artifactPath, 'controlled-installer');
    fs.writeFileSync(privateKeyPath, privateKeyPem);
    fs.writeFileSync(publicKeyPath, publicKeyPem.replaceAll('\n', '\r\n'));
    const args = [
      '--artifact', artifactPath, '--output', outputPath,
      '--private-key', privateKeyPath, '--public-key', publicKeyPath,
    ];
    const signed = runGenerator(args);
    expect(signed.status, signed.stderr).toBe(0);
    const original = fs.readFileSync(outputPath, 'utf8');
    await expect(verifyUpdateManifest(JSON.parse(original), [publicKeyPem])).resolves.toMatchObject({ valid: true });
    expect(`${signed.stdout}${signed.stderr}${original}`.includes(privateKeyPem.split('\n')[1])).toBe(false);
    expect(fs.readFileSync(privateKeyPath, 'utf8') === privateKeyPem).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(['latest.json', 'setup.exe', 'signer.pem', 'signer.pub.pem']);

    const wrongKey = crypto.generateKeyPairSync('ed25519').publicKey;
    fs.writeFileSync(publicKeyPath, wrongKey.export({ type: 'spki', format: 'pem' }));
    const rejected = runGenerator(args);
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('提供的公钥与私钥不匹配');
    expect(`${rejected.stdout}${rejected.stderr}`.includes(privateKeyPem.split('\n')[1])).toBe(false);
    expect(fs.readFileSync(outputPath, 'utf8')).toBe(original);
  });
});

describe('run-dist 更新清单开关', () => {
  it('默认只构建，显式开关只签本轮生成的安装器', async () => {
    const dir = makeTempDir();
    const buildDir = path.join(dir, 'scripts', 'build');
    const builderDir = path.join(dir, 'node_modules', 'electron-builder');
    const releaseDir = path.join(dir, 'release');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module","version":"1.0.0"}');
    for (const folder of [buildDir, builderDir, releaseDir, path.join(dir, 'out', 'cli'),
      path.join(dir, 'build', 'cli')]) {
      fs.mkdirSync(folder, { recursive: true });
    }
    for (const file of ['gen-update-manifest.mjs', 'run-dist.mjs']) {
      fs.copyFileSync(path.join('scripts', 'build', file), path.join(buildDir, file));
    }
    // 发布准入与 Stage 2 制品审计分别由 release-gate.test.ts / release-artifact-gate.test.ts 覆盖，
    // 此处只隔离验证更新清单签发开关与过期产物拒绝。
    const quality = path.join(dir, 'scripts', 'quality');
    fs.mkdirSync(quality);
    fs.writeFileSync(
      path.join(quality, 'release-gate.mjs'),
      `export function checkRelease() { return { head: '${'a'.repeat(40)}', tree: '${'b'.repeat(40)}', digest: '${'c'.repeat(64)}' }; }`,
    );
    fs.writeFileSync(path.join(quality, 'engine.mjs'), 'export function assertBuiltDesktop() {}');
    for (const [file, code] of [
      ['build-sandbox-helper.mjs', 'export function ensureSandboxHelperBuilt() {}'],
      ['run-electron-vite.mjs', ''],
      ['run-cli-build.mjs', ''],
      ['audit-artifact-licenses.mjs', "export const DEFAULT_RUNTIME_POLICY_PATH = 'runtime-license-policy.json';"],
      [
        'verify-release-artifact.mjs',
        `import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
export function verifyUnpackedArtifact() { return { platform: 'win32', arch: 'x64', fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}', fileManifest: [], appAsarSha256: '${'a'.repeat(64)}', ffmpegDllSha256: '${'f'.repeat(64)}', mainExeSha256: '${'e'.repeat(64)}', electronVersion: '44.9.3', chromiumVersion: '152.0.7977.167', policyLoaded: { policy: { policyId: 'test' }, sha256: '${'b'.repeat(64)}' }, trustedBinariesLoaded: { sha256: '${'c'.repeat(64)}' }, licenseFileHashes: {}, audit: { counts: {}, chromiumLgplSummary: { categoryCounts: {} }, publicBinaryDistributionPrerequisites: [] } }; }
export function verifySetupAgainstUnpacked({ setupPath }) { const buf = fs.readFileSync(setupPath); return { targetKind: 'setup', setupFile: path.basename(setupPath), setupSize: buf.length, setupSha256: crypto.createHash('sha256').update(buf).digest('hex'), app64Sha256: '${'6'.repeat(64)}', fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}' }; }
export function verifyPortableAgainstUnpacked({ portablePath }) { const buf = fs.readFileSync(portablePath); return { targetKind: 'portable', portableFile: path.basename(portablePath), portableSize: buf.length, portableSha256: crypto.createHash('sha256').update(buf).digest('hex'), app64Sha256: '${'7'.repeat(64)}', fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}' }; }
export function buildArtifactLicenseReceipt({ head, tree, reviewSha256, setupResult, portableResult }) { return { version: 1, stage: 'desktop-binary-artifact', officialReleaseEligible: true, head, tree, reviewSha256, platform: 'win32', arch: 'x64', passed: true, partial: false, fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}', buildTargets: { unpacked: { targetKind: 'unpacked', platform: 'win32', arch: 'x64', fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}' }, setup: { targetKind: 'setup', file: setupResult.setupFile, size: setupResult.setupSize, sha256: setupResult.setupSha256, app64Sha256: setupResult.app64Sha256, fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}' }, portable: { targetKind: 'portable', file: portableResult.portableFile, size: portableResult.portableSize, sha256: portableResult.portableSha256, app64Sha256: portableResult.app64Sha256, fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}' } } }; }
export function writeArtifactLicenseReceipt(p, receipt) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(receipt, null, 2)); return { path: p, sha256: '${'1'.repeat(64)}' }; }`,
      ],
    ]) {
      fs.writeFileSync(path.join(buildDir, file), code);
    }
    for (const name of ['out/cli/bin.js', 'build/cli/m90.exe', 'build/cli/mile90.exe']) {
      fs.writeFileSync(path.join(dir, name), 'controlled build artifact');
    }
    const setup = 'Jiushililu-Setup-1.0.0-x64.exe';
    fs.writeFileSync(path.join(releaseDir, setup), 'stale installer');
    fs.writeFileSync(path.join(builderDir, 'cli.js'), `
      const fs = require('node:fs');
      if (process.argv.includes('--update-manifest-fixture')) process.exit(9);
      if (!process.argv.includes('--dir') && !fs.existsSync('skip-build')) {
        fs.writeFileSync('release/${setup}', 'new installer');
        fs.writeFileSync('release/${setup}.blockmap', 'map');
        fs.writeFileSync('release/Jiushililu-Portable-1.0.0-x64.exe', 'portable');
      }
    `);
    function dist(...args: string[]) {
      const result = spawnSync(process.execPath, [path.join(buildDir, 'run-dist.mjs'), ...args], {
        cwd: dir, encoding: 'utf8',
      });
      if (result.error) throw result.error;
      return result;
    }

    expect(dist('--dir').status).toBe(0);
    expect(fs.readdirSync(releaseDir)).toEqual([setup]);
    expect(dist('--dir', '--update-manifest-fixture').status).toBe(2);
    fs.writeFileSync(path.join(dir, 'skip-build'), '1');
    const stale = dist('--update-manifest-fixture');
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain('from this build');
    expect(fs.readdirSync(releaseDir)).toEqual([setup]);

    fs.unlinkSync(path.join(dir, 'skip-build'));
    const fresh = dist('--update-manifest-fixture');
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(fresh.stdout).toContain('DIST_PORTABLE_SHA256=');
    const manifest = JSON.parse(fs.readFileSync(path.join(releaseDir, 'update-manifest.fixture.json'), 'utf8'));
    const key = fs.readFileSync(path.join(releaseDir, 'update-manifest.fixture.pub.pem'), 'utf8');
    await expect(verifyUpdateManifest(manifest, [key])).resolves.toMatchObject({ valid: true });
    expect(manifest).toMatchObject({
      size: Buffer.byteLength('new installer'),
      sha256: crypto.createHash('sha256').update('new installer').digest('hex'),
    });
  });

  it('R4-P1-02 --verify-receipt 强制消费同一份受审制品依据，拒绝错目标、篡改产物、诊断输出或缺失主回审', () => {
    const dir = makeTempDir();
    const setupPath = path.join(dir, 'Jiushililu-Setup-1.0.0-x64.exe');
    const portablePath = path.join(dir, 'Jiushililu-Portable-1.0.0-x64.exe');
    fs.writeFileSync(setupPath, 'setup-binary');
    fs.writeFileSync(portablePath, 'portable-binary');
    const setupSha = crypto.createHash('sha256').update('setup-binary').digest('hex');
    const portableSha = crypto.createHash('sha256').update('portable-binary').digest('hex');
    const receiptPath = path.join(dir, 'artifact-license.json');
    const baseReceipt = {
      version: 1,
      stage: 'desktop-binary-artifact',
      officialReleaseEligible: true,
      passed: true,
      partial: false,
      reviewSha256: 'a'.repeat(64),
      platform: 'win32',
      arch: 'x64',
      fileCount: 3,
      fileManifestSha256: 'd'.repeat(64),
      buildTargets: {
        unpacked: { targetKind: 'unpacked', platform: 'win32', arch: 'x64', fileCount: 3, fileManifestSha256: 'd'.repeat(64) },
        setup: { targetKind: 'setup', file: path.basename(setupPath), size: Buffer.byteLength('setup-binary'), sha256: setupSha, app64Sha256: '1'.repeat(64), fileCount: 3, fileManifestSha256: 'd'.repeat(64) },
        portable: { targetKind: 'portable', file: path.basename(portablePath), size: Buffer.byteLength('portable-binary'), sha256: portableSha, app64Sha256: '2'.repeat(64), fileCount: 3, fileManifestSha256: 'd'.repeat(64) },
      },
    };
    fs.writeFileSync(receiptPath, JSON.stringify(baseReceipt, null, 2));

    const outSetup = path.join(dir, 'setup-latest.json');
    const pubSetup = path.join(dir, 'setup.pub.pem');
    expect(runGenerator([
      '--fixture', '--artifact', setupPath, '--artifact-kind', 'setup',
      '--platform', 'win32', '--arch', 'x64', '--verify-receipt', receiptPath,
      '--output', outSetup, '--public-key-out', pubSetup,
    ]).status).toBe(0);

    const outPortable = path.join(dir, 'portable-latest.json');
    const pubPortable = path.join(dir, 'portable.pub.pem');
    expect(runGenerator([
      '--fixture', '--artifact', portablePath, '--artifact-kind', 'portable',
      '--platform', 'win32', '--arch', 'x64', '--verify-receipt', receiptPath,
      '--output', outPortable, '--public-key-out', pubPortable,
    ]).status).toBe(0);

    // 错目标类型（拿 portable 当 setup 签发）-> 拒绝
    const wrongTarget = runGenerator([
      '--fixture', '--artifact', portablePath, '--artifact-kind', 'setup',
      '--platform', 'win32', '--arch', 'x64', '--verify-receipt', receiptPath,
      '--output', path.join(dir, 'bad1.json'), '--public-key-out', path.join(dir, 'bad1.pub.pem'),
    ]);
    expect(wrongTarget.status).toBe(1);
    expect(wrongTarget.stderr).toContain('哈希或大小不一致');

    // 诊断输出冒充回执 -> 拒绝
    const diagPath = path.join(dir, 'diagnose.json');
    fs.writeFileSync(diagPath, JSON.stringify({ ...baseReceipt, mode: 'diagnostic', officialReleaseEligible: false }));
    const fromDiag = runGenerator([
      '--fixture', '--artifact', setupPath, '--artifact-kind', 'setup',
      '--platform', 'win32', '--arch', 'x64', '--verify-receipt', diagPath,
      '--output', path.join(dir, 'bad2.json'), '--public-key-out', path.join(dir, 'bad2.pub.pem'),
    ]);
    expect(fromDiag.status).toBe(1);
    expect(fromDiag.stderr).toContain('诊断输出');

    // 缺少主回审摘要 -> 拒绝
    const noReviewPath = path.join(dir, 'no-review.json');
    fs.writeFileSync(noReviewPath, JSON.stringify({ ...baseReceipt, reviewSha256: null }));
    const noReview = runGenerator([
      '--fixture', '--artifact', setupPath, '--artifact-kind', 'setup',
      '--platform', 'win32', '--arch', 'x64', '--verify-receipt', noReviewPath,
      '--output', path.join(dir, 'bad3.json'), '--public-key-out', path.join(dir, 'bad3.pub.pem'),
    ]);
    expect(noReview.status).toBe(1);
    expect(noReview.stderr).toContain('主回审');

    // R4 独立审修回归：内容字节完全相同但文件名不符回执 target.file -> 拒绝（防拿 B 文件名签发 A 回执或反之）
    const renamedCopy = path.join(dir, 'Jiushililu-Portable-1.0.0-x64-copy.exe');
    fs.copyFileSync(setupPath, renamedCopy);
    const wrongName = runGenerator([
      '--fixture', '--artifact', renamedCopy, '--artifact-kind', 'setup',
      '--platform', 'win32', '--arch', 'x64', '--verify-receipt', receiptPath,
      '--output', path.join(dir, 'bad4.json'), '--public-key-out', path.join(dir, 'bad4.pub.pem'),
    ]);
    expect(wrongName.status).toBe(1);
    expect(wrongName.stderr).toContain('文件名');

    for (const badArgs of [
      ['--fixture', '--fixture'],
      ['--artifact'],
      ['--unknown'],
      ['--fixture', '--artifact', setupPath],
    ]) {
      expect(runGenerator(badArgs).status, badArgs.join(' ')).not.toBe(0);
    }
  });
});

it('发布不再依赖旧桌面桥 构建脚本', () => {
  expect(fs.readFileSync('scripts/build/run-dist.mjs', 'utf8')).not.toContain('uia-bridge');
});
