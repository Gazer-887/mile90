import { t, translate } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CommandSourceKind,
  CommandsAutoDiscoverConfig,
  CommandsConfig,
  CommandsOverviewSnapshot,
  DeleteCommandInput,
  ResolveSlashCommandResult,
  SaveCommandInput,
  SlashCommandDetail,
  SlashCommandEntry,
  UpdateCommandsConfigInput,
} from '../../shared/contracts.js';
import { localizedValidationError } from '../errors.js';
import {
  namespacePluginId,
  namespacePluginSlug,
  resolvePluginAssetPath,
  type PluginBundleDescriptor,
  type PluginBundleProvider,
} from '../plugins/bundle-bridge.js';
import type { SkillRegistry } from '../skills/skill-registry.js';
import { BUILTIN_COMMANDS } from './builtin-commands.js';

export const COMMANDS_CONFIG_APP_STATE_KEY = 'commands.config.v1';
export const COMMAND_NAME_REGEX = /^[a-z0-9\u4e00-\u9fff][a-z0-9\u4e00-\u9fff_-]{0,63}$/;
const MAX_COMMAND_FILE_BYTES = 256 * 1024;
const MAX_CLAUDE_SUBDIR_DEPTH = 2;

const BUILTIN_COMMAND_SET = new Set(BUILTIN_COMMANDS.map((item) => item.command));

function commandSourceLabel(source: CommandSourceKind): string {
  const keys = {
    builtin: 'errors.coreEcosystem.commandSourceBuiltin',
    project: 'errors.coreEcosystem.commandSourceProject',
    'project-external': 'errors.coreEcosystem.sourceProjectExternal',
    global: 'errors.coreEcosystem.commandSourceGlobal',
    skill: 'errors.coreEcosystem.commandSourceSkill',
    mcp: 'errors.coreEcosystem.commandSourceServer',
  } as const;
  return t(keys[source]);
}

const SOURCE_PRIORITY: Record<CommandSourceKind, number> = {
  builtin: 5,
  project: 4,
  'project-external': 3,
  global: 2,
  skill: 1,
  mcp: 0,
};

export interface CommandRegistryOptions {
  dataDir: string;
  skillRegistry?: SkillRegistry | null;
  loadConfig?: () => unknown;
  saveConfig?: (config: CommandsConfig) => void;
  pluginBundles?: PluginBundleProvider;
}

export function createDefaultCommandsConfig(): CommandsConfig {
  return {
    disabledCommandIds: [],
    autoDiscoverExternal: {
      projectClaudeCommands: true,
    },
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

function normalizeAutoDiscover(raw: unknown): CommandsAutoDiscoverConfig {
  const defaults = createDefaultCommandsConfig().autoDiscoverExternal;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  return {
    projectClaudeCommands:
      typeof obj.projectClaudeCommands === 'boolean'
        ? obj.projectClaudeCommands
        : defaults.projectClaudeCommands,
  };
}

export function normalizeCommandsConfig(raw: unknown): CommandsConfig {
  const defaults = createDefaultCommandsConfig();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  return {
    disabledCommandIds: normalizeStringArray(obj.disabledCommandIds),
    autoDiscoverExternal: normalizeAutoDiscover(obj.autoDiscoverExternal),
  };
}

export function normalizeCommandName(raw: string): string {
  return raw.trim().replace(/^\/+/, '').toLowerCase();
}

export function parseSlashInput(rawText: string): { command: string; args: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }
  const match = trimmed.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
  if (!match) {
    return null;
  }
  const rawToken = match[1];
  if (!rawToken || rawToken.includes('/')) {
    return null;
  }
  const command = normalizeCommandName(rawToken);
  if (!command) {
    return null;
  }
  return {
    command,
    args: match[2] ?? '',
  };
}

function parsePositionalArgs(args: string): string[] {
  const tokens: string[] = [];
  const trimmed = args.trim();
  if (!trimmed) return tokens;

  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) {
        current += trimmed[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

export function expandCommandTemplate(template: string, args: string): string {
  const trimmedArgs = args.trim();
  const hasArgumentsPlaceholder = /\$ARGUMENTS\b/.test(template);
  const hasPositionalPlaceholder = /\$[1-9](?![0-9])/.test(template);
  const positional = hasPositionalPlaceholder ? parsePositionalArgs(trimmedArgs) : [];

  let expanded = template.replace(/\$ARGUMENTS\b/g, () => trimmedArgs);
  expanded = expanded.replace(/\$([1-9])(?![0-9])/g, (_m, digit: string) => {
    const idx = Number(digit) - 1;
    return positional[idx] ?? '';
  });

  if (!hasArgumentsPlaceholder && !hasPositionalPlaceholder && trimmedArgs.length > 0) {
    const base = expanded.trimEnd();
    return base ? `${base}\n\n${trimmedArgs}` : trimmedArgs;
  }
  return expanded.trim();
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

export function parseCommandMarkdown(
  raw: string,
  fallbackCommand: string,
): {
  title: string;
  description: string;
  argumentHint: string | null;
  body: string;
} {
  const clean = stripBom(raw).replace(/\r\n/g, '\n');
  let title = '';
  let description = '';
  let argumentHint: string | null = null;
  let body = clean.trim();

  const fmMatch = clean.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n([\s\S]*))?$/);
  if (fmMatch) {
    const fmBlock = fmMatch[1] ?? '';
    body = (fmMatch[2] ?? '').trim();

    for (const line of fmBlock.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const val = trimmed.slice(colonIdx + 1).trim();
      if (key === 'title' || (key === 'name' && !title)) {
        title = parseYamlScalar(val);
      } else if (key === 'description') {
        description = parseYamlScalar(val);
      } else if (key === 'argument-hint' || key === 'argumentHint') {
        const parsed = parseYamlScalar(val).trim();
        argumentHint = parsed ? parsed : null;
      }
    }
  }

  if (!title) {
    const headingMatch = body.match(/^#\s+(.+)$/m);
    title = headingMatch?.[1]?.trim() || fallbackCommand;
  }

  if (!description) {
    const firstPara = body
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .find((p) => p && !p.startsWith('#'));
    description = firstPara ? firstPara.replace(/\s+/g, ' ').slice(0, 160) : title;
  }

  return { title, description, argumentHint, body };
}

function formatYamlString(value: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(value) && value !== 'true' && value !== 'false' && value !== 'null') {
    return value;
  }
  return JSON.stringify(value);
}

export function serializeCommandMarkdown(input: {
  title: string;
  description: string;
  argumentHint?: string | null;
  body: string;
}): string {
  const lines = [
    '---',
    `title: ${formatYamlString(input.title.trim())}`,
    `description: ${formatYamlString(input.description.trim())}`,
  ];
  const hint = typeof input.argumentHint === 'string' ? input.argumentHint.trim() : '';
  if (hint) {
    lines.push(`argument-hint: ${formatYamlString(hint)}`);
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

interface ScannedCommandRecord {
  entry: SlashCommandEntry;
  body: string;
}

function readMarkdownCommandFile(
  filePath: string,
  rootReal: string,
  commandName: string,
  source: CommandSourceKind,
  readonly: boolean,
): ScannedCommandRecord | null {
  const stat = safeLstat(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  if (stat.size > MAX_COMMAND_FILE_BYTES) {
    return null;
  }
  let fileReal: string;
  try {
    fileReal = fs.realpathSync(filePath);
  } catch {
    return null;
  }
  if (!isWithinRealRoot(fileReal, rootReal)) {
    return null;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(fileReal, 'utf8');
  } catch {
    return null;
  }
  const parsed = parseCommandMarkdown(raw, commandName);
  if (!parsed.body.trim()) {
    return null;
  }

  return {
    entry: {
      id: `${source}:${commandName}`,
      command: commandName,
      title: parsed.title,
      description: parsed.description,
      argumentHint: parsed.argumentHint,
      source,
      sourceLabel: commandSourceLabel(source),
      executionKind: 'prompt',
      actionId: null,
      skillSlug: null,
      filePath: fileReal,
      enabled: true,
      readonly,
      overridesSource: null,
      shadowedBy: null,
    },
    body: parsed.body,
  };
}

function scanFlatCommandsDir(
  dirPath: string,
  source: 'project' | 'global',
): ScannedCommandRecord[] {
  const dirStat = safeLstat(dirPath);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(dirPath);
  } catch {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootReal, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: ScannedCommandRecord[] = [];
  for (const item of entries) {
    if (item.isSymbolicLink() || !item.isFile()) continue;
    if (!item.name.toLowerCase().endsWith('.md')) continue;
    const baseName = item.name.slice(0, -3);
    const commandName = normalizeCommandName(baseName);
    if (!COMMAND_NAME_REGEX.test(commandName)) continue;

    const record = readMarkdownCommandFile(
      path.join(rootReal, item.name),
      rootReal,
      commandName,
      source,
      false,
    );
    if (record) {
      results.push(record);
    }
  }
  return results;
}

function scanClaudeCommandsDir(dirPath: string): ScannedCommandRecord[] {
  const dirStat = safeLstat(dirPath);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(dirPath);
  } catch {
    return [];
  }

  const results: ScannedCommandRecord[] = [];
  const walk = (currentDir: string, prefixParts: string[], depth: number): void => {
    if (depth > MAX_CLAUDE_SUBDIR_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const item of entries) {
      if (item.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, item.name);
      try {
        const real = fs.realpathSync(fullPath);
        if (!isWithinRealRoot(real, rootReal)) continue;
      } catch {
        continue;
      }

      if (item.isDirectory()) {
        if (depth >= MAX_CLAUDE_SUBDIR_DEPTH) continue;
        const segment = normalizeCommandName(item.name);
        if (!COMMAND_NAME_REGEX.test(segment)) continue;
        walk(fullPath, [...prefixParts, segment], depth + 1);
      } else if (item.isFile() && item.name.toLowerCase().endsWith('.md')) {
        const baseSegment = normalizeCommandName(item.name.slice(0, -3));
        if (!COMMAND_NAME_REGEX.test(baseSegment)) continue;
        const commandName = [...prefixParts, baseSegment].join(':');
        if (commandName.length > 96) continue;
        const record = readMarkdownCommandFile(
          fullPath,
          rootReal,
          commandName,
          'project-external',
          true,
        );
        if (record) {
          results.push(record);
        }
      }
    }
  };

  walk(rootReal, [], 0);
  return results;
}

function scanPluginCommandsDir(
  dirPath: string,
  bundle: PluginBundleDescriptor,
): ScannedCommandRecord[] {
  const dirStat = safeLstat(dirPath);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(dirPath);
  } catch {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootReal, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: ScannedCommandRecord[] = [];
  for (const item of entries) {
    if (item.isSymbolicLink() || !item.isFile()) continue;
    if (!item.name.toLowerCase().endsWith('.md')) continue;
    const rawCmd = item.name.slice(0, -3).trim();
    if (!rawCmd) continue;
    const commandName = namespacePluginSlug(bundle.pluginId, rawCmd);
    if (!COMMAND_NAME_REGEX.test(commandName)) continue;

    const record = readMarkdownCommandFile(
      path.join(rootReal, item.name),
      rootReal,
      commandName,
      'project-external',
      true,
    );
    if (record) {
      record.entry.id = namespacePluginId(bundle.pluginId, rawCmd);
      record.entry.sourceLabel = t('errors.coreEcosystem.sourcePlugin', { name: bundle.pluginName });
      results.push(record);
    }
  }
  return results;
}

export class CommandRegistry {
  private readonly dataDir: string;
  private readonly skillRegistry: SkillRegistry | null;
  private readonly loadConfig?: () => unknown;
  private readonly saveConfig?: (config: CommandsConfig) => void;
  private readonly pluginBundles?: PluginBundleProvider;
  private cachedConfig: CommandsConfig | null = null;

  constructor(options: CommandRegistryOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.skillRegistry = options.skillRegistry ?? null;
    this.loadConfig = options.loadConfig;
    this.saveConfig = options.saveConfig;
    this.pluginBundles = options.pluginBundles;
  }

  getConfig(): CommandsConfig {
    if (this.cachedConfig) {
      return this.cachedConfig;
    }
    const raw = this.loadConfig?.();
    this.cachedConfig = normalizeCommandsConfig(raw);
    return this.cachedConfig;
  }

  updateConfig(
    patch: UpdateCommandsConfigInput,
    workspaceRoot?: string | null,
  ): CommandsOverviewSnapshot {
    const current = this.getConfig();
    const next: CommandsConfig = normalizeCommandsConfig({
      disabledCommandIds:
        patch.disabledCommandIds !== undefined
          ? patch.disabledCommandIds
          : current.disabledCommandIds,
      autoDiscoverExternal:
        patch.autoDiscoverExternal !== undefined
          ? {
              ...current.autoDiscoverExternal,
              ...patch.autoDiscoverExternal,
            }
          : current.autoDiscoverExternal,
    });
    this.cachedConfig = next;
    this.saveConfig?.(next);
    return this.listOverview(workspaceRoot ?? null);
  }

  private collectAllRecords(workspaceRoot?: string | null): ScannedCommandRecord[] {
    const config = this.getConfig();
    const disabledSet = new Set(config.disabledCommandIds);
    const records: ScannedCommandRecord[] = [];

    for (const def of BUILTIN_COMMANDS) {
      records.push({
        entry: {
          id: `builtin:${def.command}`,
          command: def.command,
          title: def.title,
          description: def.description,
          argumentHint: def.argumentHint,
          source: 'builtin',
          sourceLabel: commandSourceLabel('builtin'),
          executionKind: 'action',
          actionId: def.actionId,
          skillSlug: null,
          filePath: null,
          enabled: true,
          readonly: true,
          overridesSource: null,
          shadowedBy: null,
        },
        body: def.body,
      });
    }

    const ws = typeof workspaceRoot === 'string' && workspaceRoot.trim() ? path.resolve(workspaceRoot) : null;
    if (ws) {
      records.push(...scanFlatCommandsDir(path.join(ws, '.jiushililu', 'commands'), 'project'));
      if (config.autoDiscoverExternal.projectClaudeCommands) {
        records.push(...scanClaudeCommandsDir(path.join(ws, '.claude', 'commands')));
      }
    }

    records.push(...scanFlatCommandsDir(path.join(this.dataDir, 'commands'), 'global'));

    if (this.pluginBundles) {
      for (const bundle of this.pluginBundles(ws)) {
        if (!bundle.provides.commandsDir) continue;
        const resolvedDir = resolvePluginAssetPath(bundle.dir, bundle.provides.commandsDir);
        if (!resolvedDir) continue;
        records.push(...scanPluginCommandsDir(resolvedDir, bundle));
      }
    }

    if (this.skillRegistry) {
      const skills = this.skillRegistry.listAvailableSkills(ws);
      for (const skill of skills) {
        const commandName = normalizeCommandName(skill.slug);
        if (!commandName) continue;
        records.push({
          entry: {
            id: `skill:${skill.slug}`,
            command: commandName,
            title: skill.name,
            description: skill.description,
            argumentHint: null,
            source: 'skill',
            sourceLabel: commandSourceLabel('skill'),
            executionKind: 'skill',
            actionId: null,
            skillSlug: skill.slug,
            filePath: skill.filePath,
            enabled: true,
            readonly: true,
            overridesSource: null,
            shadowedBy: null,
          },
          body: '',
        });
      }
    }

    // S31：插件斜杠命令在归一化发生同组冲突时，为冲突条目附加确定性短后缀消歧，保证互不覆盖且均可独立调用
    const pluginCmdGroups = new Map<string, ScannedCommandRecord[]>();
    for (const rec of records) {
      if (!rec.entry.id.startsWith('plugin:')) continue;
      const g = pluginCmdGroups.get(rec.entry.command) ?? [];
      g.push(rec);
      pluginCmdGroups.set(rec.entry.command, g);
    }
    const usedCommandNames = new Set(records.map((r) => r.entry.command));
    for (const [baseCmd, group] of pluginCmdGroups.entries()) {
      if (group.length <= 1) continue;
      group.sort((a, b) => a.entry.id.localeCompare(b.entry.id));
      for (const rec of group) {
        const digest = crypto
          .createHash('sha1')
          .update(`${rec.entry.id}|${rec.entry.filePath ?? ''}`)
          .digest('hex')
          .slice(0, 6);
        let candidate = `${baseCmd.slice(0, 57).replace(/[-_]+$/, '')}-${digest}`;
        let seq = 2;
        while (usedCommandNames.has(candidate)) {
          const suffix = `-${digest}-${seq}`;
          candidate = `${baseCmd.slice(0, Math.max(1, 64 - suffix.length)).replace(/[-_]+$/, '')}${suffix}`;
          seq += 1;
        }
        rec.entry.command = candidate;
        usedCommandNames.add(candidate);
      }
    }

    const byCommand = new Map<string, ScannedCommandRecord[]>();
    for (const rec of records) {
      const group = byCommand.get(rec.entry.command) ?? [];
      group.push(rec);
      byCommand.set(rec.entry.command, group);
    }

    const commandPriority = (entry: SlashCommandEntry): number =>
      entry.id.startsWith('plugin:') ? 0.5 : SOURCE_PRIORITY[entry.source];

    const resolved: ScannedCommandRecord[] = [];
    for (const group of byCommand.values()) {
      group.sort((a, b) => commandPriority(b.entry) - commandPriority(a.entry));
      const winner = group[0]!;
      for (let i = 0; i < group.length; i += 1) {
        const item = group[i]!;
        item.entry.enabled = !disabledSet.has(item.entry.id);
        if (i === 0) {
          item.entry.shadowedBy = null;
          item.entry.overridesSource = group.length > 1 ? group[1]!.entry.source : null;
        } else {
          item.entry.shadowedBy = winner.entry.source;
          item.entry.overridesSource = null;
        }
        resolved.push(item);
      }
    }

    resolved.sort((a, b) => {
      const prioDiff = SOURCE_PRIORITY[b.entry.source] - SOURCE_PRIORITY[a.entry.source];
      if (prioDiff !== 0) return prioDiff;
      return a.entry.command.localeCompare(b.entry.command, 'zh-CN');
    });

    return resolved;
  }

  listOverview(workspaceRoot?: string | null): CommandsOverviewSnapshot {
    const ws = typeof workspaceRoot === 'string' && workspaceRoot.trim() ? path.resolve(workspaceRoot) : null;
    const records = this.collectAllRecords(ws);
    const commands = records.map((r) => r.entry);

    return {
      commands,
      config: this.getConfig(),
      workspaceRoot: ws,
      effectiveCommandCount: commands.filter((c) => c.shadowedBy === null && c.enabled).length,
      customCommandCount: commands.filter(
        (c) => c.source === 'project' || c.source === 'project-external' || c.source === 'global',
      ).length,
      skillCommandCount: commands.filter((c) => c.source === 'skill').length,
    };
  }

  readContent(commandId: string, workspaceRoot?: string | null): SlashCommandDetail | null {
    const trimmedId = typeof commandId === 'string' ? commandId.trim() : '';
    if (!trimmedId) return null;
    const records = this.collectAllRecords(workspaceRoot ?? null);
    const found = records.find((r) => r.entry.id === trimmedId);
    if (!found) return null;

    if (found.entry.source === 'skill' && found.entry.skillSlug && this.skillRegistry) {
      const skillDetail =
        this.skillRegistry.readSkillContent(found.entry.skillSlug, workspaceRoot ?? null) ??
        this.skillRegistry.activateSkill(found.entry.skillSlug, workspaceRoot ?? null);
      return {
        entry: found.entry,
        body: skillDetail?.body ?? '',
      };
    }

    return {
      entry: found.entry,
      body: found.body,
    };
  }

  private resolveWritableScopeDir(
    scope: 'project' | 'global',
    workspaceRoot?: string | null,
  ): { root: string; dir: string } {
    if (scope === 'global') {
      return {
        root: this.dataDir,
        dir: path.join(this.dataDir, 'commands'),
      };
    }
    const ws = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
    if (!ws) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandWorkspace'));
    }
    const resolvedWs = path.resolve(ws);
    return {
      root: resolvedWs,
      dir: path.join(resolvedWs, '.jiushililu', 'commands'),
    };
  }

  saveCommand(input: SaveCommandInput): SlashCommandEntry {
    const command = normalizeCommandName(typeof input.command === 'string' ? input.command : '');
    if (!COMMAND_NAME_REGEX.test(command)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandNameFormat', { command: input.command }));
    }
    if (BUILTIN_COMMAND_SET.has(command)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandReserved', { command }));
    }

    const description = typeof input.description === 'string' ? input.description.trim() : '';
    if (!description) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandDescription'));
    }
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    if (!body) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandBody'));
    }
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : command;
    const argumentHint =
      typeof input.argumentHint === 'string' && input.argumentHint.trim()
        ? input.argumentHint.trim()
        : null;

    let previousCommand: string | null = null;
    const rawPreviousCommand = input.previousCommand;
    if (typeof rawPreviousCommand === 'string' && rawPreviousCommand.trim()) {
      previousCommand = normalizeCommandName(rawPreviousCommand);
      if (!COMMAND_NAME_REGEX.test(previousCommand)) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandOriginalName', { previousCommand: rawPreviousCommand }));
      }
    }

    const { root, dir } = this.resolveWritableScopeDir(input.scope, input.workspaceRoot);

    for (const candidate of [
      ...(input.scope === 'project' ? [path.join(root, '.jiushililu')] : []),
      dir,
    ]) {
      const stat = safeLstat(candidate);
      if (stat && stat.isSymbolicLink()) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandDirectorySymlink'));
      }
    }

    const filePath = path.resolve(dir, `${command}.md`);
    const dirPrefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    if (!filePath.startsWith(dirPrefix)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandPathOutside', { command }));
    }
    const fileStat = safeLstat(filePath);
    if (fileStat && fileStat.isSymbolicLink()) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandFileSymlink'));
    }

    const content = serializeCommandMarkdown({
      title,
      description,
      argumentHint,
      body,
    });

    fs.mkdirSync(dir, { recursive: true });
    const rootReal = fs.realpathSync(root);
    const dirReal = fs.realpathSync(dir);
    if (!isWithinRealRoot(dirReal, rootReal)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandDirectoryEscape', { command }));
    }
    const tmpPath = path.join(dir, `.cmd.${process.pid}.${crypto.randomUUID()}.tmp`);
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

    if (previousCommand && previousCommand !== command) {
      const prevSameOnCaseInsensitiveFs =
        process.platform === 'win32' &&
        previousCommand.toLowerCase() === command.toLowerCase();
      if (!prevSameOnCaseInsensitiveFs) {
        const prevPath = path.resolve(dir, `${previousCommand}.md`);
        if (prevPath.startsWith(dirPrefix)) {
          const prevStat = safeLstat(prevPath);
          if (prevStat && !prevStat.isSymbolicLink() && prevStat.isFile()) {
            try {
              const dirReal = fs.realpathSync(dir);
              const prevReal = fs.realpathSync(prevPath);
              if (isWithinRealRoot(prevReal, dirReal)) {
                fs.unlinkSync(prevReal);
              }
            } catch {
              // ignore old file cleanup errors
            }
          }
        }
      }
    }

    const id = `${input.scope}:${command}`;
    const detail = this.readContent(id, input.workspaceRoot ?? null);
    if (detail) {
      return detail.entry;
    }
    return {
      id,
      command,
      title,
      description,
      argumentHint,
      source: input.scope,
      sourceLabel: commandSourceLabel(input.scope),
      executionKind: 'prompt',
      actionId: null,
      skillSlug: null,
      filePath,
      enabled: true,
      readonly: false,
      overridesSource: null,
      shadowedBy: null,
    };
  }

  deleteCommand(input: DeleteCommandInput): { deleted: boolean } {
    if (input.scope !== 'project' && input.scope !== 'global') {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandDeleteScope'));
    }
    const command = normalizeCommandName(typeof input.command === 'string' ? input.command : '');
    if (!COMMAND_NAME_REGEX.test(command)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandName', { command: input.command }));
    }

    const { dir } = this.resolveWritableScopeDir(input.scope, input.workspaceRoot);
    const dirStat = safeLstat(dir);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { deleted: false };
    }

    const filePath = path.resolve(dir, `${command}.md`);
    const dirPrefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    if (!filePath.startsWith(dirPrefix)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandPathOutside', { command }));
    }

    const stat = safeLstat(filePath);
    if (!stat) {
      return { deleted: false };
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandDeleteFile'));
    }

    const dirReal = fs.realpathSync(dir);
    const fileReal = fs.realpathSync(filePath);
    if (!isWithinRealRoot(fileReal, dirReal)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.commandFileEscape', { command }));
    }

    fs.unlinkSync(fileReal);
    return { deleted: true };
  }

  resolveInput(text: string, workspaceRoot?: string | null): ResolveSlashCommandResult {
    const parsed = parseSlashInput(text);
    if (!parsed) {
      return { matched: false };
    }

    const records = this.collectAllRecords(workspaceRoot ?? null);
    const target = records.find(
      (r) =>
        r.entry.command === parsed.command &&
        r.entry.shadowedBy === null &&
        r.entry.enabled,
    );
    if (!target) {
      return { matched: false };
    }

    const { entry, body } = target;
    if (entry.executionKind === 'action' && entry.actionId) {
      return {
        matched: true,
        kind: 'action',
        command: entry.command,
        title: entry.title,
        actionId: entry.actionId,
        args: parsed.args,
      };
    }

    if (entry.executionKind === 'skill' && entry.skillSlug) {
      return {
        matched: true,
        kind: 'skill',
        command: entry.command,
        title: entry.title,
        skillSlug: entry.skillSlug,
        skillName: entry.title,
        args: parsed.args,
        userText: parsed.args.trim(),
      };
    }

    return {
      matched: true,
      kind: 'prompt',
      command: entry.command,
      title: entry.title,
      args: parsed.args,
      expandedPrompt: expandCommandTemplate(body, parsed.args),
      source: entry.source,
    };
  }
}
