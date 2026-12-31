import { t, type TranslationKey } from '@shared/i18n';
import type {
  BuiltinCommandActionId,
  SlashCommandEntry,
} from '@shared/contracts';

export interface SlashTriggerMatch {
  query: string;
  matchLength: number;
}

export interface SlashTriggerRange {
  query: string;
  from: number;
  to: number;
}

export type SlashMenuGroupId = 'mode' | 'builtin' | 'custom' | 'skill' | 'mcp' | 'plugin';

export type SlashCommandTone = 'plan' | 'goal' | 'builtin' | 'skill' | 'mcp' | 'plugin' | 'custom';

export interface SlashMenuGroup {
  id: SlashMenuGroupId;
  label: string;
  items: SlashCommandEntry[];
}

export interface SlashCommandMenuModel {
  groups: SlashMenuGroup[];
  flatOptions: SlashCommandEntry[];
}

export interface SlashSelectBehavior {
  mode: 'insert';
  insertText: string;
}

const SLASH_TRIGGER_RE = /(?:^|\s)\/([\p{L}\p{N}_.:-]*)$/u;

const CHAT_BUILTIN_ACTIONS = new Set<BuiltinCommandActionId>([
  'toggle_plan', 'set_goal', 'compact_session', 'new_session', 'open_btw', 'open_team', 'open_external_cli',
]);

export function isChatSlashCommand(entry: SlashCommandEntry): boolean {
  return entry.source !== 'builtin' || Boolean(entry.actionId && CHAT_BUILTIN_ACTIONS.has(entry.actionId));
}

const ASCII_SLASH_BODY_RE = /^([a-zA-Z][a-zA-Z0-9_.:-]*)(?=$|\s|[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF])/u;
const UNICODE_SLASH_BODY_RE = /^([\p{L}\p{N}_.:-]+)(?=$|\s)/u;
const CJK_OR_FULLWIDTH_RE = /^[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/u;

function collectNonAsciiKnownCommands(
  knownCommands?: Iterable<string> | ReadonlyMap<string, unknown> | null,
): string[] {
  if (!knownCommands) return [];
  const raw = knownCommands instanceof Map ? knownCommands.keys() : knownCommands;
  const unique = new Set<string>();
  for (const item of raw) {
    const normalized = String(item).trim().replace(/^\/+/, '').toLowerCase();
    if (normalized && /[^\x20-\x7E]/u.test(normalized)) {
      unique.add(normalized);
    }
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

/**
 * 解析文本中的内联斜杠命令 token：
 * - 维持前置边界 `(^|\s)`，不误伤 `https://a.com/goal`、`src/goal/x.ts` 等 URL 或路径；
 * - ASCII 命令词允许紧贴行尾、空白或中文/全角标点（如 `/goal建立一个goal`、`/plan帮我`），
 *   但绝不截断连续 ASCII 词（如 `/goal123`、`/goalfoo`）或 Unix 路径（如 `/usr/local`）；
 * - 若传入已知命令表，非 ASCII（中文等）自定义命令优先按最长精确前缀匹配。
 */
export function inlineSlashTokens(
  text: string,
  knownCommands?: Iterable<string> | ReadonlyMap<string, unknown> | null,
): { from: number; to: number; command: string }[] {
  const nonAsciiKnown = collectNonAsciiKnownCommands(knownCommands);
  const tokens: { from: number; to: number; command: string }[] = [];
  for (const match of text.matchAll(/(^|\s)\//gu)) {
    const from = match.index + match[1]!.length;
    const rest = text.slice(from + 1);
    if (!rest) continue;

    let matchedCmd: string | null = null;
    // 高亮与退格删除都按原文长度定边界：小写化可能改变长度（如 İ → i̇），
    // 用小写后的命令名长度算 to 会让装饰范围与「看着高亮」错位。
    let matchedRaw = '';
    if (nonAsciiKnown.length > 0) {
      const lowerRest = rest.toLowerCase();
      for (const candidate of nonAsciiKnown) {
        if (!lowerRest.startsWith(candidate)) continue;
        const rawPrefix = rest.slice(0, candidate.length);
        const nextChar = rest.slice(rawPrefix.length, rawPrefix.length + 1);
        if (!nextChar || /\s/u.test(nextChar) || CJK_OR_FULLWIDTH_RE.test(nextChar)) {
          matchedCmd = candidate;
          matchedRaw = rawPrefix;
          break;
        }
      }
    }
    if (!matchedCmd) {
      const ascii = ASCII_SLASH_BODY_RE.exec(rest);
      if (ascii) {
        matchedCmd = ascii[1]!.toLowerCase();
        matchedRaw = ascii[1]!;
      }
    }
    if (!matchedCmd) {
      const unicode = UNICODE_SLASH_BODY_RE.exec(rest);
      if (unicode) {
        matchedCmd = unicode[1]!.toLowerCase();
        matchedRaw = unicode[1]!;
      }
    }
    if (!matchedCmd) continue;
    tokens.push({
      from,
      to: from + 1 + matchedRaw.length,
      command: matchedCmd,
    });
  }
  return tokens;
}

const GROUP_META = [
  { id: 'mode', label: 'chat.slashGroupMode' },
  { id: 'builtin', label: 'chat.slashGroupBuiltin' },
  { id: 'custom', label: 'chat.slashGroupCustom' },
  { id: 'skill', label: 'chat.slashGroupSkill' },
  { id: 'mcp', label: 'chat.slashGroupMcp' },
  { id: 'plugin', label: 'chat.slashGroupPlugin' },
] as const satisfies ReadonlyArray<{ id: SlashMenuGroupId; label: TranslationKey }>;

const BUILTIN_FALLBACK_COMMANDS = new Set([
  'compact', 'clear', 'btw', 'team', 'ext', 'model', 'review', 'help', 'guide', 'skills', 'mcp', 'commands',
]);

export function resolveSlashCommandTone(
  entry: Pick<SlashCommandEntry, 'id' | 'command' | 'source' | 'actionId'>,
): SlashCommandTone {
  const normalized = entry.command.trim().toLowerCase();
  if (entry.actionId === 'toggle_plan' || (entry.source === 'builtin' && normalized === 'plan')) {
    return 'plan';
  }
  if (entry.actionId === 'set_goal' || (entry.source === 'builtin' && normalized === 'goal')) {
    return 'goal';
  }
  if (entry.id.startsWith('plugin:')) return 'plugin';
  if (entry.source === 'skill') return 'skill';
  if (entry.source === 'mcp') return 'mcp';
  if (entry.source === 'builtin') return 'builtin';
  return 'custom';
}

export function resolveSlashCommandToneByName(
  rawCommand: string,
  toneMap?: ReadonlyMap<string, SlashCommandTone> | null,
): SlashCommandTone {
  const normalized = rawCommand.trim().replace(/^\/+/, '').toLowerCase();
  const mapped = toneMap?.get(normalized);
  if (mapped) return mapped;
  if (normalized === 'plan') return 'plan';
  if (normalized === 'goal') return 'goal';
  if (BUILTIN_FALLBACK_COMMANDS.has(normalized)) return 'builtin';
  if (normalized.startsWith('mcp:')) return 'mcp';
  return 'custom';
}

export function buildSlashCommandToneMap(
  entries: readonly SlashCommandEntry[],
): Map<string, SlashCommandTone> {
  const map = new Map<string, SlashCommandTone>();
  for (const entry of entries) {
    if (!entry.enabled || entry.shadowedBy !== null) continue;
    map.set(entry.command.toLowerCase(), resolveSlashCommandTone(entry));
  }
  return map;
}

export function slashTokenClassName(tone: SlashCommandTone): string {
  return `composer-slash-token composer-slash-token--${tone}`;
}

function resolveGroupId(entry: SlashCommandEntry): SlashMenuGroupId {
  const tone = resolveSlashCommandTone(entry);
  if (tone === 'plan' || tone === 'goal') return 'mode';
  if (tone === 'plugin') return 'plugin';
  switch (entry.source) {
    case 'builtin':
      return 'builtin';
    case 'skill':
      return 'skill';
    case 'mcp':
      return 'mcp';
    case 'project':
    case 'project-external':
    case 'global':
      return 'custom';
  }
}

function matchRank(entry: SlashCommandEntry, normalizedQuery: string): number {
  if (!normalizedQuery) return 0;
  const cmd = entry.command.toLowerCase();
  if (cmd === normalizedQuery) return 0;
  if (cmd.startsWith(normalizedQuery)) return 1;
  if (cmd.includes(normalizedQuery)) return 2;

  const extra = `${entry.title} ${entry.description} ${entry.argumentHint ?? ''} ${entry.sourceLabel}`.toLowerCase();
  if (extra.includes(normalizedQuery)) return 3;
  return -1;
}

/**
 * 识别光标前紧随分段起点或空白符的斜杠命令。
 */
export function detectSlashTrigger(textBeforeCursor: string): SlashTriggerMatch | null {
  if (!textBeforeCursor) return null;
  const match = SLASH_TRIGGER_RE.exec(textBeforeCursor);
  if (!match) return null;
  const query = match[1] ?? '';
  return {
    query,
    matchLength: query.length + 1,
  };
}

/**
 * 构建斜杠命令浮层分组与扁平选项列表：
 * - 过滤掉未启用或被高优先级同名命令遮蔽的条目；
 * - 按 `command` 精准/前缀优先匹配，其次匹配名称、说明、参数提示与来源标签；
 * - 固定按「内置命令 / 自定义命令 / 启用技能」分组并跳过空组。
 */
export function buildSlashCommandMenu(
  entries: readonly SlashCommandEntry[],
  query: string,
): SlashCommandMenuModel {
  const normalized = query.trim().toLowerCase();

  const ranked: Array<{ entry: SlashCommandEntry; rank: number; order: number }> = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (!entry.enabled || entry.shadowedBy !== null) continue;
    const rank = matchRank(entry, normalized);
    if (rank < 0) continue;
    ranked.push({ entry, rank, order: i });
  }

  if (normalized) {
    ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  }

  const buckets: Record<SlashMenuGroupId, SlashCommandEntry[]> = {
    mode: [],
    builtin: [],
    custom: [],
    skill: [],
    mcp: [],
    plugin: [],
  };
  for (const item of ranked) {
    buckets[resolveGroupId(item.entry)].push(item.entry);
  }

  const groups: SlashMenuGroup[] = [];
  const flatOptions: SlashCommandEntry[] = [];
  for (const meta of GROUP_META) {
    const items = buckets[meta.id];
    if (items.length === 0) continue;
    groups.push({ id: meta.id, label: t(meta.label), items });
    flatOptions.push(...items);
  }

  return { groups, flatOptions };
}

export function stepSlashIndex(current: number, delta: 1 | -1, total: number): number {
  if (total <= 0) return 0;
  const safe = current >= 0 && current < total ? current : 0;
  return (safe + delta + total) % total;
}

/**
 * 选中菜单项只写入输入框，实际命令在发送时执行。
 */
export function resolveSlashSelectBehavior(
  entry: SlashCommandEntry,
  _triggerKey: 'enter' | 'tab' | 'click',
): SlashSelectBehavior {
  return {
    mode: 'insert',
    insertText: `/${entry.command} `,
  };
}
