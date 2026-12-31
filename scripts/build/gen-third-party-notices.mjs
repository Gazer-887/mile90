#!/usr/bin/env node
/**
 * 生成 THIRD_PARTY_NOTICES.txt：以仓库内真实许可文件与两份锁文件为唯一真源，
 * 分层汇总 npm 生产依赖、移植/内嵌组件、随包原生二进制、桌面运行时及可选下载组件。
 *
 * 用法：
 *   node scripts/build/gen-third-party-notices.mjs           生成 / 刷新清单
 *   node scripts/build/gen-third-party-notices.mjs --check   只校验清单与真实源一致
 *
 * 规则：
 * - 两份 lockfile 的生产依赖全部纳入（dev !== true），含平台可选的预编译包；
 * - npm 生产依赖严格拒绝 GPL / AGPL / LGPL / SSPL / UNKNOWN；MPL-2.0 仅允许 dev 构建工具；
 * - 桌面运行时（Electron / Chromium / ffmpeg.dll）与随包原生组件单独分层披露，不与 npm 统计混淆；
 * - 移植/内嵌组件版权行直接读取仓库内上游 LICENSE / NOTICE 真源，禁止手工多份抄写漂移；
 * - 输出确定性：按包名与版本排序，不写时间戳、绝对路径或本机环境事实。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..', '..');

export const OUTPUT_PATH = path.join(ROOT_DIR, 'THIRD_PARTY_NOTICES.txt');

export const LOCKFILES = [
  { label: 'root', relPath: 'package-lock.json' },
  { label: 'voice-input', relPath: 'plugins/voice-input/package-lock.json' },
];

export const VENDORED_LICENSE_SOURCES = {
  genuiLicense: 'src/shared/genui/LICENSE',
  genuiNotice: 'src/shared/genui/NOTICE.md',
  celLicense: 'src/shared/model-config/vendor/cel-engine.LICENSE.txt',
  voiceManifest: 'plugins/voice-input/native-deps-manifest.json',
  sherpaLicense: 'plugins/voice-input/LICENSES/sherpa-onnx-LICENSE.txt',
  onnxruntimeLicense: 'plugins/voice-input/LICENSES/onnxruntime-LICENSE.txt',
  onnxruntimeNotices: 'plugins/voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt',
  voiceLicensesReadme: 'plugins/voice-input/LICENSES/README.md',
  lucideLicense: 'node_modules/lucide-react/LICENSE',
};

const FORBIDDEN_EXACT = new Set(['GPL', 'AGPL', 'LGPL', 'SSPL', 'UNKNOWN']);
const FORBIDDEN_PREFIXES = ['GPL-', 'AGPL-', 'LGPL-', 'SSPL-'];
const VERIFIED_LUCIDE_BASELINE = {
  version: '1.72.0',
  iscCopyright: 'Copyright (c) 2026 Lucide Icons and Contributors',
  featherCopyright: 'Copyright (c) 2013-present Cole Bemis',
};

function readJson(absolutePath) {
  return JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
}

function readRequiredText(rootDir, relPath) {
  const full = path.join(rootDir, relPath);
  if (!fs.existsSync(full)) {
    throw new Error(`[gen-third-party-notices] 缺少上游许可真源文件：${relPath}`);
  }
  return fs.readFileSync(full, 'utf8');
}

function extractFirstMatch(text, regex, label) {
  const match = regex.exec(text);
  if (!match || !match[1]?.trim()) {
    throw new Error(`[gen-third-party-notices] 无法从真源提取 ${label}`);
  }
  return match[1].trim();
}

function packageNameFromKey(key) {
  const marker = 'node_modules/';
  const index = key.lastIndexOf(marker);
  return index === -1 ? key : key.slice(index + marker.length);
}

export function normalizeLicense(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object' && typeof value.type === 'string' && value.type.trim()) {
    return value.type.trim();
  }
  return 'UNKNOWN';
}

/** 返回拒绝原因；合法返回 null。 */
export function licenseViolation(license, dev) {
  const upper = license.toUpperCase();
  if (upper.startsWith('SEE LICENSE IN')) return 'unresolved license reference';
  const tokens = upper.split(/[^A-Z0-9.+]+/).filter(Boolean);
  const forbidden = tokens.filter(
    (token) => FORBIDDEN_EXACT.has(token) || FORBIDDEN_PREFIXES.some((prefix) => token.startsWith(prefix)),
  );
  if (forbidden.length > 0) return `forbidden license family: ${forbidden.join(', ')}`;
  if (upper.includes('MPL-2.0') && dev !== true) {
    return 'MPL-2.0 is only allowed for dev-only build tools';
  }
  return null;
}

/** 读取一份 lockfile 的生产依赖并审计许可。 */
export function collectLockPackages({ label, relPath }, rootDir = ROOT_DIR) {
  const absolutePath = path.join(rootDir, relPath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`[gen-third-party-notices] 缺少 lockfile：${relPath}`);
  }
  const lock = readJson(absolutePath);
  const entries = [];
  const violations = [];
  for (const [key, value] of Object.entries(lock.packages ?? {})) {
    if (!key) continue;
    if (value.dev === true) continue;
    if (value.link === true || value.extraneous === true) continue;
    const name = packageNameFromKey(key);
    const version = typeof value.version === 'string' ? value.version : '0.0.0';
    const license = normalizeLicense(value.license);
    const violation = licenseViolation(license, value.dev);
    if (violation) violations.push({ label, name, version, license, violation });
    entries.push({ name, version, license });
  }
  entries.sort((left, right) => {
    if (left.name !== right.name) return left.name < right.name ? -1 : 1;
    if (left.version === right.version) return 0;
    return left.version < right.version ? -1 : 1;
  });
  return { label, relPath, entries, violations };
}

/** 审计两份 lockfile；供生成脚本与开源净仓门禁共用。 */
export function auditLockfiles(rootDir = ROOT_DIR) {
  const audits = LOCKFILES.map((item) => collectLockPackages(item, rootDir));
  const violations = audits.flatMap((audit) => audit.violations);
  return { audits, violations };
}

function lockPackageVersion(rootDir, lockRelPath, pkgPath) {
  const lock = readJson(path.join(rootDir, lockRelPath));
  const entry = lock.packages?.[pkgPath];
  if (!entry || typeof entry.version !== 'string') {
    throw new Error(`[gen-third-party-notices] ${lockRelPath} 未锁定 ${pkgPath} 版本`);
  }
  return entry.version;
}

/** 直接从仓库内上游许可文件提取版权与版本事实，杜绝手工副本漂移。 */
export function readVendoredNoticeFacts(rootDir = ROOT_DIR) {
  const genuiLicense = readRequiredText(rootDir, VENDORED_LICENSE_SOURCES.genuiLicense);
  const genuiNotice = readRequiredText(rootDir, VENDORED_LICENSE_SOURCES.genuiNotice);
  const celLicense = readRequiredText(rootDir, VENDORED_LICENSE_SOURCES.celLicense);
  const sherpaLicense = readRequiredText(rootDir, VENDORED_LICENSE_SOURCES.sherpaLicense);
  const ortLicense = readRequiredText(rootDir, VENDORED_LICENSE_SOURCES.onnxruntimeLicense);
  const ortNotices = readRequiredText(rootDir, VENDORED_LICENSE_SOURCES.onnxruntimeNotices);
  const voiceReadme = readRequiredText(rootDir, VENDORED_LICENSE_SOURCES.voiceLicensesReadme);
  const voiceManifest = readJson(path.join(rootDir, VENDORED_LICENSE_SOURCES.voiceManifest));

  if (!sherpaLicense.includes('Apache License') || !sherpaLicense.includes('Version 2.0')) {
    throw new Error('[gen-third-party-notices] sherpa-onnx-LICENSE.txt 缺少 Apache-2.0 正文');
  }
  if (!ortNotices.includes('THIRD PARTY SOFTWARE NOTICES') || ortNotices.length < 10_000) {
    throw new Error('[gen-third-party-notices] onnxruntime-ThirdPartyNotices.txt 内容无效');
  }

  const genuiCopyright = extractFirstMatch(genuiLicense, /^(Copyright\s+\(c\)\s+[^\n]+)$/m, 'GenUI copyright');
  const genuiVersion = extractFirstMatch(genuiNotice, /@changfenhuang\/dsh-genui`\s+v([0-9]+\.[0-9]+\.[0-9]+)/, 'GenUI version');
  const diagramCopyright = extractFirstMatch(genuiNotice, /(Copyright\s+\(c\)\s+2025\s+Cathryn Lavery)/, 'diagram-design copyright');
  const celVersion = extractFirstMatch(celLicense, /^Version:\s*([0-9]+\.[0-9]+\.[0-9]+)$/m, 'cel-js version');
  const celCopyright = extractFirstMatch(celLicense, /^(Copyright\s+\(c\)\s+[^\n]+)$/m, 'cel-js copyright');
  const ortCopyright = extractFirstMatch(ortLicense, /^(Copyright\s+\(c\)\s+[^\n]+)$/m, 'ONNX Runtime copyright');
  const ortVersion = extractFirstMatch(
    voiceReadme,
    /csukuangfj\/onnxruntime-libs`?\s+v([0-9]+\.[0-9]+\.[0-9]+)/,
    'ONNX Runtime upstream version',
  );
  const lucideVersion = lockPackageVersion(rootDir, 'package-lock.json', 'node_modules/lucide-react');
  let lucideCopyright;
  let featherCopyright;
  if (fs.existsSync(path.join(rootDir, 'node_modules'))) {
    const lucideLicense = readRequiredText(rootDir, VENDORED_LICENSE_SOURCES.lucideLicense);
    if (!lucideLicense.includes('ISC License') || !lucideLicense.includes('Permission to use, copy, modify, and/or distribute this software for any')) {
      throw new Error('[gen-third-party-notices] lucide-react/LICENSE 缺少 ISC 正文');
    }
    lucideCopyright = extractFirstMatch(lucideLicense, /^(Copyright\s+\(c\)\s+\d{4}\s+Lucide Icons and Contributors)$/m, 'lucide-react ISC copyright');
    featherCopyright = extractFirstMatch(lucideLicense, /^(Copyright\s+\(c\)\s+2013-present\s+Cole Bemis)$/m, 'lucide-react Feather MIT copyright');
    const installedLucide = readJson(path.join(rootDir, 'node_modules/lucide-react/package.json'));
    if (installedLucide.version !== lucideVersion) {
      throw new Error(`[gen-third-party-notices] lucide-react 安装版本 ${String(installedLucide.version)} 与锁文件 ${lucideVersion} 不一致，拒绝套用许可文本`);
    }
  } else {
    // 无 node_modules 的纯 Git 净检出仅允许匹配已核验基线版本，避免升级后静默漂移。
    if (lucideVersion !== VERIFIED_LUCIDE_BASELINE.version) {
      throw new Error(`[gen-third-party-notices] 未安装 node_modules 且 lucide-react 版本 ${lucideVersion} 偏离已核验基线 ${VERIFIED_LUCIDE_BASELINE.version}，请先 npm ci 并核验 LICENSE`);
    }
    lucideCopyright = VERIFIED_LUCIDE_BASELINE.iscCopyright;
    featherCopyright = VERIFIED_LUCIDE_BASELINE.featherCopyright;
  }

  const monacoVersion = lockPackageVersion(rootDir, 'package-lock.json', 'node_modules/monaco-editor');
  const winX64 = voiceManifest.packages?.['sherpa-onnx-win-x64'];
  if (!winX64?.files?.['onnxruntime.dll'] || !winX64?.files?.['sherpa-onnx.node']) {
    throw new Error('[gen-third-party-notices] native-deps-manifest.json 缺少 sherpa-onnx-win-x64 原生库记录');
  }

  return {
    electronVersion: lockPackageVersion(rootDir, 'package-lock.json', 'node_modules/electron'),
    monacoVersion,
    nodePtyVersion: lockPackageVersion(rootDir, 'package-lock.json', 'node_modules/node-pty'),
    ripgrepVersion: lockPackageVersion(rootDir, 'package-lock.json', 'node_modules/@vscode/ripgrep'),
    lucideVersion,
    rrsbVersion: lockPackageVersion(rootDir, 'package-lock.json', 'node_modules/react-remove-scroll-bar'),
    aiProviderUtilsVersion: lockPackageVersion(rootDir, 'package-lock.json', 'node_modules/@ai-sdk/provider-utils'),
    sherpaVersion: lockPackageVersion(rootDir, 'plugins/voice-input/package-lock.json', 'node_modules/sherpa-onnx-win-x64'),
    genuiVersion,
    genuiCopyright,
    diagramCopyright,
    celVersion,
    celCopyright,
    ortVersion,
    ortCopyright,
    lucideCopyright,
    featherCopyright,
  };
}

export function renderNotices(audits, rootDir = ROOT_DIR) {
  const facts = readVendoredNoticeFacts(rootDir);
  const totalPackages = audits.reduce((sum, audit) => sum + audit.entries.length, 0);
  const lines = [];
  lines.push('THIRD-PARTY NOTICES');
  lines.push('===================');
  lines.push('');
  lines.push('九十里路 (Jiushililu / Mile90) is licensed under the Apache License, Version 2.0.');
  lines.push('This file lists third-party software, fonts, native binaries, runtime layers, and');
  lines.push('optional user-triggered downloads associated with this project.');
  lines.push('Each component remains under its own license.');
  lines.push('');
  lines.push('Generated deterministically by scripts/build/gen-third-party-notices.mjs from:');
  for (const audit of audits) {
    lines.push(`  - ${audit.relPath}`);
  }
  lines.push(`  - ${VENDORED_LICENSE_SOURCES.genuiLicense}`);
  lines.push(`  - ${VENDORED_LICENSE_SOURCES.genuiNotice}`);
  lines.push(`  - ${VENDORED_LICENSE_SOURCES.celLicense}`);
  lines.push(`  - ${VENDORED_LICENSE_SOURCES.voiceManifest}`);
  lines.push(`  - ${VENDORED_LICENSE_SOURCES.onnxruntimeLicense}`);
  lines.push('Do not edit this file by hand; run the generator after dependency or notice changes.');
  lines.push('');
  lines.push('1. npm production dependencies (lockfile inventory)');
  lines.push('---------------------------------------------------');
  for (const audit of audits) {
    lines.push('');
    lines.push(`1.${audits.indexOf(audit) + 1} ${audit.label} (${audit.relPath})`);
    lines.push('');
    for (const entry of audit.entries) {
      lines.push(`  ${entry.name}@${entry.version} (${entry.license})`);
    }
  }
  lines.push('');
  lines.push('2. Vendored, ported and bundled source/asset components');
  lines.push('-------------------------------------------------------');
  lines.push('');
  lines.push(`  @changfenhuang/dsh-genui@${facts.genuiVersion} (MIT) - ported protocol layer, src/shared/genui/ (${facts.genuiCopyright}; packaged at licenses/genui/LICENSE and licenses/genui/NOTICE.md)`);
  lines.push(`  cathrynlavery/diagram-design (MIT) - editorial diagram kind definitions, src/shared/genui/client/spec.ts (${facts.diagramCopyright})`);
  lines.push(`  @marcbachmann/cel-js@${facts.celVersion} (MIT) - vendored restricted CEL engine bundle, src/shared/model-config/vendor/ (${facts.celCopyright}; packaged at licenses/cel-js/LICENSE.txt)`);
  lines.push(`  lucide-react@${facts.lucideVersion} (ISC; Feather portions MIT) - UI icon library (${facts.lucideCopyright}; Feather MIT: ${facts.featherCopyright}; bundled LICENSE also inside app.asar)`);
  lines.push(`  react-remove-scroll-bar@${facts.rrsbVersion} (MIT) - bundled npm package (tarball omits LICENSE file; Copyright (c) 2025 Anton Korzunov <thekashey@gmail.com>)`);
  lines.push(`  @ai-sdk/provider-utils@${facts.aiProviderUtilsVersion} (Apache-2.0) - bundled npm package (tarball omits LICENSE file; Copyright 2023 Vercel, Inc.)`);
  lines.push('  Inter (SIL OFL 1.1) - bundled webfont, src/renderer/src/assets/fonts/inter-*.woff2 (Copyright 2020 The Inter Project Authors)');
  lines.push('  JetBrains Mono (SIL OFL 1.1) - bundled webfont, src/renderer/src/assets/fonts/jetbrains-mono-*.woff2 (Copyright 2020 The JetBrains Mono Project Authors)');
  lines.push('  Zhi Mang Xing (SIL OFL 1.1) - bundled brand slogan webfont, src/renderer/src/assets/brand/slogan-zhimangxing.woff2 (Copyright 2019 The Zhi Mang Xing Project Authors)');
  lines.push(`  monaco-editor@${facts.monacoVersion} / Codicon font (MIT) - bundled editor & codicon-*.ttf asset in renderer bundle (Copyright (c) 2016 - present Microsoft Corporation)`);
  lines.push('');
  lines.push('3. Bundled native binaries and desktop runtime layers');
  lines.push('-----------------------------------------------------');
  lines.push('');
  lines.push(`  sherpa-onnx-node / sherpa-onnx-win-x64@${facts.sherpaVersion} (Apache-2.0) - sherpa-onnx.node, sherpa-onnx-c-api.dll, sherpa-onnx-cxx-api.dll (Copyright (c) Xiaomi Corporation / The next-gen Kaldi team; packaged at official-plugins/voice-input/LICENSES/sherpa-onnx-LICENSE.txt)`);
  lines.push(`  Microsoft ONNX Runtime@${facts.ortVersion} (MIT) - onnxruntime.dll and onnxruntime_providers_shared.dll bundled inside sherpa-onnx-win-x64 (${facts.ortCopyright}; full license and third-party notices packaged at official-plugins/voice-input/LICENSES/onnxruntime-LICENSE.txt and onnxruntime-ThirdPartyNotices.txt)`);
  lines.push(`  node-pty@${facts.nodePtyVersion} (MIT) - pty.node, conpty.node, conpty_console_list.node (Copyright (c) 2012-2015, Christopher Jeffrey; Copyright (c) Microsoft Corporation)`);
  lines.push('  winpty (MIT) - winpty.dll, winpty-agent.exe bundled inside node-pty (Copyright (c) 2011-2016 Ryan Prichard)');
  lines.push('  Microsoft Terminal ConPTY@1.23.251008001 (MIT) - conpty.dll, OpenConsole.exe bundled inside node-pty (Copyright (c) Microsoft Corporation. All rights reserved.)');
  lines.push(`  @vscode/ripgrep@${facts.ripgrepVersion} / ripgrep (MIT; upstream ripgrep Unlicense OR MIT) - rg.exe (Copyright (c) Microsoft Corporation; Copyright (c) Andrew Gallant)`);
  lines.push('  jpassing/elevate (MIT) - resources/elevate.exe bundled by electron-builder NSIS toolset (Copyright (C) 2007 Johannes Passing)');
  lines.push(`  Electron@${facts.electronVersion} (MIT) - desktop runtime (Copyright (c) Electron contributors; Copyright (c) 2013-2020 GitHub Inc.; full text in LICENSE.electron.txt), bundling Node.js (MIT) and Chromium (BSD-3-Clause and third-party notices in LICENSES.chromium.html)`);
  lines.push('  Chromium FFmpeg shared library (ffmpeg.dll) (LGPL-2.1-or-later) - dynamically linked standard Electron non-GPL Chromium build (full FFmpeg notice and LGPL v2.1 text in LICENSES.chromium.html). Governed by project Route A runtime policy (scripts/build/runtime-license-policy.json): users may replace ffmpeg.dll with a binary-compatible library and exercise modification/debugging rights under LGPL v2.1 Section 6; public binary releases require corresponding FFmpeg source and build configuration compliance before distribution.');
  lines.push('');
  lines.push('4. Optional user-triggered runtime downloads (NOT bundled in repo or installer)');
  lines.push('-------------------------------------------------------------------------------');
  lines.push('');
  lines.push('  trycua/cua (cua-driver-rs >= 0.73.0) (MIT) - optional desktop automation driver downloaded only on explicit user action (Copyright (c) 2025 Cua AI, Inc.; AGPL perception extensions excluded)');
  lines.push('  SenseVoiceSmall (2024-07-17 int8 ONNX weights & tokens) (FunASR Model Open Source License v1.1; upstream code MIT) - optional speech recognition weights downloaded only on user action from https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17 (commercial use permitted; attribution: SenseVoiceSmall by FunAudioLLM / FunASR; upstream https://github.com/FunAudioLLM/SenseVoice)');
  lines.push('  Silero VAD (silero_vad.onnx) (MIT) - optional voice activity detection weights downloaded only on user action from https://huggingface.co/csukuangfj/vad (Copyright (c) 2020-present Silero Team; upstream https://github.com/snakers4/silero-vad)');
  lines.push('');
  lines.push('5. License texts');
  lines.push('----------------');
  lines.push('');
  lines.push('The full Apache License, Version 2.0 text is in LICENSE (also applies to @ai-sdk/provider-utils and sherpa-onnx).');
  lines.push('Electron and Chromium runtime license texts are distributed alongside binaries in LICENSE.electron.txt and LICENSES.chromium.html (including full LGPL v2.1 text for ffmpeg.dll).');
  lines.push('ONNX Runtime third-party component notices are distributed at official-plugins/voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt.');
  lines.push('Third-party npm packages retain their own license files where provided by upstream; packages omitting LICENSE files in their tarballs are explicitly attributed above and below.');
  lines.push('');
  lines.push('--- MIT License (Electron, @changfenhuang/dsh-genui, cathrynlavery/diagram-design, @marcbachmann/cel-js, Microsoft ONNX Runtime, node-pty, winpty, Microsoft Terminal ConPTY, @vscode/ripgrep, react-remove-scroll-bar, lucide-react Feather icon portions, jpassing/elevate, trycua/cua, Silero VAD) ---');
  lines.push('');
  lines.push('Copyright (c) Electron contributors');
  lines.push('Copyright (c) 2013-2020 GitHub Inc.');
  lines.push(facts.genuiCopyright);
  lines.push(facts.diagramCopyright);
  lines.push(facts.celCopyright);
  lines.push(facts.ortCopyright);
  lines.push(facts.featherCopyright);
  lines.push('Copyright (c) 2012-2015, Christopher Jeffrey');
  lines.push('Copyright (c) 2011-2016 Ryan Prichard');
  lines.push('Copyright (c) Microsoft Corporation. All rights reserved.');
  lines.push('Copyright (c) Andrew Gallant');
  lines.push('Copyright (c) 2025 Anton Korzunov <thekashey@gmail.com>');
  lines.push('Copyright (C) 2007 Johannes Passing');
  lines.push('Copyright (c) 2025 Cua AI, Inc.');
  lines.push('Copyright (c) 2020-present Silero Team');
  lines.push('');
  lines.push('Permission is hereby granted, free of charge, to any person obtaining a copy');
  lines.push('of this software and associated documentation files (the "Software"), to deal');
  lines.push('in the Software without restriction, including without limitation the rights');
  lines.push('to use, copy, modify, merge, publish, distribute, sublicense, and/or sell');
  lines.push('copies of the Software, and to permit persons to whom the Software is');
  lines.push('furnished to do so, subject to the following conditions:');
  lines.push('');
  lines.push('The above copyright notice and this permission notice shall be included in all');
  lines.push('copies or substantial portions of the Software.');
  lines.push('');
  lines.push('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR');
  lines.push('IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,');
  lines.push('FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE');
  lines.push('AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER');
  lines.push('LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,');
  lines.push('OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE');
  lines.push('SOFTWARE.');
  lines.push('');
  lines.push('--- ISC License (lucide-react; Feather icon portions MIT licensed and listed above) ---');
  lines.push('');
  lines.push(facts.lucideCopyright);
  lines.push('');
  lines.push('Permission to use, copy, modify, and/or distribute this software for any');
  lines.push('purpose with or without fee is hereby granted, provided that the above');
  lines.push('copyright notice and this permission notice appear in all copies.');
  lines.push('');
  lines.push('THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES');
  lines.push('WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF');
  lines.push('MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR');
  lines.push('ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES');
  lines.push('WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN');
  lines.push('ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF');
  lines.push('OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.');
  lines.push('');
  lines.push('--- SIL OPEN FONT LICENSE Version 1.1 (Inter, JetBrains Mono, Zhi Mang Xing) ---');
  lines.push('');
  lines.push('PREAMBLE');
  lines.push('The goals of the Open Font License (OFL) are to stimulate worldwide');
  lines.push('development of collaborative font projects, to support the font creation');
  lines.push('efforts of academic and linguistic communities, and to provide a free and');
  lines.push('open framework in which fonts may be shared and improved in partnership');
  lines.push('with others.');
  lines.push('');
  lines.push('The OFL allows the licensed fonts to be used, studied, modified and');
  lines.push('redistributed freely as long as they are not sold by themselves. The');
  lines.push('fonts, including any derivative works, can be bundled, embedded,');
  lines.push('redistributed and/or sold with any software provided that any reserved');
  lines.push('names are not used by derivative works. The fonts and derivatives,');
  lines.push('however, cannot be released under any other type of license. The');
  lines.push('requirement for fonts to remain under this license does not apply');
  lines.push('to any document created using the fonts or their derivatives.');
  lines.push('');
  lines.push('DEFINITIONS');
  lines.push('"Font Software" refers to the set of files released by the Copyright');
  lines.push('Holder(s) under this license and clearly marked as such. This may');
  lines.push('include source files, build scripts and documentation.');
  lines.push('"Reserved Font Name" refers to any names specified as such after the');
  lines.push('copyright statement(s).');
  lines.push('"Original Version" refers to the collection of Font Software components as');
  lines.push('distributed by the Copyright Holder(s).');
  lines.push('"Modified Version" refers to any derivative made by adding to, deleting,');
  lines.push('or substituting -- in part or in whole -- any of the components of the');
  lines.push('Original Version, by changing formats or by porting the Font Software to a');
  lines.push('new environment.');
  lines.push('"Author" refers to any designer, engineer, programmer, technical writer or');
  lines.push('other person who contributed to the Font Software.');
  lines.push('');
  lines.push('PERMISSION & CONDITIONS');
  lines.push('Permission is hereby granted, free of charge, to any person obtaining');
  lines.push('a copy of the Font Software, to use, study, copy, merge, embed, modify,');
  lines.push('redistribute, and sell modified and unmodified copies of the Font');
  lines.push('Software, subject to the following conditions:');
  lines.push('1) Neither the Font Software nor any of its individual components,');
  lines.push('in Original or Modified Versions, may be sold by itself.');
  lines.push('2) Original or Modified Versions of the Font Software may be bundled,');
  lines.push('redistributed and/or sold with any software, provided that each copy');
  lines.push('contains the above copyright notice and this license. These can be');
  lines.push('included either as stand-alone text files, human-readable headers or');
  lines.push('in the appropriate machine-readable metadata fields within text or');
  lines.push('binary files as long as those fields can be easily viewed by the user.');
  lines.push('3) No Modified Version of the Font Software may use the Reserved Font');
  lines.push('Name(s) unless explicit written permission is granted by the corresponding');
  lines.push('Copyright Holder. This restriction applies only to the primary font name as');
  lines.push('presented to the user.');
  lines.push('4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font');
  lines.push('Software shall not be used to promote, endorse or advertise any');
  lines.push('Modified Version, except to acknowledge the contribution(s) of the');
  lines.push('Copyright Holder(s) and the Author(s) or with their explicit written');
  lines.push('permission.');
  lines.push('5) The Font Software, modified or unmodified, in part or in whole, must');
  lines.push('be distributed entirely under this license, and must not be distributed');
  lines.push('under any other license. The requirement for fonts to remain under this');
  lines.push('license does not apply to any document created using the fonts or their');
  lines.push('derivatives.');
  lines.push('');
  lines.push('TERMINATION');
  lines.push('This license becomes null and void if any of the above conditions are not met.');
  lines.push('');
  lines.push('DISCLAIMER');
  lines.push('THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,');
  lines.push('EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF');
  lines.push('MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT');
  lines.push('OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE');
  lines.push('COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,');
  lines.push('INCLUDING ANY GENERAL, SPECIAL, INDIRECT, OR CONSEQUENTIAL DAMAGES');
  lines.push('OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,');
  lines.push('WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,');
  lines.push('ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS');
  lines.push('SOFTWARE.');
  lines.push('');
  lines.push('6. Layered license audit summary');
  lines.push('--------------------------------');
  lines.push('');
  for (const audit of audits) {
    lines.push(`  npm lockfile (${audit.label}): ${audit.entries.length} production packages`);
  }
  lines.push(`  npm lockfile total: ${totalPackages} production packages`);
  lines.push('  npm production lockfile copyleft (GPL / AGPL / LGPL / SSPL / UNKNOWN): 0');
  lines.push('  desktop binary runtime (Electron/Chromium, Route A policy): dynamically linked non-GPL ffmpeg.dll (LGPL-2.1-or-later; see LICENSES.chromium.html and scripts/build/runtime-license-policy.json)');
  lines.push('  full packaged binary audit: run node scripts/build/audit-artifact-licenses.mjs --dir <unpacked-or-installed-dir> --policy scripts/build/runtime-license-policy.json');
  lines.push('');
  return lines.join('\n');
}

export function generateNotices(rootDir = ROOT_DIR) {
  const { audits, violations } = auditLockfiles(rootDir);
  if (violations.length > 0) {
    return { text: null, audits, violations };
  }
  return { text: renderNotices(audits, rootDir), audits, violations };
}

function failWithViolations(violations) {
  console.error('[gen-third-party-notices] npm 生产依赖许可审计未通过：');
  for (const item of violations) {
    console.error(`  - ${item.label}: ${item.name}@${item.version} (${item.license}): ${item.violation}`);
  }
  process.exit(1);
}

function main() {
  const checkOnly = process.argv.includes('--check');
  let result;
  try {
    result = generateNotices();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (result.violations.length > 0) failWithViolations(result.violations);
  const total = result.audits.reduce((sum, audit) => sum + audit.entries.length, 0);

  if (checkOnly) {
    const current = fs.existsSync(OUTPUT_PATH) ? fs.readFileSync(OUTPUT_PATH, 'utf8') : '';
    if (current !== result.text) {
      console.error(
        '[gen-third-party-notices] THIRD_PARTY_NOTICES.txt 与依赖或上游许可真源不同步，请运行：node scripts/build/gen-third-party-notices.mjs',
      );
      process.exit(1);
    }
    console.log(`[gen-third-party-notices] 已同步（${total} 个 npm 生产包 + 上游移植/原生/运行时分层声明）。`);
    process.exit(0);
  }

  fs.writeFileSync(OUTPUT_PATH, result.text, 'utf8');
  console.log(`[gen-third-party-notices] 已生成 THIRD_PARTY_NOTICES.txt（${total} 个 npm 生产包 + 分层声明）。`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectRun = invokedPath === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}
