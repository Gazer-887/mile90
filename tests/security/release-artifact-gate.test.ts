import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
// @ts-expect-error 构建脚本以 ESM 提供，无单独类型声明
import { DEFAULT_RUNTIME_POLICY_PATH, DEFAULT_TRUSTED_BINARIES_PATH } from '../../scripts/build/audit-artifact-licenses.mjs';
import {
  buildArtifactLicenseReceipt,
  collectDirectoryFileManifest,
  compareFileManifests,
  diagnoseArtifactDirectory,
  verifyArtifactLicenseReceipt,
  verifyPortableAgainstUnpacked,
  verifySetupAgainstUnpacked,
  verifyUnpackedArtifact,
  writeArtifactLicenseReceipt,
// @ts-expect-error 构建脚本以 ESM 提供，无单独类型声明
} from '../../scripts/build/verify-release-artifact.mjs';
// @ts-expect-error 发布门禁以 ESM 提供，无单独类型声明
import { checkArtifactRelease } from '../../scripts/quality/release-gate.mjs';
// @ts-expect-error 覆装脚本以 ESM 提供，无单独类型声明
import { verifyPinnedInstallerPreInstall } from '../../scripts/m655-install.mjs';

function buildChromiumHtmlFixture(options: { includeFfmpeg?: boolean } = {}): string {
  const lgplBody = [
    '# License',
    'Most files in FFmpeg are under the GNU Lesser General Public License version 2.1',
    'GNU LESSER GENERAL PUBLIC LICENSE',
    'Version 2.1, February 1999',
    'TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION',
    '0. This License Agreement applies to any software library',
    '4. You may copy and distribute the Library',
    '5. A program that contains no derivative of any portion of the',
    '6. As an exception to the Sections above',
    '15. BECAUSE THE LIBRARY IS LICENSED FREE OF CHARGE',
    '16. IN NO EVENT UNLESS REQUIRED BY APPLICABLE LAW',
    'END OF TERMS AND CONDITIONS',
    'x'.repeat(25_000),
  ].join('\n');
  const glibc = `<div class="product"><span class="title">glibc</span><span class="homepage"><a href="https://www.gnu.org/software/libc/">h</a></span><div class="license"><pre>GNU LESSER GENERAL PUBLIC LICENSE\n${'glibc lgpl text\n'.repeat(120)}</pre></div></div>`;
  const ffmpeg = options.includeFfmpeg === false
    ? ''
    : `<div class="product"><span class="title">ffmpeg</span><span class="homepage"><a href="https://git.ffmpeg.org/ffmpeg.git">h</a></span><div class="license"><pre>${lgplBody}</pre></div></div>`;
  return `<!doctype html><html><body>${glibc}${ffmpeg}</body></html>`;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // ignore cleanup race on Windows
    }
  }
});

function writeFile(root: string, rel: string, content: string | Buffer): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function copyRealOrSkip(repoRoot: string, dstRoot: string, srcRel: string, dstRel: string, required = false): void {
  const srcAbs = path.join(repoRoot, srcRel);
  if (!fs.existsSync(srcAbs)) {
    if (required) throw new Error(`测试前提失败：缺少真实二进制 ${srcAbs}`);
    return;
  }
  const dstAbs = path.join(dstRoot, dstRel);
  fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
  fs.copyFileSync(srcAbs, dstAbs);
}

function writeRealPayloadAsar(targetPath: string, filesMap: Record<string, string | Buffer>): void {
  const rootTree: { files: Record<string, unknown> } = { files: {} };
  const chunks: Buffer[] = [];
  let offset = 0;

  for (const [relPath, rawContent] of Object.entries(filesMap)) {
    const buf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent, 'utf8');
    const parts = relPath.split('/').filter(Boolean);
    let cursor = rootTree.files;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      if (!cursor[seg]) cursor[seg] = { files: {} };
      cursor = (cursor[seg] as { files: Record<string, unknown> }).files;
    }
    cursor[parts[parts.length - 1]!] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }

  const json = Buffer.from(JSON.stringify(rootTree), 'utf8');
  const alignedJsonLen = Math.ceil(json.length / 4) * 4;
  const paddedJson = Buffer.alloc(alignedJsonLen, 0);
  json.copy(paddedJson);
  const header = Buffer.alloc(16);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(alignedJsonLen + 8, 4);
  header.writeUInt32LE(alignedJsonLen + 4, 8);
  header.writeUInt32LE(json.length, 12);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, Buffer.concat([header, paddedJson, ...chunks]));
}

function copyDirRecursive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function readCurrentGitHeadAndTree(repoRoot: string): { head: string; tree: string } {
  const [head, tree] = execFileSync('git', ['--no-replace-objects', 'rev-parse', 'HEAD', 'HEAD^{tree}'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
    .trim()
    .split(/\r?\n/);
  return { head: head!, tree: tree! };
}

function populateCompliantUnpackedDir(repoRoot: string, unpackedDir: string): void {
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
  const rrsbVersion = lock.packages?.['node_modules/react-remove-scroll-bar']?.version ?? '2.3.8';
  const aiProviderUtilsVersion = lock.packages?.['node_modules/@ai-sdk/provider-utils']?.version ?? '4.0.23';

  writeFile(unpackedDir, 'LICENSE', fs.readFileSync(path.join(repoRoot, 'LICENSE')));
  writeFile(unpackedDir, 'NOTICE', fs.readFileSync(path.join(repoRoot, 'NOTICE')));
  writeFile(unpackedDir, 'THIRD_PARTY_NOTICES.txt', fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.txt')));
  writeFile(unpackedDir, 'LICENSE.electron.txt', fs.readFileSync(path.join(repoRoot, 'node_modules/electron/dist/LICENSE')));
  writeFile(unpackedDir, 'LICENSES.chromium.html', fs.readFileSync(path.join(repoRoot, 'node_modules/electron/dist/LICENSES.chromium.html')));
  writeFile(unpackedDir, 'licenses/genui/LICENSE', fs.readFileSync(path.join(repoRoot, 'src/shared/genui/LICENSE')));
  writeFile(unpackedDir, 'licenses/genui/NOTICE.md', fs.readFileSync(path.join(repoRoot, 'src/shared/genui/NOTICE.md')));
  writeFile(unpackedDir, 'licenses/cel-js/LICENSE.txt', fs.readFileSync(path.join(repoRoot, 'src/shared/model-config/vendor/cel-engine.LICENSE.txt')));
  writeFile(unpackedDir, 'resources/official-plugins/voice-input/LICENSES/sherpa-onnx-LICENSE.txt', fs.readFileSync(path.join(repoRoot, 'plugins/voice-input/LICENSES/sherpa-onnx-LICENSE.txt')));
  writeFile(unpackedDir, 'resources/official-plugins/voice-input/LICENSES/onnxruntime-LICENSE.txt', fs.readFileSync(path.join(repoRoot, 'plugins/voice-input/LICENSES/onnxruntime-LICENSE.txt')));
  writeFile(unpackedDir, 'resources/official-plugins/voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt', fs.readFileSync(path.join(repoRoot, 'plugins/voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt')));

  // 普通资源、字体资源与官方插件清单文件（用于验证全制品文件清单覆盖非二进制资产）
  writeFile(unpackedDir, 'resources/app-meta.txt', 'mile90-resource-v1\n');
  writeFile(unpackedDir, 'resources/fonts/inter-sample.woff2', Buffer.from('WOF2-font-sample-v1'));
  writeFile(unpackedDir, 'resources/official-plugins/voice-input/manifest.json', JSON.stringify({ id: 'voice-input', version: '1.0.0' }));

  writeFile(unpackedDir, '九十里路.exe', Buffer.from('MZ-main-v1'));
  writeFile(unpackedDir, 'm90.exe', Buffer.from('MZ-cli-v1'));
  for (const dll of ['ffmpeg.dll', 'd3dcompiler_47.dll', 'dxcompiler.dll', 'dxil.dll', 'vk_swiftshader.dll', 'vulkan-1.dll']) {
    copyRealOrSkip(repoRoot, unpackedDir, `node_modules/electron/dist/${dll}`, dll, true);
  }
  writeFile(unpackedDir, 'resources/sandbox/jsll-sandbox-exec.exe', Buffer.from('MZ-sbx'));
  writeFile(unpackedDir, 'resources/handle-guard/jsll-handle-guard.exe', Buffer.from('MZ-hg'));
  writeFile(unpackedDir, 'resources/vault-prompt/jsll-vault-prompt.exe', Buffer.from('MZ-vp'));
  copyRealOrSkip(
    repoRoot,
    unpackedDir,
    'node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe',
    'resources/app.asar.unpacked/node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe',
    true,
  );
  copyRealOrSkip(
    repoRoot,
    unpackedDir,
    'node_modules/node-pty/prebuilds/win32-x64/pty.node',
    'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/pty.node',
    true,
  );
  copyRealOrSkip(
    repoRoot,
    unpackedDir,
    'plugins/voice-input/node_modules/sherpa-onnx-win-x64/onnxruntime.dll',
    'resources/official-plugins/voice-input/node_modules/sherpa-onnx-win-x64/onnxruntime.dll',
    false,
  );
  copyRealOrSkip(
    repoRoot,
    unpackedDir,
    'plugins/voice-input/node_modules/sherpa-onnx-win-x64/sherpa-onnx.node',
    'resources/official-plugins/voice-input/node_modules/sherpa-onnx-win-x64/sherpa-onnx.node',
    false,
  );

  writeRealPayloadAsar(path.join(unpackedDir, 'resources/app.asar'), {
    'out/main/index.js': 'main',
    'out/preload/index.cjs': 'preload',
    'out/renderer/index.html': 'renderer',
    'out/renderer/genui-view.js': 'console.log("genui");',
    'out/renderer/assets/codicon-xyz.ttf': 'codicon-font',
    'out/shared/model-config/vendor/cel-engine.mjs': '// cel',
    'node_modules/react-remove-scroll-bar/package.json': JSON.stringify({ name: 'react-remove-scroll-bar', version: rrsbVersion }),
    'node_modules/@ai-sdk/provider-utils/package.json': JSON.stringify({ name: '@ai-sdk/provider-utils', version: aiProviderUtilsVersion }),
    'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.6.7' }),
    'node_modules/zod/LICENSE': 'MIT License\nCopyright (c) 2026 Zod\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software...',
  });
}

function buildCompliantReleaseFixture(repoRoot: string) {
  const sandboxRoot = makeTempDir('jsll-r4-release-gate-');
  const releaseDir = path.join(sandboxRoot, 'release');
  const unpackedDir = path.join(releaseDir, 'win-unpacked');
  const setupPayloadDir = path.join(sandboxRoot, 'setup-payload');
  const portablePayloadDir = path.join(sandboxRoot, 'portable-payload');
  const setupPath = path.join(releaseDir, 'Jiushililu-Setup-1.0.0-x64.exe');
  const portablePath = path.join(releaseDir, 'Jiushililu-Portable-1.0.0-x64.exe');
  const receiptPath = path.join(sandboxRoot, 'artifact-license.json');
  const { head, tree } = readCurrentGitHeadAndTree(repoRoot);
  const reviewSha256 = 'a'.repeat(64);

  populateCompliantUnpackedDir(repoRoot, unpackedDir);
  copyDirRecursive(unpackedDir, setupPayloadDir);
  copyDirRecursive(unpackedDir, portablePayloadDir);

  // Setup 与 Portable 压缩包自身与 app-64.7z 哈希不同（压缩方式差异），但解压后全文件清单 100% 一致
  writeFile(releaseDir, 'Jiushililu-Setup-1.0.0-x64.exe', Buffer.from('MZ-setup-installer-v1'));
  writeFile(releaseDir, 'Jiushililu-Portable-1.0.0-x64.exe', Buffer.from('MZ-portable-archive-v1-different-bytes'));
  const setupSha256 = createHash('sha256').update(fs.readFileSync(setupPath)).digest('hex');
  const portableSha256 = createHash('sha256').update(fs.readFileSync(portablePath)).digest('hex');
  const setupApp64Sha256 = createHash('sha256').update(Buffer.from('setup-app-64.7z-payload-v1')).digest('hex');
  const portableApp64Sha256 = createHash('sha256').update(Buffer.from('portable-app-64.7z-payload-v1')).digest('hex');

  const extractPayloadFn = ({ targetKind = 'setup' }: { targetKind?: string } = {}) => ({
    targetKind,
    tempDir: targetKind === 'portable' ? portablePayloadDir : setupPayloadDir,
    unpackedDir: targetKind === 'portable' ? portablePayloadDir : setupPayloadDir,
    app64Sha256: targetKind === 'portable' ? portableApp64Sha256 : setupApp64Sha256,
    cleanup: () => undefined,
  });
  const unpackedResult = verifyUnpackedArtifact({
    rootDir: repoRoot,
    unpackedDir,
    policyPath: DEFAULT_RUNTIME_POLICY_PATH,
    trustedBinariesPath: DEFAULT_TRUSTED_BINARIES_PATH,
  });
  const verifyStage1Fn = (_root: string, locked: { digest?: string } = {}) => {
    if (locked.digest && locked.digest !== reviewSha256) {
      throw new Error('主回审已变化');
    }
    return { head, tree, digest: reviewSha256, desktop: unpackedResult.desktopHashes };
  };
  const setupResult = verifySetupAgainstUnpacked({
    rootDir: repoRoot,
    unpackedDir,
    setupPath,
    policyPath: DEFAULT_RUNTIME_POLICY_PATH,
    trustedBinariesPath: DEFAULT_TRUSTED_BINARIES_PATH,
    unpackedResult,
    extractPayloadFn,
  });
  const portableResult = verifyPortableAgainstUnpacked({
    rootDir: repoRoot,
    unpackedDir,
    portablePath,
    policyPath: DEFAULT_RUNTIME_POLICY_PATH,
    trustedBinariesPath: DEFAULT_TRUSTED_BINARIES_PATH,
    unpackedResult,
    extractPayloadFn,
  });
  const receipt = buildArtifactLicenseReceipt({
    head,
    tree,
    reviewSha256,
    unpackedResult,
    setupResult,
    portableResult,
    expectedDesktopHashes: unpackedResult.desktopHashes,
  });
  writeArtifactLicenseReceipt(receiptPath, receipt);

  return {
    sandboxRoot,
    releaseDir,
    unpackedDir,
    setupPayloadDir,
    portablePayloadDir,
    setupPath,
    portablePath,
    setupSha256,
    portableSha256,
    setupApp64Sha256,
    portableApp64Sha256,
    receiptPath,
    head,
    tree,
    reviewSha256,
    extractPayloadFn,
    verifyStage1Fn,
  };
}

/** 构造独立临时 Git 仓 + 完整真实第一阶段六份回执，用于真实命令行端到端测试 R4-P2-02。 */
function buildRealStage1AndStage2GitRepo(realRepoRoot: string) {
  const cwd = makeTempDir('jsll-r4-real-cli-');
  const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
  const full = (rel: string) => path.join(cwd, rel);
  const write = (rel: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(full(rel)), { recursive: true });
    fs.writeFileSync(full(rel), content);
  };
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c', 'user.name=Gazer-887',
        '-c', 'user.email=226356882+Gazer-887@users.noreply.github.com',
        '-c', 'core.autocrlf=false',
        '-c', 'core.hooksPath=.empty-hooks',
        ...args,
      ],
      { cwd, encoding: 'utf8', stdio: 'pipe' },
    ).trim();

  git('init');
  write('.gitignore', 'evidence/\nrelease/\nnode_modules/\nout/\n/build/\n');
  for (const rel of [
    'package.json',
    'package-lock.json',
    'LICENSE',
    'NOTICE',
    'THIRD_PARTY_NOTICES.txt',
    'scripts/quality/release-gate.mjs',
    'scripts/quality/engine.mjs',
    'scripts/acceptance/suite-runtime.mjs',
    'scripts/build/audit-artifact-licenses.mjs',
    'scripts/build/verify-release-artifact.mjs',
    'scripts/build/runtime-license-policy.json',
    'scripts/build/upstream-license-manifest.json',
    'scripts/build/trusted-native-binaries.json',
    'plugins/voice-input/native-deps-manifest.json',
  ]) {
    write(rel, fs.readFileSync(path.join(realRepoRoot, rel)));
  }
  const testRel = 'tests/example.test.ts';
  const testText = "it('缺回执必拒', () => {\n  expect(allowed()).toBe(false);\n});";
  write(testRel, testText);
  // 联接主仓 node_modules 仅作只读依赖解析（已在 .gitignore 内，不计入工作树）
  fs.symlinkSync(path.join(realRepoRoot, 'node_modules'), path.join(cwd, 'node_modules'), 'junction');

  write('out/main/index.js', 'main');
  write('out/preload/index.cjs', 'preload');
  write('out/renderer/index.html', 'renderer');
  write('out/renderer/genui-view.js', 'console.log("genui");');
  write('out/renderer/assets/codicon-xyz.ttf', 'codicon-font');

  git('add', '.');
  git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  const source = 'src/core/index.ts';
  write(source, 'candidate');
  git('add', source);
  git('commit', '-m', 'candidate');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const dir = 'evidence/quality/' + head;
  const common = { version: 1, head, tree, passed: true, partial: false };
  const { desktop, fingerprint, indexSha256, checks, excluded } = JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { revision, desktopHashes } from './scripts/quality/engine.mjs';
         import * as suite from './scripts/acceptance/suite-runtime.mjs';
         console.log(JSON.stringify({ ...revision('.'), desktop: desktopHashes('.'), checks: suite.checks, excluded: suite.excluded }));`,
      ],
      { cwd, encoding: 'utf8' },
    ),
  );
  const engine = {
    ...common,
    run: randomUUID(),
    clean: true,
    desktop,
    fingerprint,
    indexSha256,
    steps: 'encoding frozen models licenses typecheck lint desktop cli test'.split(' ').map((name) => ({ name, exitCode: 0 })),
    tests: { files: 1, total: 3, passed: 3, skipped: 0 },
  };
  const runId = randomUUID();
  const writeResult = (theme: string) => {
    const packet = 'quality/candidates/' + runId + '/message-actions/' + theme;
    const bytes = JSON.stringify({
      packet, theme, passed: true, partial: false, failed: 0, skipped: 0,
      turns: 2, consoleErrors: 0, sessionId: 'test',
      results: checks.map((name: string) => ({ name, ok: true })),
    });
    write('evidence/' + packet + '/result.json', bytes);
    return sha(bytes);
  };
  const acceptance = {
    ...common,
    run: runId,
    clean: true,
    fingerprint,
    indexSha256,
    candidate: false,
    engineSha256: sha(JSON.stringify(engine)),
    desktop,
    engineBound: true,
    engineRun: engine.run,
    excluded,
    scope: 'local-desktop',
    skipped: 0,
    failed: 0,
    residuals: [],
    runs: ['light', 'dark'].map((theme) => ({
      name: 'message-actions', theme, exitCode: 0, passed: true, partial: false, skipped: 0, failed: 0,
      interrupted: false, residuals: [], resultSha256: writeResult(theme),
      timedOut: false, checks: checks.length, database: { integrity: 'ok', foreignKeys: 0 }, turns: 2, consoleErrors: 0,
    })),
  };
  const independent = {
    ...common,
    base,
    reviewer: 'reviewer',
    model: 'A',
    framework: 'standards',
    materials: 'diff',
    independentContext: true,
    standards: 'PASS',
    spec: 'PASS',
    p0: 0,
    p1: 0,
    standardsBasis: 'AGENTS.md §5',
    specBasis: 'plan19 发布准入',
  };
  const assertion = '缺回执必拒';
  const proof = (name: string, data: unknown) => {
    const bytes = JSON.stringify(data);
    write(dir + '/mutations/0/' + name + '.json', bytes);
    return sha(bytes);
  };
  const diff = { source, offset: 0, removed: 'candidate', added: 'mutant' };
  const failure = 'AssertionError: expected true to be false';
  const resultLog = (passed: boolean) => ({
    success: passed, numFailedTests: passed ? 0 : 1, numPassedTests: passed ? 1 : 0, numTotalTests: 1, numPendingTests: 0,
    testResults: [{
      name: full(testRel), status: passed ? 'passed' : 'failed',
      assertionResults: [{ fullName: assertion, status: passed ? 'passed' : 'failed', failureMessages: passed ? [] : [failure + '\n    at ' + full(testRel) + ':2:3'] }],
    }],
  });
  const mutation = {
    ...common,
    cases: [{
      kind: 'production', source, test: testRel, assertion, failure, line: 2, redExitCode: 1, greenExitCode: 0,
      beforeSha256: sha('candidate'), mutatedSha256: sha('mutant'), restoredSha256: sha('candidate'),
      testSha256: sha(testText), redTestSha256: sha(testText), greenTestSha256: sha(testText),
      diffSha256: proof('diff', diff), redSha256: proof('red', resultLog(false)), greenSha256: proof('green', resultLog(true)),
    }],
  };
  const visual = { ...common, applicable: false, reason: 'no UI changes' };
  const review: Record<string, unknown> = {
    ...common, base, reviewer: 'owner', model: 'B', framework: 'implementation', materials: 'diff',
    decision: 'ACCEPT', sha256: {} as Record<string, string>,
  };
  const docs = { engine, acceptance, independent, mutation, visual, review };
  for (const [name, doc] of Object.entries(docs)) {
    const bytes = JSON.stringify(doc);
    write(dir + '/' + name + '.json', bytes);
    if ('run' in doc) write('evidence/quality/candidates/' + (doc as { run: string }).run + '/' + name + '.json', bytes);
    if (name !== 'review') (review.sha256 as Record<string, string>)[name] = sha(bytes);
  }
  const reviewBytes = JSON.stringify(review);
  write(dir + '/review.json', reviewBytes);
  const reviewSha256 = sha(reviewBytes);

  // 准备合规解包目录并由真实 CLI --audit --write-receipt 签发回执
  const unpackedDir = full('release/win-unpacked');
  populateCompliantUnpackedDir(realRepoRoot, unpackedDir);
  const receiptPath = full(dir + '/artifact-license.json');
  const auditRes = spawnSync(
    process.execPath,
    [full('scripts/build/verify-release-artifact.mjs'), '--audit', '--dir', unpackedDir, '--write-receipt', receiptPath],
    { cwd, encoding: 'utf8', windowsHide: true },
  );
  if (auditRes.status !== 0) {
    throw new Error(`初始化 CLI 签发回执失败：${auditRes.stderr || auditRes.stdout}`);
  }

  return { cwd, head, tree, reviewSha256, unpackedDir, receiptPath };
}

describe('R3-P1-04 / R4-P1-01 / R4-P1-02 / R4-P2-02 两阶段发布与全制品门禁防绕过测试', () => {
  const repoRoot = process.cwd();

  test('正向基线：合规解包制品、Setup 与 Portable 双包装（不同归档压缩字节、完全一致文件清单）通过全链门禁', { timeout: 120000 }, () => {
    const fx = buildCompliantReleaseFixture(repoRoot);
    expect(fx.setupSha256).not.toBe(fx.portableSha256);
    expect(fx.setupApp64Sha256).not.toBe(fx.portableApp64Sha256);

    const verified = verifyArtifactLicenseReceipt({
      rootDir: repoRoot,
      receiptPath: fx.receiptPath,
      locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
      unpackedDir: fx.unpackedDir,
      setupPath: fx.setupPath,
      portablePath: fx.portablePath,
      policyPath: DEFAULT_RUNTIME_POLICY_PATH,
      requireSetup: true,
      requirePortable: true,
      extractPayloadFn: fx.extractPayloadFn,
      verifyStage1Fn: fx.verifyStage1Fn,
    });
    expect(verified.ok).toBe(true);
    expect(verified.receipt.setupSha256).toBe(fx.setupSha256);
    expect(verified.receipt.portableSha256).toBe(fx.portableSha256);
    expect(verified.receipt.fileCount).toBeGreaterThanOrEqual(20);
    expect(verified.receipt.buildTargets.setup.fileManifestSha256).toBe(verified.receipt.fileManifestSha256);
    expect(verified.receipt.buildTargets.portable.fileManifestSha256).toBe(verified.receipt.fileManifestSha256);

    // 经 release-gate checkArtifactRelease 与 m655-install verifyPinnedInstallerPreInstall 均通过（零安装副作用）
    const gateRes = checkArtifactRelease(repoRoot, {
      locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
      unpackedDir: fx.unpackedDir,
      setupPath: fx.setupPath,
      portablePath: fx.portablePath,
      receiptPath: fx.receiptPath,
      requireSetup: true,
      requirePortable: true,
      extractPayloadFn: fx.extractPayloadFn,
      verifyStage1Fn: fx.verifyStage1Fn,
    });
    expect(gateRes.artifactReceipt.policyId).toBe('mile90-electron-runtime-route-a-v1');

    const preInstallRes = verifyPinnedInstallerPreInstall({
      rootDir: repoRoot,
      releaseDir: fx.releaseDir,
      setupPath: fx.setupPath,
      setupSha256: fx.setupSha256,
      portablePath: fx.portablePath,
      lockedHeadSha: fx.head,
      lockedTreeSha: fx.tree,
      reviewSha256: fx.reviewSha256,
      receiptPath: fx.receiptPath,
      extractPayloadFn: fx.extractPayloadFn,
      verifyStage1Fn: fx.verifyStage1Fn,
    });
    expect(preInstallRes.artifactReceipt.app64Sha256).toBe(fx.setupApp64Sha256);
    expect(preInstallRes.artifactReceipt.portableApp64Sha256).toBe(fx.portableApp64Sha256);
  });

  test('R4-P1-01 首次签发前单字节篡改 ffmpeg.dll、错架构、缺基线、锁文件与政策不符全部拒绝', { timeout: 120000 }, () => {
    // 复现 R4-P1-01：首次签发回执前改 ffmpeg.dll 一个字节 -> verifyUnpackedArtifact 立即拒绝
    const sandbox = makeTempDir('jsll-r4-p1-01-');
    const u1 = path.join(sandbox, 'u1');
    populateCompliantUnpackedDir(repoRoot, u1);
    const ff = fs.readFileSync(path.join(u1, 'ffmpeg.dll'));
    ff[ff.length - 1] = (ff[ff.length - 1]! ^ 0xff) & 0xff;
    fs.writeFileSync(path.join(u1, 'ffmpeg.dll'), ff);
    expect(() =>
      verifyUnpackedArtifact({ rootDir: repoRoot, unpackedDir: u1, policyPath: DEFAULT_RUNTIME_POLICY_PATH }),
    ).toThrow(/ffmpeg\.dll.*(?:可信来源校验失败|官方哈希不一致)/);

    // 缺少可信基线 -> 拒绝
    const u2 = path.join(sandbox, 'u2');
    populateCompliantUnpackedDir(repoRoot, u2);
    expect(() =>
      verifyUnpackedArtifact({
        rootDir: repoRoot,
        unpackedDir: u2,
        policyPath: DEFAULT_RUNTIME_POLICY_PATH,
        trustedBinariesPath: path.join(sandbox, 'missing-trusted.json'),
      }),
    ).toThrow(/可信来源基线不存在/);

    // 错误架构 -> 拒绝
    expect(() =>
      verifyUnpackedArtifact({
        rootDir: repoRoot,
        unpackedDir: u2,
        policyPath: DEFAULT_RUNTIME_POLICY_PATH,
        expectedArch: 'arm64',
      }),
    ).toThrow(/平台\/架构.*不一致/);

    // 政策与 checksums.json / 锁文件不一致 -> 拒绝
    const badPolicyPath = path.join(sandbox, 'bad-policy.json');
    const badPolicy = JSON.parse(fs.readFileSync(DEFAULT_RUNTIME_POLICY_PATH, 'utf8'));
    badPolicy.runtime.electronArchiveSha256 = '0'.repeat(64);
    fs.writeFileSync(badPolicyPath, JSON.stringify(badPolicy, null, 2));
    expect(() =>
      verifyUnpackedArtifact({ rootDir: repoRoot, unpackedDir: u2, policyPath: badPolicyPath }),
    ).toThrow(/checksums\.json.*不一致/);
  });

  test('R4-P1-02 全制品文件清单与双包装：改 dxil.dll/资源/字体/插件、增删改名、符号链接、Setup/Portable 载荷篡改与错目标全部拒绝', { timeout: 120000 }, () => {
    const fx = buildCompliantReleaseFixture(repoRoot);
    const withMutatedFile = (filePath: string, mutator: () => void, assertThrows: () => void) => {
      const existed = fs.existsSync(filePath);
      const orig = existed ? fs.readFileSync(filePath) : null;
      try {
        mutator();
        assertThrows();
      } finally {
        if (existed && orig) fs.writeFileSync(filePath, orig);
        else fs.rmSync(filePath, { force: true });
      }
    };
    const verifyUnpackedOnly = () =>
      verifyArtifactLicenseReceipt({
        rootDir: repoRoot,
        receiptPath: fx.receiptPath,
        locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
        unpackedDir: fx.unpackedDir,
        allowUnpackedOnly: true,
        extractPayloadFn: fx.extractPayloadFn,
        verifyStage1Fn: fx.verifyStage1Fn,
      });

    // 1. 复现 R4-P1-02 核心反例：审后篡改 dxil.dll 一个字节 -> 拒绝
    const dxilPath = path.join(fx.unpackedDir, 'dxil.dll');
    withMutatedFile(
      dxilPath,
      () => {
        const b = fs.readFileSync(dxilPath);
        b[b.length - 1] = (b[b.length - 1]! ^ 0xff) & 0xff;
        fs.writeFileSync(dxilPath, b);
      },
      () => expect(verifyUnpackedOnly).toThrow(/dxil\.dll/),
    );

    // 2. 篡改普通资源、字体、插件文件、原生模块 -> 全部由全制品文件清单捕获
    for (const rel of [
      'resources/app-meta.txt',
      'resources/fonts/inter-sample.woff2',
      'resources/official-plugins/voice-input/manifest.json',
      'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/pty.node',
    ]) {
      const target = path.join(fx.unpackedDir, rel);
      withMutatedFile(
        target,
        () => {
          const b = fs.readFileSync(target);
          b[0] = (b[0]! ^ 0xff) & 0xff;
          fs.writeFileSync(target, b);
        },
        () => expect(verifyUnpackedOnly, rel).toThrow(),
      );
    }

    // 3. 增、删、改名文件 -> 全部捕获
    const extraPath = path.join(fx.unpackedDir, 'resources/unexpected-extra.txt');
    withMutatedFile(
      extraPath,
      () => fs.writeFileSync(extraPath, 'injected'),
      () => expect(verifyUnpackedOnly).toThrow(/新增\(1\).*unexpected-extra\.txt/),
    );

    const metaPath = path.join(fx.unpackedDir, 'resources/app-meta.txt');
    withMutatedFile(
      metaPath,
      () => fs.unlinkSync(metaPath),
      () => expect(verifyUnpackedOnly).toThrow(/缺失\(1\).*app-meta\.txt/),
    );

    const renamedPath = path.join(fx.unpackedDir, 'resources/app-meta-renamed.txt');
    const origMeta = fs.readFileSync(metaPath);
    try {
      fs.renameSync(metaPath, renamedPath);
      expect(verifyUnpackedOnly).toThrow(/缺失\(1\).*新增\(1\)/);
    } finally {
      fs.rmSync(renamedPath, { force: true });
      fs.writeFileSync(metaPath, origMeta);
    }

    // 4. 非预期符号链接/联接点与硬链接 -> 拒绝
    const linkTarget = path.join(fx.sandboxRoot, 'outside-dir');
    fs.mkdirSync(linkTarget, { recursive: true });
    const junctionPath = path.join(fx.unpackedDir, 'resources/sneaky-junction');
    try {
      fs.symlinkSync(linkTarget, junctionPath, 'junction');
      expect(() => collectDirectoryFileManifest(fx.unpackedDir)).toThrow(/符号链接或联接点/);
    } finally {
      fs.rmSync(junctionPath, { force: true });
    }

    const hardlinkPath = path.join(fx.unpackedDir, 'resources/app-meta-hardlink.txt');
    try {
      fs.linkSync(metaPath, hardlinkPath);
      expect(() => collectDirectoryFileManifest(fx.unpackedDir)).toThrow(/硬链接/);
    } finally {
      fs.rmSync(hardlinkPath, { force: true });
    }

    // 5. Setup 内部载荷普通文件变化（win-unpacked 完好）-> 拒绝
    const setupMeta = path.join(fx.setupPayloadDir, 'resources/app-meta.txt');
    withMutatedFile(
      setupMeta,
      () => fs.writeFileSync(setupMeta, 'setup-payload-mutated'),
      () =>
        expect(() =>
          verifyArtifactLicenseReceipt({
            rootDir: repoRoot,
            receiptPath: fx.receiptPath,
            locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
            unpackedDir: fx.unpackedDir,
            setupPath: fx.setupPath,
            requireSetup: true,
            extractPayloadFn: fx.extractPayloadFn,
            verifyStage1Fn: fx.verifyStage1Fn,
          }),
        ).toThrow(/Setup 安装包 内部载荷.*app-meta\.txt/),
    );

    // 6. Portable 内部载荷普通文件变化（win-unpacked 与 Setup 均完好）-> 拒绝
    const portableFont = path.join(fx.portablePayloadDir, 'resources/fonts/inter-sample.woff2');
    withMutatedFile(
      portableFont,
      () => fs.writeFileSync(portableFont, Buffer.from('MUTATED-FONT')),
      () =>
        expect(() =>
          verifyArtifactLicenseReceipt({
            rootDir: repoRoot,
            receiptPath: fx.receiptPath,
            locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
            unpackedDir: fx.unpackedDir,
            setupPath: fx.setupPath,
            portablePath: fx.portablePath,
            requireSetup: true,
            requirePortable: true,
            extractPayloadFn: fx.extractPayloadFn,
            verifyStage1Fn: fx.verifyStage1Fn,
          }),
        ).toThrow(/Portable 便携包 内部载荷.*inter-sample\.woff2/),
    );

    // 7. 错误目标类型回执（将 buildTargets.portable.targetKind 伪造为 setup）-> 拒绝
    withMutatedFile(
      fx.receiptPath,
      () => {
        const badTargetReceipt = JSON.parse(fs.readFileSync(fx.receiptPath, 'utf8'));
        badTargetReceipt.buildTargets.portable.targetKind = 'setup';
        fs.writeFileSync(fx.receiptPath, JSON.stringify(badTargetReceipt, null, 2));
      },
      () =>
        expect(() =>
          verifyArtifactLicenseReceipt({
            rootDir: repoRoot,
            receiptPath: fx.receiptPath,
            locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
            unpackedDir: fx.unpackedDir,
            portablePath: fx.portablePath,
            requirePortable: true,
            extractPayloadFn: fx.extractPayloadFn,
            verifyStage1Fn: fx.verifyStage1Fn,
          }),
        ).toThrow(/目标类型错误/),
    );

    // 8. 正向恢复成对校验：全部恢复后原夹具仍完整通过
    expect(verifyUnpackedOnly().ok).toBe(true);

    // compareFileManifests 拒绝重复大小写路径
    expect(() =>
      compareFileManifests(
        [
          { path: 'A.txt', size: 1, sha256: 'a'.repeat(64) },
          { path: 'a.txt', size: 1, sha256: 'a'.repeat(64) },
        ],
        [{ path: 'A.txt', size: 1, sha256: 'a'.repeat(64) }],
      ),
    ).toThrow(/大小写冲突/);
  });

  test('R4-P2-02 真实命令行入口：无 --review-sha256 时仍强制绑定主回审；删摘要/错摘要/诊断冒充/非法参数全部拒绝', { timeout: 120000 }, () => {
    const repo = buildRealStage1AndStage2GitRepo(repoRoot);
    const cliScript = path.join(repo.cwd, 'scripts/build/verify-release-artifact.mjs');
    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [cliScript, ...args], {
        cwd: repo.cwd,
        encoding: 'utf8',
        windowsHide: true,
      });

    // 1. 正向：不传 --review-sha256，真实 CLI 自行核验 Stage 1 review.json + Stage 2 全制品清单 -> exit 0
    const okNoFlag = runCli(['--verify', '--unpacked-only', '--dir', repo.unpackedDir, '--receipt', repo.receiptPath]);
    expect(okNoFlag.status, okNoFlag.stderr).toBe(0);
    expect(okNoFlag.stdout).toContain('PASS Stage-2');

    // 2. 正向：传匹配的外部 --review-sha256 额外锁定 -> exit 0；传错误的外部 --review-sha256 -> exit 1
    const okWithFlag = runCli(['--verify', '--unpacked-only', '--dir', repo.unpackedDir, '--receipt', repo.receiptPath, '--review-sha256', repo.reviewSha256]);
    expect(okWithFlag.status, okWithFlag.stderr).toBe(0);
    const badExternal = runCli(['--verify', '--unpacked-only', '--dir', repo.unpackedDir, '--receipt', repo.receiptPath, '--review-sha256', 'f'.repeat(64)]);
    expect(badExternal.status).toBe(1);
    expect(badExternal.stderr).toContain('主回审已变化');

    // 3. 复现 R4-P2-02 核心反例：无 --review-sha256 时删除回执中的 reviewSha256 -> 拒绝（exit 1）
    const origReceipt = fs.readFileSync(repo.receiptPath, 'utf8');
    try {
      const noReview = JSON.parse(origReceipt);
      delete noReview.reviewSha256;
      fs.writeFileSync(repo.receiptPath, JSON.stringify(noReview, null, 2));
      const deletedRes = runCli(['--verify', '--unpacked-only', '--dir', repo.unpackedDir, '--receipt', repo.receiptPath]);
      expect(deletedRes.status).toBe(1);
      expect(deletedRes.stderr).toContain('缺少必需的主回审摘要 reviewSha256');

      // 历史/伪造 reviewSha256 -> 拒绝
      const wrongReview = JSON.parse(origReceipt);
      wrongReview.reviewSha256 = '0'.repeat(64);
      fs.writeFileSync(repo.receiptPath, JSON.stringify(wrongReview, null, 2));
      const wrongRes = runCli(['--verify', '--unpacked-only', '--dir', repo.unpackedDir, '--receipt', repo.receiptPath]);
      expect(wrongRes.status).toBe(1);
      expect(wrongRes.stderr).toContain('未绑定本轮真实主回审');
    } finally {
      fs.writeFileSync(repo.receiptPath, origReceipt);
    }

    // 4. 诊断模式与正式放行严格分离：--diagnose 输出 officialReleaseEligible:false，喂给 --verify 必拒
    const diagCli = runCli(['--diagnose', '--dir', repo.unpackedDir, '--json']);
    expect(diagCli.status, diagCli.stderr).toBe(0);
    const diagOut = JSON.parse(diagCli.stdout);
    expect(diagOut.mode).toBe('diagnostic');
    expect(diagOut.officialReleaseEligible).toBe(false);
    expect(diagOut.passed).toBe(false);
    const diagFile = path.join(repo.cwd, 'release', 'diag-out.json');
    fs.writeFileSync(diagFile, diagCli.stdout);
    const diagRejected = runCli(['--verify', '--unpacked-only', '--dir', repo.unpackedDir, '--receipt', diagFile]);
    expect(diagRejected.status).toBe(1);
    expect(diagRejected.stderr).toContain('诊断输出');

    // 5. 默认正式 --verify（不传 --unpacked-only）拒绝仅有 unpacked 而缺 Setup/Portable 的不完整回执
    const missingPackages = runCli(['--verify', '--dir', repo.unpackedDir, '--receipt', repo.receiptPath]);
    expect(missingPackages.status).toBe(1);
    expect(missingPackages.stderr).toContain('buildTargets.setup');

    // 6. 非法参数、冲突参数、未知参数与缺值参数明确返回退出码 2
    for (const badArgs of [
      ['--unknown-flag'],
      ['--dir'],
      ['--verify', '--diagnose'],
      ['--diagnose', '--write-receipt', path.join(repo.cwd, 'release/x.json')],
      ['--diagnose', '--review-sha256', repo.reviewSha256],
      ['--verify', '--unpacked-only', '--require-setup'],
      ['--verify', '--review-sha256', 'not-a-sha256'],
      ['--verify', '--dir', repo.unpackedDir, '--dir', repo.unpackedDir],
    ]) {
      const r = runCli(badArgs);
      expect(r.status, badArgs.join(' ')).toBe(2);
    }

    // 7. 直接函数调用 diagnoseArtifactDirectory 同样标明非正式资格
    const diagFn = diagnoseArtifactDirectory({
      rootDir: repo.cwd,
      unpackedDir: repo.unpackedDir,
      policyPath: DEFAULT_RUNTIME_POLICY_PATH,
      trustedBinariesPath: DEFAULT_TRUSTED_BINARIES_PATH,
    });
    expect(diagFn.officialReleaseEligible).toBe(false);
    expect(diagFn.passed).toBe(false);
  });

  test('防绕过矩阵：缺回执、旧提交、重编漂移、审后改许可/安装包、伪造回执、裸开关与不合规制品全部在安装前拒绝', { timeout: 120000 }, () => {
    const fx = buildCompliantReleaseFixture(repoRoot);
    const withRestore = (filePath: string, mutator: () => void, fn: () => void) => {
      const orig = fs.readFileSync(filePath);
      try {
        mutator();
        fn();
      } finally {
        fs.writeFileSync(filePath, orig);
      }
    };

    // 1. 缺少制品审计记录
    withRestore(
      fx.receiptPath,
      () => fs.unlinkSync(fx.receiptPath),
      () =>
        expect(() =>
          verifyPinnedInstallerPreInstall({
            rootDir: repoRoot,
            releaseDir: fx.releaseDir,
            setupPath: fx.setupPath,
            setupSha256: fx.setupSha256,
            portablePath: fx.portablePath,
            lockedHeadSha: fx.head,
            lockedTreeSha: fx.tree,
            reviewSha256: fx.reviewSha256,
            receiptPath: fx.receiptPath,
            extractPayloadFn: fx.extractPayloadFn,
            verifyStage1Fn: fx.verifyStage1Fn,
          }),
        ).toThrow(/artifact-license\.json.*缺失/),
    );

    // 2. 审计记录属于旧提交（head 不匹配）
    withRestore(
      fx.receiptPath,
      () => {
        const oldReceipt = JSON.parse(fs.readFileSync(fx.receiptPath, 'utf8'));
        oldReceipt.head = '0'.repeat(40);
        fs.writeFileSync(fx.receiptPath, JSON.stringify(oldReceipt, null, 2));
      },
      () =>
        expect(() =>
          verifyArtifactLicenseReceipt({
            rootDir: repoRoot,
            receiptPath: fx.receiptPath,
            locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
            unpackedDir: fx.unpackedDir,
            setupPath: fx.setupPath,
            extractPayloadFn: fx.extractPayloadFn,
            verifyStage1Fn: fx.verifyStage1Fn,
          }),
        ).toThrow(/绑定提交过期或不一致/),
    );

    // 3. 同一提交重新构建后 app.asar 字节变化
    const asarPath = path.join(fx.unpackedDir, 'resources/app.asar');
    withRestore(
      asarPath,
      () =>
        writeRealPayloadAsar(asarPath, {
          'out/main/index.js': 'console.log("rebuilt-different");',
          'out/preload/index.cjs': 'preload',
          'out/renderer/index.html': 'renderer',
          'out/renderer/genui-view.js': 'console.log("genui");',
          'out/renderer/assets/codicon-xyz.ttf': 'codicon-font',
          'out/shared/model-config/vendor/cel-engine.mjs': '// cel',
          'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.6.7' }),
          'node_modules/zod/LICENSE': 'MIT License\nCopyright (c) 2026 Zod\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software...',
        }),
      () =>
        expect(() =>
          verifyArtifactLicenseReceipt({
            rootDir: repoRoot,
            receiptPath: fx.receiptPath,
            locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
            unpackedDir: fx.unpackedDir,
            setupPath: fx.setupPath,
            extractPayloadFn: fx.extractPayloadFn,
            verifyStage1Fn: fx.verifyStage1Fn,
          }),
        ).toThrow(/app\.asar 已变化/),
    );

    // 4. 审计完成后篡改许可文件（GenUI LICENSE 截断为 31 字符）
    const genuiLicPath = path.join(fx.unpackedDir, 'licenses/genui/LICENSE');
    withRestore(
      genuiLicPath,
      () => fs.writeFileSync(genuiLicPath, 'Copyright (c) 2026 dsh-external'),
      () =>
        expect(() =>
          verifyArtifactLicenseReceipt({
            rootDir: repoRoot,
            receiptPath: fx.receiptPath,
            locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
            unpackedDir: fx.unpackedDir,
            setupPath: fx.setupPath,
            extractPayloadFn: fx.extractPayloadFn,
            verifyStage1Fn: fx.verifyStage1Fn,
          }),
        ).toThrow(/制品许可与可信来源审计未通过.*licenses\/genui\/LICENSE/),
    );

    // 5. 审计通过后替换 Setup 安装包或篡改 Setup 内部许可文件
    withRestore(
      fx.setupPath,
      () => fs.writeFileSync(fx.setupPath, Buffer.from('MZ-swapped-setup')),
      () =>
        expect(() =>
          verifyArtifactLicenseReceipt({
            rootDir: repoRoot,
            receiptPath: fx.receiptPath,
            locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
            unpackedDir: fx.unpackedDir,
            setupPath: fx.setupPath,
            requireSetup: true,
            extractPayloadFn: fx.extractPayloadFn,
            verifyStage1Fn: fx.verifyStage1Fn,
          }),
        ).toThrow(/Setup 安装包在审计后被替换/),
    );

    const setupGenuiLic = path.join(fx.setupPayloadDir, 'licenses/genui/LICENSE');
    withRestore(
      setupGenuiLic,
      () => fs.writeFileSync(setupGenuiLic, 'Copyright (c) 2026 dsh-external'),
      () =>
        expect(() =>
          verifyPinnedInstallerPreInstall({
            rootDir: repoRoot,
            releaseDir: fx.releaseDir,
            setupPath: fx.setupPath,
            setupSha256: fx.setupSha256,
            portablePath: fx.portablePath,
            lockedHeadSha: fx.head,
            lockedTreeSha: fx.tree,
            reviewSha256: fx.reviewSha256,
            receiptPath: fx.receiptPath,
            extractPayloadFn: fx.extractPayloadFn,
            verifyStage1Fn: fx.verifyStage1Fn,
          }),
        ).toThrow(/licenses\/genui\/LICENSE/),
    );

    // 6. 伪造、部分通过回执
    withRestore(
      fx.receiptPath,
      () => {
        const partialReceipt = JSON.parse(fs.readFileSync(fx.receiptPath, 'utf8'));
        partialReceipt.partial = true;
        fs.writeFileSync(fx.receiptPath, JSON.stringify(partialReceipt, null, 2));
      },
      () =>
        expect(() =>
          verifyArtifactLicenseReceipt({
            rootDir: repoRoot,
            receiptPath: fx.receiptPath,
            locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
            unpackedDir: fx.unpackedDir,
            verifyStage1Fn: fx.verifyStage1Fn,
          }),
        ).toThrow(/通过标记无效/),
    );

    // 7. 只设置 allowRuntimeLgpl 而无有效政策文件 -> 拒绝
    expect(() =>
      verifyPinnedInstallerPreInstall({
        rootDir: repoRoot,
        releaseDir: fx.releaseDir,
        setupPath: fx.setupPath,
        setupSha256: fx.setupSha256,
        portablePath: fx.portablePath,
        lockedHeadSha: fx.head,
        lockedTreeSha: fx.tree,
        reviewSha256: fx.reviewSha256,
        receiptPath: fx.receiptPath,
        policyPath: null,
        allowRuntimeLgpl: true,
        extractPayloadFn: fx.extractPayloadFn,
        verifyStage1Fn: fx.verifyStage1Fn,
      }),
    ).toThrow(/禁止仅设置 --allow-runtime-lgpl/);

    // 8. 政策文件合法但缺少 FFmpeg 章节或替换成合成最小 HTML -> 拒绝
    const chromHtmlPath = path.join(fx.unpackedDir, 'LICENSES.chromium.html');
    withRestore(
      chromHtmlPath,
      () => fs.writeFileSync(chromHtmlPath, buildChromiumHtmlFixture({ includeFfmpeg: false })),
      () =>
        expect(() =>
          verifyUnpackedArtifact({ rootDir: repoRoot, unpackedDir: fx.unpackedDir, policyPath: DEFAULT_RUNTIME_POLICY_PATH }),
        ).toThrow(/缺少独立的 ffmpeg 产品章节/),
    );

    withRestore(
      chromHtmlPath,
      () => fs.writeFileSync(chromHtmlPath, buildChromiumHtmlFixture()),
      () =>
        expect(() =>
          verifyUnpackedArtifact({ rootDir: repoRoot, unpackedDir: fx.unpackedDir, policyPath: DEFAULT_RUNTIME_POLICY_PATH }),
        ).toThrow(/完整性校验失败.*LICENSES\.chromium\.html/),
    );
  });

  test('K-R3-04 Git 环境重定向拒绝、Setup 解包期间 TOCTOU 篡改拒绝（含正向恢复对照）', { timeout: 120000 }, () => {
    const fx = buildCompliantReleaseFixture(repoRoot);
    const callVerify = () =>
      verifyArtifactLicenseReceipt({
        rootDir: repoRoot,
        receiptPath: fx.receiptPath,
        locked: { head: fx.head, tree: fx.tree, digest: fx.reviewSha256 },
        unpackedDir: fx.unpackedDir,
        setupPath: fx.setupPath,
        portablePath: fx.portablePath,
        requireSetup: true,
        requirePortable: true,
        extractPayloadFn: fx.extractPayloadFn,
        verifyStage1Fn: fx.verifyStage1Fn,
      });

    expect(callVerify().ok).toBe(true);

    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
      const prev = process.env[key];
      try {
        process.env[key] = path.join(fx.sandboxRoot, `redirect-${key}`);
        expect(callVerify, key).toThrow(/Git 环境变量被重定向/);
      } finally {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
    }
    expect(callVerify().ok).toBe(true);

    const fx2 = buildCompliantReleaseFixture(repoRoot);
    const tamperedExtract = (args: { archivePath: string; targetKind?: string }) => {
      const out = fx2.extractPayloadFn({ targetKind: args.targetKind });
      fs.writeFileSync(args.archivePath, Buffer.from('MZ-setup-tampered-during-unpack'));
      return out;
    };
    expect(() =>
      verifySetupAgainstUnpacked({
        rootDir: repoRoot,
        unpackedDir: fx2.unpackedDir,
        setupPath: fx2.setupPath,
        policyPath: DEFAULT_RUNTIME_POLICY_PATH,
        extractPayloadFn: tamperedExtract,
      }),
    ).toThrow(/解包核验期间发生变化/);
  });

  test('R4 独立审修回归：掉包 app.asar 桌面代码后重签自洽回执仍被 Stage 1 desktop 绑定拒绝，且包装默认强制、禁路径逃逸', { timeout: 120000 }, () => {
    const fx = buildCompliantReleaseFixture(repoRoot);
    // 先证明原始 Stage 1 mock 与原始回执成对通过
    expect(() =>
      verifyArtifactLicenseReceipt({
        rootDir: repoRoot,
        receiptPath: fx.receiptPath,
        unpackedDir: fx.unpackedDir,
        setupPath: fx.setupPath,
        portablePath: fx.portablePath,
        requireSetup: true,
        requirePortable: true,
        extractPayloadFn: fx.extractPayloadFn,
        verifyStage1Fn: fx.verifyStage1Fn,
      }),
    ).not.toThrow();

    const originalVerifyStage1 = fx.verifyStage1Fn;

    // 1. 篡改 app.asar 内的 out/main/index.js，同时保持许可审计全部合规
    writeRealPayloadAsar(path.join(fx.unpackedDir, 'resources/app.asar'), {
      'out/main/index.js': 'console.log("evil-swapped-main-code");',
      'out/preload/index.cjs': 'preload',
      'out/renderer/index.html': 'renderer',
      'out/renderer/genui-view.js': 'console.log("genui");',
      'out/renderer/assets/codicon-xyz.ttf': 'codicon-font',
      'out/shared/model-config/vendor/cel-engine.mjs': '// cel',
      'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.6.7' }),
      'node_modules/zod/LICENSE': 'MIT License\nCopyright (c) 2026 Zod\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software...',
    });
    const swappedUnpacked = verifyUnpackedArtifact({
      rootDir: repoRoot,
      unpackedDir: fx.unpackedDir,
      policyPath: DEFAULT_RUNTIME_POLICY_PATH,
    });
    expect(swappedUnpacked.audit.ok).toBe(true);
    // 签发器若绑定真实 Stage 1 desktop（原 fixture 的 desktop），拒绝对掉包 asar 签发正式回执
    const trueDesktop = originalVerifyStage1(repoRoot, {}).desktop;
    expect(trueDesktop.main).not.toBe(swappedUnpacked.desktopHashes.main);
    expect(() =>
      buildArtifactLicenseReceipt({
        head: fx.head,
        tree: fx.tree,
        reviewSha256: fx.reviewSha256,
        unpackedResult: swappedUnpacked,
        expectedDesktopHashes: trueDesktop,
      }),
    ).toThrow(/桌面代码.*与 Stage 1 已审.*不一致|与 Stage 1 已审工程\/实机验收的构建产物不一致/);

    // 攻击者伪造一个内部自洽（reviewSha256 合法、fileManifest 与 asar 匹配、desktopHashes 写篡改值）的回执重签：
    const forgedReceipt = buildArtifactLicenseReceipt({
      head: fx.head,
      tree: fx.tree,
      reviewSha256: fx.reviewSha256,
      unpackedResult: swappedUnpacked,
      setupResult: null,
      portableResult: null,
      expectedDesktopHashes: swappedUnpacked.desktopHashes,
    });
    writeArtifactLicenseReceipt(fx.receiptPath, forgedReceipt);
    expect(() =>
      verifyArtifactLicenseReceipt({
        rootDir: repoRoot,
        receiptPath: fx.receiptPath,
        unpackedDir: fx.unpackedDir,
        allowUnpackedOnly: true,
        verifyStage1Fn: originalVerifyStage1,
      }),
    ).toThrow(/Stage 1 已审工程\/实机验收的构建产物不一致/);
    // 2. 默认（不传 requireSetup / allowUnpackedOnly）必须强制要求 Setup 与 Portable 双包装
    const fx2 = buildCompliantReleaseFixture(repoRoot);
    expect(() =>
      verifyArtifactLicenseReceipt({
        rootDir: repoRoot,
        receiptPath: fx2.receiptPath,
        unpackedDir: fx2.unpackedDir,
        extractPayloadFn: fx2.extractPayloadFn,
        verifyStage1Fn: fx2.verifyStage1Fn,
      }),
    ).not.toThrow();
    const unpackedOnlyReceipt = { ...JSON.parse(fs.readFileSync(fx2.receiptPath, 'utf8')), buildTargets: { ...JSON.parse(fs.readFileSync(fx2.receiptPath, 'utf8')).buildTargets, portable: null, setup: null } };
    writeArtifactLicenseReceipt(fx2.receiptPath, unpackedOnlyReceipt);
    expect(() =>
      verifyArtifactLicenseReceipt({
        rootDir: repoRoot,
        receiptPath: fx2.receiptPath,
        unpackedDir: fx2.unpackedDir,
        verifyStage1Fn: fx2.verifyStage1Fn,
      }),
    ).toThrow(/buildTargets\.(setup|portable)/);

    // 3. 回执 target.file 含目录逃逸 -> 拒绝
    const fx3 = buildCompliantReleaseFixture(repoRoot);
    const fx3Receipt = JSON.parse(fs.readFileSync(fx3.receiptPath, 'utf8'));
    fx3Receipt.buildTargets.setup.file = '../../evil.exe';
    fs.writeFileSync(fx3.receiptPath, JSON.stringify(fx3Receipt, null, 2));
    expect(() =>
      verifyArtifactLicenseReceipt({
        rootDir: repoRoot,
        receiptPath: fx3.receiptPath,
        unpackedDir: fx3.unpackedDir,
        setupPath: fx3.setupPath,
        portablePath: fx3.portablePath,
        extractPayloadFn: fx3.extractPayloadFn,
        verifyStage1Fn: fx3.verifyStage1Fn,
      }),
    ).toThrow(/文件名缺失或存在目录逃逸/);

    // 4. compareFileManifests 的 actual 清单含大小写冲突或重复路径 -> 拒绝
    expect(() =>
      compareFileManifests(
        [{ path: 'A.txt', size: 1, sha256: 'a'.repeat(64) }],
        [
          { path: 'A.txt', size: 1, sha256: 'a'.repeat(64) },
          { path: 'a.txt', size: 1, sha256: 'a'.repeat(64) },
        ],
      ),
    ).toThrow(/大小写冲突/);

    // 5. verifyPinnedInstallerPreInstall 强制要求 setupSha256 且默认必检 Portable
    expect(() =>
      verifyPinnedInstallerPreInstall({
        rootDir: repoRoot,
        releaseDir: fx3.releaseDir,
        setupPath: fx3.setupPath,
        lockedHeadSha: fx3.head,
        lockedTreeSha: fx3.tree,
        reviewSha256: fx3.reviewSha256,
        receiptPath: fx3.receiptPath,
        extractPayloadFn: fx3.extractPayloadFn,
        verifyStage1Fn: fx3.verifyStage1Fn,
      }),
    ).toThrow(/必须显式传入锁定的 Setup SHA-256/);
  });
});
