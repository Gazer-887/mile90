import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DeleteSubagentProfileInput,
  SaveSubagentProfileInput,
  SubagentProfile,
  SubagentRelationMode,
  SubagentScope,
  TeamWorkspaceMode,
} from '../../shared/contracts.js';
import {
  SUBAGENT_RELATION_MODES,
  SUBAGENT_SCOPES,
  TEAM_WORKSPACE_MODES,
} from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { validationError } from '../errors.js';
import { resolveCanonicalPath } from '../paths.js';
import { computeContentSha256, detectDangerousPathSyntax, isSameOrSubPathCanonical } from '../security/path-guard.js';
import {
  namespacePluginSlug,
  resolvePluginAssetPath,
  type PluginBundleProvider,
} from '../plugins/bundle-bridge.js';

/**
 * 持久化子智能体（Tier 2）slug 规范：只允许小写字母/数字开头，后接小写字母/数字/-/_，最长 64 字符。
 * 严格禁止 `/`, `\`, `..`, `.` 与空白，从根源阻断路径穿越与 @mention 解析歧义。
 */
export const SUBAGENT_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_PROFILE_BYTES = 256 * 1024;

function readProfileFile(filePath: string, expected: fs.Stats): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size > MAX_PROFILE_BYTES) {
      throw validationError('子智能体档案已更换或超过 256 KiB');
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (count === 0) break;
      bytes += count;
    }
    if (bytes !== stat.size) throw validationError('子智能体档案在读取期间有改动，请重试');
    return buffer.subarray(0, bytes);
  } finally {
    fs.closeSync(fd);
  }
}

export function assertValidSubagentSlug(rawSlug: string): string {
  const slug = typeof rawSlug === 'string' ? rawSlug.trim() : '';
  if (!SUBAGENT_SLUG_REGEX.test(slug) || detectDangerousPathSyntax(`${slug}.md`)) {
    throw validationError(
      `非法子智能体 slug「${rawSlug}」：只允许 1-64 位小写字母、数字、连字符(-)与下划线(_)，且须以字母或数字开头`,
    );
  }
  return slug;
}

function assertValidScope(scope: string): SubagentScope {
  if (!SUBAGENT_SCOPES.includes(scope as SubagentScope)) {
    throw validationError(`非法作用域「${scope}」：仅支持 project 或 global`);
  }
  return scope as SubagentScope;
}

function assertValidWorkspaceMode(raw: unknown): TeamWorkspaceMode {
  if (raw === undefined || raw === null || raw === '') return 'inherit';
  if (typeof raw === 'string' && TEAM_WORKSPACE_MODES.includes(raw as TeamWorkspaceMode)) {
    return raw as TeamWorkspaceMode;
  }
  throw validationError(`非法工作区模式「${String(raw)}」`);
}

function assertValidRelationMode(raw: unknown): SubagentRelationMode {
  if (raw === undefined || raw === null || raw === '') return 'inherit';
  if (typeof raw === 'string' && SUBAGENT_RELATION_MODES.includes(raw as SubagentRelationMode)) {
    return raw as SubagentRelationMode;
  }
  throw validationError(`非法形态关系「${String(raw)}」`);
}

function buildDefaultSubagentSystemPrompt(params: {
  name: string;
  description: string;
  enableWrite: boolean;
}): string {
  const writeBoundary = params.enableWrite
    ? '可在授权范围内读写工作区文件并验证改动结果。'
    : '仅限只读检索与分析，禁止修改任何文件或执行写入命令。';
  return [
    `你是项目中的「${params.name}」。`,
    `职责：${params.description}`,
    `边界：${writeBoundary}`,
    '规范：所有结论必须基于实际检索或工具输出，禁止臆测未核实的路径或行为。',
  ].join('\n');
}

function parseYamlScalar(rawValue: string): string | boolean | null {
  const trimmed = rawValue.trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') {
    return null;
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return typeof parsed === 'string' ? parsed : String(parsed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function formatYamlString(value: string): string {
  // 简单安全字符直接裸写，其余用 JSON 双引号确保冒号/引号/换行无损往返。
  if (/^[A-Za-z0-9._-]+$/.test(value) && value !== 'true' && value !== 'false' && value !== 'null') {
    return value;
  }
  return JSON.stringify(value);
}

export interface ParsedAgentProfileMarkdown {
  slug: string;
  name: string;
  description: string;
  modelId: string | null;
  enableWrite: boolean;
  enableMcp: boolean;
  workspaceMode: TeamWorkspaceMode;
  autoMatch: boolean;
  relationMode: SubagentRelationMode;
  defaultSkills?: string[];
  systemPrompt: string;
}

export function parseAgentProfileMarkdown(
  rawContent: string,
  fallbackSlug?: string,
): ParsedAgentProfileMarkdown {
  const clean = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  const normalized = clean.replace(/\r\n/g, '\n');

  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!fmMatch) {
    throw validationError('子智能体画像 .md 缺少有效的 YAML frontmatter（--- 分隔块）');
  }

  const frontmatterRaw = fmMatch[1] ?? '';
  const bodyRaw = (fmMatch[2] ?? '').replace(/^\n+/, '').trimEnd();

  const meta: Record<string, string | boolean | null> = Object.create(null);
  const listMeta: Record<string, string[]> = {};
  let activeListKey: string | null = null;
  for (const line of frontmatterRaw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('- ') && activeListKey) {
      const item = parseYamlScalar(trimmed.slice(2));
      if (typeof item === 'string' && item.trim()) {
        (listMeta[activeListKey] ??= []).push(item.trim());
      }
      continue;
    }
    activeListKey = null;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (key === 'defaultSkills') {
      if (!val) {
        activeListKey = 'defaultSkills';
        listMeta.defaultSkills = [];
      } else if (val.startsWith('[') && val.endsWith(']')) {
        listMeta.defaultSkills = val
          .slice(1, -1)
          .split(',')
          .map((s) => parseYamlScalar(s))
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => s.trim());
      } else {
        listMeta.defaultSkills = val
          .split(',')
          .map((s) => parseYamlScalar(s))
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => s.trim());
      }
      continue;
    }
    meta[key] = parseYamlScalar(val);
  }

  const slugRaw =
    typeof meta.slug === 'string' && meta.slug.trim()
      ? meta.slug
      : (fallbackSlug ?? '');
  const slug = assertValidSubagentSlug(slugRaw);

  const name = typeof meta.name === 'string' ? meta.name.trim() : '';
  if (!name) {
    throw validationError(`子智能体「${slug}」缺少 name 字段`);
  }

  const description = typeof meta.description === 'string' ? meta.description.trim() : '';
  const modelId =
    typeof meta.modelId === 'string' && meta.modelId.trim().length > 0
      ? meta.modelId.trim()
      : null;

  const toBool = (val: unknown, defaultVal: boolean): boolean => {
    if (typeof val === 'boolean') return val;
    return defaultVal;
  };

  const defaultSkills = listMeta.defaultSkills;

  return {
    slug,
    name,
    description,
    modelId,
    enableWrite: toBool(meta.enableWrite, true),
    enableMcp: toBool(meta.enableMcp, false),
    workspaceMode: assertValidWorkspaceMode(meta.workspaceMode),
    autoMatch: toBool(meta.autoMatch, true),
    relationMode: assertValidRelationMode(meta.relationMode),
    ...(defaultSkills !== undefined ? { defaultSkills } : {}),
    systemPrompt: bodyRaw,
  };
}

export function serializeAgentProfileMarkdown(profile: ParsedAgentProfileMarkdown): string {
  const slug = assertValidSubagentSlug(profile.slug);
  const name = profile.name.trim();
  if (!name) {
    throw validationError('子智能体名称不能为空');
  }
  const description = profile.description.trim();
  const modelLine = profile.modelId ? formatYamlString(profile.modelId.trim()) : 'null';
  const lines = [
    '---',
    `slug: ${slug}`,
    `name: ${formatYamlString(name)}`,
    `description: ${formatYamlString(description)}`,
    `modelId: ${modelLine}`,
    `enableWrite: ${profile.enableWrite ? 'true' : 'false'}`,
    `enableMcp: ${profile.enableMcp ? 'true' : 'false'}`,
    `workspaceMode: ${profile.workspaceMode}`,
    `autoMatch: ${profile.autoMatch ? 'true' : 'false'}`,
    `relationMode: ${profile.relationMode}`,
    ...(profile.defaultSkills && profile.defaultSkills.length > 0
      ? [`defaultSkills: [${profile.defaultSkills.map((s) => formatYamlString(s.trim())).join(', ')}]`]
      : []),
    '---',
    '',
    profile.systemPrompt.replace(/\r\n/g, '\n').trim(),
    '',
  ];
  return lines.join('\n');
}

export interface AgentProfileStoreOptions {
  /** 应用基础数据目录（`<dataDir>/agents/*.md`）。 */
  dataDir: string;
  clock?: ClockPort;
  pluginBundles?: PluginBundleProvider;
}

/**
 * Tier 2 持久化子智能体 `.md` 存储。
 *
 * 只存两档：
 * - 全局级：`<dataDir>/agents/<slug>.md`
 * - 项目级：`<workspaceRoot>/.jiushililu/agents/<slug>.md`
 * 项目级同 slug 覆盖全局级；严禁会话级持久化。
 */
export class AgentProfileStore {
  private readonly dataDir: string;
  private readonly clock: ClockPort;
  private readonly pluginBundles?: PluginBundleProvider;

  constructor(options: AgentProfileStoreOptions) {
    if (!options.dataDir || !options.dataDir.trim()) {
      throw validationError('AgentProfileStore 需要非空 dataDir');
    }
    this.dataDir = path.resolve(options.dataDir);
    this.clock = options.clock ?? systemClock;
    this.pluginBundles = options.pluginBundles;
  }

  resolveScopeDir(scope: SubagentScope, workspaceRoot?: string | null): string {
    const validScope = assertValidScope(scope);
    if (validScope === 'global') {
      return path.join(this.dataDir, 'agents');
    }
    const ws = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
    if (!ws) {
      throw validationError('访问项目级子智能体画像需要有效的 workspaceRoot');
    }
    return path.join(path.resolve(ws), '.jiushililu', 'agents');
  }

  private resolveSafeProfileDir(scope: SubagentScope, workspaceRoot?: string | null): string {
    const dir = this.resolveScopeDir(scope, workspaceRoot);
    const root = scope === 'project' ? path.resolve(workspaceRoot!) : this.dataDir;
    const rootReal = resolveCanonicalPath(root);
    if (scope === 'project' && path.relative(root, rootReal) !== '') {
      throw validationError('子智能体档案的项目根目录不能通过链接重定向');
    }
    for (const candidate of scope === 'project' ? [path.dirname(dir), dir] : [dir]) {
      const stat = this.checkedProfilePath(candidate, rootReal);
      if (stat && !stat.isDirectory()) throw validationError('子智能体档案目录无效');
    }
    return dir;
  }

  private checkedProfilePath(candidate: string, rootReal: string): fs.Stats | null {
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || !isSameOrSubPathCanonical(fs.realpathSync.native(candidate), rootReal)) {
        throw validationError('子智能体档案目录和文件不能使用链接或超出所属范围');
      }
      return stat;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private resolveSafeProfilePath(
    scope: SubagentScope,
    rawSlug: string,
    workspaceRoot?: string | null,
  ): { slug: string; dir: string; filePath: string; stat: fs.Stats | null } {
    const slug = assertValidSubagentSlug(rawSlug);
    const dir = this.resolveSafeProfileDir(scope, workspaceRoot);
    const filePath = path.join(dir, `${slug}.md`);
    const stat = this.checkedProfilePath(filePath, resolveCanonicalPath(dir));
    if (stat && (!stat.isFile() || stat.nlink > 1)) throw validationError('子智能体档案必须为普通文件');
    return { slug, dir, filePath, stat };
  }

  assertVacantProfile(scope: SubagentScope, slug: string, workspaceRoot?: string | null): void {
    if (this.resolveSafeProfilePath(scope, slug, workspaceRoot).stat) {
      throw validationError('该标识已被磁盘上的子智能体档案占用', 'subagent_profile_conflict');
    }
  }

  private readScopeProfiles(scope: SubagentScope, workspaceRoot?: string | null): SubagentProfile[] {
    let entries: fs.Dirent[];
    try {
      const dir = this.resolveSafeProfileDir(scope, workspaceRoot);
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const profiles: SubagentProfile[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const baseSlug = entry.name.slice(0, -3);
      if (!SUBAGENT_SLUG_REGEX.test(baseSlug)) continue;
      try {
        const profile = this.getFromSource(scope, baseSlug, workspaceRoot);
        if (profile) profiles.push(profile);
      } catch {
        // 单个损坏文件不阻塞整个列表读取
      }
    }
    return profiles;
  }

  private readPluginProfiles(workspaceRoot?: string | null): SubagentProfile[] {
    if (!this.pluginBundles) return [];
    const profiles: SubagentProfile[] = [];
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

    for (const bundle of this.pluginBundles(workspaceRoot ?? null)) {
      if (!bundle.provides.agentsDir) continue;
      const resolvedDir = resolvePluginAssetPath(bundle.dir, bundle.provides.agentsDir);
      if (!resolvedDir) continue;
      let dirStat: fs.Stats;
      try {
        dirStat = fs.lstatSync(resolvedDir);
      } catch {
        continue;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
      } catch {
        continue;
      }

      const normRoot = norm(resolvedDir);
      const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
      const scope: SubagentScope = bundle.scope === 'project' ? 'project' : 'global';

      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.md')) continue;
        const rawSlug = entry.name.slice(0, -3);
        if (!rawSlug) continue;
        const fullPath = path.join(resolvedDir, entry.name);
        try {
          const stat = fs.lstatSync(fullPath);
          if (stat.isSymbolicLink() || !stat.isFile()) continue;
          const realFile = fs.realpathSync(fullPath);
          if (!norm(realFile).startsWith(prefix)) continue;
          const raw = readProfileFile(realFile, stat).toString('utf8');
          const parsed = parseAgentProfileMarkdown(raw, rawSlug);
          const slug = namespacePluginSlug(bundle.pluginId, parsed.slug || rawSlug);
          profiles.push({
            ...parsed,
            slug,
            scope,
            filePath: realFile,
            updatedAt: stat.mtime.toISOString(),
          });
        } catch {
          // 单个损坏文件不阻塞整个列表读取
        }
      }
    }
    return profiles;
  }

  /**
   * 列出当前生效的 Tier 2 子智能体画像（项目级同 slug 覆盖全局级；插件画像仅在无同名时补充）。
   */
  listProfiles(workspaceRoot?: string | null): SubagentProfile[] {
    const bySlug = new Map<string, SubagentProfile>();
    for (const globalProfile of this.readScopeProfiles('global')) {
      bySlug.set(globalProfile.slug, globalProfile);
    }
    if (typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0) {
      for (const projectProfile of this.readScopeProfiles('project', workspaceRoot)) {
        bySlug.set(projectProfile.slug, projectProfile);
      }
    }
    for (const pluginProfile of this.readPluginProfiles(workspaceRoot)) {
      if (!bySlug.has(pluginProfile.slug)) {
        bySlug.set(pluginProfile.slug, pluginProfile);
      }
    }
    return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  }

  getProfile(slug: string, workspaceRoot?: string | null): SubagentProfile | null {
    const validSlug = assertValidSubagentSlug(slug);
    if (typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0) {
      const projectProfile = this.getFromSource('project', validSlug, workspaceRoot);
      if (projectProfile) return projectProfile;
    }
    const globalProfile = this.getFromSource('global', validSlug, null);
    if (globalProfile) return globalProfile;
    return this.readPluginProfiles(workspaceRoot).find((p) => p.slug === validSlug) ?? null;
  }

  listFromSource(scope: SubagentScope, workspaceRoot?: string | null): SubagentProfile[] {
    return this.readScopeProfiles(scope, workspaceRoot);
  }

  listPluginProfiles(workspaceRoot?: string | null): SubagentProfile[] {
    return this.readPluginProfiles(workspaceRoot);
  }

  getFromSource(scope: SubagentScope, slug: string, workspaceRoot?: string | null): SubagentProfile | null {
    return this.readSourceProfile(scope, slug, workspaceRoot)?.profile ?? null;
  }

  readSourceProfile(scope: SubagentScope, slug: string, workspaceRoot?: string | null): {
    profile: SubagentProfile;
    revision: string;
  } | null {
    const { filePath, stat } = this.resolveSafeProfilePath(scope, slug, workspaceRoot);
    if (!stat) return null;
    const raw = readProfileFile(filePath, stat);
    const parsed = parseAgentProfileMarkdown(raw.toString('utf8'), slug);
    return {
      profile: { ...parsed, scope, filePath, updatedAt: stat.mtime.toISOString() },
      revision: computeContentSha256(raw),
    };
  }

  saveProfile(input: SaveSubagentProfileInput, createOnly = false): SubagentProfile {
    const scope = assertValidScope(input.scope);
    const { slug, dir, filePath, stat: existing } = this.resolveSafeProfilePath(
      scope,
      input.slug,
      input.workspaceRoot,
    );
    if (createOnly && existing) throw validationError('该标识已被磁盘上的子智能体档案占用', 'subagent_profile_conflict');
    const name = input.name.trim();
    if (!name) {
      throw validationError('子智能体名称不能为空');
    }
    const description = input.description.trim();
    if (!description) {
      throw validationError('子智能体一句话职责（description）不能为空');
    }
    const enableWrite = input.enableWrite ?? true;
    const rawSystemPrompt = typeof input.systemPrompt === 'string' ? input.systemPrompt.trim() : '';
    const systemPrompt =
      rawSystemPrompt ||
      buildDefaultSubagentSystemPrompt({
        name,
        description,
        enableWrite,
      });

    const cleanDefaultSkills = Array.isArray(input.defaultSkills)
      ? input.defaultSkills.map((s) => s.trim()).filter(Boolean)
      : undefined;

    const markdown = serializeAgentProfileMarkdown({
      slug,
      name,
      description,
      modelId: input.modelId?.trim() || null,
      enableWrite,
      enableMcp: input.enableMcp ?? false,
      workspaceMode: assertValidWorkspaceMode(input.workspaceMode),
      autoMatch: input.autoMatch ?? true,
      relationMode: assertValidRelationMode(input.relationMode),
      ...(cleanDefaultSkills && cleanDefaultSkills.length > 0
        ? { defaultSkills: cleanDefaultSkills }
        : {}),
      systemPrompt,
    });

    if (Buffer.byteLength(markdown) > MAX_PROFILE_BYTES) throw validationError('子智能体档案不能超过 256 KiB');
    fs.mkdirSync(dir, { recursive: true });
    this.resolveSafeProfilePath(scope, slug, input.workspaceRoot);
    const tmpPath = path.join(dir, `.${slug}.${process.pid}.${crypto.randomUUID()}.tmp`);
    try {
      // 纯净无 BOM UTF-8 原子落盘，新档案不得替换并发出现的同名文件。
      fs.writeFileSync(tmpPath, markdown, { encoding: 'utf8', flag: 'wx' });
      if (createOnly) {
        fs.linkSync(tmpPath, filePath);
        fs.unlinkSync(tmpPath);
      } else {
        fs.renameSync(tmpPath, filePath);
      }
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      if (createOnly && (err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw validationError('该标识已被磁盘上的子智能体档案占用', 'subagent_profile_conflict');
      }
      throw err;
    }

    const stat = fs.statSync(filePath);
    return {
      slug,
      name,
      description,
      systemPrompt,
      scope,
      filePath,
      modelId: input.modelId?.trim() || null,
      enableWrite: input.enableWrite ?? true,
      enableMcp: input.enableMcp ?? false,
      workspaceMode: assertValidWorkspaceMode(input.workspaceMode),
      autoMatch: input.autoMatch ?? true,
      relationMode: assertValidRelationMode(input.relationMode),
      ...(cleanDefaultSkills && cleanDefaultSkills.length > 0
        ? { defaultSkills: cleanDefaultSkills }
        : {}),
      updatedAt: stat.mtime.toISOString() || this.clock.nowIso(),
    };
  }

  deleteProfile(input: DeleteSubagentProfileInput): { deleted: boolean } {
    const scope = assertValidScope(input.scope);
    const { filePath } = this.resolveSafeProfilePath(scope, input.slug, input.workspaceRoot);
    if (!fs.existsSync(filePath)) {
      return { deleted: false };
    }
    fs.rmSync(filePath, { force: true });
    return { deleted: true };
  }
}
