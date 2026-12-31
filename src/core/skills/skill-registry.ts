import { t, translate } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { desktopPathKey } from '../../shared/desktop-path-key.js';
import os from 'node:os';
import path from 'node:path';
import type {
  DeleteSkillInput,
  ExternalSkillMount,
  SaveSkillInput,
  SkillCategory,
  SkillDetail,
  SkillEntry,
  SkillMountIndexMode,
  SkillSourceKind,
  SkillsAutoDiscoverConfig,
  SkillsConfig,
  SkillsOverviewSnapshot,
  UpdateSkillsConfigInput,
} from '../../shared/contracts.js';
import { localizedValidationError, validationError } from '../errors.js';
import {
  namespacePluginId,
  namespacePluginSlug,
  resolvePluginAssetPath,
  type PluginBundleDescriptor,
  type PluginBundleProvider,
} from '../plugins/bundle-bridge.js';
import { BUILTIN_SKILLS, type BuiltinSkillDefinition } from './builtin-skills.js';

export const SKILLS_CONFIG_APP_STATE_KEY = 'skills.config.v1';
export const SKILL_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_SKILL_FILE_BYTES = 256 * 1024;
const MAX_RESOURCE_FILES = 50;

function skillSourceLabel(source: SkillSourceKind): string {
  const keys = {
    project: 'errors.coreEcosystem.skillSourceProject',
    'project-external': 'errors.coreEcosystem.sourceProjectExternal',
    global: 'errors.coreEcosystem.skillSourceGlobal',
    'global-external': 'errors.coreEcosystem.skillSourceGlobalExternal',
    mounted: 'errors.coreEcosystem.skillSourceMounted',
    builtin: 'errors.coreEcosystem.skillSourceBuiltin',
  } as const;
  return t(keys[source]);
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const compareDirEntries = (left: fs.Dirent, right: fs.Dirent) => compareNames(left.name, right.name);

const SOURCE_PRIORITY: Record<SkillSourceKind, number> = {
  project: 6,
  'project-external': 5,
  global: 4,
  'global-external': 3,
  mounted: 2,
  builtin: 1,
};

export interface SkillRegistryOptions {
  dataDir: string;
  homeDir?: string;
  loadConfig?: () => unknown;
  saveConfig?: (config: SkillsConfig) => void;
  pluginBundles?: PluginBundleProvider;
}

export function createDefaultSkillsConfig(): SkillsConfig {
  return {
    disabledSkillIds: [],
    enabledMountedSkillIds: [],
    disabledRuleIds: [],
    autoDiscoverExternal: {
      projectAgents: true,
      projectClaude: true,
      projectCursorRules: true,
      globalAgents: true,
    },
    mounts: [],
  };
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeAutoDiscover(raw: unknown): SkillsAutoDiscoverConfig {
  const defaults = createDefaultSkillsConfig().autoDiscoverExternal;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  return {
    projectAgents: typeof obj.projectAgents === 'boolean' ? obj.projectAgents : defaults.projectAgents,
    projectClaude: typeof obj.projectClaude === 'boolean' ? obj.projectClaude : defaults.projectClaude,
    projectCursorRules:
      typeof obj.projectCursorRules === 'boolean' ? obj.projectCursorRules : defaults.projectCursorRules,
    globalAgents: typeof obj.globalAgents === 'boolean' ? obj.globalAgents : defaults.globalAgents,
  };
}

function normalizeMountIndexMode(raw: unknown): SkillMountIndexMode {
  return raw === 'exposed' ? 'exposed' : 'on-demand';
}

function resolveMountIdentityKey(resolvedDir: string): string {
  try {
    const realDir = fs.realpathSync.native(resolvedDir);
    const stat = fs.statSync(realDir, { bigint: true });
    if (stat.isDirectory()) {
      return `ino:${stat.dev}:${stat.ino}`;
    }
  } catch {
    // 目录尚不存在或不可访问时回退规范化路径键
  }
  return `path:${desktopPathKey(resolvedDir)}`;
}

function normalizeMounts(raw: unknown): ExternalSkillMount[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const seenDirs = new Set<string>();
  const out: ExternalSkillMount[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const dirPath = typeof obj.dirPath === 'string' ? obj.dirPath.trim() : '';
    if (!dirPath) continue;
    const resolvedDir = path.resolve(dirPath);
    const dirKey = resolveMountIdentityKey(resolvedDir);
    const rawId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `mount-${crypto.createHash('sha1').update(resolvedDir).digest('hex').slice(0, 10)}`;
    if (seenIds.has(rawId) || seenDirs.has(dirKey)) continue;
    seenIds.add(rawId);
    seenDirs.add(dirKey);
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
    out.push({
      id: rawId,
      dirPath: resolvedDir,
      ...(label ? { label } : {}),
      enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
      indexMode: normalizeMountIndexMode(obj.indexMode),
      addedAt:
        typeof obj.addedAt === 'string' && obj.addedAt.trim()
          ? obj.addedAt.trim()
          : new Date().toISOString(),
    });
  }
  return out;
}

export function normalizeSkillsConfig(raw: unknown): SkillsConfig {
  const defaults = createDefaultSkillsConfig();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  return {
    disabledSkillIds: normalizeStringArray(obj.disabledSkillIds),
    enabledMountedSkillIds: normalizeStringArray(obj.enabledMountedSkillIds),
    disabledRuleIds: normalizeStringArray(obj.disabledRuleIds),
    autoDiscoverExternal: normalizeAutoDiscover(obj.autoDiscoverExternal),
    mounts: normalizeMounts(obj.mounts),
  };
}

function stripBom(content: string): string {
  return content.startsWith('\uFEFF') ? content.slice(1) : content;
}

function parseYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    if (trimmed.startsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        return typeof parsed === 'string' ? parsed : trimmed.slice(1, -1);
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseYamlStringList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(',')
      .map((s) => parseYamlScalar(s))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return trimmed
    .split(',')
    .map((s) => parseYamlScalar(s))
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeSkillCategory(raw: string | undefined): SkillCategory {
  if (raw === 'thinking' || raw === 'engineering' || raw === 'meta' || raw === 'custom') {
    return raw;
  }
  return 'custom';
}

export interface ParsedSkillMarkdown {
  name: string;
  description: string;
  category: SkillCategory;
  tags: string[];
  body: string;
}

export function parseSkillMarkdown(rawContent: string, fallbackSlug: string): ParsedSkillMarkdown {
  const clean = stripBom(rawContent).replace(/\r\n/g, '\n');
  const fmMatch = clean.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);

  let name = '';
  let description = '';
  let category: SkillCategory = 'custom';
  let tags: string[] = [];
  let body = clean.trim();

  if (fmMatch) {
    const frontmatter = fmMatch[1] ?? '';
    body = (fmMatch[2] ?? '').replace(/^\n+/, '').trim();
    const lines = frontmatter.split('\n');
    let currentArrayKey: string | null = null;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('- ') && currentArrayKey === 'tags') {
        const item = parseYamlScalar(trimmed.slice(2));
        if (item) tags.push(item);
        continue;
      }
      currentArrayKey = null;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const val = trimmed.slice(colonIdx + 1).trim();
      if (key === 'name') {
        name = parseYamlScalar(val);
      } else if (key === 'description') {
        description = parseYamlScalar(val);
      } else if (key === 'category') {
        category = normalizeSkillCategory(parseYamlScalar(val));
      } else if (key === 'tags') {
        if (!val) {
          currentArrayKey = 'tags';
        } else {
          tags = parseYamlStringList(val);
        }
      }
    }
  }

  if (!name) {
    const headingMatch = body.match(/^#\s+(.+)$/m);
    name = headingMatch?.[1]?.trim() || fallbackSlug;
  }

  if (!description) {
    const firstPara = body
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .find((p) => p && !p.startsWith('#'));
    description = firstPara ? firstPara.replace(/\s+/g, ' ').slice(0, 160) : name;
  }

  return { name, description, category, tags, body };
}

function formatYamlString(value: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(value) && value !== 'true' && value !== 'false' && value !== 'null') {
    return value;
  }
  return JSON.stringify(value);
}

export function serializeSkillMarkdown(input: {
  name: string;
  description: string;
  body: string;
  category?: SkillCategory;
  tags?: string[];
}): string {
  const lines = [
    '---',
    `name: ${formatYamlString(input.name.trim())}`,
    `description: ${formatYamlString(input.description.trim())}`,
  ];
  if (input.category && input.category !== 'custom') {
    lines.push(`category: ${input.category}`);
  }
  const cleanTags = normalizeStringArray(input.tags);
  if (cleanTags.length > 0) {
    lines.push(`tags: [${cleanTags.map((t) => formatYamlString(t)).join(', ')}]`);
  }
  lines.push('---', '', input.body.replace(/\r\n/g, '\n').trim(), '');
  return lines.join('\n');
}

function isWithinRealRoot(targetReal: string, rootReal: string): boolean {
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return targetReal === rootReal || targetReal.startsWith(prefix);
}

function safeLstat(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function hasNonEmptyScriptsDir(skillDir: string, rootReal: string): boolean {
  const scriptsDir = path.join(skillDir, 'scripts');
  const stat = safeLstat(scriptsDir);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    return false;
  }
  try {
    const real = fs.realpathSync(scriptsDir);
    if (!isWithinRealRoot(real, rootReal)) return false;
    const entries = fs.readdirSync(scriptsDir, { withFileTypes: true }).sort(compareDirEntries);
    return entries.some((e) => !e.isSymbolicLink());
  } catch {
    return false;
  }
}

function collectResourceFiles(skillDir: string, rootReal: string): string[] {
  const results: string[] = [];
  const walk = (currentDir: string, relPrefix: string, depth: number): void => {
    if (depth > 3 || results.length >= MAX_RESOURCE_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort(compareDirEntries);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= MAX_RESOURCE_FILES) break;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      try {
        const real = fs.realpathSync(fullPath);
        if (!isWithinRealRoot(real, rootReal)) continue;
      } catch {
        continue;
      }
      if (entry.isDirectory()) {
        walk(fullPath, relPath, depth + 1);
      } else if (entry.isFile()) {
        if (depth === 0 && entry.name.toUpperCase() === 'SKILL.MD') continue;
        results.push(relPath);
      }
    }
  };
  walk(skillDir, '', 0);
  return results;
}

function generateSlugFromName(name: string, existingSlugs: ReadonlySet<string>): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 48);

  const base =
    ascii && SKILL_SLUG_REGEX.test(ascii)
      ? ascii
      : `skill-${crypto.createHash('sha1').update(name).digest('hex').slice(0, 8)}`;

  if (!existingSlugs.has(base)) {
    return base;
  }
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
    if (!existingSlugs.has(candidate)) {
      return candidate;
    }
  }
  return `${base.slice(0, 50)}-${crypto.randomUUID().slice(0, 8)}`;
}

interface ScannedSkillRecord {
  entry: SkillEntry;
  body: string;
  resourceFiles: string[];
}

interface ScanDirSpec {
  dir: string;
  source: SkillSourceKind;
  sourceLabel: string;
  readonly: boolean;
  mount?: ExternalSkillMount;
  bundle?: PluginBundleDescriptor;
}

export class SkillRegistry {
  private readonly dataDir: string;
  private readonly homeDir: string;
  private readonly loadConfigFn?: () => unknown;
  private readonly saveConfigFn?: (config: SkillsConfig) => void;
  private readonly pluginBundles?: PluginBundleProvider;
  private memoryConfig: SkillsConfig;

  constructor(options: SkillRegistryOptions) {
    if (!options.dataDir || !options.dataDir.trim()) {
      throw validationError('SkillRegistry 需要非空 dataDir');
    }
    this.dataDir = path.resolve(options.dataDir);
    this.homeDir = path.resolve(options.homeDir ?? os.homedir());
    this.loadConfigFn = options.loadConfig;
    this.saveConfigFn = options.saveConfig;
    this.pluginBundles = options.pluginBundles;
    this.memoryConfig = createDefaultSkillsConfig();
  }

  getConfig(): SkillsConfig {
    if (this.loadConfigFn) {
      return normalizeSkillsConfig(this.loadConfigFn());
    }
    return structuredClone(this.memoryConfig);
  }

  updateConfig(
    patch: UpdateSkillsConfigInput,
    workspaceRoot?: string | null,
  ): SkillsOverviewSnapshot {
    const current = this.getConfig();
    const next = normalizeSkillsConfig({
      disabledSkillIds: patch.disabledSkillIds ?? current.disabledSkillIds,
      enabledMountedSkillIds: patch.enabledMountedSkillIds ?? current.enabledMountedSkillIds,
      disabledRuleIds: patch.disabledRuleIds ?? current.disabledRuleIds,
      autoDiscoverExternal: patch.autoDiscoverExternal
        ? { ...current.autoDiscoverExternal, ...patch.autoDiscoverExternal }
        : current.autoDiscoverExternal,
      mounts: patch.mounts ?? current.mounts,
    });
    if (this.saveConfigFn) {
      this.saveConfigFn(next);
    } else {
      this.memoryConfig = next;
    }
    return this.listOverview(workspaceRoot);
  }

  private resolveScanSpecs(
    workspaceRoot: string | null | undefined,
    config: SkillsConfig,
  ): ScanDirSpec[] {
    const specs: ScanDirSpec[] = [];
    const ws = typeof workspaceRoot === 'string' && workspaceRoot.trim() ? path.resolve(workspaceRoot) : null;

    if (ws) {
      specs.push({
        dir: path.join(ws, '.jiushililu', 'skills'),
        source: 'project',
        sourceLabel: skillSourceLabel('project'),
        readonly: false,
      });
      if (config.autoDiscoverExternal.projectAgents) {
        specs.push({
          dir: path.join(ws, '.agents', 'skills'),
          source: 'project-external',
          sourceLabel: t('errors.coreEcosystem.skillSourceAgentsProject'),
          readonly: true,
        });
      }
      if (config.autoDiscoverExternal.projectClaude) {
        specs.push({
          dir: path.join(ws, '.claude', 'skills'),
          source: 'project-external',
          sourceLabel: t('errors.coreEcosystem.skillSourceClaudeProject'),
          readonly: true,
        });
      }
    }

    specs.push({
      dir: path.join(this.dataDir, 'skills'),
      source: 'global',
      sourceLabel: skillSourceLabel('global'),
      readonly: false,
    });

    if (config.autoDiscoverExternal.globalAgents) {
      specs.push({
        dir: path.join(this.homeDir, '.agents', 'skills'),
        source: 'global-external',
        sourceLabel: t('errors.coreEcosystem.skillSourceAgentsGlobal'),
        readonly: true,
      });
    }

    for (const mount of config.mounts) {
      if (!mount.enabled) continue;
      specs.push({
        dir: mount.dirPath,
        source: 'mounted',
        sourceLabel: mount.label?.trim() || path.basename(mount.dirPath) || skillSourceLabel('mounted'),
        readonly: true,
        mount,
      });
    }

    if (this.pluginBundles) {
      for (const bundle of this.pluginBundles(ws)) {
        if (!bundle.provides.skillsDir) continue;
        const resolvedSkillsDir = resolvePluginAssetPath(bundle.dir, bundle.provides.skillsDir);
        if (!resolvedSkillsDir) continue;
        specs.push({
          dir: resolvedSkillsDir,
          source: 'mounted',
          sourceLabel: t('errors.coreEcosystem.sourcePlugin', { name: bundle.pluginName }),
          readonly: true,
          bundle,
        });
      }
    }

    return specs;
  }

  private scanDirectory(spec: ScanDirSpec, config: SkillsConfig): ScannedSkillRecord[] {
    const dirStat = safeLstat(spec.dir);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return [];
    }
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(spec.dir);
    } catch {
      return [];
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(spec.dir, { withFileTypes: true }).sort(compareDirEntries);
    } catch {
      return [];
    }

    const disabledSet = new Set(config.disabledSkillIds);
    const enabledMountedSet = new Set(config.enabledMountedSkillIds);
    const records: ScannedSkillRecord[] = [];

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const slug = entry.name;
      if (!SKILL_SLUG_REGEX.test(slug)) continue;

      const skillDir = path.join(spec.dir, slug);
      const skillDirStat = safeLstat(skillDir);
      if (!skillDirStat || skillDirStat.isSymbolicLink() || !skillDirStat.isDirectory()) continue;

      let skillDirReal: string;
      try {
        skillDirReal = fs.realpathSync(skillDir);
        if (!isWithinRealRoot(skillDirReal, rootReal)) continue;
      } catch {
        continue;
      }

      const skillFile = path.join(skillDir, 'SKILL.md');
      const fileStat = safeLstat(skillFile);
      if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
      if (fileStat.size > MAX_SKILL_FILE_BYTES) continue;

      try {
        const fileReal = fs.realpathSync(skillFile);
        if (!isWithinRealRoot(fileReal, rootReal)) continue;
        const raw = fs.readFileSync(skillFile, 'utf8');
        const parsed = parseSkillMarkdown(raw, slug);
        const id = spec.bundle
          ? namespacePluginId(spec.bundle.pluginId, slug)
          : `${spec.mount !== undefined ? `mounted:${spec.mount.id}` : spec.source}:${slug}`;
        const finalSlug = spec.bundle ? namespacePluginSlug(spec.bundle.pluginId, slug) : slug;
        const enabled = !disabledSet.has(id);
        const exposedInPrompt = spec.bundle
          ? enabled
          : spec.source === 'mounted'
            ? enabled &&
              (spec.mount?.indexMode === 'exposed' || enabledMountedSet.has(id))
            : enabled;

        records.push({
          entry: {
            id,
            slug: finalSlug,
            name: parsed.name,
            description: parsed.description,
            category: parsed.category,
            source: spec.source,
            sourceLabel: spec.sourceLabel,
            filePath: skillFile,
            enabled,
            exposedInPrompt,
            readonly: spec.readonly,
            hasExecutableScripts: hasNonEmptyScriptsDir(skillDir, rootReal),
            overridesSource: null,
            shadowedBy: null,
            tags: parsed.tags,
          },
          body: parsed.body,
          resourceFiles: collectResourceFiles(skillDir, rootReal),
        });
      } catch {
        // 单个技能文件损坏时跳过，不影响其他技能扫描
      }
    }

    return records;
  }

  private scanAll(workspaceRoot?: string | null): {
    config: SkillsConfig;
    records: ScannedSkillRecord[];
  } {
    const config = this.getConfig();
    const disabledSet = new Set(config.disabledSkillIds);
    const specs = this.resolveScanSpecs(workspaceRoot, config);

    const allRecords: ScannedSkillRecord[] = [];
    for (const spec of specs) {
      allRecords.push(...this.scanDirectory(spec, config));
    }

    for (const builtin of BUILTIN_SKILLS as readonly BuiltinSkillDefinition[]) {
      const id = `builtin:${builtin.slug}`;
      const enabled = !disabledSet.has(id);
      allRecords.push({
        entry: {
          id,
          slug: builtin.slug,
          name: builtin.name,
          description: builtin.description,
          category: builtin.category,
          source: 'builtin',
          sourceLabel: skillSourceLabel('builtin'),
          filePath: null,
          enabled,
          exposedInPrompt: enabled,
          readonly: true,
          hasExecutableScripts: false,
          overridesSource: null,
          shadowedBy: null,
          tags: [...builtin.tags],
        },
        body: builtin.body,
        resourceFiles: [],
      });
    }

    // 按优先级降序计算 overridesSource / shadowedBy
    const bySlug = new Map<string, ScannedSkillRecord[]>();
    for (const rec of allRecords) {
      const group = bySlug.get(rec.entry.slug) ?? [];
      group.push(rec);
      bySlug.set(rec.entry.slug, group);
    }

    const skillPriority = (entry: SkillEntry): number =>
      entry.id.startsWith('plugin:') ? 5 : SOURCE_PRIORITY[entry.source] * 10;

    const compareSkills = (a: ScannedSkillRecord, b: ScannedSkillRecord) =>
      skillPriority(b.entry) - skillPriority(a.entry) || compareNames(a.entry.id, b.entry.id) ||
      compareNames((a.entry.filePath ?? '').split(path.sep).join('/'), (b.entry.filePath ?? '').split(path.sep).join('/'));
    for (const group of bySlug.values()) {
      group.sort(compareSkills);
      const winner = group[0];
      if (!winner) continue;
      if (group.length > 1) {
        winner.entry.overridesSource = group[1]!.entry.source;
        for (let i = 1; i < group.length; i += 1) {
          group[i]!.entry.shadowedBy = winner.entry.source;
          group[i]!.entry.exposedInPrompt = false;
        }
      }
    }

    return { config, records: allRecords.sort(compareSkills) };
  }

  listOverview(workspaceRoot?: string | null): SkillsOverviewSnapshot {
    const { config, records } = this.scanAll(workspaceRoot);
    const skills = records.map((r) => r.entry);
    const effectiveSkillCount = skills.filter((s) => s.enabled && s.shadowedBy === null).length;

    return {
      skills,
      rules: [],
      config,
      workspaceRoot: workspaceRoot ? path.resolve(workspaceRoot) : null,
      effectiveSkillCount,
      effectiveRuleCount: 0,
    };
  }

  readSkillContent(skillIdOrSlug: string, workspaceRoot?: string | null): SkillDetail | null {
    const query = skillIdOrSlug.trim();
    if (!query) return null;
    const { records } = this.scanAll(workspaceRoot);

    const exact = records.find((r) => r.entry.id === query);
    if (exact) {
      return {
        entry: exact.entry,
        body: exact.body,
        resourceFiles: exact.resourceFiles,
      };
    }

    const bySlug =
      records.find((r) => r.entry.slug === query && r.entry.shadowedBy === null) ??
      records.find((r) => r.entry.slug === query);
    if (!bySlug) return null;
    return {
      entry: bySlug.entry,
      body: bySlug.body,
      resourceFiles: bySlug.resourceFiles,
    };
  }

  activateSkill(nameOrSlug: string, workspaceRoot?: string | null): SkillDetail | null {
    const detail = this.readSkillContent(nameOrSlug, workspaceRoot);
    if (!detail || !detail.entry.enabled) {
      return null;
    }
    return detail;
  }

  listPromptExposedSkills(workspaceRoot?: string | null): SkillEntry[] {
    const { records } = this.scanAll(workspaceRoot);
    return records
      .map((r) => r.entry)
      .filter((s) => s.shadowedBy === null && s.enabled && s.exposedInPrompt);
  }

  listAvailableSkills(workspaceRoot?: string | null): SkillEntry[] {
    const { records } = this.scanAll(workspaceRoot);
    return records
      .map((r) => r.entry)
      .filter((s) => s.shadowedBy === null && s.enabled);
  }

  searchSkills(query: string, workspaceRoot?: string | null): SkillEntry[] {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const active = this.listAvailableSkills(workspaceRoot);
    if (tokens.length === 0) return active;

    return active.filter((skill) => {
      const haystack = [
        skill.slug,
        skill.name,
        skill.description,
        ...skill.tags,
      ]
        .join(' ')
        .toLowerCase();
      return tokens.every((t) => haystack.includes(t));
    });
  }

  private resolveWritableScopeDir(
    scope: 'project' | 'global',
    workspaceRoot?: string | null,
  ): { root: string; dir: string } {
    if (scope === 'global') {
      return {
        root: this.dataDir,
        dir: path.join(this.dataDir, 'skills'),
      };
    }
    const ws = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
    if (!ws) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillWorkspace'));
    }
    const resolvedWs = path.resolve(ws);
    return {
      root: resolvedWs,
      dir: path.join(resolvedWs, '.jiushililu', 'skills'),
    };
  }

  previewSaveSkill(input: SaveSkillInput): {
    slug: string;
    skillDir: string;
    filePath: string;
    content: string;
  } {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillNameRequired'));
    }
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    if (!description) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillDescriptionRequired'));
    }
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    if (!body) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillBodyRequired'));
    }

    const { root, dir } = this.resolveWritableScopeDir(input.scope, input.workspaceRoot);

    const existingSlugs = new Set<string>();
    if (fs.existsSync(dir)) {
      for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort(compareDirEntries)) {
        if (item.isDirectory()) existingSlugs.add(item.name);
      }
    }

    let slug: string;
    if (typeof input.slug === 'string' && input.slug.trim()) {
      slug = input.slug.trim();
      if (!SKILL_SLUG_REGEX.test(slug)) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillIdFormat', { slug }));
      }
    } else {
      slug = generateSlugFromName(name, existingSlugs);
    }

    const skillDir = path.resolve(dir, slug);
    const dirPrefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    if (!skillDir.startsWith(dirPrefix)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillPathOutside', { slug }));
    }

    for (const candidate of [
      ...(input.scope === 'project' ? [path.join(root, '.jiushililu')] : []),
      dir,
      skillDir,
    ]) {
      const stat = safeLstat(candidate);
      if (stat && stat.isSymbolicLink()) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillDirectorySymlink'));
      }
    }

    const filePath = path.join(skillDir, 'SKILL.md');
    const fileStat = safeLstat(filePath);
    if (fileStat && fileStat.isSymbolicLink()) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillFileSymlink'));
    }

    const content = serializeSkillMarkdown({
      name,
      description,
      body,
      tags: input.tags,
    });

    return { slug, skillDir, filePath, content };
  }

  saveSkill(input: SaveSkillInput): SkillEntry {
    const rawOriginalSlug = input.originalSlug;
    const originalSlug =
      typeof rawOriginalSlug === 'string' && rawOriginalSlug.trim()
        ? rawOriginalSlug.trim()
        : null;
    if (rawOriginalSlug && originalSlug && !SKILL_SLUG_REGEX.test(originalSlug)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillOriginalId', { originalSlug: rawOriginalSlug }));
    }

    const preview = this.previewSaveSkill(input);
    const { slug, skillDir, filePath, content } = preview;

    if (originalSlug && originalSlug !== slug) {
      const { dir } = this.resolveWritableScopeDir(input.scope, input.workspaceRoot);
      const oldSkillDir = path.resolve(dir, originalSlug);
      const dirPrefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
      if (!oldSkillDir.startsWith(dirPrefix)) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillOriginalPathOutside', { originalSlug }));
      }
      const oldStat = safeLstat(oldSkillDir);
      if (oldStat && oldStat.isSymbolicLink()) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillOriginalSymlink'));
      }
      const targetStat = safeLstat(skillDir);
      if (targetStat) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillIdExists', { slug }));
      }
      if (oldStat) {
        if (!oldStat.isDirectory()) {
          throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillOriginalDirectory'));
        }
        fs.renameSync(oldSkillDir, skillDir);
      }
    }

    fs.mkdirSync(skillDir, { recursive: true });
    const tmpPath = path.join(skillDir, `.SKILL.${process.pid}.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }

    if (originalSlug && originalSlug !== slug) {
      const oldId = `${input.scope}:${originalSlug}`;
      const newId = `${input.scope}:${slug}`;
      const config = this.getConfig();
      if (config.disabledSkillIds.includes(oldId)) {
        const nextDisabled = [...new Set(config.disabledSkillIds.map((item) => (item === oldId ? newId : item)))];
        const nextConfig: SkillsConfig = { ...config, disabledSkillIds: nextDisabled };
        if (this.saveConfigFn) {
          this.saveConfigFn(nextConfig);
        } else {
          this.memoryConfig = nextConfig;
        }
      }
    }

    const id = `${input.scope}:${slug}`;
    const detail = this.readSkillContent(id, input.workspaceRoot);
    if (detail) {
      return detail.entry;
    }
    return {
      id,
      slug,
      name: input.name.trim(),
      description: input.description.trim(),
      category: 'custom',
      source: input.scope,
      sourceLabel: skillSourceLabel(input.scope),
      filePath,
      enabled: true,
      exposedInPrompt: true,
      readonly: false,
      hasExecutableScripts: false,
      overridesSource: null,
      shadowedBy: null,
      tags: normalizeStringArray(input.tags),
    };
  }

  deleteSkill(input: DeleteSkillInput): { deleted: boolean } {
    const slug = typeof input.slug === 'string' ? input.slug.trim() : '';
    if (!SKILL_SLUG_REGEX.test(slug)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillId', { slug: input.slug }));
    }
    if (input.scope !== 'project' && input.scope !== 'global') {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillDeleteScope'));
    }

    const { dir } = this.resolveWritableScopeDir(input.scope, input.workspaceRoot);
    const skillDir = path.resolve(dir, slug);
    const dirPrefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    if (!skillDir.startsWith(dirPrefix)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillPathOutside', { slug }));
    }

    const stat = safeLstat(skillDir);
    if (!stat) {
      return { deleted: false };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.skillDeleteDirectory'));
    }

    fs.rmSync(skillDir, { recursive: true, force: true });
    return { deleted: true };
  }
}
