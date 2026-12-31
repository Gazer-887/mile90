#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const SIGNATURE_DOMAIN = 'jsll-update-manifest:v1:';
const STRICT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function fail(message) {
  console.error(`[gen-update-manifest] ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = new Map();
  const booleanFlags = new Set(['--fixture', '--help']);
  const valueFlags = new Set([
    '--artifact', '--output', '--version', '--platform', '--arch', '--artifact-kind',
    '--url', '--release-notes', '--private-key', '--public-key', '--public-key-out', '--verify-receipt',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (booleanFlags.has(token)) {
      if (args.has(token.slice(2))) fail(`参数重复：${token}`);
      args.set(token.slice(2), true);
      continue;
    }
    if (!token.startsWith('--') || !valueFlags.has(token)) fail(`未知参数：${token}`);
    const key = token.slice(2);
    if (args.has(key)) fail(`参数重复：${token}`);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) fail(`参数 --${key} 缺少值`);
    args.set(key, value);
    i += 1;
  }
  return args;
}

function verifyArtifactAgainstReceipt({ receiptPath, artifactFileName, artifactKind, platform, arch, size, sha256 }) {
  const abs = path.resolve(receiptPath);
  const info = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!info?.isFile() || info.isSymbolicLink() || fs.realpathSync(abs) !== abs) {
    fail(`--verify-receipt 指定的受审制品回执不存在或为符号链接：${abs}`);
  }
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch {
    fail(`--verify-receipt 回执 JSON 损坏：${abs}`);
  }
  const shaRe = /^[a-f0-9]{64}$/;
  if (
    receipt?.version !== 1 ||
    receipt.stage !== 'desktop-binary-artifact' ||
    receipt.officialReleaseEligible !== true ||
    receipt.mode === 'diagnostic' ||
    receipt.passed !== true ||
    receipt.partial !== false ||
    receipt.error ||
    !shaRe.test(String(receipt.reviewSha256 ?? ''))
  ) {
    fail('受审制品回执无效、为诊断输出、未通过或缺少主回审绑定');
  }
  if (receipt.platform !== platform || receipt.arch !== arch) {
    fail(`更新清单平台/架构（${platform}-${arch}）与受审制品回执（${String(receipt.platform)}-${String(receipt.arch)}）不一致`);
  }
  const target = receipt.buildTargets?.[artifactKind];
  if (!target || target.targetKind !== artifactKind) {
    fail(`受审制品回执缺少或类型不匹配 buildTargets.${artifactKind}`);
  }
  if (target.size !== size || target.sha256 !== sha256) {
    fail(`待签发产物与受审制品回执中 ${artifactKind} 哈希或大小不一致（回执=${String(target.sha256)}/${String(target.size)}B，实际=${sha256}/${size}B）`);
  }
  if (target.file && target.file !== artifactFileName) {
    fail(`待签发产物文件名（${artifactFileName}）与受审制品回执中 ${artifactKind} 记录（${String(target.file)}）不一致`);
  }
  if (
    !shaRe.test(String(receipt.fileManifestSha256 ?? '')) ||
    target.fileManifestSha256 !== receipt.fileManifestSha256
  ) {
    fail(`受审制品回执中 ${artifactKind} 未与完整分发文件清单摘要对齐`);
  }
}

function printHelp() {
  console.log(`用法：
  node scripts/build/gen-update-manifest.mjs --artifact <file> --output <json> [选项]

选项：
  --fixture                 使用内存临时 Ed25519 密钥，只输出公钥与清单
  --version <semver>        默认读取 package.json.version
  --platform <win32>        默认 win32
  --arch <x64|arm64>        默认 process.arch
  --artifact-kind <kind>    setup 或 portable，默认 setup
  --url <https-url>         默认 https://example.invalid/<文件名>
  --release-notes <text>    可选，最多 20000 字符
  --private-key <pem>        非 fixture 模式必填；私钥绝不输出
  --public-key <pem>         可选，默认从私钥派生
  --public-key-out <pem>    fixture 模式公钥落盘路径
  --verify-receipt <json>   可选，强制核对待签发产物与受审 artifact-license.json 回执一致
  --output <json>           清单输出路径`);
}

function isStrictSemVer(version) {
  return typeof version === 'string' && STRICT_SEMVER_RE.test(version);
}

function isAllowedHttpsUrl(rawUrl) {
  // 与共享清单一致，拒绝 URL 解析时会归一化的控制字符。
  // eslint-disable-next-line no-control-regex
  if (!/^https:\/\/[^/@?#]+(?=[/?]|$)/i.test(rawUrl) || /[\s\u0000-\u001f\u007f\\#]/u.test(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.hash;
  } catch {
    return false;
  }
}

function normalizePem(pem) {
  return pem.replace(/\r\n/g, '\n').trim();
}

function keyIdFor(publicKeyPem) {
  return crypto.createHash('sha256').update(normalizePem(publicKeyPem), 'utf8').digest('hex').slice(0, 16);
}

function canonicalPayload(manifest) {
  const unsigned = {
    schemaVersion: manifest.schemaVersion,
    keyId: manifest.keyId,
    version: manifest.version,
    platform: manifest.platform,
    arch: manifest.arch,
    artifact: manifest.artifact,
    size: manifest.size,
    sha256: manifest.sha256,
    url: manifest.url,
    releaseNotes: manifest.releaseNotes,
  };
  return Buffer.from(`${SIGNATURE_DOMAIN}${JSON.stringify(unsigned)}`, 'utf8');
}

async function hashFile(filePath) {
  const original = await fs.promises.lstat(filePath, { bigint: true });
  if (!original.isFile()) fail('--artifact 必须是普通文件，不能是符号链接');
  const file = await fs.promises.open(filePath, 'r');
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.dev !== original.dev || before.ino !== original.ino) {
      throw new Error('打开时产物已被替换');
    }
    const hash = crypto.createHash('sha256');
    let size = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      size += chunk.length;
      hash.update(chunk);
    }
    const after = await fs.promises.lstat(filePath, { bigint: true });
    if (size <= 0 || !Number.isSafeInteger(size)) throw new Error('产物大小必须为正安全整数');
    if (after.dev !== before.dev || after.ino !== before.ino ||
      BigInt(size) !== before.size || after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error('读取期间产物发生变化');
    }
    return { size, sha256: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const tempFile = fs.openSync(tempPath, 'wx');
  try {
    try {
      fs.writeFileSync(tempFile, content, 'utf8');
    } finally {
      fs.closeSync(tempFile);
    }
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function comparablePath(filePath) {
  const absolute = path.resolve(filePath);
  const parent = path.dirname(absolute);
  const resolved = fs.existsSync(parent)
    ? path.join(fs.realpathSync.native(parent), path.basename(absolute))
    : absolute;
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function readPackageVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  if (!isStrictSemVer(pkg.version)) fail(`package.json.version 不是严格 SemVer：${pkg.version}`);
  return pkg.version;
}

function loadKeypair(args, fixture) {
  if (fixture) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = normalizePem(publicKey.export({ type: 'spki', format: 'pem' }));
    return { publicKeyPem, privateKey };
  }

  const privateKeyPath = args.get('private-key');
  if (!privateKeyPath) fail('非 fixture 模式必须提供 --private-key');
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey(fs.readFileSync(path.resolve(privateKeyPath)));
  } catch {
    fail('无法读取 Ed25519 私钥，请检查 --private-key');
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') fail('签名私钥必须是 Ed25519');
  const derivedPublic = normalizePem(
    crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString(),
  );
  const publicKeyPem = args.has('public-key')
    ? normalizePem(fs.readFileSync(path.resolve(args.get('public-key')), 'utf8'))
    : derivedPublic;
  if (publicKeyPem !== derivedPublic) fail('提供的公钥与私钥不匹配');
  return { publicKeyPem, privateKey };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.has('help')) {
    printHelp();
    return;
  }

  const artifactPath = args.get('artifact');
  const outputPath = args.get('output');
  if (!artifactPath) fail('缺少 --artifact');
  if (!outputPath) fail('缺少 --output');

  const absoluteArtifact = path.resolve(artifactPath);
  const fixture = args.has('fixture');
  const publicKeyOut = args.get('public-key-out');
  if (fixture && !publicKeyOut) fail('fixture 模式必须提供 --public-key-out');
  if (!fixture && publicKeyOut) fail('--public-key-out 仅用于 fixture 模式');
  const inputPaths = [absoluteArtifact, args.get('private-key'), args.get('public-key'), args.get('verify-receipt')]
    .filter(Boolean).map(comparablePath);
  const outputPaths = [outputPath, publicKeyOut].filter(Boolean).map(comparablePath);
  if (new Set(outputPaths).size !== outputPaths.length || outputPaths.some((file) => inputPaths.includes(file))) {
    fail('清单与公钥须写入独立路径，且不能覆盖输入');
  }
  for (const file of [outputPath, publicKeyOut].filter(Boolean)) {
    const existing = fs.lstatSync(path.resolve(file), { throwIfNoEntry: false });
    if (existing && !existing.isFile()) fail('清单与公钥的输出路径必须是普通文件');
  }

  const version = args.get('version') ?? readPackageVersion();
  if (!isStrictSemVer(version)) fail(`非法严格 SemVer：${version}`);
  const platform = args.get('platform') ?? 'win32';
  if (!['win32', 'darwin', 'linux'].includes(platform)) fail(`非法 platform：${platform}`);
  const arch = args.get('arch') ?? process.arch;
  if (!['x64', 'arm64'].includes(arch)) fail(`非法 arch：${arch}`);
  const artifact = args.get('artifact-kind') ?? 'setup';
  if (!['setup', 'portable'].includes(artifact)) fail(`非法 artifact kind：${artifact}`);

  const url = args.get('url') ?? `https://example.invalid/${encodeURIComponent(path.basename(absoluteArtifact))}`;
  if (!isAllowedHttpsUrl(url)) fail('下载 URL 必须是 HTTPS，且不能含 userinfo 或 fragment');
  const releaseNotes = args.has('release-notes') ? args.get('release-notes') : null;
  if (releaseNotes !== null && releaseNotes.length > 20_000) fail('releaseNotes 超过 20000 字符');

  const { publicKeyPem, privateKey } = loadKeypair(args, fixture);
  const { size, sha256 } = await hashFile(absoluteArtifact);
  const verifyReceiptPath = args.get('verify-receipt');
  if (verifyReceiptPath) {
    verifyArtifactAgainstReceipt({
      receiptPath: verifyReceiptPath,
      artifactFileName: path.basename(absoluteArtifact),
      artifactKind: artifact,
      platform,
      arch,
      size,
      sha256,
    });
  }
  const manifest = {
    schemaVersion: 1,
    keyId: keyIdFor(publicKeyPem),
    version,
    platform,
    arch,
    artifact,
    size,
    sha256,
    url,
    releaseNotes,
  };
  manifest.signature = crypto.sign(null, canonicalPayload(manifest), privateKey).toString('base64');

  if (publicKeyOut) writeAtomic(path.resolve(publicKeyOut), `${publicKeyPem}\n`);
  writeAtomic(path.resolve(outputPath), `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(
    `[gen-update-manifest] 已生成 ${path.basename(manifest.version)} ${platform}/${arch}/${artifact}，size=${manifest.size}，sha256=${sha256}，keyId=${manifest.keyId}`,
  );
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
