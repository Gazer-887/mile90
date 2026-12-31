import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
// @ts-expect-error 构建脚本以 ESM 提供，无单独类型声明
import { auditArtifactDirectory, auditChromiumLicensesHtml, parseChromiumLicensesHtml, DEFAULT_RUNTIME_POLICY_PATH, DEFAULT_TRUSTED_BINARIES_PATH, NOTICES_BACKED_NPM_PACKAGES } from '../../scripts/build/audit-artifact-licenses.mjs';
// @ts-expect-error 构建脚本以 ESM 提供，无单独类型声明
import { generateNotices } from '../../scripts/build/gen-third-party-notices.mjs';
// @ts-expect-error 构建脚本以 ESM 提供，无单独类型声明
import { findBuilderMappingFailures, findInstallDocVersionFailures, findPersonalMarkers, isClosedExactModelMatchPattern, parseBuilderCopyMappings } from '../../scripts/check-open-source.mjs';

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

/** 构造带真实文件字节负载的合法最小 ASAR 二进制文件（供审计器真实读取包内 LICENSE 与 package.json）。 */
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
      if (!cursor[seg]) {
        cursor[seg] = { files: {} };
      }
      cursor = (cursor[seg] as { files: Record<string, unknown> }).files;
    }
    const leaf = parts[parts.length - 1]!;
    cursor[leaf] = { size: buf.length, offset: String(offset) };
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

function writeFile(root: string, rel: string, content: string | Buffer): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const VALID_MIT_LICENSE = `MIT License

Copyright (c) 2026 Example Author

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED.`;

function buildValidLgpl21Body(): string {
  return [
    '# License',
    '',
    'Most files in FFmpeg are under the GNU Lesser General Public License version 2.1',
    'or later (LGPL v2.1+). Read the file COPYING.LGPLv2.1 for details.',
    '',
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
}

function buildChromiumHtmlFixture(options: {
  includeFfmpeg?: boolean;
  ffmpegPre?: string;
  extraProductHtml?: string;
} = {}): string {
  const glibcBlock = `
<div class="product">
<span class="title">glibc</span>
<span class="homepage"><a href="https://www.gnu.org/software/libc/">homepage</a></span>
<div class="license">
<pre>GNU LESSER GENERAL PUBLIC LICENSE
Version 2.1, February 1999
TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION
0. This License Agreement applies to any software library
4. You may copy and distribute the Library
5. A program that contains no derivative of any portion of the
6. As an exception to the Sections above
15. BECAUSE THE LIBRARY IS LICENSED FREE OF CHARGE
16. IN NO EVENT UNLESS REQUIRED BY APPLICABLE LAW
END OF TERMS AND CONDITIONS
${'glibc full lgpl text body padding\n'.repeat(80)}</pre>
</div>
</div>`;
  const ffmpegBlock = options.includeFfmpeg === false
    ? ''
    : `
<div class="product">
<span class="title">ffmpeg</span>
<span class="homepage"><a href="https://git.ffmpeg.org/ffmpeg.git">homepage</a></span>
<div class="license">
<pre>${options.ffmpegPre ?? buildValidLgpl21Body()}</pre>
</div>
</div>`;
  return `<!doctype html><html><body>${glibcBlock}${ffmpegBlock}${options.extraProductHtml ?? ''}</body></html>`;
}

function getRealChromiumHtml(): string {
  return fs.readFileSync(
    path.join(process.cwd(), 'node_modules', 'electron', 'dist', 'LICENSES.chromium.html'),
    'utf8',
  );
}

/** 从真实上游 LICENSES.chromium.html 派生定向损坏样本，确保结构断言不与上游哈希断言混淆。 */
function mutateRealChromiumHtml(options: {
  includeFfmpeg?: boolean;
  ffmpegPre?: string;
  extraProductHtml?: string;
} = {}): string {
  let html = getRealChromiumHtml().replace(/\r\n/g, '\n');
  const marker = '<div class="product">\n<span class="title">ffmpeg</span>';
  const start = html.indexOf(marker);
  const end = html.indexOf('<div class="product">', start + marker.length);
  if (start < 0 || end < 0) throw new Error('测试前提失败：真实 Chromium HTML 中未找到 ffmpeg 产品块边界');
  if (options.includeFfmpeg === false) {
    html = `${html.slice(0, start)}${html.slice(end)}`;
  } else if (typeof options.ffmpegPre === 'string') {
    const preOpen = html.indexOf('<pre>', start) + '<pre>'.length;
    const preClose = html.indexOf('</pre>', preOpen);
    html = `${html.slice(0, preOpen)}${options.ffmpegPre}${html.slice(preClose)}`;
  }
  if (options.extraProductHtml) {
    // 真实上游文件无 </body>，最外层是一个总容器 <div>，必须插到最后一个 </div> 之内
    const outerClose = html.lastIndexOf('</div>');
    if (outerClose < 0) throw new Error('测试前提失败：真实 Chromium HTML 缺少外层容器闭合标签');
    html = `${html.slice(0, outerClose)}${options.extraProductHtml}\n${html.slice(outerClose)}`;
  }
  return html;
}

/** 创建覆盖全部真实哈希许可真源、原生库、真实负载 ASAR 包、字体与 GenUI 的隔离制品夹具。 */
function createArtifactFixture(options: {
  includeFfmpeg?: boolean;
  chromiumHtml?: string;
  asarFiles?: Record<string, string | Buffer>;
} = {}): string {
  const root = makeTempDir('jsll-artifact-audit-');
  const repoRoot = process.cwd();
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
  const rrsbVersion = lock.packages?.['node_modules/react-remove-scroll-bar']?.version ?? '2.3.8';
  const aiProviderUtilsVersion = lock.packages?.['node_modules/@ai-sdk/provider-utils']?.version ?? '4.0.23';
  const electronLicenseSrc = path.join(repoRoot, 'node_modules', 'electron', 'dist', 'LICENSE');

  writeFile(root, 'LICENSE', fs.readFileSync(path.join(repoRoot, 'LICENSE')));
  writeFile(root, 'NOTICE', fs.readFileSync(path.join(repoRoot, 'NOTICE')));
  writeFile(root, 'THIRD_PARTY_NOTICES.txt', fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.txt')));
  writeFile(root, 'LICENSE.electron.txt', fs.readFileSync(electronLicenseSrc));
  writeFile(root, 'LICENSES.chromium.html', options.chromiumHtml ?? getRealChromiumHtml());
  writeFile(root, 'licenses/genui/LICENSE', fs.readFileSync(path.join(repoRoot, 'src/shared/genui/LICENSE')));
  writeFile(root, 'licenses/genui/NOTICE.md', fs.readFileSync(path.join(repoRoot, 'src/shared/genui/NOTICE.md')));
  writeFile(root, 'licenses/cel-js/LICENSE.txt', fs.readFileSync(path.join(repoRoot, 'src/shared/model-config/vendor/cel-engine.LICENSE.txt')));
  writeFile(root, 'resources/official-plugins/voice-input/LICENSES/sherpa-onnx-LICENSE.txt', fs.readFileSync(path.join(repoRoot, 'plugins/voice-input/LICENSES/sherpa-onnx-LICENSE.txt')));
  writeFile(root, 'resources/official-plugins/voice-input/LICENSES/onnxruntime-LICENSE.txt', fs.readFileSync(path.join(repoRoot, 'plugins/voice-input/LICENSES/onnxruntime-LICENSE.txt')));
  writeFile(
    root,
    'resources/official-plugins/voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt',
    fs.readFileSync(path.join(repoRoot, 'plugins/voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt')),
  );

  const copyRealOrSkip = (srcRel: string, dstRel: string, required = false): boolean => {
    const srcAbs = path.join(repoRoot, srcRel);
    if (!fs.existsSync(srcAbs)) {
      if (required) throw new Error(`测试前提失败：缺少真实二进制 ${srcAbs}`);
      return false;
    }
    const dstAbs = path.join(root, dstRel);
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    fs.copyFileSync(srcAbs, dstAbs);
    return true;
  };

  writeFile(root, '九十里路.exe', Buffer.from('MZ-stub'));
  writeFile(root, 'm90.exe', Buffer.from('MZ-stub'));
  if (options.includeFfmpeg !== false) {
    copyRealOrSkip('node_modules/electron/dist/ffmpeg.dll', 'ffmpeg.dll', true);
  }
  // 拷贝真实小体积 Electron DLL 与 npm 原生模块（完整 6 枚 Electron DLL 另有专项验证，避免 22 组夹具重复拷贝 25MB dxcompiler.dll）
  copyRealOrSkip('node_modules/electron/dist/dxil.dll', 'dxil.dll', true);
  copyRealOrSkip('node_modules/electron/dist/vulkan-1.dll', 'vulkan-1.dll', true);
  writeFile(root, 'resources/sandbox/jsll-sandbox-exec.exe', Buffer.from('MZ-sbx'));
  writeFile(root, 'resources/handle-guard/jsll-handle-guard.exe', Buffer.from('MZ-hg'));
  writeFile(root, 'resources/vault-prompt/jsll-vault-prompt.exe', Buffer.from('MZ-vp'));
  copyRealOrSkip(
    'node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe',
    'resources/app.asar.unpacked/node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe',
    true,
  );
  copyRealOrSkip(
    'node_modules/node-pty/prebuilds/win32-x64/pty.node',
    'resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/pty.node',
    true,
  );
  copyRealOrSkip(
    'node_modules/node-pty/third_party/conpty/1.23.251008001/win10-x64/conpty.dll',
    'resources/app.asar.unpacked/node_modules/node-pty/third_party/conpty/1.23.251008001/win10-x64/conpty.dll',
    true,
  );
  copyRealOrSkip(
    'plugins/voice-input/node_modules/sherpa-onnx-win-x64/sherpa-onnx.node',
    'resources/official-plugins/voice-input/node_modules/sherpa-onnx-win-x64/sherpa-onnx.node',
    false,
  );

  writeRealPayloadAsar(
    path.join(root, 'resources/app.asar'),
    options.asarFiles ?? {
      'out/main/index.js': 'console.log("main");',
      'out/renderer/genui-view.js': 'console.log("genui");',
      'out/renderer/assets/inter-400-abc.woff2': 'font-inter',
      'out/renderer/assets/codicon-xyz.ttf': 'font-codicon',
      'out/shared/model-config/vendor/cel-engine.mjs': '// cel',
      'node_modules/react-remove-scroll-bar/package.json': JSON.stringify({ name: 'react-remove-scroll-bar', version: rrsbVersion }),
      'node_modules/@ai-sdk/provider-utils/package.json': JSON.stringify({ name: '@ai-sdk/provider-utils', version: aiProviderUtilsVersion }),
      'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.6.7' }),
      'node_modules/zod/LICENSE': VALID_MIT_LICENSE,
    },
  );
  return root;
}

describe('R3-P1-03 / P1-01 / P1-02 / P1-03 / P2-03 制品结构化许可审计与真源防回退门禁', () => {
  test('完整制品默认严格模式返回 2，裸 --allow-runtime-lgpl 拒绝返回 1，绑定路线 A 政策才返回 0', { timeout: 30000 }, () => {
    const dir = createArtifactFixture({ includeFfmpeg: true });
    const strict = auditArtifactDirectory(dir);
    expect(strict.exitCode).toBe(2);
    expect(strict.ok).toBe(false);
    expect(strict.failures).toEqual([]);
    expect(strict.runtimeLgplDetected).toHaveLength(1);
    expect(strict.runtimeLgplDetected[0]?.path).toBe('ffmpeg.dll');
    expect(strict.policyConflicts.some((msg: string) => msg.includes('ffmpeg.dll'))).toBe(true);

    // 禁止仅用裸开关 --allow-runtime-lgpl 绕过政策清单
    const bareFlag = auditArtifactDirectory(dir, { allowRuntimeLgpl: true });
    expect(bareFlag.exitCode).toBe(1);
    expect(bareFlag.ok).toBe(false);
    expect(bareFlag.failures.some((msg: string) => msg.includes('--policy'))).toBe(true);

    // 传入经核验的路线 A 政策文件后返回 0
    const withPolicy = auditArtifactDirectory(dir, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
    expect(withPolicy.failures).toEqual([]);
    expect(withPolicy.policyConflicts).toEqual([]);
    expect(withPolicy.exitCode).toBe(0);
    expect(withPolicy.ok).toBe(true);
    expect(withPolicy.policyId).toBe('mile90-electron-runtime-route-a-v1');
    expect(withPolicy.counts.binaries).toBeGreaterThanOrEqual(10);
    expect(withPolicy.counts.asarPackages).toBe(3);
    expect(withPolicy.counts.genuiFiles).toBe(1);
    expect(withPolicy.counts.bundledFonts).toBe(2);
  });

  test('R4-P1-01 首次审计前篡改 ffmpeg.dll 或其他第三方原生二进制、缺基线、错架构均无条件拒绝', { timeout: 60000 }, () => {
    // 1. 复现独立复检核心反例：首次审计前将 ffmpeg.dll 单字节翻转变异
    const dFfmpeg = createArtifactFixture({ includeFfmpeg: true });
    const ffBuf = fs.readFileSync(path.join(dFfmpeg, 'ffmpeg.dll'));
    ffBuf[ffBuf.length - 1] = (ffBuf[ffBuf.length - 1]! ^ 0xff) & 0xff;
    fs.writeFileSync(path.join(dFfmpeg, 'ffmpeg.dll'), ffBuf);
    const ffStrict = auditArtifactDirectory(dFfmpeg);
    const ffPolicy = auditArtifactDirectory(dFfmpeg, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
    expect(ffStrict.exitCode).toBe(1);
    expect(ffPolicy.exitCode).toBe(1);
    expect(ffPolicy.failures.some((m: string) => /ffmpeg\.dll/.test(m) && /可信来源校验失败|官方哈希不一致/.test(m))).toBe(true);

    // 2. 同类排查：篡改 dxil.dll、rg.exe、onnxruntime.dll、elevate.exe 均触发可信来源校验失败
    for (const [rel, tamper] of [
      ['dxil.dll', 'flip'],
      ['resources/app.asar.unpacked/node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe', 'flip'],
      ['resources/official-plugins/voice-input/node_modules/sherpa-onnx-win-x64/onnxruntime.dll', 'write-fake'],
      ['resources/elevate.exe', 'write-fake'],
    ] as const) {
      const d = createArtifactFixture({ includeFfmpeg: true });
      const target = path.join(d, rel);
      if (tamper === 'flip') {
        const b = fs.readFileSync(target);
        b[0] = (b[0]! ^ 0xff) & 0xff;
        fs.writeFileSync(target, b);
      } else {
        writeFile(d, rel, Buffer.from('MZ-tampered-third-party-binary'));
      }
      const res = auditArtifactDirectory(d, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
      expect(res.exitCode, rel).toBe(1);
      expect(res.failures.some((m: string) => m.includes(rel) && m.includes('可信来源校验失败')), `${rel}: ${JSON.stringify(res.failures)}`).toBe(true);
    }

    // 3. 缺少可信基线或错平台/错架构 -> 拒绝
    const okDir = createArtifactFixture({ includeFfmpeg: true });
    const missingBaseline = auditArtifactDirectory(okDir, {
      policyPath: DEFAULT_RUNTIME_POLICY_PATH,
      trustedBinariesPath: path.join(okDir, 'nonexistent-trusted.json'),
    });
    expect(missingBaseline.exitCode).toBe(1);
    expect(missingBaseline.failures.some((m: string) => m.includes('可信原生二进制基线无效'))).toBe(true);

    const wrongArch = auditArtifactDirectory(okDir, {
      policyPath: DEFAULT_RUNTIME_POLICY_PATH,
      expectedArch: 'arm64',
    });
    expect(wrongArch.exitCode).toBe(1);
    expect(wrongArch.failures.some((m: string) => m.includes('平台/架构不匹配'))).toBe(true);

    // 4. 政策文件与可信基线归档哈希不一致 -> 拒绝
    const badPolicyPath = path.join(okDir, 'bad-policy.json');
    const badPolicy = JSON.parse(fs.readFileSync(DEFAULT_RUNTIME_POLICY_PATH, 'utf8'));
    badPolicy.runtime.electronArchiveSha256 = '0'.repeat(64);
    fs.writeFileSync(badPolicyPath, JSON.stringify(badPolicy, null, 2));
    const mismatchRes = auditArtifactDirectory(okDir, {
      policyPath: badPolicyPath,
      trustedBinariesPath: DEFAULT_TRUSTED_BINARIES_PATH,
    });
    expect(mismatchRes.exitCode).toBe(1);
    expect(mismatchRes.failures.some((m: string) => m.includes('Electron 元数据不一致'))).toBe(true);

    // 5. CLI 未知参数/缺值/重复参数明确返回退出码 2
    for (const cliArgs of [['--unknown-flag'], ['--dir'], ['--dir', okDir, '--dir', okDir]]) {
      const cli = spawnSync(process.execPath, ['scripts/build/audit-artifact-licenses.mjs', ...cliArgs], {
        cwd: process.cwd(),
        encoding: 'utf8',
      });
      expect(cli.status, cliArgs.join(' ')).toBe(2);
    }
  });

  test('R4 独立审修回归：packed ASAR 原生二进制、目录内符号链接与必需 DLL 缺失均拒绝，基线自证脚本拒绝篡改 tarball/任意 elevate', { timeout: 60000 }, async () => {
    const repoRoot = process.cwd();
    // 1. ASAR packed 内携带未通过可信基线的 rg.exe -> 拒绝（与 f.unpacked 无关）
    const packedDir = createArtifactFixture({ includeFfmpeg: true });
    const { createRequire } = await import('node:module');
    const requireAsar = createRequire(path.join(repoRoot, 'package.json'));
    const asarLib = requireAsar('@electron/asar');
    const tmpExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-packed-asar-'));
    try {
      asarLib.extractAll(path.join(packedDir, 'resources/app.asar'), tmpExtract);
      const fakeRg = path.join(tmpExtract, 'node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe');
      fs.mkdirSync(path.dirname(fakeRg), { recursive: true });
      fs.writeFileSync(fakeRg, 'MZ-fake-packed-rg-in-asar');
      asarLib.createPackageSync?.(tmpExtract, path.join(packedDir, 'resources/app.asar'));
      if (typeof asarLib.createPackageSync !== 'function') {
        await asarLib.createPackage(tmpExtract, path.join(packedDir, 'resources/app.asar'));
      }
    } finally {
      fs.rmSync(tmpExtract, { recursive: true, force: true, maxRetries: 5 });
    }
    const packedRes = auditArtifactDirectory(packedDir, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
    expect(packedRes.exitCode).toBe(1);
    expect(packedRes.failures.some((m: string) => m.includes('packed 原生二进制可信来源校验失败'))).toBe(true);

    // 2. 制品目录内出现符号链接/junction -> 不得静默跳过，必须失败
    const linkDir = createArtifactFixture({ includeFfmpeg: true });
    const outsideTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-outside-link-'));
    try {
      fs.writeFileSync(path.join(outsideTarget, 'unaudited.exe'), 'MZ-unaudited-exe');
      fs.symlinkSync(outsideTarget, path.join(linkDir, 'resources/sneaky-link'), 'junction');
      const linkRes = auditArtifactDirectory(linkDir, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
      expect(linkRes.exitCode).toBe(1);
      expect(linkRes.failures.some((m: string) => /符号链接/.test(m))).toBe(true);
    } finally {
      fs.rmSync(path.join(linkDir, 'resources/sneaky-link'), { force: true });
      fs.rmSync(outsideTarget, { recursive: true, force: true });
    }

    // 3. CLI 缺必需 Electron DLL（d3dcompiler_47.dll 等）-> 拒绝（requireAllElectronDlls 对 CLI 同样生效）
    const partialDllDir = createArtifactFixture({ includeFfmpeg: true });
    const cliPartial = spawnSync(process.execPath, [
      'scripts/build/audit-artifact-licenses.mjs',
      '--dir', partialDllDir,
      '--policy', 'scripts/build/runtime-license-policy.json',
      '--json',
    ], { cwd: repoRoot, encoding: 'utf8' });
    expect(cliPartial.status).toBe(1);
    const partialJson = JSON.parse(cliPartial.stdout);
    expect(partialJson.failures.some((m: string) => m.includes('d3dcompiler_47.dll') && m.includes('必需的官方 Electron'))).toBe(true);

    // 4. isValidEndpointHostname 导出函数自身严格拒绝非括号 IPv6 / 非法括号内容
    const { isValidEndpointHostname } = await import('../../src/shared/provider-identity.js');
    expect(isValidEndpointHostname('::1')).toBe(false);
    expect(isValidEndpointHostname('[not-an-ip]')).toBe(false);
    expect(isValidEndpointHostname('[::1]')).toBe(true);
    expect(isValidEndpointHostname('[fd00::1]')).toBe(true);

    // 5. refresh 基线生成器：拒绝 --elevate-path 任意文件参数、重复参数；SRI 不匹配的 npm tarball 必拒
    // @ts-expect-error 构建脚本以 ESM 提供，无单独类型声明
    const { parseCli, extractVerifiedNpmTarball } = await import('../../scripts/build/refresh-trusted-native-baseline.mjs');
    expect(() => parseCli(['node', 'refresh', '--write', '--elevate-path', 'C:/evil.exe'])).toThrow(/未知参数/);
    expect(() => parseCli(['node', 'refresh', '--check', '--check'])).toThrow(/参数重复/);
    expect(() => parseCli(['node', 'refresh'])).toThrow(/--check 或 --write/);

    const fakeTarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-bad-npm-tar-'));
    try {
      const badTar = path.join(fakeTarDir, 'node-pty.tgz');
      fs.writeFileSync(badTar, 'tampered-tarball-bytes');
      const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
      const realPtyIntegrity = lock.packages['node_modules/node-pty'].integrity;
      // 前提校准：先用真实 SRI 会因 tarball 字节不符抛错；成对验证合法 tarball 可解包
      expect(() =>
        extractVerifiedNpmTarball({
          pkgName: 'node-pty',
          version: lock.packages['node_modules/node-pty'].version,
          integrity: realPtyIntegrity,
          tarballPath: badTar,
          workRoot: fakeTarDir,
        }),
      ).toThrow(/SRI 校验失败/);
      expect(() =>
        extractVerifiedNpmTarball({
          pkgName: 'node-pty',
          version: lock.packages['node_modules/node-pty'].version,
          integrity: 'not-a-valid-sri',
          tarballPath: badTar,
          workRoot: fakeTarDir,
        }),
      ).toThrow(/非合法 SRI/);
    } finally {
      fs.rmSync(fakeTarDir, { recursive: true, force: true });
    }
  });

  test('R4 独立审修回归：clean CI 解析器结构化解析所有 run 步骤、拒绝自定义 shell 与未审查命令且不执行 YAML 文本', async () => {
    // @ts-expect-error 构建脚本以 ESM 提供，无单独类型声明
    const mod = await import('../../scripts/build/verify-ci-workflow.mjs');
    expect(typeof mod.parseWorkflowRunSteps).toBe('function');
    expect(typeof mod.mapReviewedStep).toBe('function');

    const yamlText = [
      'jobs:',
      '  check:',
      '    steps:',
      '      - uses: actions/checkout@v6',
      '      - name: Install dependencies',
      '        run: npm ci',
      '      - run: >-',
      '          npx vitest run',
      '          tests/model-config/model-runtime.test.ts',
      '          --config vitest.config.ts',
    ].join('\n');
    const steps = mod.parseWorkflowRunSteps(yamlText);
    expect(steps).toEqual([
      'npm ci',
      'npx vitest run tests/model-config/model-runtime.test.ts --config vitest.config.ts',
    ]);

    // 带自定义 shell 或 working-directory 的步骤拒绝解析
    expect(() => mod.parseWorkflowRunSteps('jobs:\n  a:\n    steps:\n      - run: npm ci\n        shell: bash\n')).toThrow(/自定义 shell/);
    expect(() => mod.parseWorkflowRunSteps('jobs:\n  a:\n    steps:\n      - run: npm ci\n        working-directory: sub\n')).toThrow(/working-directory/);

    // 未审查命令（含恶意 shell 拼接）直接抛错拒绝，绝不执行
    const canary = path.join(makeTempDir('jsll-ci-canary-'), 'pwned.txt');
    const evilCmd = `node -e "require('fs').writeFileSync('${canary.replaceAll('\\', '/')}', '1')"`;
    expect(() =>
      mod.mapReviewedStep(evilCmd, { npmBin: 'npm.cmd', npxBin: 'npx.cmd', vitestJsonOut: 'x.json', cloneDir: process.cwd() }),
    ).toThrow(/未经白名单审查/);
    expect(fs.existsSync(canary)).toBe(false);

    // vitest 步骤中的参数注入（如 --config 外带恶意脚本或非测试路径）必须拒绝
    expect(() =>
      mod.mapReviewedStep(
        'npx vitest run tests/../package.json --config vitest.config.ts',
        { npmBin: 'npm.cmd', npxBin: 'npx.cmd', vitestJsonOut: 'x.json', cloneDir: process.cwd() },
      ),
    ).toThrow();
  });

  test('R3-P1-03 全部 9 类强制损坏夹具：在严格模式与路线 A 政策下均无条件返回退出码 1（政策绝不掩盖损坏）', { timeout: 60000 }, () => {
    const assertFailsBothModes = (dir: string, expectedPattern: RegExp, label: string) => {
      const strict = auditArtifactDirectory(dir);
      const withPolicy = auditArtifactDirectory(dir, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
      expect(strict.exitCode, `${label} [strict]`).toBe(1);
      expect(withPolicy.exitCode, `${label} [policy]`).toBe(1);
      expect(withPolicy.failures.some((m: string) => expectedPattern.test(m)), `${label}: ${JSON.stringify(withPolicy.failures)}`).toBe(true);
    };

    // 夹具 1：删除完整 FFmpeg 章节，同时保留 glibc 等其他 LGPL 章节（复现第三轮独立复检反例 #1）
    const d1 = createArtifactFixture({ chromiumHtml: mutateRealChromiumHtml({ includeFfmpeg: false }) });
    assertFailsBothModes(d1, /缺少独立的 ffmpeg 产品章节/, 'missing ffmpeg section with glibc intact');

    // 夹具 2：保留 FFmpeg 标题与 homepage，但截断其 <pre> 许可正文
    const d2 = createArtifactFixture({
      chromiumHtml: mutateRealChromiumHtml({
        ffmpegPre: 'Most files in FFmpeg are under the GNU Lesser General Public License version 2.1 (truncated)',
      }),
    });
    assertFailsBothModes(d2, /ffmpeg 章节许可正文被截断|缺少关键 LGPL v2\.1 条款/, 'truncated ffmpeg pre');

    // 夹具 3：GenUI LICENSE 从 1,069 字符缩减为仅剩 31 字符版权行（复现第三轮独立复检反例 #2）
    const d3 = createArtifactFixture();
    writeFile(d3, 'licenses/genui/LICENSE', 'Copyright (c) 2026 dsh-external');
    assertFailsBothModes(d3, /完整性校验失败.*licenses\/genui\/LICENSE/, '31-char genui LICENSE');

    // 夹具 4：GenUI NOTICE 用其他合法 NOTICE（根 NOTICE）替换
    const d4 = createArtifactFixture();
    writeFile(d4, 'licenses/genui/NOTICE.md', fs.readFileSync(path.join(process.cwd(), 'NOTICE')));
    assertFailsBothModes(d4, /完整性校验失败.*licenses\/genui\/NOTICE\.md/, 'swapped genui NOTICE');

    // 夹具 5：ONNX Runtime 第三方声明保留标题与 >2000 字符长度但被截断
    const d5 = createArtifactFixture();
    writeFile(
      d5,
      'resources/official-plugins/voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt',
      'THIRD PARTY SOFTWARE NOTICES\n' + 'truncated valid-looking notice line\n'.repeat(100),
    );
    assertFailsBothModes(d5, /完整性校验失败.*onnxruntime-ThirdPartyNotices\.txt/, 'truncated ORT notices');

    // 夹具 6a/6b/6c：ASAR 内空 LICENSE、仅版权行 LICENSE、代码伪装 LICENSE 与同名 .js 文件冒充 LICENSE
    const d6a = createArtifactFixture({
      asarFiles: {
        'node_modules/empty-lic/package.json': JSON.stringify({ name: 'empty-lic', version: '1.0.0' }),
        'node_modules/empty-lic/LICENSE': '   \n',
      },
    });
    assertFailsBothModes(d6a, /empty-lic.*为空文件/, 'empty ASAR LICENSE');

    const d6b = createArtifactFixture({
      asarFiles: {
        'node_modules/copyright-only/package.json': JSON.stringify({ name: 'copyright-only', version: '1.0.0' }),
        'node_modules/copyright-only/LICENSE': 'Copyright (c) 2026 Only Name No Grant\n',
      },
    });
    assertFailsBothModes(d6b, /copyright-only.*仅含版权行或缺少有效许可授权正文/, 'copyright-only ASAR LICENSE');

    const d6c = createArtifactFixture({
      asarFiles: {
        'node_modules/code-fake/package.json': JSON.stringify({ name: 'code-fake', version: '1.0.0' }),
        'node_modules/code-fake/LICENSE': 'export default function license() { return "MIT"; }\n',
      },
    });
    assertFailsBothModes(d6c, /code-fake.*疑似代码或 JSON/, 'code-content ASAR LICENSE');

    const d6d = createArtifactFixture({
      asarFiles: {
        'node_modules/js-ext-fake/package.json': JSON.stringify({ name: 'js-ext-fake', version: '1.0.0' }),
        'node_modules/js-ext-fake/license-helper.js': 'module.exports = {};',
      },
    });
    assertFailsBothModes(d6d, /缺少包内有效 LICENSE.*js-ext-fake/, 'js extension fake LICENSE');

    // 夹具 7：版权行与错误包名或错误版本绑定（BOTH 移植声明同行绑定 AND ASAR 包版本绑定）
    const d7a = createArtifactFixture();
    const notices7 = fs.readFileSync(path.join(d7a, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
    writeFile(
      d7a,
      'THIRD_PARTY_NOTICES.txt',
      notices7.replace('@changfenhuang/dsh-genui@0.15.0', '@changfenhuang/dsh-genui@9.9.9'),
    );
    assertFailsBothModes(d7a, /缺少同行组件与版权\/许可绑定.*dsh-genui@0\.15\.0/, 'wrong version binding in notices');

    const d7b = createArtifactFixture({
      asarFiles: {
        'node_modules/react-remove-scroll-bar/package.json': JSON.stringify({ name: 'react-remove-scroll-bar', version: '9.9.9' }),
        'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.6.7' }),
        'node_modules/zod/LICENSE': VALID_MIT_LICENSE,
      },
    });
    assertFailsBothModes(d7b, /react-remove-scroll-bar@9\.9\.9/, 'ASAR version mismatch against THIRD_PARTY_NOTICES');

    // 夹具 8a/8b：磁盘未登记 DLL + ASAR 内直接打包未登记 WASM
    const d8a = createArtifactFixture();
    writeFile(d8a, 'resources/unregistered-native.dll', Buffer.from('MZ-rogue'));
    assertFailsBothModes(d8a, /未登记的随包原生二进制.*unregistered-native\.dll/, 'unregistered disk DLL');

    const d8b = createArtifactFixture({
      asarFiles: {
        'out/renderer/rogue-codec.wasm': Buffer.from('wasm-bytes'),
        'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.6.7' }),
        'node_modules/zod/LICENSE': VALID_MIT_LICENSE,
      },
    });
    assertFailsBothModes(d8b, /ASAR 内发现未登记的原生二进制或 WASM.*rogue-codec\.wasm/, 'unregistered packed WASM');

    // 夹具 9：缺失实际许可文件但 THIRD_PARTY_NOTICES.txt 仍保留声明
    const d9 = createArtifactFixture();
    fs.unlinkSync(path.join(d9, 'licenses/cel-js/LICENSE.txt'));
    assertFailsBothModes(d9, /缺少必需上游许可文件.*licenses\/cel-js\/LICENSE\.txt/, 'missing cel-js LICENSE with notices intact');

    // 夹具 10（扩展）：LICENSES.chromium.html 出现未登记的新 LGPL 组件或重复 ffmpeg 章节 -> 失败
    const d10 = createArtifactFixture({
      chromiumHtml: mutateRealChromiumHtml({
        extraProductHtml: '<div class="product"><span class="title">unknown-lgpl-codec</span><span class="homepage"><a href="https://example.org">h</a></span><div class="license"><pre>GNU Lesser General Public License</pre></div></div>',
      }),
    });
    assertFailsBothModes(d10, /未登记的 LGPL 提及条目.*unknown-lgpl-codec/, 'unknown Chromium LGPL component');

    const dupHtml = auditChromiumLicensesHtml(
      buildChromiumHtmlFixture({
        extraProductHtml: `<div class="product"><span class="title">ffmpeg</span><span class="homepage"><a href="https://git.ffmpeg.org/ffmpeg.git">h</a></span><div class="license"><pre>${buildValidLgpl21Body()}</pre></div></div>`,
      }),
    );
    expect(dupHtml.failures.some((m: string) => m.includes('重复的 ffmpeg'))).toBe(true);

    // 夹具 11：空目录前提校准 -> 拒绝假绿
    const d11 = makeTempDir('jsll-empty-artifact-');
    assertFailsBothModes(d11, /为空|未扫描到任何原生二进制/, 'empty artifact dir');

    // 夹具 12：临时白名单包缺少同行绑定失败，补齐同行精确版本与版权后通过（成对断言）
    const tempPkg = 'zz-temp-missing-lic-pkg';
    const tempCp = 'Copyright (c) 2099 TempLicense Holder';
    const table = NOTICES_BACKED_NPM_PACKAGES as Record<string, string>;
    table[tempPkg] = tempCp;
    try {
      const d12 = createArtifactFixture({
        asarFiles: {
          'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.6.7' }),
          'node_modules/zod/LICENSE': VALID_MIT_LICENSE,
          [`node_modules/${tempPkg}/package.json`]: JSON.stringify({ name: tempPkg, version: '1.2.3' }),
        },
      });
      const baseNotices = fs.readFileSync(path.join(d12, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
      writeFile(d12, 'THIRD_PARTY_NOTICES.txt', `${baseNotices}\n${tempPkg}@1.2.3 (MIT)\n${tempCp}\n`);
      assertFailsBothModes(d12, new RegExp(tempPkg), 'split-line notice binding');

      writeFile(d12, 'THIRD_PARTY_NOTICES.txt', `${baseNotices}\n${tempPkg}@1.2.3 (MIT) (${tempCp})\n`);
      const fixed = auditArtifactDirectory(d12, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
      expect(fixed.failures).toEqual([]);
      expect(fixed.exitCode).toBe(0);
    } finally {
      delete table[tempPkg];
    }
  });

  test('K-R3-02 上游 Chromium HTML 全量哈希钉死：删减其余组件许可章节或换合成最小 HTML 在政策下也拒绝', { timeout: 30000 }, () => {
    // 合成 2 产品最小 HTML（旧审计直接放行的形态）在路线 A 政策下必须 exit 1
    const minimal = createArtifactFixture({ chromiumHtml: buildChromiumHtmlFixture() });
    const minimalRes = auditArtifactDirectory(minimal, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
    expect(minimalRes.exitCode).toBe(1);
    expect(minimalRes.ok).toBe(false);
    expect(minimalRes.failures.some((m: string) => /完整性校验失败.*LICENSES\.chromium\.html/.test(m))).toBe(true);

    // 仅删除 WebKit 披露条目（保留 ffmpeg 与其余全部组件）同样被哈希真源拦截
    const lfReal = getRealChromiumHtml().replace(/\r\n/g, '\n');
    const wkMarker = '<div class="product">\n<span class="title">WebKit</span>';
    const wkStart = lfReal.indexOf(wkMarker);
    const wkEnd = lfReal.indexOf('<div class="product">', wkStart + wkMarker.length);
    expect(wkStart, '前提校准：真实 HTML 必须含 WebKit 条目').toBeGreaterThan(0);
    expect(wkEnd).toBeGreaterThan(wkStart);
    const withoutWebkit = `${lfReal.slice(0, wkStart)}${lfReal.slice(wkEnd)}`;
    const dropped = createArtifactFixture({ chromiumHtml: withoutWebkit });
    const droppedRes = auditArtifactDirectory(dropped, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
    expect(droppedRes.exitCode).toBe(1);
    expect(droppedRes.failures.some((m: string) => /完整性校验失败.*LICENSES\.chromium\.html/.test(m))).toBe(true);

    // 正向成对：未改动的真实上游 HTML 在同一政策下 0 失败通过
    const okDir = createArtifactFixture();
    const okRes = auditArtifactDirectory(okDir, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
    expect(okRes.failures).toEqual([]);
    expect(okRes.exitCode).toBe(0);
  });

  test('K-R3-03 ASAR 回退白名单必须有 package.json 精确版本号，禁止退化为 name@ 前缀匹配', { timeout: 30000 }, () => {
    const lock = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package-lock.json'), 'utf8'));
    const rrsbVersion = lock.packages['node_modules/react-remove-scroll-bar'].version as string;
    const baseFiles: Record<string, string> = {
      'out/main/index.js': 'console.log("main");',
      'node_modules/react-remove-scroll-bar/index.js': 'module.exports = {};',
      'node_modules/react-remove-scroll-bar/package.json': JSON.stringify({ name: 'react-remove-scroll-bar', version: rrsbVersion }),
    };
    // 正向基线：有精确版本且 notices 同行匹配 -> 通过
    const okDir = createArtifactFixture({ asarFiles: { ...baseFiles } });
    const okRes = auditArtifactDirectory(okDir, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
    expect(okRes.failures).toEqual([]);
    expect(okRes.exitCode).toBe(0);

    // 缺 package.json（但有代码文件）-> 拒绝
    const noPkgJson = { ...baseFiles };
    delete noPkgJson['node_modules/react-remove-scroll-bar/package.json'];
    const d1 = createArtifactFixture({ asarFiles: noPkgJson });
    const r1 = auditArtifactDirectory(d1, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
    expect(r1.exitCode).toBe(1);
    expect(r1.failures.some((m: string) => /缺少有效 package\.json 版本号/.test(m))).toBe(true);

    // package.json 无 version -> 拒绝
    const d2 = createArtifactFixture({
      asarFiles: { ...baseFiles, 'node_modules/react-remove-scroll-bar/package.json': JSON.stringify({ name: 'react-remove-scroll-bar' }) },
    });
    const r2 = auditArtifactDirectory(d2, { policyPath: DEFAULT_RUNTIME_POLICY_PATH });
    expect(r2.exitCode).toBe(1);
    expect(r2.failures.some((m: string) => /缺少有效 package\.json 版本号/.test(m))).toBe(true);
  });

  test('K-R3-05 Chromium HTML 无 body 片段不吞后续产品，sax 实体只做单次解码且异常归入结构错误', () => {
    const fragment = buildChromiumHtmlFixture()
      .replace('<!doctype html><html><body>', '')
      .replace('</body></html>', '');
    const withTail = `${fragment}<div class="product"><span class="title">tail-unregistered-lgpl</span><span class="homepage"><a href="https://example.org/tail">t</a></span><div class="license"><pre>GNU Lesser General Public License body</pre></div></div>`;
    const parsed = parseChromiumLicensesHtml(withTail);
    expect(parsed.structuralErrors).toEqual([]);
    expect(parsed.products.map((p: { title: string }) => p.title)).toEqual(['glibc', 'ffmpeg', 'tail-unregistered-lgpl']);
    const audited = auditChromiumLicensesHtml(withTail);
    expect(audited.unknownLgplEntries.some((r: { title: string }) => r.title === 'tail-unregistered-lgpl')).toBe(true);

    // 二次解码证伪：原文 HTML 为 &amp;amp; 时，sax 单次解码应为 &amp;，不得再变成 &
    const entityHtml = `<body><div class="product"><span class="title">entity-check</span><div class="license"><pre>A &amp;amp; B</pre></div></div></body>`;
    const ep = parseChromiumLicensesHtml(entityHtml);
    expect(ep.products[0]?.pre).toBe('A &amp; B');
  });

  test('gen-third-party-notices 直接依赖仓库真源：隔离副本删除 GenUI 版权行即抛错拒绝生成', () => {
    const tmp = makeTempDir('jsll-notices-truth-');
    const repo = process.cwd();
    for (const rel of [
      'package-lock.json',
      'plugins/voice-input/package-lock.json',
      'src/shared/genui/LICENSE',
      'src/shared/genui/NOTICE.md',
      'src/shared/model-config/vendor/cel-engine.LICENSE.txt',
      'plugins/voice-input/native-deps-manifest.json',
      'plugins/voice-input/LICENSES/sherpa-onnx-LICENSE.txt',
      'plugins/voice-input/LICENSES/onnxruntime-LICENSE.txt',
      'plugins/voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt',
      'plugins/voice-input/LICENSES/README.md',
      'node_modules/lucide-react/LICENSE',
      'node_modules/lucide-react/package.json',
    ]) {
      writeFile(tmp, rel, fs.readFileSync(path.join(repo, rel)));
    }
    // 阳性前提：完整真源能成功生成并带 dsh-external / Cathryn Lavery / Marc Bachmann / Microsoft Corporation / lucide 真实版权
    const okRes = generateNotices(tmp);
    expect(okRes.violations).toEqual([]);
    expect(okRes.text).toContain('Copyright (c) 2026 dsh-external');
    expect(okRes.text).toContain('Copyright (c) 2025 Cathryn Lavery');
    expect(okRes.text).toContain('Copyright (c) 2025 Marc Bachmann');
    expect(okRes.text).toContain('Copyright (c) Microsoft Corporation');
    expect(okRes.text).toContain('Copyright (c) 2026 Lucide Icons and Contributors');
    expect(okRes.text).toContain('Copyright (c) 2013-present Cole Bemis');
    expect(okRes.text).not.toContain('All other copyright (c) for Lucide');
    expect(okRes.text).not.toContain('2013-2022 Cole Bemis');
    expect(okRes.text).toContain('Microsoft ONNX Runtime@1.28.2');

    // ORT 版本取自 README 上游来源真源而非脚本硬编码：改 README 上游版本即同步改变声明版本
    const readmePath = path.join(tmp, 'plugins/voice-input/LICENSES/README.md');
    const origReadme = fs.readFileSync(readmePath, 'utf8');
    writeFile(tmp, 'plugins/voice-input/LICENSES/README.md', origReadme.replace('csukuangfj/onnxruntime-libs` v1.28.2', 'csukuangfj/onnxruntime-libs` v1.28.9'));
    const bumped = generateNotices(tmp);
    expect(bumped.violations).toEqual([]);
    expect(bumped.text).toContain('Microsoft ONNX Runtime@1.28.9');
    writeFile(tmp, 'plugins/voice-input/LICENSES/README.md', origReadme);

    // 负向证伪：删除 GenUI LICENSE 中的版权行，生成器必须失败
    const origGenuiLic = fs.readFileSync(path.join(repo, 'src/shared/genui/LICENSE'), 'utf8');
    writeFile(tmp, 'src/shared/genui/LICENSE', 'MIT License\nPermission is hereby granted...\n');
    expect(() => generateNotices(tmp)).toThrow(/GenUI copyright/);
    writeFile(tmp, 'src/shared/genui/LICENSE', origGenuiLic);

    // 负向证伪：篡改 lucide-react ISC 版权行或版本与锁文件不一致，生成器必须拒绝生成
    const origLucideLic = fs.readFileSync(path.join(repo, 'node_modules/lucide-react/LICENSE'), 'utf8');
    writeFile(tmp, 'node_modules/lucide-react/LICENSE', origLucideLic.replace('Copyright (c) 2026 Lucide Icons and Contributors', 'Copyright (c) 2099 Wrong Owner'));
    expect(() => generateNotices(tmp)).toThrow(/lucide-react ISC copyright/);
    writeFile(tmp, 'node_modules/lucide-react/LICENSE', origLucideLic);
    writeFile(tmp, 'node_modules/lucide-react/package.json', JSON.stringify({ version: '0.0.1' }));
    expect(() => generateNotices(tmp)).toThrow(/lucide-react 安装版本/);
  });

  test('P2-01 个人称呼防回退：直接调用真实门禁函数，放行 Gazer-887/zcode，精准拦截裸称呼与内部裁决编号', () => {
    // 前提校准：放行项必须确实走真实扫描路径且不误杀；所有敏感测试字面量拼接构造，避免本测试文件自伤
    for (const ok of [
      'Copyright 2026 Gazer-887',
      'https://github.com/Gazer-887/mile90',
      '226356882+Gazer-887@users.noreply.github.com',
      'zcode',
      'use zcode cli command',
    ]) {
      expect(findPersonalMarkers(ok), ok).toEqual([]);
    }
    const bare = ['Ga', 'zer'].join('');
    const zcodeClosedLabel = ['zcode', 'builtin'].join('-');
    const cases: Array<[string, string]> = [
      [`/${['home', bare.toLowerCase(), 'project'].join('/')}`, 'personal handle (non-Gazer-887)'],
      [`请叫我 ${bare}`, 'personal handle (non-Gazer-887)'],
      [`${bare}-887evil`, 'personal handle (non-Gazer-887)'],
      [[String.fromCharCode(0x51b3, 0x7b56), '#123'].join(' '), 'internal decision ref'],
      [`#214 ${String.fromCharCode(0x88c1, 0x51b3)}`, 'internal decision ref'],
      [`${String.fromCharCode(0x6311, 0x523a)} 3.0`, 'internal decision ref'],
      [[zcodeClosedLabel, 'x'].join(' '), zcodeClosedLabel],
    ];
    for (const [text, expectedLabel] of cases) {
      const hits = findPersonalMarkers(text);
      expect(hits.length, text).toBeGreaterThan(0);
      expect(hits.some((h: { marker: string }) => h.marker === expectedLabel), `${text} -> ${JSON.stringify(hits)}`).toBe(true);
    }
    expect(findPersonalMarkers('zcode').some((h: { marker: string }) => h.marker === zcodeClosedLabel)).toBe(false);
  });

  test('P2-03 electron-builder.yml 映射按真实段与 from->to 配对核验，注释/错配/跨段拼凑全部拦截', () => {
    const yml = fs.readFileSync(path.join(process.cwd(), 'electron-builder.yml'), 'utf8');
    expect(findBuilderMappingFailures(yml)).toEqual([]);
    const parsed = parseBuilderCopyMappings(yml);
    expect(parsed.extraFiles.length).toBeGreaterThan(5);
    expect(parsed.extraResources.length).toBeGreaterThan(3);

    const block = '  - from: src/shared/genui/LICENSE\n    to: licenses/genui/LICENSE';
    // 前提校准：注释掉该映射后，朴素字符串 includes 仍全部为真，但结构化配对检查必须失败
    const commented = yml.replace(block, '  # - from: src/shared/genui/LICENSE\n  #   to: licenses/genui/LICENSE');
    expect(commented.includes('from: src/shared/genui/LICENSE') && commented.includes('to: licenses/genui/LICENSE')).toBe(true);
    expect(findBuilderMappingFailures(commented).some((m: string) => m.includes('licenses/genui/LICENSE'))).toBe(true);

    // from/to 错位交换：两行文本集合不变，但配对关系错误
    const swapped = yml
      .replace('from: src/shared/genui/LICENSE\n    to: licenses/genui/LICENSE', 'from: src/shared/genui/LICENSE\n    to: NOTICE')
      .replace('from: NOTICE\n    to: NOTICE', 'from: NOTICE\n    to: licenses/genui/LICENSE');
    expect(swapped.includes('from: src/shared/genui/LICENSE') && swapped.includes('to: licenses/genui/LICENSE')).toBe(true);
    expect(findBuilderMappingFailures(swapped).length).toBeGreaterThan(0);

    // 放到错误 YAML 段（extraFiles 里写 voice-input LICENSES）不算 extraResources 映射
    const voiceBlock = '  - from: plugins/voice-input/LICENSES\n    to: official-plugins/voice-input/LICENSES';
    const wrongSection = yml.replace(voiceBlock, '').replace('extraFiles:\n', `extraFiles:\n${voiceBlock}\n`);
    expect(wrongSection.includes('from: plugins/voice-input/LICENSES')).toBe(true);
    expect(findBuilderMappingFailures(wrongSection).some((m: string) => m.includes('official-plugins/voice-input/LICENSES'))).toBe(true);

    // 带引号的合法写法不误杀
    const quoted = yml.replace(block, '  - from: "src/shared/genui/LICENSE"\n    to: "licenses/genui/LICENSE"');
    expect(findBuilderMappingFailures(quoted)).toEqual([]);
  });

  test('P1-04 / P2-03 modelRules 闭集字面量模式校验与 P2-04 安装文档版本一致性', () => {
    for (const ok of ['gpt-6-astra', 'gemini-2\\.5-(?:pro|flash)', 'deepseek-(?:chat|reasoner)', 'a|b', 'a\\.b|c']) {
      expect(isClosedExactModelMatchPattern(ok), ok).toBe(true);
    }
    for (const bad of ['gpt-6.*', 'gpt-6-[a-z0-9-]+', '\\d+', 'foo[0-9]+', '(?=a)b', '(a|b)', 'a)', 'a(', '', 'gpt-6.']) {
      expect(isClosedExactModelMatchPattern(bad), bad).toBe(false);
    }

    const repo = process.cwd();
    const realDoc = fs.readFileSync(path.join(repo, 'docs/install-and-usage.md'), 'utf8');
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version as string;
    expect(findInstallDocVersionFailures(realDoc, pkgVersion)).toEqual([]);
    expect(findInstallDocVersionFailures(realDoc, '0.14.0-dev.1')).toEqual([]);
    expect(findInstallDocVersionFailures(null, pkgVersion).length).toBeGreaterThan(0);
    expect(findInstallDocVersionFailures('Jiushililu-Setup-<version>-x64.exe\nJiushililu-Portable-<version>-x64.exe\n', pkgVersion)).toEqual([]);
    const mismatchSample = `${realDoc}\nJiushililu-Setup-0.13.0-x64.exe\n`;
    expect(findInstallDocVersionFailures(mismatchSample, pkgVersion).length).toBeGreaterThan(0);
    expect(findInstallDocVersionFailures(`${realDoc}\nJiushililu-Setup-1.0.0-x64.exe\n`, '0.14.0-dev.1').length).toBeGreaterThan(0);
    expect(findInstallDocVersionFailures('开发快照阶段\nJiushililu-Setup-<version>-x64.exe\nJiushililu-Portable-<version>-x64.exe', '1.0.0').length).toBeGreaterThan(0);
  });

  test('P1-05 / R3-P1-02 宿主 IPC、核心配置与共享 provider-identity 唯一真源严格一致', async () => {
    const hostSchemas = await import('../../src/host/ipc-schemas.js');
    const coreConfig = await import('../../src/core/provider/config.js');
    const sharedIdentity = await import('../../src/shared/provider-identity.js');
    expect(hostSchemas.isAllowedProviderEndpointUrl).toBe(sharedIdentity.isAllowedProviderEndpointUrl);
    for (const url of [
      'https://api.openai.com/v1',
      'http://127.0.0.1:11434/v1',
      'http://api.openai.com:8080/v1',
      'https://openai.com@relay.invalid/v1',
      'https://example.volces.com/api/v3',
      'https://api.openai.com\\@relay.invalid/v1',
      'https://api.openai.com\n/v1',
      'https://ark.-.volces.com',
      'https://token-plan.-.maas.aliyuncs.com',
      'https://例子.测试/v1',
      'https://192.168.1.10:8443/v1',
      'https://[fd00::1]:8443/v1',
      'https://intranet-llm/v1',
      'http://2130706433:11434/v1',
      'not-a-url',
    ]) {
      expect(hostSchemas.isAllowedProviderEndpointUrl(url), url).toBe(sharedIdentity.isAllowedProviderEndpointUrl(url));
      expect(coreConfig.isSafeGenericProviderUrl(url), url).toBe(sharedIdentity.isAllowedProviderEndpointUrl(url));
    }
    // R4-P2-01 宿主 IPC schema 与核心供应商校验一致拒绝无效主机名
    for (const badHostUrl of ['https://ark.-.volces.com', 'https://token-plan.-.maas.aliyuncs.com', 'https://bad_host.example.com/v1', 'http://2130706433/v1', 'https://192.168.001.1/v1']) {
      expect(
        hostSchemas.saveProviderConfigInputSchema.safeParse({
          id: 'p-bad',
          name: 'Bad Host',
          protocol: 'openai-compatible',
          baseUrl: badHostUrl,
          defaultModelId: 'deepseek-flash',
        }).success,
        badHostUrl,
      ).toBe(false);
      expect(() =>
        coreConfig.validateGenericProviderConfig(null, 'p-bad', {
          protocol: 'openai-compatible',
          baseUrl: badHostUrl,
          modelId: 'deepseek-flash',
        }),
      ).toThrow();
    }
  });
});
