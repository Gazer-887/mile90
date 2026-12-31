import path from 'node:path';
import { isSensitiveTargetPath } from './path-guard.js';

/**
 * 智能审批的规则判官（第一层，可替换为模型判官）。
 * 只判「本该走人工确认」的写入：硬地板（Vault、受保护路径）已在 ExecutionGate 前置阻断，
 * 这里负责其余风险分层，返回 approve（自动放行）或 escalate（交给人）。
 * 规则顺序即优先级，任何一步无法确认都升级给人，不做二值猜测。
 */
export type SmartVerdict = 'approve' | 'escalate';

export interface SmartWriteCandidate {
  canonicalRealPath: string;
  isProtectedPath: boolean;
  isCrossWorkspace: boolean;
  newSizeBytes: number;
  /** 写入前的文件大小；新建文件为 null。用于识别「清空」与「大幅缩水」这类破坏性写入。 */
  currentSizeBytes: number | null;
  turnEditCount: number;
}

/**
 * 破坏性缩水：把已有文件清空，或砍掉九成以上且原文件不小于 4 KiB。
 * 这种写入的破坏力与「删除内容」等同，不能按普通编辑自动放行。
 */
export function isDestructiveShrink(
  currentSizeBytes: number | null,
  newSizeBytes: number,
): boolean {
  if (currentSizeBytes === null || currentSizeBytes <= 0) return false;
  if (newSizeBytes === 0) return true;
  return currentSizeBytes >= 4096 && newSizeBytes * 10 < currentSizeBytes;
}

export interface SmartApprovalPolicy {
  maxFileBytes: number;
  maxEditsPerTurn: number;
}

export interface SmartVerdictResult {
  verdict: SmartVerdict;
  reason: string;
}

/** 代码类扩展名只在该仓库的源码目录内自动放行；根目录/其它路径可能承载可执行配置。 */
const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.cs',
  '.cpp',
  '.c',
  '.h',
  '.hpp',
  '.vue',
  '.svelte',
]);

const SOURCE_PATH_SEGMENTS = [
  '/src/',
  '/app/',
  '/lib/',
  '/packages/',
  '/components/',
  '/services/',
  '/tests/',
  '/test/',
  '/internal/',
];

const SAFE_DOC_EXTENSIONS = new Set([
  '.md',
  '.mdx',
  '.txt',
  '.css',
  '.scss',
  '.less',
  '.html',
  '.htm',
  '.svg',
]);

const SAFE_BASENAMES = new Set([
  'readme',
  'license',
  'changelog',
  'contributing',
  'authors',
  'notice',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.prettierignore',
]);

const RISKY_EXTENSIONS = new Set([
  '.yml',
  '.yaml',
  '.toml',
  '.ini',
  '.conf',
  '.config',
  '.bat',
  '.cmd',
  '.sh',
  '.ps1',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.jar',
  '.pkg',
  '.msi',
  '.dockerfile',
]);

const RISKY_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'dockerfile',
  'makefile',
  'cmakelists.txt',
  'tsconfig.json',
  'electron-builder.yml',
  '.npmrc',
  '.env',
]);

const RISKY_PATH_SEGMENTS = [
  '.github',
  '.gitlab',
  '.vscode',
  '.husky',
  '.devcontainer',
  '.circleci',
  'scripts',
  'bin',
];

/**
 * 配置文件不能只看扩展名：`.ts/.js/.mjs/.json` 里混着构建、测试与编辑器配置，
 * 被改写后下一次 build/dev/test 即可执行任意代码，必须升级给人。
 */
const RISKY_NAME_PATTERNS: readonly RegExp[] = [
  /\.config\.(?:[cm]?[jt]sx?|json)$/i,
  /\.conf\.(?:[cm]?[jt]s|json)$/i,
  /-config\.(?:[cm]?[jt]s|json)$/i,
  /^(?:vite|vitest|webpack|rollup|eslint|tailwind|postcss|playwright|jest|babel|next|nuxt|svelte|astro|turbo|nx|deno|composer|electron-builder)\./i,
  /^tsconfig.*\.json$/i,
  /\.(?:lock|lockb)$/i,
  // 通用 rc 配置：.eslintrc.js / .babelrc.json / .prettierrc.cjs / .mocharc.js 等
  /^\.?[a-z][a-z0-9-]*rc(?:\.[cm]?[jt]sx?|on|\.json)?$/i,
  /^(?:project|angular|jsconfig|npm-shrinkwrap|lerna|rush)\.json$/i,
  /^\.devcontainer\.json$/i,
  /^(?:devcontainer|mcp|claude_desktop_config)\.json$/i,
  /^\.mcp\.json$/i,
];

export function judgeSmartWrite(
  candidate: SmartWriteCandidate,
  policy: SmartApprovalPolicy,
): SmartVerdictResult {
  if (candidate.isProtectedPath) {
    return { verdict: 'escalate', reason: '受保护路径' };
  }
  if (candidate.isCrossWorkspace) {
    return { verdict: 'escalate', reason: '跨工作区写入' };
  }
  // 清空或大幅缩水：破坏性等同删除，必须先问人（白名单路径也不例外）。
  if (isDestructiveShrink(candidate.currentSizeBytes, candidate.newSizeBytes)) {
    return { verdict: 'escalate', reason: '清空或大幅缩减已有文件' };
  }
  if (candidate.newSizeBytes > policy.maxFileBytes) {
    return { verdict: 'escalate', reason: '超过单文件自动放行上限' };
  }
  if (candidate.turnEditCount >= policy.maxEditsPerTurn) {
    return { verdict: 'escalate', reason: '超过本轮自动编辑上限' };
  }
  if (isSensitiveTargetPath(candidate.canonicalRealPath)) {
    return { verdict: 'escalate', reason: '凭证或数据库形态' };
  }

  const normalized = candidate.canonicalRealPath.replace(/\\/g, '/').toLowerCase();
  const base = path.basename(normalized);
  const ext = path.extname(base);
  if (
    RISKY_BASENAMES.has(base) ||
    RISKY_EXTENSIONS.has(ext) ||
    RISKY_NAME_PATTERNS.some((pattern) => pattern.test(base))
  ) {
    return { verdict: 'escalate', reason: '可执行、配置或锁定文件' };
  }
  if (RISKY_PATH_SEGMENTS.some((segment) => normalized.includes(`/${segment}/`))) {
    return { verdict: 'escalate', reason: '脚本或 CI 目录' };
  }

  const baseWithoutExt = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  if (
    (ext === '' || SAFE_DOC_EXTENSIONS.has(ext)) &&
    (SAFE_BASENAMES.has(base) || SAFE_BASENAMES.has(baseWithoutExt))
  ) {
    return { verdict: 'approve', reason: '文档或仓库元数据' };
  }
  if (SAFE_DOC_EXTENSIONS.has(ext)) {
    return { verdict: 'approve', reason: '文档或样式文件' };
  }
  if (
    SOURCE_EXTENSIONS.has(ext) &&
    SOURCE_PATH_SEGMENTS.some((segment) => normalized.includes(segment))
  ) {
    return { verdict: 'approve', reason: '源码目录内的代码文件' };
  }
  return { verdict: 'escalate', reason: '不在文档或源码目录白名单' };
}
