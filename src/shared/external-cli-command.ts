import { te } from './i18n/external-cli.js';

/**
 * `/ext` 斜杠命令：把一句话派给外部官方 CLI。
 *
 * 语法（`@` 与 `--flag` 只认第一个词，剩下的全部原样当提示词，避免误吞正文）：
 * ```
 * /ext [@profile] [--worktree|--read-only] [--handoff|--worker] <提示词>
 * /ext list | status <taskId> | stop <taskId> | diff <taskId> | help
 * ```
 * 解析器刻意不连网、不查设置：它只产出「要做什么」，真正的校验在服务层。
 */

export const EXTERNAL_CLI_COMMAND_NAME = 'ext';
export const EXTERNAL_CLI_COMMAND_ACTION_ID = 'open_external_cli';

export type ExternalCliCommandKind = 'dispatch' | 'list' | 'status' | 'stop' | 'diff' | 'help' | 'invalid';

export interface ExternalCliCommandPlan {
  kind: ExternalCliCommandKind;
  profileId?: string;
  prompt?: string;
  mode?: 'read_only' | 'worktree';
  delivery?: 'worker' | 'handoff';
  taskId?: string;
  error?: string;
}

export interface ExternalCliCommandDefinition {
  command: string;
  title: string;
  description: string;
  argumentHint: string;
  actionId: string;
  body: string;
}

const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function createExternalCliCommandDefinition(): ExternalCliCommandDefinition {
  return {
    command: EXTERNAL_CLI_COMMAND_NAME,
    title: te('commandTitle'),
    description: te('commandDescription'),
    argumentHint: te('commandArgumentHint'),
    actionId: EXTERNAL_CLI_COMMAND_ACTION_ID,
    body: te('commandBody'),
  };
}

export function parseExternalCliCommand(rawArgs: string): ExternalCliCommandPlan {
  const text = typeof rawArgs === 'string' ? rawArgs.trim() : '';
  if (!text) {
    return { kind: 'help' };
  }

  const firstSpace = text.search(/\s/);
  const head = firstSpace === -1 ? text : text.slice(0, firstSpace);
  const rest = firstSpace === -1 ? '' : text.slice(firstSpace + 1).trim();

  if (head === 'help' || head === '?' || head === '--help' || head === '-h') {
    return { kind: 'help' };
  }
  if (head === 'list' || head === 'ls') {
    return { kind: 'list' };
  }
  if (head === 'status' || head === 'stop' || head === 'diff') {
    const taskId = rest.split(/\s+/)[0] ?? '';
    if (!TASK_ID_PATTERN.test(taskId)) {
      return { kind: 'invalid', error: te('commandTaskIdRequired') };
    }
    return { kind: head, taskId };
  }

  let cursor = text;
  let profileId: string | undefined;
  let mode: 'read_only' | 'worktree' | undefined;
  let delivery: 'worker' | 'handoff' | undefined;

  while (cursor.startsWith('@') || cursor.startsWith('--')) {
    const match = cursor.match(/^(\S+)(\s+([\s\S]*))?$/);
    if (!match) break;
    const token = match[1]!;
    const remainder = (match[3] ?? '').trim();
    if (token.startsWith('@')) {
      if (token.length <= 1) break;
      profileId = token.slice(1);
      cursor = remainder;
      continue;
    }
    if (token === '--worktree') {
      mode = 'worktree';
    } else if (token === '--read-only' || token === '--readonly') {
      mode = 'read_only';
    } else if (token === '--handoff') {
      delivery = 'handoff';
    } else if (token === '--worker') {
      delivery = 'worker';
    } else if (token === '--profile') {
      const profileMatch = remainder.match(/^(\S+)(\s+([\s\S]*))?$/);
      if (!profileMatch) {
        return { kind: 'invalid', error: te('commandProfileMissing') };
      }
      profileId = profileMatch[1]!;
      cursor = (profileMatch[3] ?? '').trim();
      continue;
    } else {
      // 未知开关不猜：原样当提示词会让用户以为生效了。
      return { kind: 'invalid', error: te('commandUnknownFlag', { flag: token }) };
    }
    cursor = remainder;
  }

  const prompt = cursor.trim();
  if (!prompt) {
    return { kind: 'invalid', error: te('commandPromptRequired') };
  }
  return {
    kind: 'dispatch',
    ...(profileId ? { profileId } : {}),
    ...(mode ? { mode } : {}),
    ...(delivery ? { delivery } : {}),
    prompt,
  };
}
