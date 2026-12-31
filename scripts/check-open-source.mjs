#!/usr/bin/env node
/**
 * 开源净仓与许可防回退门禁：
 * 1. 拒绝个人路径、非 Gazer-887 私人称呼、内部人格/裁决编号、国内镜像源与闭源提取/字体残留；
 * 2. 独立核验根 LICENSE/NOTICE、上游移植许可真源（GenUI / diagram-design / CEL / sherpa-onnx / ONNX Runtime）、
 *    THIRD_PARTY_NOTICES.txt 分层声明（打破“生成器自证”循环）与 electron-builder.yml 打包规则；
 * 3. 核验两份 lockfile 生产依赖零 GPL/AGPL/LGPL/SSPL/UNKNOWN（并如实区分桌面运行时 FFmpeg LGPL 层）；
 * 4. 核验 model-reference.json 规则净度（无开放家族通配）、官方主机白名单模块存在与公开安装文档版本边界。
 *
 * 用法：
 *   node scripts/check-open-source.mjs                 全仓（含未忽略的新文件）
 *   node scripts/check-open-source.mjs --scope source  仅源码、插件与根元数据（暂不含 scripts/、tests/）
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditLockfiles, VENDORED_LICENSE_SOURCES } from './build/gen-third-party-notices.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');

// 字面量拆开拼接，避免门禁脚本在扫描自身时命中自己。
const PERSONAL_PATTERNS = [
  ['D:', 'ApiVault'],
  ['D:', 'NormsVault'],
  ['D:', 'AssetVault'],
  ['D:', 'AIData'],
  ['D:', 'Zcode'],
  ['F:', 'WORK1'],
  ['F:', 'Jiushililu-work'],
  ['F:', 'Jiushililu-App'],
  ['F:', 'JiushililuData'],
  ['E:', 'JiushililuData'],
  ['F:', 'JiushililuTeamWorkspaces'],
  ['F:', 'Jiushililu-Test'],
].map(([head, tail]) => ({
  label: `${head}/${tail}`,
  regex: new RegExp(`${head}[/\\\\]+${tail}`, 'i'),
})).concat([
  // 放行示例账户及 Windows 内置组名 Everyone，兼容中文标点边界，拒绝其他本机用户目录。
  { label: 'local user directory', regex: /\bUsers[\\/]+(?!(?:ExampleUser|Example|Alice|bob|Secret|Test|dev|Public|private|demo|Everyone|\.\.\.)(?![a-z0-9_.-]))[a-z0-9_.-]+/i },
  // 拒绝非 Gazer-887 的私人称呼残留（合法维护者署名与 GitHub 地址保留 Gazer-887）。
  { label: 'personal handle (non-Gazer-887)', regex: new RegExp('\\b' + ['Ga', 'zer'].join('') + '(?!-887\\b)', 'i') },
  // 拒绝内部人格名与内部裁决/挑刺编号残留。
  { label: String.fromCharCode(0x5c0f, 0x6ee1), regex: new RegExp(String.fromCharCode(0x5c0f, 0x6ee1)) },
  { label: String.fromCharCode(0x971c, 0x5e8f), regex: new RegExp(String.fromCharCode(0x971c, 0x5e8f)) },
  { label: String.fromCharCode(0x739b, 0x8587, 0x8bd7), regex: new RegExp(String.fromCharCode(0x739b, 0x8587, 0x8bd7)) },
  { label: String.fromCharCode(0x6797, 0x77e5, 0x5fae), regex: new RegExp(String.fromCharCode(0x6797, 0x77e5, 0x5fae)) },
  { label: 'Kimi-' + String.fromCharCode(0x6c50), regex: new RegExp('Kimi[·\\s-]*' + String.fromCharCode(0x6c50), 'i') },
  { label: 'internal decision ref', regex: new RegExp('(?:' + String.fromCharCode(0x51b3, 0x7b56) + '\\s*#\\d+|#\\d+\\s*' + String.fromCharCode(0x88c1, 0x51b3) + '|' + String.fromCharCode(0x534f, 0x8c03, 0x5458) + '\\s*#\\d+|' + String.fromCharCode(0x6311, 0x523a) + '\\s*[23]\\.0)') },
  // 永久防回退：禁止闭源配置表提取特征、非开源 MiSans 字体分块或国内镜像源重新混入仓库。
  { label: ['zcode', 'builtin'].join('-'), regex: new RegExp(['zcode', 'builtin'].join('-'), 'i') },
  { label: ['zcode', 'cjs'].join('.'), regex: new RegExp(['zcode', 'cjs'].join('\\.'), 'i') },
  { label: ['zcode', 'z', 'ai'].join('.'), regex: new RegExp(['zcode', 'z', 'ai'].join('\\.'), 'i') },
  { label: ['MiSans', 'VF'].join(''), regex: new RegExp(['MiSans', 'VF'].join(''), 'i') },
  { label: ['registry', 'npmmirror', 'com'].join('.'), regex: new RegExp(['registry', 'npmmirror', 'com'].join('\\.'), 'i') },
]);

const SECURITY_ALLOWLIST = new Set([
  'src/host/env-sanitizer.ts',
  'src/core/security/path-guard.ts',
  'src/core/tools/file-tools.ts',
  'src/core/review/review-service.ts',
  'src/host/review-git.ts',
  'plugins/disk-cleanup/win32-disk-ops.mjs',
  'tests/renderer/renderer-logic.test.ts',
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns',
  '.exe', '.dll', '.node', '.asar', '.zip', '.gz', '.tar',
  '.db', '.db-wal', '.db-shm', '.sqlite', '.pdf',
  '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4', '.wav', '.ogg', '.webm',
]);

/** [YAML 段名, from, to] —— 必须落在指定段落的同一列表项内，注释项或跨项拼凑一律不算。 */
const REQUIRED_BUILDER_MAPPINGS = [
  ['extraFiles', 'LICENSE', 'LICENSE'],
  ['extraFiles', 'NOTICE', 'NOTICE'],
  ['extraFiles', 'THIRD_PARTY_NOTICES.txt', 'THIRD_PARTY_NOTICES.txt'],
  ['extraFiles', 'src/shared/genui/LICENSE', 'licenses/genui/LICENSE'],
  ['extraFiles', 'src/shared/genui/NOTICE.md', 'licenses/genui/NOTICE.md'],
  ['extraFiles', 'src/shared/model-config/vendor/cel-engine.LICENSE.txt', 'licenses/cel-js/LICENSE.txt'],
  ['extraResources', 'plugins/voice-input/LICENSES', 'official-plugins/voice-input/LICENSES'],
];

function parseYamlScalar(raw) {
  const value = raw.replace(/\s+#.*$/, '').trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/** 解析 electron-builder.yml 的 extraFiles / extraResources 中未被注释的顶层 from/to 列表项。 */
export function parseBuilderCopyMappings(builderContent) {
  const parsed = { extraFiles: [], extraResources: [] };
  let currentSection = null;
  let currentItem = null;
  let currentFromCol = -1;

  for (const line of builderContent.split('\n')) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      const header = line.match(/^([A-Za-z][\w-]*):\s*(?:#.*)?$/);
      currentSection = header && Object.hasOwn(parsed, header[1]) ? header[1] : null;
      currentItem = null;
      continue;
    }
    if (!currentSection) continue;

    const fromMatch = line.match(/^(\s*)-\s+from:\s*(.+)$/);
    if (fromMatch) {
      currentItem = { from: parseYamlScalar(fromMatch[2]), to: null };
      currentFromCol = line.indexOf('from:');
      parsed[currentSection].push(currentItem);
      continue;
    }
    const toMatch = line.match(/^(\s*)to:\s*(.+)$/);
    if (toMatch && currentItem && currentItem.to === null) {
      const toCol = line.indexOf('to:');
      if (toCol === currentFromCol) {
        currentItem.to = parseYamlScalar(toMatch[2]);
      }
    }
  }
  return parsed;
}

/** 独立校验 electron-builder.yml 映射配对（不依赖生成器或字符串拼接包含关系）。 */
export function findBuilderMappingFailures(builderContent) {
  const parsed = parseBuilderCopyMappings(builderContent);
  const failures = [];
  for (const [section, fromPath, toPath] of REQUIRED_BUILDER_MAPPINGS) {
    const found = parsed[section].some((item) => item.from === fromPath && item.to === toPath);
    if (!found) {
      failures.push(`electron-builder.yml ${section} 缺少有效映射配对：from ${fromPath} -> to ${toPath}（可能被注释、错配或漏写）`);
    }
  }
  return failures;
}

/** 判断 modelMatch 是否只含字面量、转义点号与非捕获交替分组（拒绝 .*、字符集、量词、未转义点等开放通配）。 */
export function isClosedExactModelMatchPattern(pat) {
  if (typeof pat !== 'string' || !pat) return false;
  let depth = 0;
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i];
    if (ch === '\\') {
      if (pat[i + 1] !== '.') return false;
      i += 1;
    } else if (ch === '(') {
      if (pat.slice(i, i + 3) !== '(?:') return false;
      depth += 1;
      i += 2;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return false;
    } else if (!/[A-Za-z0-9_|-]/.test(ch)) {
      return false;
    }
  }
  return depth === 0;
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const scopeIndex = args.indexOf('--scope');
  const scope = scopeIndex === -1 ? 'all' : args[scopeIndex + 1];
  if (scope !== 'all' && scope !== 'source') {
    throw new Error(`[check-open-source] 未知 scope：${String(scope)}（可选 all / source）`);
  }
  return { scope };
}

function listCandidateFiles(scope) {
  const output = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'],
    { cwd: ROOT_DIR, encoding: 'utf8' },
  );
  const files = output.split('\0').filter(Boolean);
  if (scope === 'all') return files;
  return files.filter((rel) => !rel.startsWith('scripts/') && !rel.startsWith('tests/'));
}

export function findPersonalMarkers(content) {
  const hits = [];
  const lines = content.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    for (const { label, regex } of PERSONAL_PATTERNS) {
      regex.lastIndex = 0;
      if (regex.test(lines[index])) {
        hits.push({ line: index + 1, marker: label });
      }
    }
  }
  return hits;
}

function readText(relPath, optional = false) {
  const absolutePath = path.join(ROOT_DIR, relPath);
  if (!fs.existsSync(absolutePath)) {
    if (optional) return null;
    throw new Error(`缺少必需文件：${relPath}`);
  }
  if (!fs.lstatSync(absolutePath).isFile() || fs.realpathSync(absolutePath) !== path.resolve(fs.realpathSync(ROOT_DIR), relPath)) {
    throw new Error(`扫描对象不是仓库内的普通文件：${relPath}`);
  }
  const content = fs.readFileSync(absolutePath, 'utf8');
  if (content.includes(String.fromCharCode(0))) throw new Error(`文本含空字节：${relPath}`);
  return content;
}

function assertContains(failures, relPath, content, snippet) {
  if (!content.includes(snippet)) {
    failures.push(`${relPath} 缺少必需内容：${snippet}`);
  }
}

/** 独立核验上游移植许可真源、根级许可文件、THIRD_PARTY_NOTICES.txt 分层内容与打包映射（不依赖生成器自证）。 */
function checkLicenseMetadata(failures) {
  let checkedTruthFiles = 0;

  const license = readText('LICENSE', true);
  if (license === null) {
    failures.push('缺少根 LICENSE');
  } else {
    checkedTruthFiles += 1;
    assertContains(failures, 'LICENSE', license, 'Apache License');
    assertContains(failures, 'LICENSE', license, 'Version 2.0, January 2004');
    assertContains(failures, 'LICENSE', license, 'TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION');
    assertContains(failures, 'LICENSE', license, 'END OF TERMS AND CONDITIONS');
  }

  const notice = readText('NOTICE', true);
  if (notice === null) {
    failures.push('缺少根 NOTICE');
  } else {
    checkedTruthFiles += 1;
    assertContains(failures, 'NOTICE', notice, '九十里路');
    assertContains(failures, 'NOTICE', notice, 'Mile90');
    assertContains(failures, 'NOTICE', notice, 'THIRD_PARTY_NOTICES.txt');
    assertContains(failures, 'NOTICE', notice, 'Apache License, Version 2.0');
  }

  // 直接独立核验所有移植/内嵌/原生组件上游许可真源文件（P1-02 / P1-03 / P2-03）
  const genuiLic = readText(VENDORED_LICENSE_SOURCES.genuiLicense, true);
  if (genuiLic === null) {
    failures.push(`缺少 ${VENDORED_LICENSE_SOURCES.genuiLicense}`);
  } else {
    checkedTruthFiles += 1;
    assertContains(failures, VENDORED_LICENSE_SOURCES.genuiLicense, genuiLic, 'MIT License');
    assertContains(failures, VENDORED_LICENSE_SOURCES.genuiLicense, genuiLic, 'Copyright (c) 2026 dsh-external');
  }

  const genuiNotice = readText(VENDORED_LICENSE_SOURCES.genuiNotice, true);
  if (genuiNotice === null) {
    failures.push(`缺少 ${VENDORED_LICENSE_SOURCES.genuiNotice}`);
  } else {
    checkedTruthFiles += 1;
    assertContains(failures, VENDORED_LICENSE_SOURCES.genuiNotice, genuiNotice, '@changfenhuang/dsh-genui');
    assertContains(failures, VENDORED_LICENSE_SOURCES.genuiNotice, genuiNotice, 'v0.15.0');
    assertContains(failures, VENDORED_LICENSE_SOURCES.genuiNotice, genuiNotice, 'dsh-external');
    assertContains(failures, VENDORED_LICENSE_SOURCES.genuiNotice, genuiNotice, 'cathrynlavery/diagram-design');
    assertContains(failures, VENDORED_LICENSE_SOURCES.genuiNotice, genuiNotice, 'Copyright (c) 2025 Cathryn Lavery');
  }

  const celLic = readText(VENDORED_LICENSE_SOURCES.celLicense, true);
  if (celLic === null) {
    failures.push(`缺少 ${VENDORED_LICENSE_SOURCES.celLicense}`);
  } else {
    checkedTruthFiles += 1;
    assertContains(failures, VENDORED_LICENSE_SOURCES.celLicense, celLic, '@marcbachmann/cel-js');
    assertContains(failures, VENDORED_LICENSE_SOURCES.celLicense, celLic, 'Version: 8.0.0');
    assertContains(failures, VENDORED_LICENSE_SOURCES.celLicense, celLic, 'Copyright (c) 2025 Marc Bachmann');
    assertContains(failures, VENDORED_LICENSE_SOURCES.celLicense, celLic, 'MIT License');
  }

  const sherpaLic = readText(VENDORED_LICENSE_SOURCES.sherpaLicense, true);
  if (sherpaLic === null) {
    failures.push(`缺少 ${VENDORED_LICENSE_SOURCES.sherpaLicense}`);
  } else {
    checkedTruthFiles += 1;
    assertContains(failures, VENDORED_LICENSE_SOURCES.sherpaLicense, sherpaLic, 'Apache License');
    assertContains(failures, VENDORED_LICENSE_SOURCES.sherpaLicense, sherpaLic, 'Version 2.0');
  }

  const ortLic = readText(VENDORED_LICENSE_SOURCES.onnxruntimeLicense, true);
  if (ortLic === null) {
    failures.push(`缺少 ${VENDORED_LICENSE_SOURCES.onnxruntimeLicense}`);
  } else {
    checkedTruthFiles += 1;
    assertContains(failures, VENDORED_LICENSE_SOURCES.onnxruntimeLicense, ortLic, 'MIT License');
    assertContains(failures, VENDORED_LICENSE_SOURCES.onnxruntimeLicense, ortLic, 'Copyright (c) Microsoft Corporation');
  }

  const ortNotices = readText(VENDORED_LICENSE_SOURCES.onnxruntimeNotices, true);
  if (ortNotices === null) {
    failures.push(`缺少 ${VENDORED_LICENSE_SOURCES.onnxruntimeNotices}`);
  } else {
    checkedTruthFiles += 1;
    assertContains(failures, VENDORED_LICENSE_SOURCES.onnxruntimeNotices, ortNotices, 'THIRD PARTY SOFTWARE NOTICES');
  }

  const voiceReadme = readText(VENDORED_LICENSE_SOURCES.voiceLicensesReadme, true);
  if (voiceReadme === null) {
    failures.push(`缺少 ${VENDORED_LICENSE_SOURCES.voiceLicensesReadme}`);
  } else {
    checkedTruthFiles += 1;
    for (const snippet of [
      '`csukuangfj/onnxruntime-libs` v1.28.2',
      'huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17',
      'huggingface.co/csukuangfj/vad',
      'FunASR Model Open Source License v1.1',
      'Copyright (c) 2020-present Silero Team',
    ]) {
      assertContains(failures, VENDORED_LICENSE_SOURCES.voiceLicensesReadme, voiceReadme, snippet);
    }
  }

  // lucide-react 位于 node_modules（仅在已安装 node_modules 时强制实读校验；无 node_modules 的纯 Git 净检出仍校验 THIRD_PARTY_NOTICES.txt）
  const hasNodeModules = fs.existsSync(path.join(ROOT_DIR, 'node_modules'));
  if (hasNodeModules) {
    const lucideLicPath = path.join(ROOT_DIR, VENDORED_LICENSE_SOURCES.lucideLicense);
    const lucideLic = fs.existsSync(lucideLicPath) ? fs.readFileSync(lucideLicPath, 'utf8') : null;
    if (lucideLic === null) {
      failures.push(`缺少 ${VENDORED_LICENSE_SOURCES.lucideLicense}`);
    } else {
      checkedTruthFiles += 1;
      assertContains(failures, VENDORED_LICENSE_SOURCES.lucideLicense, lucideLic, 'Copyright (c) 2026 Lucide Icons and Contributors');
      assertContains(failures, VENDORED_LICENSE_SOURCES.lucideLicense, lucideLic, 'Copyright (c) 2013-present Cole Bemis');
    }
  }

  const notices = readText('THIRD_PARTY_NOTICES.txt', true);
  if (notices === null) {
    failures.push('缺少根 THIRD_PARTY_NOTICES.txt');
  } else {
    checkedTruthFiles += 1;
    for (const snippet of [
      'Apache License, Version 2.0',
      '@changfenhuang/dsh-genui@0.15.0',
      'Copyright (c) 2026 dsh-external',
      'cathrynlavery/diagram-design',
      'Copyright (c) 2025 Cathryn Lavery',
      '@marcbachmann/cel-js@8.0.0',
      'Copyright (c) 2025 Marc Bachmann',
      'Microsoft ONNX Runtime@1.28.2',
      'Copyright (c) Microsoft Corporation',
      'react-remove-scroll-bar@',
      'Copyright (c) 2025 Anton Korzunov',
      '@ai-sdk/provider-utils@',
      'Copyright 2023 Vercel, Inc.',
      'jpassing/elevate',
      'Copyright (C) 2007 Johannes Passing',
      'lucide-react@',
      'Copyright (c) 2026 Lucide Icons and Contributors',
      'Copyright (c) 2013-present Cole Bemis',
      '--- ISC License (',
      'Electron@',
      'ffmpeg.dll',
      'LGPL-2.1-or-later',
      'trycua/cua',
      'Copyright (c) 2025 Cua AI, Inc.',
      'SenseVoiceSmall',
      'Silero VAD',
      'Copyright (c) 2020-present Silero Team',
      'SIL OFL 1.1',
      'Zhi Mang Xing',
      'npm production lockfile copyleft (GPL / AGPL / LGPL / SSPL / UNKNOWN): 0',
    ]) {
      assertContains(failures, 'THIRD_PARTY_NOTICES.txt', notices, snippet);
    }
    if (notices.includes(['Mi', 'Sans'].join(''))) {
      failures.push('THIRD_PARTY_NOTICES.txt 不得包含已移除的非开源字体声明');
    }
    // 禁止回到未区分 npm 锁文件与桌面运行时的笼统零 LGPL 表述。
    if (/^\s*GPL \/ AGPL \/ LGPL \/ SSPL \/ UNKNOWN:\s*0\s*$/m.test(notices)) {
      failures.push('THIRD_PARTY_NOTICES.txt 不得使用未区分 npm 与运行时的笼统零 LGPL 行');
    }
  }

  for (const relPath of ['package.json', 'plugins/voice-input/package.json']) {
    const content = readText(relPath, true);
    if (content === null) {
      failures.push(`缺少 ${relPath}`);
      continue;
    }
    checkedTruthFiles += 1;
    try {
      const meta = JSON.parse(content);
      if (meta.license !== 'Apache-2.0') {
        failures.push(`${relPath} 的 license 必须为 Apache-2.0（当前：${String(meta.license)}）`);
      }
    } catch (error) {
      failures.push(`${relPath} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const builder = readText('electron-builder.yml', true);
  if (builder === null) {
    failures.push('缺少 electron-builder.yml');
  } else {
    checkedTruthFiles += 1;
    failures.push(...findBuilderMappingFailures(builder));
  }

  // 独立核验上游许可哈希真源清单与仓库内真源文件逐字节一致（防真源被截断或替换）
  const upstreamManifestRaw = readText('scripts/build/upstream-license-manifest.json', true);
  if (upstreamManifestRaw === null) {
    failures.push('缺少 scripts/build/upstream-license-manifest.json');
  } else {
    checkedTruthFiles += 1;
    try {
      const upstreamManifest = JSON.parse(upstreamManifestRaw);
      const files = Array.isArray(upstreamManifest.files) ? upstreamManifest.files : [];
      if (files.length < 10) {
        failures.push(`upstream-license-manifest.json 条目数量异常（${files.length}）`);
      }
      for (const entry of files) {
        if (!entry.repoPath) continue;
        if (entry.repoPath.startsWith('node_modules/') && !hasNodeModules) {
          continue;
        }
        const repoText = entry.repoPath.startsWith('node_modules/')
          ? (fs.existsSync(path.join(ROOT_DIR, entry.repoPath))
              ? fs.readFileSync(path.join(ROOT_DIR, entry.repoPath), 'utf8')
              : null)
          : readText(entry.repoPath, true);
        if (repoText === null) {
          failures.push(`upstream-license-manifest.json 指向的仓库真源缺失：${entry.repoPath}`);
          continue;
        }
        const lfSha = createHash('sha256').update(repoText.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
        if (lfSha !== entry.expectedLfSha256) {
          failures.push(`仓库真源 ${entry.repoPath} 的 LF-SHA256 (${lfSha}) 与 upstream-license-manifest.json (${entry.expectedLfSha256}) 不一致`);
        }
      }
    } catch (error) {
      failures.push(`upstream-license-manifest.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 独立核验路线 A 运行时许可政策清单合法且未越权扩大范围
  const policyRaw = readText('scripts/build/runtime-license-policy.json', true);
  let parsedPolicy = null;
  if (policyRaw === null) {
    failures.push('缺少 scripts/build/runtime-license-policy.json');
  } else {
    checkedTruthFiles += 1;
    try {
      const policy = JSON.parse(policyRaw);
      parsedPolicy = policy;
      if (policy.policyId !== 'mile90-electron-runtime-route-a-v1') {
        failures.push(`runtime-license-policy.json policyId 异常：${String(policy.policyId)}`);
      }
      const approved = policy.runtime?.approvedLgplBinaries;
      if (
        !Array.isArray(approved) ||
        approved.length !== 1 ||
        approved[0]?.relativePath !== 'ffmpeg.dll' ||
        !/^[a-f0-9]{64}$/.test(String(approved[0]?.expectedSha256 ?? '')) ||
        !/^[a-f0-9]{64}$/.test(String(policy.runtime?.electronArchiveSha256 ?? ''))
      ) {
        failures.push('runtime-license-policy.json 授权的运行时 LGPL 二进制范围或官方归档/SHA-256 锚点无效');
      }
    } catch (error) {
      failures.push(`runtime-license-policy.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 独立核验受审第三方原生二进制可信来源基线（与锁文件、语音插件清单、政策与已安装 Electron 运行时交叉对账）
  const trustedRaw = readText('scripts/build/trusted-native-binaries.json', true);
  if (trustedRaw === null) {
    failures.push('缺少 scripts/build/trusted-native-binaries.json');
  } else {
    checkedTruthFiles += 1;
    try {
      const trusted = JSON.parse(trustedRaw);
      const rootLock = JSON.parse(readText('package-lock.json'));
      const voiceManifest = JSON.parse(readText('plugins/voice-input/native-deps-manifest.json'));
      const lockElectronVer = rootLock.packages?.['node_modules/electron']?.version;
      if (trusted.electron?.version !== lockElectronVer) {
        failures.push(`trusted-native-binaries.json Electron 版本（${String(trusted.electron?.version)}）与 package-lock.json（${String(lockElectronVer)}）不一致`);
      }
      if (parsedPolicy) {
        const pRt = parsedPolicy.runtime;
        const pFfmpeg = pRt?.approvedLgplBinaries?.[0];
        const tFfmpeg = trusted.binaries?.['ffmpeg.dll'];
        if (
          pRt?.electronVersion !== trusted.electron?.version ||
          pRt?.platform !== trusted.platform ||
          pRt?.arch !== trusted.arch ||
          pRt?.electronArchiveFile !== trusted.electron?.archiveFile ||
          pRt?.electronArchiveSha256 !== trusted.electron?.archiveSha256 ||
          !tFfmpeg ||
          pFfmpeg?.expectedSize !== tFfmpeg.size ||
          pFfmpeg?.expectedSha256 !== tFfmpeg.sha256
        ) {
          failures.push('trusted-native-binaries.json 与 runtime-license-policy.json 的 Electron 归档或 ffmpeg.dll 绑定不一致');
        }
      }
      // 交叉核对 lockfile 锁定的 ripgrep / node-pty 包版本与 SRI 必须完整登记且一致
      const lockRg = rootLock.packages?.['node_modules/@vscode/ripgrep-win32-x64'];
      const lockPty = rootLock.packages?.['node_modules/node-pty'];
      const pinnedRg = trusted.npmLockfilePackages?.['@vscode/ripgrep-win32-x64'];
      const pinnedPty = trusted.npmLockfilePackages?.['node-pty'];
      if (
        !pinnedRg || !lockRg ||
        pinnedRg.version !== lockRg.version || pinnedRg.integrity !== lockRg.integrity ||
        !pinnedPty || !lockPty ||
        pinnedPty.version !== lockPty.version || pinnedPty.integrity !== lockPty.integrity
      ) {
        failures.push('trusted-native-binaries.json 中 ripgrep / node-pty 的版本与 SRI 未完整匹配 package-lock.json');
      }
      const sherpaPkgMeta = voiceManifest.packages?.['sherpa-onnx-win-x64'];
      const pinnedSherpa = trusted.pluginNativeManifestPackages?.['sherpa-onnx-win-x64'];
      if (!pinnedSherpa || pinnedSherpa.version !== sherpaPkgMeta?.version || pinnedSherpa.integrity !== sherpaPkgMeta?.integrity) {
        failures.push('trusted-native-binaries.json 中 sherpa-onnx-win-x64 版本/SRI 与插件清单不一致');
      }
      // 交叉核对语音插件 native-deps-manifest.json 中的 5 个原生二进制
      const sherpaFiles = sherpaPkgMeta?.files ?? {};
      for (const [relFile, meta] of Object.entries(sherpaFiles)) {
        if (!/\.(?:exe|dll|node|wasm)$/i.test(relFile)) continue;
        const key = `resources/official-plugins/voice-input/node_modules/sherpa-onnx-win-x64/${relFile}`;
        const tEntry = trusted.binaries?.[key];
        if (!tEntry || tEntry.size !== meta.size || tEntry.sha256 !== meta.sha256) {
          failures.push(`trusted-native-binaries.json 中 ${key} 与 plugins/voice-input/native-deps-manifest.json 不一致`);
        }
      }
      // 当本机已安装 node_modules/electron 时，核验 checksums.json 与已安装 Electron DLL 均匹配可信基线
      if (hasNodeModules) {
        const cksumPath = path.join(ROOT_DIR, 'node_modules', 'electron', 'checksums.json');
        if (!fs.existsSync(cksumPath)) {
          failures.push('缺少 node_modules/electron/checksums.json，无法验证 Electron 官方发行归档锚点');
        } else {
          const cksums = JSON.parse(fs.readFileSync(cksumPath, 'utf8'));
          if (cksums[trusted.electron?.archiveFile] !== trusted.electron?.archiveSha256) {
            failures.push(`trusted-native-binaries.json 中 ${String(trusted.electron?.archiveFile)} 归档 SHA-256 与 node_modules/electron/checksums.json 不一致`);
          }
        }
        const electronDistDir = path.join(ROOT_DIR, 'node_modules', 'electron', 'dist');
        if (fs.existsSync(electronDistDir)) {
          for (const [relPath, entry] of Object.entries(trusted.binaries ?? {})) {
            if (entry?.sourceKind !== 'electron-official-release-zip') continue;
            const diskFile = path.join(electronDistDir, relPath);
            if (!fs.existsSync(diskFile)) {
              failures.push(`已安装 Electron 运行时缺少必需文件：node_modules/electron/dist/${relPath}`);
              continue;
            }
            const actualSha = createHash('sha256').update(fs.readFileSync(diskFile)).digest('hex');
            if (actualSha !== entry.sha256) {
              failures.push(`已安装 Electron 运行时文件 ${relPath} SHA-256 (${actualSha}) 与可信来源基线 (${entry.sha256}) 不一致`);
            }
          }
        }
      }
    } catch (error) {
      failures.push(`trusted-native-binaries.json 核验失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log(`[check-open-source] 独立许可真源与打包映射核验完成：${checkedTruthFiles} 份文件，${REQUIRED_BUILDER_MAPPINGS.length} 条打包映射。`);
}

/** 独立校验安装文档的版本占位符、具体示例版本与当前 package.json version 一致（缺失或过期快照文案均拦截）。 */
export function findInstallDocVersionFailures(installDoc, pkgVersion) {
  const failures = [];
  if (installDoc === null || typeof installDoc !== 'string' || installDoc.length === 0) {
    failures.push('缺少 docs/install-and-usage.md（公开安装文档不可缺失或为空）');
    return failures;
  }
  if (typeof pkgVersion !== 'string' || !/^\d+\.\d+\.\d+/.test(pkgVersion)) {
    failures.push(`package.json version 非合法语义化版本：${String(pkgVersion)}`);
  }
  if (!installDoc.includes('Jiushililu-Setup-<version>-x64.exe') || !installDoc.includes('Jiushililu-Portable-<version>-x64.exe')) {
    failures.push('docs/install-and-usage.md 缺少 <version> 占位安装包文件名说明');
  }
  const isPrerelease = typeof pkgVersion === 'string' && pkgVersion.includes('-');
  if (!isPrerelease && (installDoc.includes('开发快照阶段') || installDoc.includes('0.14.0-dev'))) {
    failures.push('docs/install-and-usage.md 在非预发布版本中残留了开发快照阶段说明');
  }
  for (const match of installDoc.matchAll(/Jiushililu-(?:Setup|Portable)-(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?)-x64\.exe/g)) {
    if (match[1] !== pkgVersion) {
      failures.push(`docs/install-and-usage.md 示例安装包版本 ${match[1]} 与 package.json version ${pkgVersion} 不一致`);
    }
  }
  return failures;
}

/** 核验模型参考库不存在开放家族正则通配、且来源 URL 完整（防 P1-04 回退）。 */
function checkModelReferenceAndIdentity(failures) {
  const refText = readText('src/shared/model-config/model-reference.json', true);
  if (!refText) {
    failures.push('缺少 src/shared/model-config/model-reference.json');
    return;
  }
  const ref = JSON.parse(refText);
  const modelRules = ref.rawRules?.modelRules ?? [];
  if (modelRules.length === 0) {
    failures.push('model-reference.json rawRules.modelRules 为空');
  }
  for (let i = 0; i < modelRules.length; i += 1) {
    const pat = modelRules[i]?.modelMatch;
    if (pat === '.*') continue;
    if (!isClosedExactModelMatchPattern(pat)) {
      failures.push(`model-reference.json modelRules[${i}] 含非闭集字面的开放通配/元字符模式（防未知模型伪造能力）：${String(pat)}`);
    }
  }
  for (const pr of ref.providers ?? []) {
    const docUrl = pr?.source?.docUrl;
    if (typeof docUrl !== 'string' || !docUrl.startsWith('https://')) {
      failures.push(`model-reference.json 供应商 ${String(pr?.id)} 缺少有效 https:// source.docUrl`);
    }
  }

  // 核验官方主机共享真源存在、包含原始 ASCII 主机预校验，且未回退为宽泛共享云域名/连字符通配。
  const identitySrc = readText('src/shared/provider-identity.ts', true);
  if (!identitySrc) {
    failures.push('缺少官方端点身份唯一真源 src/shared/provider-identity.ts');
  } else {
    assertContains(failures, 'src/shared/provider-identity.ts', identitySrc, 'token-plan.cn-beijing.maas.aliyuncs.com');
    assertContains(failures, 'src/shared/provider-identity.ts', identitySrc, 'isStrictAsciiDnsHostname');
    assertContains(failures, 'src/shared/provider-identity.ts', identitySrc, 'isValidEndpointHostname');
    if (/ark:\s*\[\s*'volces\.com'\s*\]/.test(identitySrc)) {
      failures.push('src/shared/provider-identity.ts 不得对共享云域 volces.com 做宽泛后缀白名单');
    }
    if (/ark\\\.\[a-z0-9-\]\+\\\.volces\\\.com|token-plan\\\.\[a-z0-9-\]\+\\\.maas\\\.aliyuncs\\\.com/.test(identitySrc)) {
      failures.push('src/shared/provider-identity.ts 不得保留宽泛地域连字符通配正则');
    }
  }

  // 核验安装文档版本号一致性：占位符说明 + 具体示例文件名版本必须与 package.json 的 version 一致。
  const installDoc = readText('docs/install-and-usage.md', true);
  const pkgMeta = JSON.parse(readText('package.json'));
  const pkgVersion = typeof pkgMeta.version === 'string' ? pkgMeta.version : '';
  failures.push(...findInstallDocVersionFailures(installDoc, pkgVersion));
  console.log(`[check-open-source] 模型参考规则与身份真源核验完成：${modelRules.length} 条 modelRules，${(ref.providers ?? []).length} 个供应商模板。`);
}

function runGeneratorCheck(failures) {
  const generator = path.join(ROOT_DIR, 'scripts', 'build', 'gen-third-party-notices.mjs');
  try {
    execFileSync(process.execPath, [generator, '--check'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const stdout = error && typeof error === 'object' && 'stdout' in error ? String(error.stdout ?? '').trim() : '';
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '').trim() : '';
    failures.push(
      `gen-third-party-notices --check 失败${stdout ? `：${stdout}` : ''}${stderr ? `：${stderr}` : ''}`,
    );
  }
}

function checkThirdPartyLicenses(failures) {
  let audit;
  try {
    audit = auditLockfiles();
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
    return;
  }
  const total = audit.audits.reduce((sum, item) => sum + item.entries.length, 0);
  if (total < 100) {
    failures.push(`npm 生产包审计数量过低（${total}），疑似锁文件解析异常`);
  }
  for (const item of audit.violations) {
    failures.push(
      `${item.label}: ${item.name}@${item.version}（${item.license}）${item.violation}`,
    );
  }
  for (const entry of audit.audits) {
    console.log(
      `[check-open-source] ${entry.label}: ${entry.entries.length} 个生产包，许可审计 ${entry.violations.length} 处违规。`,
    );
  }
}

function main() {
  let scope;
  try {
    ({ scope } = parseArgs(process.argv));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  const failures = [];
  checkLicenseMetadata(failures);
  checkModelReferenceAndIdentity(failures);
  runGeneratorCheck(failures);
  checkThirdPartyLicenses(failures);

  const candidates = listCandidateFiles(scope);
  const violations = [];
  let scanned = 0;
  let allowlistHits = 0;
  let internalDocExemptHits = 0;

  for (const relPath of candidates) {
    if (BINARY_EXTENSIONS.has(path.extname(relPath).toLowerCase())) continue;
    const content = readText(relPath);
    scanned += 1;
    const hits = findPersonalMarkers(content);
    if (hits.length === 0) continue;
    if (SECURITY_ALLOWLIST.has(relPath)) {
      allowlistHits += hits.length;
      continue;
    }
    // 主仓内部协作指南（CONTRIBUTING.md 以「# 九十里路共同工程标准」开头）在公开候选仓会被替换为公开版；
    // 公开版 CONTRIBUTING.md 绝不豁免。
    if (relPath === 'CONTRIBUTING.md' && content.startsWith('# 九十里路共同工程标准')) {
      internalDocExemptHits += hits.length;
      continue;
    }
    for (const hit of hits) {
      violations.push(`${relPath}:${hit.line}  命中 ${hit.marker}`);
    }
  }

  console.log(
    `[check-open-source] scope=${scope}，扫描 ${scanned} 个文本文件；安全黑名单放行命中 ${allowlistHits} 处；主仓内部协作指南豁免 ${internalDocExemptHits} 处。`,
  );

  if (scanned === 0) failures.push('未扫描到任何文本文件');
  if (violations.length > 0) {
    console.error(`[check-open-source] 发现 ${violations.length} 处个人路径、私人称呼或内部标识：`);
    for (const violation of violations) {
      console.error(`  - ${violation}`);
    }
    failures.push(`个人路径/私人称呼/内部标识命中 ${violations.length} 处`);
  }

  if (failures.length > 0) {
    console.error(`[check-open-source] FAIL（${failures.length} 项）：`);
    for (const failure of failures) {
      console.error(`  - ${failure}`);
    }
    process.exit(1);
  }

  console.log('[check-open-source] PASS：许可真源、第三方分层声明、模型/身份防回退与净仓检查全部通过。');
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
