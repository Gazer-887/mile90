import { t, translate } from '../../shared/i18n/index.js';
/**
 * 外部服务器提示词 → 斜杠命令（M6-5 第 4 项，补 M6-4 缺口）。
 *
 * - 命令名 `mcp:<服务器>:<提示词>`（斜杠命令统一按小写匹配）；来源标「外部服务器」，只读。
 * - 参数：没有参数时忽略输入；只有一个参数时整段输入即它的值；多个参数用 `名=值` 空格分隔（值可加引号）。
 * - 执行时由宿主调用 McpClientManager.getPrompt，展开后的文本作为本轮输入发出，与普通提示词命令同一路径。
 */
import type { ResolveSlashCommandResult, SlashCommandEntry } from '../../shared/contracts.js';
import { CoreError, localizedValidationError } from '../errors.js';
import { parseSlashInput } from '../commands/command-registry.js';
import type { McpPromptInfo } from './client-manager.js';

export const MCP_PROMPT_COMMAND_PREFIX = 'mcp:';

export function mcpPromptCommandName(prompt: Pick<McpPromptInfo, 'serverName' | 'name'>): string {
  return `${MCP_PROMPT_COMMAND_PREFIX}${prompt.serverName}:${prompt.name}`.toLowerCase();
}

export interface MappedMcpPromptCommand {
  command: string;
  prompt: McpPromptInfo;
}

/** 统一映射外部提示词为斜杠命令；小写命令名冲突时按出现顺序追加 `~2`/`~3` 后缀。 */
export function mapMcpPromptCommands(prompts: readonly McpPromptInfo[]): MappedMcpPromptCommand[] {
  const counts = new Map<string, number>();
  const used = new Set<string>();
  return prompts.map((prompt) => {
    const base = mcpPromptCommandName(prompt);
    let index = (counts.get(base) ?? 0) + 1;
    let command = index === 1 ? base : `${base}~${index}`;
    while (used.has(command)) {
      index += 1;
      command = `${base}~${index}`;
    }
    counts.set(base, index);
    used.add(command);
    return { command, prompt };
  });
}

export function buildMcpPromptCommandEntries(prompts: readonly McpPromptInfo[]): SlashCommandEntry[] {
  return mapMcpPromptCommands(prompts).map(({ command, prompt }) => ({
    id: `mcp:${command}`,
    command,
    title: `${prompt.serverName} · ${prompt.name}`,
    description: prompt.description,
    argumentHint: prompt.arguments.length === 0
      ? null
      : prompt.arguments.length === 1
        ? `<${prompt.arguments[0]!.name}${prompt.arguments[0]!.required ? '' : t('errors.coreEcosystem.optionalSuffix')}>`
        : prompt.arguments.map((arg) => `${arg.name}=…${arg.required ? '' : t('errors.coreEcosystem.optionalSuffix')}`).join(' '),
    source: 'mcp',
    sourceLabel: t('errors.coreEcosystem.commandSourceServer'),
    executionKind: 'prompt',
    actionId: null,
    skillSlug: null,
    filePath: null,
    enabled: true,
    readonly: true,
    overridesSource: null,
    shadowedBy: null,
  }));
}

function splitArgs(text: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let has = false;
  for (const ch of text.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue; }
    if (/\s/.test(ch)) {
      if (has) { tokens.push(current); current = ''; has = false; }
      continue;
    }
    current += ch;
    has = true;
  }
  if (has) tokens.push(current);
  return tokens;
}

/** 把斜杠命令后的输入映射为提示词参数；格式不对时如实说明。 */
export function parseMcpPromptArgs(argsText: string, prompt: Pick<McpPromptInfo, 'arguments'>): Record<string, string> {
  const defs = prompt.arguments;
  if (defs.length === 0) return {};
  if (defs.length === 1) {
    const value = argsText.trim();
    return value ? { [defs[0]!.name]: value } : {};
  }
  const exact = new Set(defs.map((arg) => arg.name));
  const lowerCounts = new Map<string, number>();
  const lowerMap = new Map<string, string>();
  for (const arg of defs) {
    const lower = arg.name.toLowerCase();
    lowerCounts.set(lower, (lowerCounts.get(lower) ?? 0) + 1);
    lowerMap.set(lower, arg.name);
  }
  const names = defs.map((arg) => arg.name);
  const out: Record<string, string> = {};
  for (const token of splitArgs(argsText)) {
    const eq = token.indexOf('=');
    if (eq <= 0) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpPromptArgumentFormat', { names: names.join(locale === 'zh-CN' ? '、' : ', ') }));
    const rawKey = token.slice(0, eq).trim();
    const key = exact.has(rawKey)
      ? rawKey
      : lowerCounts.get(rawKey.toLowerCase()) === 1
        ? lowerMap.get(rawKey.toLowerCase())
        : undefined;
    if (!key) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpPromptArgumentName', { rawKey, names: names.join(locale === 'zh-CN' ? '、' : ', ') }));
    out[key] = token.slice(eq + 1);
  }
  return out;
}

export interface McpPromptSource {
  listPrompts(workspaceRoot: string | null): McpPromptInfo[];
  getPrompt(
    input: { workspaceRoot: string | null; serverName: string; promptName: string; args: Record<string, string> },
    signal?: AbortSignal,
  ): Promise<string>;
}

/** 解析 `/mcp:…` 斜杠命令；不是外部提示词命令时返回 null，交回普通命令解析。 */
export async function resolveMcpPromptCommand(
  text: string,
  workspaceRoot: string | null,
  source: McpPromptSource,
  signal?: AbortSignal,
): Promise<ResolveSlashCommandResult | null> {
  if (signal?.aborted) throw new CoreError('ABORTED', translate('zh-CN', 'errors.coreEcosystem.mcpCancelled'), {
      recoverable: true, displayMessage: () => t('errors.coreEcosystem.mcpCancelled'),
    });
  const parsed = parseSlashInput(text);
  if (!parsed || !parsed.command.startsWith(MCP_PROMPT_COMMAND_PREFIX)) return null;
  const matched = mapMcpPromptCommands(source.listPrompts(workspaceRoot)).find((item) => item.command === parsed.command);
  if (!matched) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpPromptCommandMissing'));
  const { prompt } = matched;
  const args = parseMcpPromptArgs(parsed.args, prompt);
  const fetched = await source.getPrompt({ workspaceRoot, serverName: prompt.serverName, promptName: prompt.name, args }, signal);
  // 标明来源：这段文字来自外部服务器而不是用户亲手输入（事后可辨认，也避免重试时被再次当成斜杠命令解析）
  const expandedPrompt = `（以下内容来自外部服务器「${prompt.serverName}」的提示词 ${prompt.name}）\n${fetched}`;
  return {
    matched: true,
    kind: 'prompt',
    command: parsed.command,
    title: `${prompt.serverName} · ${prompt.name}`,
    args: parsed.args,
    expandedPrompt,
    source: 'mcp',
  };
}
