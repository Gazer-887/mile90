import { t } from '@shared/i18n';
import { te } from '@shared/i18n/external-cli.js';
import type {
  CommandsOverviewSnapshot,
  CompactSessionInput,
  CompactSessionResult,
  DeleteCommandInput,
  ResolveSlashCommandInput,
  ResolveSlashCommandResult,
  SaveCommandInput,
  SlashCommandDetail,
  SlashCommandEntry,
  UpdateCommandsConfigInput,
} from '@shared/contracts';
import { formatErrorMessage, getBridgeOrNull } from './host-bridge';

export const BUILTIN_COMMAND_DISPLAY_KEYS = {
  btw: ['settings.c.command.preset.btw.name', 'settings.c.command.preset.btw.description', 'settings.c.command.preset.btw.argumentHint', 'settings.c.command.preset.btw.body'],
  plan: ['settings.c.command.preset.plan.name', 'settings.c.command.preset.plan.description', 'settings.c.command.preset.plan.argumentHint', 'settings.c.command.preset.plan.body'],
  goal: ['settings.c.command.preset.goal.name', 'settings.c.command.preset.goal.description', 'settings.c.command.preset.goal.argumentHint', 'settings.c.command.preset.goal.body'],
  compact: ['settings.c.command.preset.compact.name', 'settings.c.command.preset.compact.description', 'settings.c.command.preset.compact.argumentHint', 'settings.c.command.preset.compact.body'],
  team: ['settings.c.command.preset.team.name', 'settings.c.command.preset.team.description', 'settings.c.command.preset.team.argumentHint', 'settings.c.command.preset.team.body'],
  model: ['settings.c.command.preset.model.name', 'settings.c.command.preset.model.description', 'settings.c.command.preset.model.argumentHint', 'settings.c.command.preset.model.body'],
  clear: ['settings.c.command.preset.clear.name', 'settings.c.command.preset.clear.description', null, 'settings.c.command.preset.clear.body'],
  skills: ['settings.c.command.preset.skills.name', 'settings.c.command.preset.skills.description', null, 'settings.c.command.preset.skills.body'],
  mcp: ['settings.c.command.preset.mcp.name', 'settings.c.command.preset.mcp.description', null, 'settings.c.command.preset.mcp.body'],
  commands: ['settings.c.command.preset.commands.name', 'settings.c.command.preset.commands.description', null, 'settings.c.command.preset.commands.body'],
  review: ['errors.hostStage.reviewCommandTitle', 'errors.hostStage.reviewCommandDescription', 'workbench.reviewArgumentHint', 'errors.hostStage.reviewCommandBody'],
  help: ['errors.hostStage.helpCommandTitle', 'errors.hostStage.helpCommandDescription', null, 'errors.hostStage.helpCommandBody'],
  guide: ['errors.hostStage.guideCommandTitle', 'errors.hostStage.guideCommandDescription', 'errors.hostStage.guideCommandArgumentHint', 'errors.hostStage.guideCommandBody'],
} as const;

function builtinCommandKeys(command: string) {
  return Object.hasOwn(BUILTIN_COMMAND_DISPLAY_KEYS, command)
    ? BUILTIN_COMMAND_DISPLAY_KEYS[command as keyof typeof BUILTIN_COMMAND_DISPLAY_KEYS]
    : undefined;
}

export function getBuiltinCommandDisplay(command: string): {
  title: string;
  description: string;
  argumentHint: string | null;
} | null {
  if (command === 'ext') {
    return {
      title: te('commandTitle'),
      description: te('commandDescription'),
      argumentHint: te('commandArgumentHint'),
    };
  }
  const keys = builtinCommandKeys(command);
  if (!keys) return null;
  const [title, description, argumentHint] = keys;
  return {
    title: t(title),
    description: t(description),
    argumentHint: argumentHint ? t(argumentHint) : null,
  };
}


export const COMMANDS_CHANGED_EVENT = 'jsll:commands-changed';

export function notifyCommandsChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(COMMANDS_CHANGED_EVENT));
  }
}

export function hasCommandHost(): boolean {
  const bridge = getBridgeOrNull();
  return Boolean(bridge && typeof bridge.commandListOverview === 'function');
}

export async function commandListOverview(workspaceRoot?: string | null): Promise<{
  ok: boolean;
  data: CommandsOverviewSnapshot | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.commandListOverview) {
    return { ok: false, data: null, message: t('chat.commandHostUnavailable') };
  }
  try {
    const data = await bridge.commandListOverview(workspaceRoot);
    return {
      ok: true,
      data: {
        ...data,
        commands: data.commands.map((entry) => {
          if (entry.source !== 'builtin') return entry;
          const display = getBuiltinCommandDisplay(entry.command);
          return display ? {
            ...entry,
            title: display.title,
            description: display.description,
            argumentHint: display.argumentHint,
          } : entry;
        }),
      },
      message: null,
    };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function commandReadContent(input: {
  commandId: string;
  workspaceRoot?: string | null;
}): Promise<{
  ok: boolean;
  data: SlashCommandDetail | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.commandReadContent) {
    return { ok: false, data: null, message: t('chat.commandHostUnavailable') };
  }
  try {
    const data = await bridge.commandReadContent(input);
    if (!data) return { ok: true, data: null, message: null };
    const display = data.entry.source === 'builtin'
      ? getBuiltinCommandDisplay(data.entry.command)
      : null;
    const keys = data.entry.source === 'builtin' ? builtinCommandKeys(data.entry.command) : undefined;
    const body =
      data.entry.source === 'builtin' && data.entry.command === 'ext'
        ? te('commandBody')
        : keys
          ? t(keys[3])
          : data.body;
    return {
      ok: true,
      data: {
        entry: display ? { ...data.entry, ...display } : data.entry,
        body,
      },
      message: null,
    };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function commandSave(input: SaveCommandInput): Promise<{
  ok: boolean;
  data: SlashCommandEntry | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.commandSave) {
    return { ok: false, data: null, message: t('chat.commandHostUnavailable') };
  }
  try {
    const data = await bridge.commandSave(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function commandDelete(input: DeleteCommandInput): Promise<{
  ok: boolean;
  deleted: boolean;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.commandDelete) {
    return { ok: false, deleted: false, message: t('chat.commandHostUnavailable') };
  }
  try {
    const res = await bridge.commandDelete(input);
    return { ok: true, deleted: Boolean(res?.deleted), message: null };
  } catch (err) {
    return { ok: false, deleted: false, message: formatErrorMessage(err).message };
  }
}

export async function commandUpdateConfig(
  patch: UpdateCommandsConfigInput & { workspaceRoot?: string | null },
): Promise<{
  ok: boolean;
  data: CommandsOverviewSnapshot | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.commandUpdateConfig) {
    return { ok: false, data: null, message: t('chat.commandHostUnavailable') };
  }
  try {
    const data = await bridge.commandUpdateConfig(patch);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function commandResolve(input: ResolveSlashCommandInput): Promise<{
  ok: boolean;
  data: ResolveSlashCommandResult | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.commandResolve) {
    return { ok: false, data: null, message: t('chat.commandHostUnavailable') };
  }
  try {
    const data = await bridge.commandResolve(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function sessionCompact(input: CompactSessionInput): Promise<{
  ok: boolean;
  data: CompactSessionResult | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.sessionCompact) {
    return { ok: false, data: null, message: t('chat.sessionCompactUnavailable') };
  }
  try {
    const data = await bridge.sessionCompact(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}
