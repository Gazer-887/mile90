#!/usr/bin/env node
/**
 * 实际构建/安装制品许可与原生二进制审计器（R3-P1-03 / P1-01 / P1-02 / P1-03 / P2-03 防回退门禁）。
 *
 * 审计目标：解包目录（如 release/win-unpacked）、安装载荷解包目录或隔离测试夹具。
 * 绝不依赖“生成器自证”：
 * 1. 使用 sax + entities 结构化解析 LICENSES.chromium.html，逐组件核验 FFmpeg 独立条目与完整 LGPL v2.1 正文，
 *    并对全部 Chromium LGPL 提及条目分层归类（发现未登记新 LGPL 条目立即失败）；
 * 2. 按独立核验的 scripts/build/upstream-license-manifest.json 逐文件校验 10 份随包上游许可/声明（含完整 LICENSES.chromium.html 汇总）的 LF 规范化 SHA-256 与正文完整度；
 * 3. 真实读取 resources/app.asar 内部字节，核验包内 LICENSE 实质正文（拒绝空文件、仅版权行、代码文件冒充）、
 *    包名/版本/版权绑定关系、嵌套包与打包/解包原生二进制（EXE/DLL/NODE/WASM）以及 Vite 构建字体/移植资产覆盖；
 * 4. 运行时 LGPL 例外必须绑定经核验的政策清单（--policy scripts/build/runtime-license-policy.json），
 *    拒绝裸开关 --allow-runtime-lgpl，且任何许可文件缺失、截断或错配在任何政策下都无条件返回退出码 1。
 *
 * 用法：
 *   node scripts/build/audit-artifact-licenses.mjs --dir <目录> [--policy <policy.json>] [--json]
 *
 * 退出码：
 *   0 — 全部制品许可完整性、原生二进制登记与运行时政策检查通过
 *   1 — 发现许可缺失/截断/哈希漂移/FFmpeg 章节缺失、未登记二进制、ASAR 许可造假、未知 Chromium LGPL 条目或非法政策参数
 *   2 — 制品许可与清单本身完整，但检测到受 LGPL 约束的运行时二进制（如 ffmpeg.dll）且未提供有效 --policy 授权清单
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const sax = require('sax');

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_UPSTREAM_MANIFEST_PATH = path.join(SCRIPT_DIR, 'upstream-license-manifest.json');
export const DEFAULT_RUNTIME_POLICY_PATH = path.join(SCRIPT_DIR, 'runtime-license-policy.json');
export const DEFAULT_TRUSTED_BINARIES_PATH = path.join(SCRIPT_DIR, 'trusted-native-binaries.json');

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const BINARY_EXT_RE = /\.(?:exe|dll|node|wasm)$/i;
const CODE_OR_DATA_EXT_RE = /\.(?:[cm]?js|tsx?|mts|cts|json|map|d\.ts|wasm|node|dll|exe)$/i;
const LICENSE_FILENAME_RE = /^(?:license|licence|notice|copying|third[-_]?party)(?:[-._].*)?$/i;

/** 已登记的合法随包二进制清单（同时覆盖磁盘文件与 app.asar 内路径）。 */
export const ARTIFACT_BINARY_REGISTRY = [
  { id: 'app-main-exe', pattern: /^九十里路\.exe$/, component: '九十里路主程序 (Electron 封装)', license: 'Apache-2.0 + MIT (Electron)', firstPartyOrDerived: true, noticeFiles: ['LICENSE', 'LICENSE.electron.txt'] },
  { id: 'nsis-uninstaller', pattern: /^Uninstall 九十里路\.exe$/, component: 'NSIS Uninstaller Stub', license: 'Zlib', firstPartyOrDerived: true, noticeFiles: ['LICENSE'] },
  { id: 'cli-m90', pattern: /^(?:m90|mile90)\.exe$/, component: '九十里路 CLI 启动器', license: 'Apache-2.0', firstPartyOrDerived: true, noticeFiles: ['LICENSE'] },
  { id: 'sandbox-helper', pattern: /^resources\/sandbox\/jsll-sandbox-exec\.exe$/, component: '九十里路沙箱辅助程序', license: 'Apache-2.0', firstPartyOrDerived: true, noticeFiles: ['LICENSE'] },
  { id: 'handle-guard-helper', pattern: /^resources\/handle-guard\/jsll-handle-guard\.exe$/, component: '九十里路原生文件句柄守护程序', license: 'Apache-2.0', firstPartyOrDerived: true, noticeFiles: ['LICENSE'] },
  { id: 'vault-prompt-helper', pattern: /^resources\/vault-prompt\/jsll-vault-prompt\.exe$/, component: '九十里路原生凭证录入窗', license: 'Apache-2.0', firstPartyOrDerived: true, noticeFiles: ['LICENSE'] },
  { id: 'electron-dx', pattern: /^(?:d3dcompiler_47|dxcompiler|dxil|vk_swiftshader|vulkan-1)\.dll$/, component: 'Chromium / ANGLE / DirectX / SwiftShader', license: 'BSD-3-Clause / Apache-2.0 / LLVM-exception', noticeFiles: ['LICENSES.chromium.html'] },
  {
    id: 'electron-ffmpeg',
    pattern: /^ffmpeg\.dll$/,
    component: 'Chromium FFmpeg (dynamically linked)',
    license: 'LGPL-2.1-or-later',
    runtimeLgpl: true,
    noticeFiles: ['LICENSES.chromium.html', 'THIRD_PARTY_NOTICES.txt'],
  },
  { id: 'electron-builder-elevate', pattern: /^resources\/elevate\.exe$/, component: 'jpassing/elevate (electron-builder NSIS)', license: 'MIT', noticeFiles: ['THIRD_PARTY_NOTICES.txt'] },
  { id: 'ripgrep-bin', pattern: /^(?:resources\/app\.asar\.unpacked\/)?node_modules\/@vscode\/ripgrep-[^/]+\/bin\/rg\.exe$/, component: '@vscode/ripgrep (BurntSushi/ripgrep)', license: 'MIT / Unlicense', noticeFiles: ['THIRD_PARTY_NOTICES.txt'] },
  { id: 'node-pty-conpty', pattern: /^(?:resources\/app\.asar\.unpacked\/)?node_modules\/node-pty\/(?:(?:build\/Release|prebuilds\/[^/]+)\/conpty|third_party\/conpty\/[^/]+\/[^/]+)\/(?:conpty\.dll|OpenConsole\.exe)$/, component: 'Microsoft Terminal ConPTY (bundled in node-pty)', license: 'MIT', noticeFiles: ['THIRD_PARTY_NOTICES.txt'] },
  { id: 'node-pty-winpty', pattern: /^(?:resources\/app\.asar\.unpacked\/)?node_modules\/node-pty\/prebuilds\/[^/]+\/(?:winpty\.dll|winpty-agent\.exe)$/, component: 'winpty (bundled in node-pty)', license: 'MIT', noticeFiles: ['THIRD_PARTY_NOTICES.txt'] },
  { id: 'node-pty-native', pattern: /^(?:resources\/app\.asar\.unpacked\/)?node_modules\/node-pty\/prebuilds\/[^/]+\/(?:pty|conpty|conpty_console_list)\.node$/, component: 'node-pty native addon', license: 'MIT', noticeFiles: ['THIRD_PARTY_NOTICES.txt'] },
  { id: 'sherpa-onnx-native', pattern: /^resources\/official-plugins\/voice-input\/node_modules\/sherpa-onnx-[^/]+\/(?:sherpa-onnx\.node|sherpa-onnx-c-api\.dll|sherpa-onnx-cxx-api\.dll)$/, component: 'sherpa-onnx', license: 'Apache-2.0', noticeFiles: ['THIRD_PARTY_NOTICES.txt', 'resources/official-plugins/voice-input/LICENSES/sherpa-onnx-LICENSE.txt'] },
  { id: 'onnxruntime-native', pattern: /^resources\/official-plugins\/voice-input\/node_modules\/sherpa-onnx-[^/]+\/(?:onnxruntime\.dll|onnxruntime_providers_shared\.dll)$/, component: 'Microsoft ONNX Runtime (bundled in sherpa-onnx)', license: 'MIT', noticeFiles: ['THIRD_PARTY_NOTICES.txt', 'resources/official-plugins/voice-input/LICENSES/onnxruntime-LICENSE.txt', 'resources/official-plugins/voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt'] },
];

/**
 * 缺少包内 LICENSE 文件但已在 THIRD_PARTY_NOTICES.txt 明确补齐版权署名的 npm 包白名单。
 * 审计时会核验 package.json 中的精确版本号，要求 THIRD_PARTY_NOTICES.txt 同行匹配 `name@version` 与版权行。
 */
export const NOTICES_BACKED_NPM_PACKAGES = {
  'react-remove-scroll-bar': 'Copyright (c) 2025 Anton Korzunov',
  '@ai-sdk/provider-utils': 'Copyright 2023 Vercel, Inc.',
};

/**
 * Electron 44.9.3 / Chromium 152.0.7977.167 的 LICENSES.chromium.html 中全部 54 处提及 LGPL 条目核查分类。
 * 升级 Electron 后若新增任何未登记的 LGPL 条目，审计将直接失败，强制逐项核查。
 */
export const CHROMIUM_LGPL_ENTRY_REGISTRY = {
  // 1. Windows x64 制品实证存在且适用 LGPL-2.1-or-later 的动态库（受路线 A 政策管辖）
  ffmpeg: {
    category: 'windows-confirmed-lgpl',
    note: 'Windows 制品实际随附动态链接库 ffmpeg.dll（non-GPL Chromium 构建，LGPL-2.1-or-later）',
  },
  // 2. 双/三许可或仅在 MPL-2.0 §1.12 / 注释中提及 LGPL（不构成必须按 LGPL 履约的单一 LGPL 组件）
  Eigen: { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（仅 MPL-2.0 §1.12 次级许可定义提及 LGPL）' },
  'Netscape Portable Runtime (NSPR)': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（§1.12 定义提及 LGPL）' },
  'Mozilla Windows Cert code': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（§1.12/§3.3 兼容性说明提及 LGPL）' },
  'Mozilla Personal Security Manager': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-1.1 / GPL-2.0 / LGPL-2.1 三许可，可选 MPL-1.1' },
  'ISimpleDOM COM interfaces for accessibility': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-1.1 / GPL-2.0 / LGPL-2.1 三许可，可选 MPL-1.1' },
  url_parse: { category: 'tri-or-dual-or-mpl2-mention', note: 'BSD-3-Clause / MPL-1.1 / GPL-2.0 / LGPL-2.1，可选 BSD/MPL' },
  'DirectX-Shader-Compiler': { category: 'tri-or-dual-or-mpl2-mention', note: 'LLVM/NCSA/Apache-2.0 许可，附注中仅含历史条款引用' },
  grpc: { category: 'tri-or-dual-or-mpl2-mention', note: 'Apache-2.0 许可，附带通知中含 MPL/LGPL 引用' },
  'Checker Qual': { category: 'tri-or-dual-or-mpl2-mention', note: 'Java 编译期注解工具（MIT 注解 / GPL-2-CE；非 Windows 原生运行时）' },
  symphonia: { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（§1.12 定义提及 LGPL）' },
  'symphonia-bundle-flac': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（§1.12 定义提及 LGPL）' },
  'symphonia-bundle-mp3': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（§1.12 定义提及 LGPL）' },
  'symphonia-codec-pcm': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（§1.12 定义提及 LGPL）' },
  'symphonia-codec-vorbis': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（§1.12 定义提及 LGPL）' },
  'symphonia-common': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（§1.12 定义提及 LGPL）' },
  'symphonia-core': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（§1.12 定义提及 LGPL）' },
  'symphonia-metadata': { category: 'tri-or-dual-or-mpl2-mention', note: 'MPL-2.0（§1.12 定义提及 LGPL）' },
  // 3. Chromium 统一许可汇总中仅属 Android / Google Play Services 的跨平台条目（不进入 Windows x64 Electron 二进制）
  'Android NDK': { category: 'android-only-omnibus', note: 'Android 专用 NDK 许可汇总条目' },
  common: { category: 'android-only-omnibus', note: 'Android SDK / Play Services 汇总条目' },
  'core-common': { category: 'android-only-omnibus', note: 'Android SDK 汇总条目' },
  'feature-delivery': { category: 'android-only-omnibus', note: 'Android Play Feature Delivery 汇总条目' },
  'genai-common': { category: 'android-only-omnibus', note: 'Android GenAI SDK 汇总条目' },
  'genai-prompt': { category: 'android-only-omnibus', note: 'Android GenAI SDK 汇总条目' },
  googleid: { category: 'android-only-omnibus', note: 'Android Google ID SDK 汇总条目' },
  'play-services-auth': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-auth-api-phone': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-auth-base': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-auth-blockstore': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-base': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-basement': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-cast': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-cast-framework': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-cloud-messaging': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-fido': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-identity-credentials': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-instantapps': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-location': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-tasks': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  'play-services-time': { category: 'android-only-omnibus', note: 'Android Play Services 汇总条目' },
  review: { category: 'android-only-omnibus', note: 'Android Play In-App Review 汇总条目' },
  // 4. Chromium 统一许可汇总中仅属 Linux / ChromeOS 的跨平台条目（Windows x64 制品未随附）
  'Braille Translation Library': { category: 'linux-or-chromeos-only-omnibus', note: 'liblouis（ChromeOS / Linux 盲文辅助功能，Windows 制品无对应 DLL）' },
  glibc: { category: 'linux-or-chromeos-only-omnibus', note: 'GNU C Library（仅 Linux）' },
  gtk: { category: 'linux-or-chromeos-only-omnibus', note: 'GNOME GTK（仅 Linux）' },
  libbrlapi: { category: 'linux-or-chromeos-only-omnibus', note: 'BRLTTY 客户端库（仅 Linux）' },
  libsecret: { category: 'linux-or-chromeos-only-omnibus', note: 'GNOME Keyring（仅 Linux）' },
  libusbx: { category: 'linux-or-chromeos-only-omnibus', note: 'Linux USB 访问库（Windows 使用 WinUSB）' },
  'plasma-wayland-protocols': { category: 'linux-or-chromeos-only-omnibus', note: 'KDE Wayland 协议（仅 Linux）' },
  'Speech Dispatcher': { category: 'linux-or-chromeos-only-omnibus', note: 'Linux 语音合成守护进程客户端' },
  'v4l-utils': { category: 'linux-or-chromeos-only-omnibus', note: 'Video4Linux（仅 Linux）' },
  // 5. Windows 侧可能涉及静态继承或条件加载、但缺乏符号级排他证明的条目（必须诚实披露，不得谎称“不存在”或由路线 A 自动豁免）
  WebKit: {
    category: 'windows-possible-unconfirmed-omnibus',
    note: 'Blink 自 WebKit 分叉继承的历史 BSD + LGPL-2/2.1 代码段；未经 Electron/Chromium 符号级审计前不得断言 Windows 二进制零残留，须在公开二进制分发前核验上游 Electron/Chromium 对应源码归档',
  },
  'hunspell dictionaries': {
    category: 'windows-possible-unconfirmed-omnibus',
    note: '多许可拼写词典汇总（静态解包目录未见 .bdic 词典文件，Windows 默认使用系统拼写或按需下载）',
  },
  'hyphenation-patterns': {
    category: 'windows-possible-unconfirmed-omnibus',
    note: 'MIT + MPL/GPL/LGPL 三许可断词模式汇总（静态解包目录未见 .hyb 文件）',
  },
  'ScreenAI Library': {
    category: 'windows-possible-unconfirmed-omnibus',
    note: 'Chromium PDF OCR/ScreenAI 汇总声明（以 Apache-2.0/MPL-2.0 为主，当前 win-unpacked 未随附 screen_ai DLL）',
  },
};

const FFMPEG_REQUIRED_LGPL21_MARKERS = [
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
];

const BUNDLED_FONT_ATTRIBUTION_RULES = [
  { pattern: /^inter-[a-z0-9-]+\.woff2$/i, label: 'Inter (SIL OFL 1.1)', requiredInNotices: ['Inter (SIL OFL 1.1)', 'The Inter Project Authors'] },
  { pattern: /^jetbrains-mono-[a-z0-9-]+\.woff2$/i, label: 'JetBrains Mono (SIL OFL 1.1)', requiredInNotices: ['JetBrains Mono (SIL OFL 1.1)', 'The JetBrains Mono Project Authors'] },
  { pattern: /^slogan-zhimangxing(?:-[a-z0-9-]+)?\.woff2$/i, label: 'Zhi Mang Xing (SIL OFL 1.1)', requiredInNotices: ['Zhi Mang Xing (SIL OFL 1.1)', 'The Zhi Mang Xing Project Authors'] },
  { pattern: /^codicon-[a-z0-9-]+\.ttf$/i, label: 'Monaco Editor Codicon (MIT)', requiredInNotices: ['monaco-editor@', 'Codicon font (MIT)', 'Copyright (c) 2016 - present Microsoft Corporation'] },
];

export function normalizeLf(text) {
  return text.replace(/\r\n/g, '\n');
}

export function computeLfSha256(text) {
  return createHash('sha256').update(normalizeLf(text), 'utf8').digest('hex');
}

export function computeFileSha256(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * 使用 sax 结构化解析 LICENSES.chromium.html，提取全部 `<div class="product">` 节点（实体由 sax 单次解码）。
 * 拒绝脆弱正则提取，且检测标签缺失、未闭合结构异常。
 */
export function parseChromiumLicensesHtml(html) {
  const parser = sax.parser(false, { lowercase: true, trim: false, position: true });
  const products = [];
  const structuralErrors = [];
  let inProduct = false;
  let productDepth = 0;
  let current = null;
  let capture = null;

  parser.onopentag = (node) => {
    const cls = String(node.attributes?.class || '')
      .split(/\s+/)
      .filter(Boolean);
    if (!inProduct && node.name === 'div' && cls.includes('product')) {
      inProduct = true;
      productDepth = 1;
      current = {
        index: products.length,
        title: '',
        homepage: '',
        pre: '',
        hasTitleSpan: false,
        hasLicenseDiv: false,
        hasPre: false,
      };
      return;
    }
    if (!inProduct || !current) return;
    productDepth += 1;
    if (node.name === 'span' && cls.includes('title')) {
      current.hasTitleSpan = true;
      capture = 'title';
    } else if (node.name === 'a' && node.attributes?.href && !current.homepage) {
      current.homepage = String(node.attributes.href);
    } else if (node.name === 'div' && cls.includes('license')) {
      current.hasLicenseDiv = true;
    } else if (node.name === 'pre') {
      current.hasPre = true;
      capture = 'pre';
    }
  };

  parser.ontext = (txt) => {
    if (!inProduct || !capture || !current) return;
    current[capture] += txt;
  };

  parser.onclosetag = (name) => {
    if (!inProduct || !current) return;
    if ((capture === 'title' && name === 'span') || (capture === 'pre' && name === 'pre')) {
      capture = null;
    }
    productDepth -= 1;
    if (productDepth === 0) {
      // sax 已对 text 与属性值做过一次实体解码，不得再次 decodeHTML（否则 &amp;amp; 会被二次解码）
      current.title = current.title.trim();
      current.homepage = current.homepage.trim();
      products.push(current);
      inProduct = false;
      current = null;
    }
  };

  // sax 非严格模式把首个顶层元素闭合后的内容当作尾部文本；无 <body> 片段必须补包裹，防止后续产品块被静默吞掉
  const htmlToParse = /<body\b/i.test(html) ? html : `<body>${html}</body>`;
  try {
    parser.write(htmlToParse).close();
  } catch (error) {
    structuralErrors.push(`LICENSES.chromium.html 结构解析异常：${error instanceof Error ? error.message : String(error)}`);
  }
  if (inProduct || productDepth !== 0) {
    structuralErrors.push('LICENSES.chromium.html 存在未闭合的 <div class="product"> 结构异常');
  }
  return { products, structuralErrors };
}

/** 校验 FFmpeg 独立产品章节与全部 Chromium LGPL 条目分类。 */
export function auditChromiumLicensesHtml(html, options = {}) {
  const failures = [];
  const { products, structuralErrors } = parseChromiumLicensesHtml(html);
  failures.push(...structuralErrors);

  if (products.length === 0) {
    failures.push('LICENSES.chromium.html 未解析出任何 <div class="product"> 组件条目');
    return {
      totalProducts: 0,
      ffmpegEntry: null,
      lgplEntries: [],
      unknownLgplEntries: [],
      categoryCounts: {},
      windowsPossibleUnconfirmed: [],
      failures,
    };
  }

  const ffmpegMatches = products.filter((p) => p.title.toLowerCase() === 'ffmpeg');
  let ffmpegEntry = null;
  if (ffmpegMatches.length === 0) {
    failures.push('LICENSES.chromium.html 缺少独立的 ffmpeg 产品章节（其他组件的 LGPL 正文不可替代 FFmpeg 自身许可）');
  } else if (ffmpegMatches.length > 1) {
    failures.push(`LICENSES.chromium.html 存在重复的 ffmpeg 产品章节（发现 ${ffmpegMatches.length} 处）`);
  } else {
    ffmpegEntry = ffmpegMatches[0];
    if (!ffmpegEntry.hasLicenseDiv || !ffmpegEntry.hasPre) {
      failures.push('LICENSES.chromium.html 中 ffmpeg 章节缺少 <div class="license"> 或 <pre> 许可正文容器');
    }
    const homepagePattern = options.ffmpegHomepagePattern
      ? new RegExp(options.ffmpegHomepagePattern, 'i')
      : /ffmpeg\.org/i;
    if (!homepagePattern.test(ffmpegEntry.homepage)) {
      failures.push(`LICENSES.chromium.html 中 ffmpeg 章节来源 homepage 异常：${JSON.stringify(ffmpegEntry.homepage)}`);
    }
    if (ffmpegEntry.pre.length < 24_000) {
      failures.push(`LICENSES.chromium.html 中 ffmpeg 章节许可正文被截断（仅 ${ffmpegEntry.pre.length} 字符，完整 FFmpeg + LGPL v2.1 正文应 >= 24000 字符）`);
    }
    for (const marker of FFMPEG_REQUIRED_LGPL21_MARKERS) {
      if (!ffmpegEntry.pre.includes(marker)) {
        failures.push(`LICENSES.chromium.html 中 ffmpeg 章节自身 <pre> 缺少关键 LGPL v2.1 条款：${marker}`);
      }
    }
  }

  const lgplRe = /\bLGPL\b|Lesser General Public License|Library General Public License/i;
  const lgplEntries = [];
  const unknownLgplEntries = [];
  const windowsPossibleUnconfirmed = [];
  const categoryCounts = {};

  for (const product of products) {
    if (!lgplRe.test(product.pre)) continue;
    const reg = Object.hasOwn(CHROMIUM_LGPL_ENTRY_REGISTRY, product.title)
      ? CHROMIUM_LGPL_ENTRY_REGISTRY[product.title]
      : null;
    const category = reg ? reg.category : 'unknown-unregistered';
    categoryCounts[category] = (categoryCounts[category] ?? 0) + 1;
    const rec = {
      title: product.title,
      homepage: product.homepage,
      preLength: product.pre.length,
      category,
      note: reg ? reg.note : '未登记的新增 Chromium LGPL 条目，需人工核查 Windows 制品存在性与履约义务',
    };
    lgplEntries.push(rec);
    if (!reg) {
      unknownLgplEntries.push(rec);
      failures.push(`LICENSES.chromium.html 出现未登记的 LGPL 提及条目：${product.title}（${product.homepage || 'no homepage'}）`);
    } else if (category === 'windows-possible-unconfirmed-omnibus') {
      windowsPossibleUnconfirmed.push(rec);
    }
  }

  return {
    totalProducts: products.length,
    ffmpegEntry: ffmpegEntry
      ? {
          title: ffmpegEntry.title,
          homepage: ffmpegEntry.homepage,
          preLength: ffmpegEntry.pre.length,
        }
      : null,
    lgplEntries,
    unknownLgplEntries,
    categoryCounts,
    windowsPossibleUnconfirmed,
    failures,
  };
}

/** 校验并加载受审查的第三方原生二进制可信来源基线（只读核验，绝不从待审目录自动更新）。 */
export function loadAndValidateTrustedNativeBinaries(manifestPath = DEFAULT_TRUSTED_BINARIES_PATH) {
  if (!manifestPath) {
    throw new Error('缺少受审查的第三方原生二进制可信来源基线路径（trusted-native-binaries.json）');
  }
  const absPath = path.resolve(manifestPath);
  const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink() || fs.realpathSync(absPath) !== absPath) {
    throw new Error(`第三方原生二进制可信来源基线不存在或为符号链接：${absPath}`);
  }
  const raw = fs.readFileSync(absPath, 'utf8');
  const baseline = JSON.parse(raw);
  if (baseline?.version !== 1) {
    throw new Error(`第三方原生二进制可信来源基线版本无效：${String(baseline?.version)}`);
  }
  if (typeof baseline.platform !== 'string' || !baseline.platform.trim() || typeof baseline.arch !== 'string' || !baseline.arch.trim()) {
    throw new Error('第三方原生二进制可信来源基线缺少 platform 或 arch');
  }
  if (
    typeof baseline.electron?.version !== 'string' ||
    !baseline.electron.version.trim() ||
    typeof baseline.electron?.archiveFile !== 'string' ||
    !baseline.electron.archiveFile.trim() ||
    !SHA256_HEX_RE.test(String(baseline.electron?.archiveSha256 ?? ''))
  ) {
    throw new Error('第三方原生二进制可信来源基线缺少合法 Electron 官方归档元数据');
  }
  if (!baseline.binaries || typeof baseline.binaries !== 'object' || Array.isArray(baseline.binaries)) {
    throw new Error('第三方原生二进制可信来源基线缺少 binaries 清单');
  }
  const entries = Object.entries(baseline.binaries);
  if (entries.length === 0) {
    throw new Error('第三方原生二进制可信来源基线 binaries 为空');
  }
  for (const [relPath, entry] of entries) {
    if (
      !relPath ||
      !entry ||
      typeof entry !== 'object' ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      !SHA256_HEX_RE.test(String(entry.sha256 ?? '')) ||
      typeof entry.sourceKind !== 'string' ||
      !entry.sourceKind.trim()
    ) {
      throw new Error(`第三方原生二进制可信来源基线条目无效：${relPath}`);
    }
  }
  const ffmpegEntry = baseline.binaries['ffmpeg.dll'];
  if (!ffmpegEntry || ffmpegEntry.runtimeLgpl !== true || ffmpegEntry.sourceKind !== 'electron-official-release-zip') {
    throw new Error('第三方原生二进制可信来源基线缺少来自官方 Electron 归档的 ffmpeg.dll 绑定记录');
  }
  return {
    path: absPath,
    sha256: createHash('sha256').update(raw, 'utf8').digest('hex'),
    baseline,
  };
}

/** 校验并加载运行时 LGPL 政策清单（禁止使用通用命令行开关绕过正式政策范围绑定）。 */
export function loadAndValidateRuntimePolicy(policyPath) {
  const absPath = path.resolve(policyPath);
  const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink() || fs.realpathSync(absPath) !== absPath) {
    throw new Error(`运行时许可政策文件不存在或为符号链接：${absPath}`);
  }
  const raw = fs.readFileSync(absPath, 'utf8');
  const policy = JSON.parse(raw);
  if (policy?.version !== 1 || policy?.policyId !== 'mile90-electron-runtime-route-a-v1') {
    throw new Error(`运行时许可政策版本或标识无效：${String(policy?.policyId)}`);
  }
  if (typeof policy.approvedBy !== 'string' || !policy.approvedBy.trim()) {
    throw new Error('运行时许可政策缺少 approvedBy 批准人');
  }
  if (typeof policy.runtime?.electronVersion !== 'string' || !policy.runtime.electronVersion.trim()) {
    throw new Error('运行时许可政策缺少 runtime.electronVersion');
  }
  if (typeof policy.runtime?.platform !== 'string' || !policy.runtime.platform.trim() || typeof policy.runtime?.arch !== 'string' || !policy.runtime.arch.trim()) {
    throw new Error('运行时许可政策缺少 runtime.platform 或 runtime.arch');
  }
  if (
    typeof policy.runtime?.electronArchiveFile !== 'string' ||
    !policy.runtime.electronArchiveFile.trim() ||
    !SHA256_HEX_RE.test(String(policy.runtime?.electronArchiveSha256 ?? ''))
  ) {
    throw new Error('运行时许可政策缺少 Electron 官方发行归档文件名或 SHA-256 锚点');
  }
  if (!Array.isArray(policy.runtime?.approvedLgplBinaries) || policy.runtime.approvedLgplBinaries.length === 0) {
    throw new Error('运行时许可政策缺少 approvedLgplBinaries 精确授权范围');
  }
  for (const item of policy.runtime.approvedLgplBinaries) {
    if (
      !item?.id ||
      !item?.relativePath ||
      !item?.license ||
      item.dynamicLinking !== true ||
      !Number.isSafeInteger(item.expectedSize) ||
      item.expectedSize <= 0 ||
      !SHA256_HEX_RE.test(String(item.expectedSha256 ?? '')) ||
      typeof item.sourceArchive !== 'string' ||
      !item.sourceArchive.trim() ||
      !SHA256_HEX_RE.test(String(item.sourceArchiveSha256 ?? ''))
    ) {
      throw new Error(`运行时许可政策条目缺少动态链接声明、可信大小/SHA-256 或官方来源归档锚点：${JSON.stringify(item)}`);
    }
  }
  return {
    path: absPath,
    sha256: createHash('sha256').update(raw, 'utf8').digest('hex'),
    policy,
  };
}

/**
 * 校验 ASAR 内单个包 LICENSE 文件的实质内容：
 * - 拒绝空文件、纯空白、代码文件伪装、仅含 Copyright 行而无许可授权正文的假 LICENSE；
 * - 允许完整许可授权正文，或明确指向根目录已随包附带许可的短声明（如 Apache License 2.0 指针，但必须包含明确许可名且非纯版权行）。
 */
export function validateEmbeddedLicenseContent(text, relPath) {
  const trimmed = text.trim();
  if (!trimmed) {
    return `${relPath} 为空文件`;
  }
  if (/^\s*(?:import\s+|export\s+|module\.exports\s*=|const\s+\w+\s*=|function\s+\w+\s*\(|\{\s*"name"\s*:)/m.test(trimmed)) {
    return `${relPath} 内容疑似代码或 JSON 而非许可正文`;
  }
  const grantPatterns = [
    /Permission is hereby granted,\s*free of charge/i,
    /Permission to use,\s*copy,\s*modify/i,
    /Redistribution and use in source and binary forms/i,
    /Licensed under the Apache License/i,
    /TERMS AND CONDITIONS FOR USE,\s*REPRODUCTION/i,
    /This is free and unencumbered software released into the public domain/i,
    /THE SOFTWARE IS PROVIDED\s+"AS IS"/i,
    /Mozilla Public License/i,
    /Creative Commons/i,
    /Blue Oak Model License/i,
    /Permission to use,\s*copy,\s*modify,\s*and\/or distribute/i,
    /Everyone is permitted to copy and distribute/i,
    /Zero-Clause BSD|0BSD|BSD Zero Clause/i,
  ];
  if (grantPatterns.some((re) => re.test(trimmed))) {
    return null;
  }
  // 合法短指针许可文件（例如 @workflow/serde/LICENSE.md: "Apache License 2.0\nSee the LICENSE file..."）
  // 必须明确写出标准许可名与指针语义，不能只有 "Copyright (c) ..."。
  const isValidPointer =
    /\b(?:Apache License(?:,\s*Version|\s+)2\.0|MIT License|ISC License|BSD-[23]-Clause|Unlicense)\b/i.test(trimmed) &&
    /\b(?:See the LICENSE|distributed under|licensed under)\b/i.test(trimmed);
  if (isValidPointer) {
    return null;
  }
  return `${relPath} 仅含版权行或缺少有效许可授权正文（长度 ${trimmed.length} 字符）`;
}

function openAsarArchive(asarPath, unpackedBaseDir) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const hdr = Buffer.alloc(16);
    if (fs.readSync(fd, hdr, 0, 16, 0) < 16) {
      throw new Error(`ASAR 头部损坏：${asarPath}`);
    }
    const headerSize = hdr.readUInt32LE(4);
    const jsonLen = hdr.readUInt32LE(12);
    if (jsonLen === 0 || jsonLen > 64 * 1024 * 1024) {
      throw new Error(`ASAR 索引大小异常（${jsonLen} B）：${asarPath}`);
    }
    const dataOffset = 8 + headerSize;
    const buf = Buffer.alloc(jsonLen);
    fs.readSync(fd, buf, 0, jsonLen, 16);
    const tree = JSON.parse(buf.toString('utf8'));
    const files = [];
    function walk(node, prefix = '') {
      if (!node || typeof node !== 'object' || !node.files) return;
      for (const [name, entry] of Object.entries(node.files)) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (entry.files) {
          walk(entry, rel);
        } else {
          files.push({
            path: rel,
            size: Number(entry.size ?? 0),
            offset: entry.offset !== undefined ? Number(entry.offset) : null,
            unpacked: Boolean(entry.unpacked),
          });
        }
      }
    }
    walk(tree);

    const readBytes = (entry) => {
      if (!entry) return null;
      if (entry.unpacked) {
        const diskPath = path.join(unpackedBaseDir, entry.path);
        if (!fs.existsSync(diskPath) || !fs.statSync(diskPath).isFile()) return null;
        return fs.readFileSync(diskPath);
      }
      if (entry.size === 0) return Buffer.alloc(0);
      if (
        entry.offset === null ||
        !Number.isSafeInteger(entry.offset) ||
        entry.offset < 0 ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        entry.size > 512 * 1024 * 1024
      ) {
        return null;
      }
      const stat = fs.fstatSync(fd);
      if (dataOffset + entry.offset + entry.size > stat.size) {
        return null;
      }
      const out = Buffer.alloc(entry.size);
      const bytesRead = fs.readSync(fd, out, 0, entry.size, dataOffset + entry.offset);
      if (bytesRead < entry.size) return null;
      return out;
    };

    const readText = (entry) => {
      const bytes = readBytes(entry);
      return bytes === null ? null : bytes.toString('utf8');
    };

    return {
      files,
      readBytes,
      readText,
      close: () => fs.closeSync(fd),
    };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function walkFiles(rootDir) {
  const out = [];
  function visit(dir, prefix = '') {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) {
        out.push({ rel, full, size: 0, isSymlink: true });
        continue;
      }
      if (ent.isDirectory()) visit(full, rel);
      else out.push({ rel, full, size: fs.statSync(full).size, isSymlink: false });
    }
  }
  visit(rootDir);
  return out;
}

/**
 * 计算 app.asar 内 out/{main,preload,renderer} 的桌面代码哈希（算法与 engine.mjs desktopHashes 完全同构）：
 * 供 Stage 2 证明制品内的业务 JS/HTML 就是 Stage 1 工程与实机验收所绑定的桌面构建产物，而非事后掉包重签。
 */
export function computeAsarDesktopHashes(unpackedDir) {
  const absUnpacked = path.resolve(unpackedDir);
  const asarPath = path.join(absUnpacked, 'resources', 'app.asar');
  const unpackedBase = path.join(absUnpacked, 'resources', 'app.asar.unpacked');
  const archive = openAsarArchive(asarPath, unpackedBase);
  try {
    const result = {};
    for (const part of ['main', 'preload', 'renderer']) {
      const prefix = `out/${part}/`;
      const entries = archive.files
        .filter((f) => f.path.startsWith(prefix) && !f.isDirectory)
        .sort((a, b) => (a.path.slice(prefix.length) < b.path.slice(prefix.length) ? -1 : a.path.slice(prefix.length) > b.path.slice(prefix.length) ? 1 : 0));
      if (entries.length === 0) {
        throw new Error(`app.asar 内缺少桌面构建目录 ${prefix}（疑似非标准桌面制品）`);
      }
      const hash = createHash('sha256');
      for (const entry of entries) {
        const bytes = archive.readBytes(entry);
        if (bytes === null) throw new Error(`app.asar 内文件无法读取：${entry.path}`);
        const rel = entry.path.slice(prefix.length);
        hash.update(rel).update('\0').update(createHash('sha256').update(bytes).digest('hex'));
      }
      result[part] = hash.digest('hex');
    }
    for (const required of ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html']) {
      const entry = archive.files.find((f) => f.path === required);
      if (!entry || !(entry.size > 0)) {
        throw new Error(`app.asar 缺少必需桌面入口文件：${required}`);
      }
    }
    return result;
  } finally {
    archive.close();
  }
}

function readIfFile(baseDir, relPath) {
  const full = path.join(baseDir, relPath);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return fs.readFileSync(full, 'utf8');
}

export function auditArtifactDirectory(targetDir, options = {}) {
  const absDir = path.resolve(targetDir);
  const manifestPath = options.manifestPath ?? DEFAULT_UPSTREAM_MANIFEST_PATH;
  const trustedBinariesPath =
    options.trustedBinariesPath !== undefined ? options.trustedBinariesPath : DEFAULT_TRUSTED_BINARIES_PATH;
  const expectedPlatform = options.expectedPlatform ?? 'win32';
  const expectedArch = options.expectedArch ?? 'x64';
  const requireAllElectronDlls = Boolean(options.requireAllElectronDlls);
  const policyPath = options.policyPath ?? null;
  const legacyAllowFlag = Boolean(options.allowRuntimeLgpl);
  const failures = [];
  const policyConflicts = [];
  const warnings = [];

  if (legacyAllowFlag && !policyPath) {
    failures.push('禁止仅使用 --allow-runtime-lgpl 通用开关豁免运行时 LGPL，必须提供经核验的运行时许可政策清单（--policy）');
  }

  let loadedTrustedBinaries = null;
  try {
    loadedTrustedBinaries = loadAndValidateTrustedNativeBinaries(trustedBinariesPath);
  } catch (error) {
    failures.push(`可信原生二进制基线无效：${error instanceof Error ? error.message : String(error)}`);
  }

  if (loadedTrustedBinaries) {
    if (
      loadedTrustedBinaries.baseline.platform !== expectedPlatform ||
      loadedTrustedBinaries.baseline.arch !== expectedArch
    ) {
      failures.push(
        `可信原生二进制基线平台/架构不匹配（基线=${loadedTrustedBinaries.baseline.platform}-${loadedTrustedBinaries.baseline.arch}，期望=${expectedPlatform}-${expectedArch}）`,
      );
    }
  }

  let loadedPolicy = null;
  if (policyPath) {
    try {
      loadedPolicy = loadAndValidateRuntimePolicy(policyPath);
    } catch (error) {
      failures.push(`运行时许可政策无效：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (loadedPolicy) {
    if (
      loadedPolicy.policy.runtime.platform !== expectedPlatform ||
      loadedPolicy.policy.runtime.arch !== expectedArch
    ) {
      failures.push(
        `运行时许可政策平台/架构不匹配（政策=${loadedPolicy.policy.runtime.platform}-${loadedPolicy.policy.runtime.arch}，期望=${expectedPlatform}-${expectedArch}）`,
      );
    }
    if (loadedTrustedBinaries) {
      const pRt = loadedPolicy.policy.runtime;
      const bEl = loadedTrustedBinaries.baseline.electron;
      if (
        pRt.electronVersion !== bEl.version ||
        pRt.platform !== loadedTrustedBinaries.baseline.platform ||
        pRt.arch !== loadedTrustedBinaries.baseline.arch ||
        pRt.electronArchiveFile !== bEl.archiveFile ||
        pRt.electronArchiveSha256 !== bEl.archiveSha256
      ) {
        failures.push(
          `运行时许可政策与可信原生二进制基线 Electron 元数据不一致（政策=${pRt.electronVersion}/${pRt.platform}-${pRt.arch}/${pRt.electronArchiveSha256.slice(0, 12)}，基线=${bEl.version}/${loadedTrustedBinaries.baseline.platform}-${loadedTrustedBinaries.baseline.arch}/${bEl.archiveSha256.slice(0, 12)}）`,
        );
      }
      for (const item of pRt.approvedLgplBinaries) {
        const pinned = loadedTrustedBinaries.baseline.binaries[item.relativePath];
        if (!pinned) {
          failures.push(`运行时许可政策授权的 ${item.relativePath} 未在可信原生二进制基线中登记`);
          continue;
        }
        if (
          pinned.size !== item.expectedSize ||
          pinned.sha256 !== item.expectedSha256 ||
          pinned.sourceArchive !== item.sourceArchive ||
          pinned.sourceArchiveSha256 !== item.sourceArchiveSha256
        ) {
          failures.push(
            `运行时许可政策中 ${item.relativePath} 的哈希/来源归档与可信原生二进制基线不一致`,
          );
        }
      }
    }
  }

  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    return {
      ok: false,
      exitCode: 1,
      dir: absDir,
      policyId: loadedPolicy?.policy.policyId ?? null,
      policySha256: loadedPolicy?.sha256 ?? null,
      trustedBinariesSha256: loadedTrustedBinaries?.sha256 ?? null,
      counts: {
        files: 0,
        binaries: 0,
        asarFiles: 0,
        asarPackages: 0,
        nestedPackages: 0,
        genuiFiles: 0,
        runtimeLgplBinaries: 0,
        chromiumProducts: 0,
        chromiumLgplEntries: 0,
      },
      binaries: [],
      runtimeLgplDetected: [],
      licenseFileHashes: {},
      chromiumLgplSummary: null,
      coverageBoundary: null,
      failures: [...failures, `制品目录不存在：${absDir}`],
      policyConflicts: [],
      warnings: [],
    };
  }

  const walkedEntries = walkFiles(absDir);
  const allFiles = walkedEntries.filter((f) => !f.isSymlink);
  const symlinkEntries = walkedEntries.filter((f) => f.isSymlink);
  if (symlinkEntries.length > 0) {
    failures.push(`制品目录包含符号链接（禁止静默跳过绕过审计）：${symlinkEntries.slice(0, 5).map((f) => f.rel).join(', ')}`);
  }
  if (allFiles.length === 0) {
    failures.push(`制品目录为空：${absDir}`);
  }

  // 1. 按独立上游许可真源清单逐字节（LF 规范化 SHA-256 + 必需条款）核验 9 份随包许可/声明文件
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    failures.push(`读取上游许可哈希真源清单失败：${error instanceof Error ? error.message : String(error)}`);
    manifest = { files: [] };
  }
  const licenseFileHashes = {};
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    failures.push('上游许可哈希真源清单为空（前提校准失败）');
  }
  for (const item of manifest.files ?? []) {
    const content = readIfFile(absDir, item.artifactPath);
    if (content === null) {
      failures.push(`制品缺少必需上游许可文件：${item.artifactPath}（${item.component}）`);
      continue;
    }
    const actualLf = normalizeLf(content);
    const actualSha = computeLfSha256(content);
    licenseFileHashes[item.artifactPath] = actualSha;
    if (actualSha !== item.expectedLfSha256) {
      failures.push(
        `制品上游许可文件完整性校验失败（截断、替换或漂移）：${item.artifactPath} 实际 LF-SHA256=${actualSha}（${actualLf.length} 字符），期望=${item.expectedLfSha256}（${item.expectedLfLength} 字符）`,
      );
    }
    for (const phrase of item.requiredPhrases ?? []) {
      if (!actualLf.includes(phrase)) {
        failures.push(`制品上游许可文件 ${item.artifactPath} 缺少必需声明片段：${phrase}`);
      }
    }
  }

  // 2. 核验 THIRD_PARTY_NOTICES.txt 完整分层内容
  const notices = readIfFile(absDir, 'THIRD_PARTY_NOTICES.txt');
  if (!notices || notices.length < 200) {
    failures.push('制品根缺少有效 THIRD_PARTY_NOTICES.txt');
  } else {
    licenseFileHashes['THIRD_PARTY_NOTICES.txt'] = computeLfSha256(notices);
    for (const requiredSnippet of [
      'Copyright (c) 2026 dsh-external',
      'Copyright (c) 2025 Cathryn Lavery',
      'Copyright (c) 2025 Marc Bachmann',
      'Copyright (c) Microsoft Corporation',
      'Copyright (c) 2025 Anton Korzunov',
      'Copyright (c) 2026 Lucide Icons and Contributors',
      'Copyright (c) 2013-present Cole Bemis',
      'Copyright (c) 2016 - present Microsoft Corporation',
      'Copyright 2023 Vercel, Inc.',
      'sherpa-onnx',
      'Microsoft ONNX Runtime@',
      'Copyright (C) 2007 Johannes Passing',
      'Copyright (c) 2025 Cua AI, Inc.',
      'SenseVoiceSmall',
      'Silero VAD',
      'ffmpeg.dll',
      'LGPL-2.1-or-later',
    ]) {
      if (!notices.includes(requiredSnippet)) {
        failures.push(`制品 THIRD_PARTY_NOTICES.txt 缺少必需版权署名或分层披露：${requiredSnippet}`);
      }
    }
    // 同行包名/版本与版权绑定核验：防止把合法版权行错误绑定到不匹配的包名或版本。
    const noticeLines = notices.split('\n');
    const sameLineBindings = [
      ['@changfenhuang/dsh-genui@0.15.0', 'Copyright (c) 2026 dsh-external'],
      ['cathrynlavery/diagram-design', 'Copyright (c) 2025 Cathryn Lavery'],
      ['@marcbachmann/cel-js@8.0.0', 'Copyright (c) 2025 Marc Bachmann'],
      ['Microsoft ONNX Runtime@1.28.2', 'Copyright (c) Microsoft Corporation'],
      ['sherpa-onnx-win-x64@1.13.8', 'Apache-2.0'],
      ['lucide-react@', 'Copyright (c) 2026 Lucide Icons and Contributors'],
      ['lucide-react@', 'Copyright (c) 2013-present Cole Bemis'],
      ['monaco-editor@', 'Copyright (c) 2016 - present Microsoft Corporation'],
      ['Electron@', 'Copyright (c) Electron contributors'],
      ['ffmpeg.dll', 'LGPL-2.1-or-later'],
    ];
    for (const [pkgToken, ownerToken] of sameLineBindings) {
      if (!noticeLines.some((line) => line.includes(pkgToken) && line.includes(ownerToken))) {
        failures.push(`制品 THIRD_PARTY_NOTICES.txt 缺少同行组件与版权/许可绑定：${pkgToken} <-> ${ownerToken}`);
      }
    }
    if (notices.includes(['Mi', 'Sans'].join(''))) {
      failures.push('制品 THIRD_PARTY_NOTICES.txt 包含已移除的非开源字体声明');
    }
    if (/^\s*GPL \/ AGPL \/ LGPL \/ SSPL \/ UNKNOWN:\s*0\s*$/m.test(notices)) {
      failures.push('制品 THIRD_PARTY_NOTICES.txt 仍含未区分 npm 与运行时的笼统零 LGPL 宣称');
    }
  }

  // 3. 结构化解析并核验 LICENSES.chromium.html（FFmpeg 独立条目 + 全部 LGPL 提及条目分类）
  const chromiumLicenses = readIfFile(absDir, 'LICENSES.chromium.html');
  let chromiumLgplSummary = null;
  if (!chromiumLicenses || chromiumLicenses.length < 1000) {
    failures.push('制品根缺少有效 LICENSES.chromium.html');
  } else {
    licenseFileHashes['LICENSES.chromium.html'] = computeLfSha256(chromiumLicenses);
    const approvedFfmpegPolicy = loadedPolicy?.policy.runtime.approvedLgplBinaries.find(
      (item) => item.id === 'electron-ffmpeg',
    );
    chromiumLgplSummary = auditChromiumLicensesHtml(chromiumLicenses, {
      ffmpegHomepagePattern: approvedFfmpegPolicy?.chromiumHomepagePattern,
    });
    failures.push(...chromiumLgplSummary.failures);
  }

  // 4. 审计全部磁盘原生二进制（EXE / DLL / NODE / WASM），并强制绑定独立受审可信来源基线（R4-P1-01）
  const binaryFiles = allFiles.filter((f) => BINARY_EXT_RE.test(f.rel));
  if (binaryFiles.length === 0) {
    failures.push('未扫描到任何原生二进制文件（前提校准失败）');
  }
  const seenDiskBinaries = new Set(binaryFiles.map((f) => f.rel));
  if (requireAllElectronDlls && loadedTrustedBinaries) {
    for (const [relPath, entry] of Object.entries(loadedTrustedBinaries.baseline.binaries)) {
      if (entry.requiredInUnpacked === true && !seenDiskBinaries.has(relPath)) {
        failures.push(`制品缺少必需的官方 Electron 运行时二进制：${relPath}`);
      }
    }
  }
  const binaryReport = [];
  const runtimeLgplDetected = [];
  for (const bin of binaryFiles) {
    const reg = ARTIFACT_BINARY_REGISTRY.find((item) => item.pattern.test(bin.rel));
    if (!reg) {
      failures.push(`发现未登记的随包原生二进制（缺少许可归属）：${bin.rel} (${bin.size} B)`);
      binaryReport.push({ path: bin.rel, size: bin.size, registered: false, location: 'disk' });
      continue;
    }
    const missingNotices = reg.noticeFiles.filter((n) => !readIfFile(absDir, n));
    if (missingNotices.length > 0) {
      failures.push(`原生二进制 ${bin.rel}（${reg.component}）缺少配套许可文件：${missingNotices.join(', ')}`);
    }
    const sha256 = computeFileSha256(bin.full);
    let trustedSourceVerified = Boolean(reg.firstPartyOrDerived);
    if (!reg.firstPartyOrDerived && loadedTrustedBinaries) {
      const pinned = loadedTrustedBinaries.baseline.binaries[bin.rel];
      if (!pinned) {
        failures.push(`第三方原生二进制缺少可信来源基线登记：${bin.rel}（${reg.component}）`);
      } else if (bin.size !== pinned.size || sha256 !== pinned.sha256) {
        failures.push(
          `第三方原生二进制可信来源校验失败（内容与官方上游基线不一致）：${bin.rel} 实际=${sha256}（${bin.size} B），可信基线=${pinned.sha256}（${pinned.size} B，来源=${pinned.sourceKind}）`,
        );
      } else {
        trustedSourceVerified = true;
      }
    }
    binaryReport.push({
      path: bin.rel,
      size: bin.size,
      sha256,
      registered: true,
      trustedSourceVerified,
      location: 'disk',
      id: reg.id,
      component: reg.component,
      license: reg.license,
      runtimeLgpl: Boolean(reg.runtimeLgpl),
    });
    if (reg.runtimeLgpl) {
      runtimeLgplDetected.push({
        id: reg.id,
        path: bin.rel,
        size: bin.size,
        sha256,
        trustedSourceVerified,
        component: reg.component,
        license: reg.license,
      });
      const policyEntry = loadedPolicy?.policy.runtime.approvedLgplBinaries.find(
        (item) =>
          item.id === reg.id &&
          item.relativePath === bin.rel &&
          item.license === reg.license &&
          item.dynamicLinking === true,
      );
      if (!loadedPolicy) {
        policyConflicts.push(
          `运行时 LGPL 策略未绑定：制品包含动态链接的 ${bin.rel}（${bin.size} B，${reg.license}），请传入经核验的政策文件（--policy scripts/build/runtime-license-policy.json）执行核验。`,
        );
      } else if (!policyEntry) {
        failures.push(
          `运行时政策范围不匹配：政策 ${loadedPolicy.policy.policyId} 未覆盖 ${bin.rel}（${reg.license}）`,
        );
      } else if (bin.size !== policyEntry.expectedSize || sha256 !== policyEntry.expectedSha256) {
        failures.push(
          `运行时 LGPL 二进制 ${bin.rel} 与路线 A 政策绑定的官方哈希不一致（实际=${sha256}/${bin.size}B，政策=${policyEntry.expectedSha256}/${policyEntry.expectedSize}B）`,
        );
      }
    }
  }

  // 5. 深度审计 resources/app.asar（实质读取包内 LICENSE 文本、版本绑定、打包/解包二进制与 Vite 字体/移植资产）
  const asarPath = path.join(absDir, 'resources', 'app.asar');
  const unpackedDir = path.join(absDir, 'resources', 'app.asar.unpacked');
  let asarFiles = [];
  const asarPkgs = new Map();
  let nestedPackages = 0;
  let genuiFileCount = 0;
  const bundledFontsChecked = [];
  let celEngineFound = false;

  if (!fs.existsSync(asarPath)) {
    failures.push('缺少 resources/app.asar');
  } else {
    let asarArchive = null;
    try {
      asarArchive = openAsarArchive(asarPath, unpackedDir);
      asarFiles = asarArchive.files;
      if (asarFiles.length === 0) {
        failures.push('resources/app.asar 内文件数为 0');
      }
      for (const f of asarFiles) {
        if (/genui/i.test(f.path)) genuiFileCount += 1;
        if (f.path === 'out/shared/model-config/vendor/cel-engine.mjs') celEngineFound = true;

        // 检查 ASAR 内（含 packed 与 unpacked）全部原生二进制与 WASM
        if (BINARY_EXT_RE.test(f.path)) {
          const reg = ARTIFACT_BINARY_REGISTRY.find((item) => item.pattern.test(f.path));
          if (!reg) {
            failures.push(`ASAR 内发现未登记的原生二进制或 WASM（${f.unpacked ? 'unpacked' : 'packed'}）：${f.path} (${f.size} B)`);
            binaryReport.push({ path: `app.asar/${f.path}`, size: f.size, registered: false, location: f.unpacked ? 'asar-unpacked' : 'asar-packed' });
          } else if (!f.unpacked) {
            let packedTrusted = Boolean(reg.firstPartyOrDerived);
            if (!reg.firstPartyOrDerived && loadedTrustedBinaries) {
              const buf = asarArchive.readBytes(f);
              const pinned =
                loadedTrustedBinaries.baseline.binaries[f.path] ??
                loadedTrustedBinaries.baseline.binaries[`resources/app.asar.unpacked/${f.path}`];
              const packedSha = buf ? createHash('sha256').update(buf).digest('hex') : null;
              if (!pinned || !buf || buf.length !== pinned.size || packedSha !== pinned.sha256) {
                failures.push(`ASAR 内 packed 原生二进制可信来源校验失败：${f.path}`);
              } else {
                packedTrusted = true;
              }
            }
            binaryReport.push({
              path: `app.asar/${f.path}`,
              size: f.size,
              registered: true,
              trustedSourceVerified: packedTrusted,
              location: 'asar-packed',
              id: reg.id,
              component: reg.component,
              license: reg.license,
              runtimeLgpl: Boolean(reg.runtimeLgpl),
            });
          }
        }

        // 检查 Vite 渲染打包产物中的字体资产归属
        const fontMatch = f.path.match(/^out\/renderer\/assets\/([^/]+\.(?:woff2?|ttf|otf))$/i);
        if (fontMatch) {
          const fontFile = fontMatch[1];
          const fontRule = BUNDLED_FONT_ATTRIBUTION_RULES.find((rule) => rule.pattern.test(fontFile));
          if (!fontRule) {
            failures.push(`Vite 产物包含未登记开源归属的字体资产：${f.path}`);
          } else {
            bundledFontsChecked.push({ path: f.path, font: fontRule.label });
            if (notices) {
              for (const snippet of fontRule.requiredInNotices) {
                if (!notices.includes(snippet)) {
                  failures.push(`Vite 字体资产 ${f.path}（${fontRule.label}）缺少 THIRD_PARTY_NOTICES.txt 声明：${snippet}`);
                }
              }
            }
          }
        }

        const m = f.path.match(/^(.*(?:^|\/)node_modules\/(?:@[^/]+\/[^/]+|[^/]+))\/(.+)$/);
        if (m) {
          const pkgRoot = m[1];
          const relInPkg = m[2];
          const pkgName = pkgRoot.slice(pkgRoot.lastIndexOf('node_modules/') + 'node_modules/'.length);
          if (!asarPkgs.has(pkgRoot)) {
            const isNested = (pkgRoot.match(/node_modules\//g) ?? []).length > 1;
            if (isNested) nestedPackages += 1;
            asarPkgs.set(pkgRoot, {
              pkgName,
              isNested,
              pkgJsonEntry: null,
              licenseEntries: [],
              files: 0,
            });
          }
          const rec = asarPkgs.get(pkgRoot);
          rec.files += 1;
          if (relInPkg === 'package.json') {
            rec.pkgJsonEntry = f;
          }
          if (!relInPkg.includes('/') && LICENSE_FILENAME_RE.test(relInPkg) && !CODE_OR_DATA_EXT_RE.test(relInPkg)) {
            rec.licenseEntries.push(f);
          }
        }
      }

      if (asarPkgs.size === 0) {
        failures.push('resources/app.asar 中未检测到任何 node_modules 包（前提校准失败）');
      }

      for (const [pkgRoot, rec] of asarPkgs) {
        let declaredPkgName = rec.pkgName;
        let declaredPkgVersion = null;
        if (rec.pkgJsonEntry) {
          const pkgJsonText = asarArchive.readText(rec.pkgJsonEntry);
          if (pkgJsonText) {
            try {
              const pkgMeta = JSON.parse(pkgJsonText);
              if (typeof pkgMeta.name === 'string' && pkgMeta.name.trim()) {
                declaredPkgName = pkgMeta.name.trim();
                if (declaredPkgName !== rec.pkgName) {
                  failures.push(`ASAR 包目录名与 package.json.name 不一致：${pkgRoot} 声明为 ${declaredPkgName}`);
                }
              }
              if (typeof pkgMeta.version === 'string' && pkgMeta.version.trim()) {
                declaredPkgVersion = pkgMeta.version.trim();
              }
            } catch {
              failures.push(`ASAR 包 package.json 无法解析：${pkgRoot}/package.json`);
            }
          }
        }

        if (rec.licenseEntries.length > 0) {
          let hasValidLicenseFile = false;
          const entryErrors = [];
          for (const licEntry of rec.licenseEntries) {
            const licText = asarArchive.readText(licEntry);
            if (licText === null) {
              entryErrors.push(`${licEntry.path} 无法读取内容`);
              continue;
            }
            const contentErr = validateEmbeddedLicenseContent(licText, licEntry.path);
            if (contentErr === null) {
              hasValidLicenseFile = true;
              break;
            }
            entryErrors.push(contentErr);
          }
          if (!hasValidLicenseFile) {
            failures.push(`ASAR 包 ${pkgRoot} 的许可文件无效：${entryErrors.join('；')}`);
          }
          continue;
        }

        const expectedCopyright = NOTICES_BACKED_NPM_PACKAGES[rec.pkgName];
        if (!expectedCopyright) {
          failures.push(`ASAR 包缺少包内有效 LICENSE 文件且未在 THIRD_PARTY_NOTICES.txt 登记补齐：${pkgRoot}`);
        } else if (!rec.pkgJsonEntry || !declaredPkgVersion) {
          failures.push(`ASAR 包 ${pkgRoot} 缺少有效 package.json 版本号，无法与 THIRD_PARTY_NOTICES.txt 做精确包版本同行绑定`);
        } else {
          const expectedToken = `${declaredPkgName}@${declaredPkgVersion}`;
          const backedInSameLine = notices
            ? notices
                .split('\n')
                .some((line) => line.includes(expectedToken) && line.includes(expectedCopyright))
            : false;
          if (!backedInSameLine) {
            failures.push(
              `ASAR 包 ${pkgRoot} 依赖 THIRD_PARTY_NOTICES.txt 补齐声明，但未找到精确同行匹配 ${expectedToken} 与 ${expectedCopyright}`,
            );
          }
        }
      }

      if (genuiFileCount > 0 && !licenseFileHashes['licenses/genui/LICENSE']) {
        failures.push(`ASAR 包含 ${genuiFileCount} 个 GenUI 文件，但安装产物缺少经哈希核验的 licenses/genui/LICENSE`);
      }
      if (celEngineFound && !licenseFileHashes['licenses/cel-js/LICENSE.txt']) {
        failures.push('ASAR 包含内嵌 cel-engine.mjs，但安装产物缺少经哈希核验的 licenses/cel-js/LICENSE.txt');
      }
    } catch (error) {
      failures.push(`解析 resources/app.asar 失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      asarArchive?.close();
    }
  }

  // 关键原则：任何许可完整性缺陷（failures.length > 0）在任何政策参数下都必须返回退出码 1！
  const exitCode = failures.length > 0 ? 1 : policyConflicts.length > 0 ? 2 : 0;

  return {
    ok: exitCode === 0,
    exitCode,
    dir: absDir,
    policyId: loadedPolicy?.policy.policyId ?? null,
    policySha256: loadedPolicy?.sha256 ?? null,
    trustedBinariesSha256: loadedTrustedBinaries?.sha256 ?? null,
    electronVersionPolicy: loadedPolicy?.policy.runtime.electronVersion ?? null,
    counts: {
      files: allFiles.length,
      binaries: binaryFiles.length,
      asarFiles: asarFiles.length,
      asarPackages: asarPkgs.size,
      nestedPackages,
      genuiFiles: genuiFileCount,
      bundledFonts: bundledFontsChecked.length,
      runtimeLgplBinaries: runtimeLgplDetected.length,
      chromiumProducts: chromiumLgplSummary?.totalProducts ?? 0,
      chromiumLgplEntries: chromiumLgplSummary?.lgplEntries.length ?? 0,
    },
    binaries: binaryReport,
    runtimeLgplDetected,
    licenseFileHashes,
    bundledFontsChecked,
    chromiumLgplSummary: chromiumLgplSummary
      ? {
          totalProducts: chromiumLgplSummary.totalProducts,
          ffmpegEntry: chromiumLgplSummary.ffmpegEntry,
          categoryCounts: chromiumLgplSummary.categoryCounts,
          unknownLgplEntries: chromiumLgplSummary.unknownLgplEntries,
          windowsPossibleUnconfirmed: chromiumLgplSummary.windowsPossibleUnconfirmed,
        }
      : null,
    publicBinaryDistributionPrerequisites:
      loadedPolicy?.policy.obligations?.publicBinaryDistributionPrerequisites ?? [],
    coverageBoundary: {
      verified: [
        'All on-disk and ASAR packed/unpacked native binaries (.exe/.dll/.node/.wasm) against ARTIFACT_BINARY_REGISTRY',
        '10 bundled upstream LICENSE/NOTICE files including full LICENSES.chromium.html via LF-normalized SHA-256 against scripts/build/upstream-license-manifest.json',
        'LICENSES.chromium.html structural HTML parse via sax+entities, dedicated FFmpeg LGPL v2.1 full text check, and 54-entry Chromium LGPL triage',
        'ASAR node_modules embedded LICENSE file real text validation (rejecting empty/copyright-only/code-file stubs) + package.json name/version alignment + nested package counting',
        'Bundled Vite fonts (Inter, JetBrains Mono, Zhi Mang Xing, Monaco Codicon) and vendored GenUI / CEL-js runtime coverage',
      ],
      notDirectlyReverseAudited: [
        'Minified/tree-shaken third-party JS code inlined by Vite inside out/renderer/assets/*.js is governed via package-lock.json production dependency audit rather than AST-level decompilation of minified chunks',
        'Electron/Chromium binary symbol-level audit of Blink/WebKit historical LGPL portions is not performed locally; disclosed under chromiumLgplSummary.windowsPossibleUnconfirmed',
        'External public binary distribution obligations (hosting corresponding FFmpeg source & build scripts for >=3 years under LGPL-2.1 §4/§6) are tracked as explicit prerequisites, not fulfilled by local build checks',
      ],
    },
    failures,
    policyConflicts,
    warnings,
  };
}

function parseCliArgs(argv) {
  const args = argv.slice(2);
  let dir = '';
  let policyPath = null;
  let manifestPath = DEFAULT_UPSTREAM_MANIFEST_PATH;
  let trustedBinariesPath = DEFAULT_TRUSTED_BINARIES_PATH;
  let expectedPlatform = 'win32';
  let expectedArch = 'x64';
  let json = false;
  let allowRuntimeLgpl = false;
  const seen = new Set();
  const readVal = (flag, idx) => {
    const next = args[idx + 1];
    if (!next || next.startsWith('--')) throw new Error(`参数 ${flag} 缺少值`);
    return next;
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (seen.has(a)) throw new Error(`参数重复：${a}`);
    seen.add(a);
    if (a === '--dir') {
      dir = readVal(a, i);
      i += 1;
    } else if (a === '--policy') {
      policyPath = readVal(a, i);
      i += 1;
    } else if (a === '--manifest') {
      manifestPath = readVal(a, i);
      i += 1;
    } else if (a === '--trusted-binaries') {
      trustedBinariesPath = readVal(a, i);
      i += 1;
    } else if (a === '--platform') {
      expectedPlatform = readVal(a, i);
      i += 1;
    } else if (a === '--arch') {
      expectedArch = readVal(a, i);
      i += 1;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--allow-runtime-lgpl') {
      allowRuntimeLgpl = true;
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  if (!dir) {
    throw new Error('用法：node scripts/build/audit-artifact-licenses.mjs --dir <目录> [--policy <policy.json>] [--trusted-binaries <json>] [--json]');
  }
  return { dir, policyPath, manifestPath, trustedBinariesPath, expectedPlatform, expectedArch, json, allowRuntimeLgpl };
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv);
  } catch (error) {
    console.error(`[audit-artifact-licenses] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  const report = auditArtifactDirectory(opts.dir, {
    policyPath: opts.policyPath,
    manifestPath: opts.manifestPath,
    trustedBinariesPath: opts.trustedBinariesPath,
    expectedPlatform: opts.expectedPlatform,
    expectedArch: opts.expectedArch,
    requireAllElectronDlls: true,
    allowRuntimeLgpl: opts.allowRuntimeLgpl,
  });
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[audit-artifact-licenses] 目录=${report.dir} 文件=${report.counts.files} 二进制=${report.counts.binaries} ASAR包=${report.counts.asarPackages}(嵌套=${report.counts.nestedPackages}) Chromium组件=${report.counts.chromiumProducts}(LGPL提及=${report.counts.chromiumLgplEntries}) 运行时LGPL=${report.counts.runtimeLgplBinaries} 政策=${report.policyId ?? 'strict(none)'}`,
    );
    for (const msg of report.failures) console.error(`  [FAIL] ${msg}`);
    for (const msg of report.policyConflicts) console.error(`  [POLICY_BLOCKED] ${msg}`);
    if (report.ok) console.log('[audit-artifact-licenses] PASS');
  }
  process.exit(report.exitCode);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
