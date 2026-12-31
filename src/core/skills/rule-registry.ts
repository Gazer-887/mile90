import { translate } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  RuleEntry,
  RuleSourceKind,
  SkillsAutoDiscoverConfig,
} from '../../shared/contracts.js';
import { localizedValidationError, validationError } from '../errors.js';
import {
  namespacePluginId,
  resolvePluginAssetPath,
  type PluginBundleProvider,
} from '../plugins/bundle-bridge.js';

const MAX_INSTRUCTION_SCAN_DEPTH = 16;
const MAX_INSTRUCTION_FILE_CHARS = 6_000;
const MAX_INSTRUCTION_TOTAL_CHARS = 12_000;
const MAX_RULE_FILE_BYTES = 128 * 1024;
const INSTRUCTION_FILENAMES = ['AGENTS.md', 'CLAUDE.md'] as const;

/** 读取路径元信息而不跟随符号链接，用于捕获悬空链接并避免重复 try/catch。 */
function lstatOrNull(candidatePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(candidatePath);
  } catch {
    return null;
  }
}

export interface WorkspaceInstructionFile {
  filePath: string;
  content: string;
}

export function discoverWorkspaceInstructionFiles(
  workspaceRoot: string,
): WorkspaceInstructionFile[] {
  if (!workspaceRoot || !workspaceRoot.trim()) return [];
  const resolvedStart = path.resolve(workspaceRoot);
  if (!fs.existsSync(resolvedStart)) return [];

  const dirs: string[] = [];
  let cur = resolvedStart;
  for (let depth = 0; depth < MAX_INSTRUCTION_SCAN_DEPTH; depth += 1) {
    dirs.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // 从上层目录到当前工作区排序，让更贴近当前工作区的规范排在后面。
  dirs.reverse();

  const seenRealPaths = new Set<string>();
  const collected: WorkspaceInstructionFile[] = [];
  let remainingBudget = MAX_INSTRUCTION_TOTAL_CHARS;

  for (const dir of dirs) {
    for (const fileName of INSTRUCTION_FILENAMES) {
      if (remainingBudget <= 0) break;
      const candidate = path.join(dir, fileName);
      try {
        if (!fs.existsSync(candidate)) continue;
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        const real = fs.realpathSync(candidate);
        if (seenRealPaths.has(real)) continue;
        seenRealPaths.add(real);

        const raw = fs.readFileSync(candidate, 'utf8').trim();
        if (!raw) continue;
        const perFileLimit = Math.min(MAX_INSTRUCTION_FILE_CHARS, remainingBudget);
        const truncated =
          raw.length > perFileLimit
            ? `${raw.slice(0, Math.max(0, perFileLimit - 16))}\n[...内容已截断]`
            : raw;
        remainingBudget -= truncated.length;
        collected.push({ filePath: candidate, content: truncated });
      } catch {
        // 单个不可读规范文件不影响主流程
      }
    }
  }
  return collected;
}

function expandBraces(pattern: string): string[] {
  const match = pattern.match(/\{([^{}]+)\}/);
  if (!match || match.index === undefined) {
    return [pattern];
  }
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const options = match[1]!.split(',');
  const out: string[] = [];
  for (const opt of options) {
    for (const expanded of expandBraces(`${prefix}${opt.trim()}${suffix}`)) {
      out.push(expanded);
    }
  }
  return out;
}

function globToRegExp(rawGlob: string): RegExp {
  const normalized = rawGlob
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    if ('\\^$.|+()[]{}'.includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
    i += 1;
  }
  regex += '$';
  return new RegExp(regex);
}

export function matchRuleGlobs(relPath: string, globs: readonly string[]): boolean {
  if (globs.length === 0) return false;
  const normalizedPath = relPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
  if (!normalizedPath) return false;

  const baseName = path.posix.basename(normalizedPath);
  for (const rawPattern of globs) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    for (const expanded of expandBraces(pattern)) {
      const normalizedExpanded = expanded.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      const re = globToRegExp(normalizedExpanded);
      if (re.test(normalizedPath)) {
        return true;
      }
      if (!normalizedExpanded.includes('/') && re.test(baseName)) {
        return true;
      }
    }
  }
  return false;
}

export function resolveMatchingRules(
  rules: readonly RuleEntry[],
  candidatePaths: readonly string[],
): RuleEntry[] {
  if (candidatePaths.length === 0) return [];
  return rules.filter(
    (rule) =>
      rule.enabled &&
      !rule.alwaysApply &&
      rule.globs.length > 0 &&
      candidatePaths.some((p) => matchRuleGlobs(p, rule.globs)),
  );
}

export function extractMentionedPaths(text: string): string[] {
  if (!text) return [];
  const matches = new Set<string>();
  const pathRe = /(?:^|[\s`"'(])([A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)+)(?=$|[\s`"',):;!?])/g;
  for (const m of text.matchAll(pathRe)) {
    const candidate = m[1]?.replace(/\\/g, '/').replace(/^\.\//, '');
    if (candidate && !candidate.startsWith('http://') && !candidate.startsWith('https://')) {
      matches.add(candidate);
    }
  }
  return [...matches];
}

function stripBom(content: string): string {
  return content.startsWith('\uFEFF') ? content.slice(1) : content;
}

function parseScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitRespectingBracesAndQuotes(raw: string): string[] {
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let braceDepth = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && raw[i - 1] !== '\\') {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      current += ch;
      continue;
    }
    if (ch === ',' && braceDepth === 0) {
      if (current.trim()) items.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function parseList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const inner = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  return splitRespectingBracesAndQuotes(inner)
    .map((s) => parseScalar(s))
    .map((s) => s.trim())
    .filter(Boolean);
}

interface ParsedRuleFile {
  name: string;
  alwaysApply: boolean;
  globs: string[];
  body: string;
}

function parseRuleMarkdown(rawContent: string, fallbackName: string): ParsedRuleFile {
  const clean = stripBom(rawContent).replace(/\r\n/g, '\n');
  const fmMatch = clean.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!fmMatch) {
    return {
      name: fallbackName,
      alwaysApply: true,
      globs: [],
      body: clean.trim(),
    };
  }

  const frontmatter = fmMatch[1] ?? '';
  const body = (fmMatch[2] ?? '').replace(/^\n+/, '').trim();
  let name = '';
  let globs: string[] = [];
  let explicitAlwaysApply: boolean | null = null;
  let activeListKey: 'globs' | 'paths' | null = null;

  for (const line of frontmatter.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('- ') && activeListKey) {
      const item = parseScalar(trimmed.slice(2));
      if (item) globs.push(item);
      continue;
    }
    activeListKey = null;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (key === 'name' || key === 'description') {
      if (!name) name = parseScalar(val);
    } else if (key === 'alwaysApply') {
      if (val === 'true') explicitAlwaysApply = true;
      else if (val === 'false') explicitAlwaysApply = false;
    } else if (key === 'globs' || key === 'paths') {
      if (!val) {
        activeListKey = key;
      } else {
        globs = [...globs, ...parseList(val)];
      }
    }
  }

  const alwaysApply =
    explicitAlwaysApply !== null ? explicitAlwaysApply : globs.length === 0;

  return {
    name: name || fallbackName,
    alwaysApply,
    globs,
    body,
  };
}

export interface RuleRegistryOptions {
  dataDir: string;
  pluginBundles?: PluginBundleProvider;
}

export interface LoadedRuleRecord {
  entry: RuleEntry;
  body: string;
}

export class RuleRegistry {
  private readonly dataDir: string;
  private readonly pluginBundles?: PluginBundleProvider;

  constructor(options: RuleRegistryOptions) {
    if (!options.dataDir || !options.dataDir.trim()) {
      throw validationError('RuleRegistry 需要非空 dataDir');
    }
    this.dataDir = path.resolve(options.dataDir);
    this.pluginBundles = options.pluginBundles;
  }

  private scanRuleDirectory(params: {
    dir: string;
    source: RuleSourceKind;
    extensions: readonly string[];
    readonly: boolean;
    disabledRuleIds: ReadonlySet<string>;
    pluginId?: string;
  }): LoadedRuleRecord[] {
    if (!fs.existsSync(params.dir)) return [];
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(params.dir);
    } catch {
      return [];
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];

    let rootReal: string;
    try {
      rootReal = fs.realpathSync(params.dir);
    } catch {
      return [];
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(params.dir, { withFileTypes: true })
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    } catch {
      return [];
    }

    const records: LoadedRuleRecord[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!params.extensions.some((ext) => entry.name.endsWith(ext))) continue;

      const filePath = path.join(params.dir, entry.name);
      try {
        const stat = fs.lstatSync(filePath);
        if (stat.isSymbolicLink() || stat.size > MAX_RULE_FILE_BYTES) continue;
        const real = fs.realpathSync(filePath);
        const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
        if (!real.startsWith(prefix)) continue;

        const raw = fs.readFileSync(filePath, 'utf8');
        const baseName = entry.name.replace(/\.(?:md|mdc)$/i, '');
        const parsed = parseRuleMarkdown(raw, baseName);
        if (!parsed.body) continue;

        const id = params.pluginId
          ? namespacePluginId(params.pluginId, entry.name)
          : `${params.source}:${entry.name}`;
        records.push({
          entry: {
            id,
            name: parsed.name,
            source: params.source,
            filePath,
            alwaysApply: parsed.alwaysApply,
            globs: parsed.globs,
            enabled: !params.disabledRuleIds.has(id),
            readonly: params.readonly,
            preview: parsed.body.slice(0, 200),
          },
          body: parsed.body,
        });
      } catch {
        // 单个规则文件损坏不影响其他规则
      }
    }

    return records;
  }

  listRulesWithBodies(params: {
    workspaceRoot?: string | null;
    disabledRuleIds?: readonly string[];
    autoDiscover?: Pick<SkillsAutoDiscoverConfig, 'projectCursorRules'>;
  }): LoadedRuleRecord[] {
    const disabledSet = new Set(params.disabledRuleIds ?? []);
    const records: LoadedRuleRecord[] = [];
    const ws =
      typeof params.workspaceRoot === 'string' && params.workspaceRoot.trim()
        ? path.resolve(params.workspaceRoot)
        : null;

    if (ws) {
      records.push(
        ...this.scanRuleDirectory({
          dir: path.join(ws, '.jiushililu', 'rules'),
          source: 'project',
          extensions: ['.md'],
          readonly: false,
          disabledRuleIds: disabledSet,
        }),
      );

      if (params.autoDiscover?.projectCursorRules ?? true) {
        records.push(
          ...this.scanRuleDirectory({
            dir: path.join(ws, '.cursor', 'rules'),
            source: 'project-external',
            extensions: ['.md', '.mdc'],
            readonly: true,
            disabledRuleIds: disabledSet,
          }),
        );
      }
    }

    records.push(
      ...this.scanRuleDirectory({
        dir: path.join(this.dataDir, 'rules'),
        source: 'global',
        extensions: ['.md'],
        readonly: false,
        disabledRuleIds: disabledSet,
      }),
    );

    if (ws) {
      for (const inst of discoverWorkspaceInstructionFiles(ws)) {
        const id = `agents-md:${inst.filePath}`;
        records.push({
          entry: {
            id,
            name: path.basename(inst.filePath),
            source: 'agents-md',
            filePath: inst.filePath,
            alwaysApply: true,
            globs: [],
            enabled: !disabledSet.has(id),
            readonly: true,
            preview: inst.content.slice(0, 200),
          },
          body: inst.content,
        });
      }
    }

    if (this.pluginBundles) {
      for (const bundle of [...this.pluginBundles(ws)].sort((a, b) => a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0)) {
        if (!bundle.provides.rulesDir) continue;
        const resolvedRulesDir = resolvePluginAssetPath(bundle.dir, bundle.provides.rulesDir);
        if (!resolvedRulesDir) continue;
        records.push(
          ...this.scanRuleDirectory({
            dir: resolvedRulesDir,
            source: 'project-external',
            extensions: ['.md', '.mdc'],
            readonly: true,
            disabledRuleIds: disabledSet,
            pluginId: bundle.pluginId,
          }),
        );
      }
    }

    return records;
  }

  listRules(params: {
    workspaceRoot?: string | null;
    disabledRuleIds?: readonly string[];
    autoDiscover?: Pick<SkillsAutoDiscoverConfig, 'projectCursorRules'>;
  }): RuleEntry[] {
    return this.listRulesWithBodies(params).map((r) => r.entry);
  }

  /**
   * 写一条条件规则（M6-5 复盘升格用）：项目规则写 `<工作区>/.jiushililu/rules/`，全局写 `<dataDir>/rules/`。
   * 无 BOM、先写临时文件再改名；拒绝符号链接与越界；文件名重复时自动加序号，不覆盖已有规则。
   * 名称与匹配范围写进开头的属性块，读取沿用 parseRuleMarkdown，因此写完下一轮即可命中。
   */
  saveRule(input: {
    name: string;
    globs: readonly string[];
    body: string;
    scope: 'project' | 'global';
    workspaceRoot?: string | null;
    fileStem: string;
  }): RuleEntry {
    const name = input.name.replace(/[\r\n]+/g, ' ').trim();
    if (!name) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.ruleName'));
    const body = input.body.trim();
    if (!body) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.ruleBody'));
    const globs = input.globs.map((glob) => glob.trim()).filter((glob) => glob && !/[\r\n"]/.test(glob)).slice(0, 16);
    if (globs.length === 0) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.ruleMatch'));
    const stem = input.fileStem.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    if (!stem) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.ruleFileName'));

    let dir: string;
    if (input.scope === 'project') {
      if (!input.workspaceRoot || !input.workspaceRoot.trim()) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.ruleWorkspace'));
      const rootReal = fs.realpathSync(path.resolve(input.workspaceRoot));
      dir = path.join(rootReal, '.jiushililu', 'rules');
      for (const candidate of [path.join(rootReal, '.jiushililu'), dir]) {
        // 用 lstatSync 捕获悬空符号链接：existsSync 会对悬空链接返回 false 从而漏检
        if (lstatOrNull(candidate)?.isSymbolicLink()) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.ruleDirectorySymlink'));
      }
    } else {
      dir = path.join(this.dataDir, 'rules');
      if (lstatOrNull(dir)?.isSymbolicLink()) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.ruleDirectorySymlink'));
    }
    fs.mkdirSync(dir, { recursive: true });

    let fileName = `${stem}.md`;
    for (let n = 2; fs.existsSync(path.join(dir, fileName)); n += 1) {
      if (n > 99) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.ruleNameLimit'));
      fileName = `${stem}-${n}.md`;
    }
    const filePath = path.join(dir, fileName);
    const dirReal = fs.realpathSync(dir);
    const parentReal = fs.realpathSync(path.dirname(filePath));
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    // 精确相等比 startsWith 更严密，防止前缀相同的兄弟目录（如 rules-evil）绕过校验
    if (path.dirname(path.resolve(filePath)) !== path.resolve(dir) || norm(parentReal) !== norm(dirReal)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.rulePathOutside'));
    }
    const content = [
      '---',
      `name: ${JSON.stringify(name)}`,
      'globs:',
      ...globs.map((glob) => `  - ${JSON.stringify(glob)}`),
      'alwaysApply: false',
      '---',
      '',
      body,
      '',
    ].join('\n');
    const tmpPath = path.join(dir, `.${stem}.${process.pid}.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (error) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* 清理失败不掩盖原错误 */ }
      throw error;
    }
    const source: RuleSourceKind = input.scope === 'project' ? 'project' : 'global';
    const saved = this.listRulesWithBodies({ workspaceRoot: input.workspaceRoot ?? null })
      .find((record) => record.entry.id === `${source}:${fileName}`);
    if (!saved) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.ruleReadback'));
    return saved.entry;
  }
}
