import { describe, expect, it } from 'vitest';
import {
  EXTERNAL_CLI_COMMAND_ACTION_ID,
  EXTERNAL_CLI_COMMAND_NAME,
  createExternalCliCommandDefinition,
  parseExternalCliCommand,
} from '../../src/core/commands/external-cli-command.js';
import { parseSlashInput } from '../../src/core/commands/command-registry.js';
import { setActiveLocale } from '../../src/shared/i18n/index.js';

describe('/ext 命令解析', () => {
  it('空参数显示帮助', () => {
    expect(parseExternalCliCommand('')).toEqual({ kind: 'help' });
    expect(parseExternalCliCommand('   ')).toEqual({ kind: 'help' });
    expect(parseExternalCliCommand('--help')).toEqual({ kind: 'help' });
  });

  it('默认派发：提示词原样保留', () => {
    expect(parseExternalCliCommand('review the auth boundary')).toEqual({
      kind: 'dispatch',
      prompt: 'review the auth boundary',
    });
  });

  it('@档案与开关只认前导词，提示词里的连字符不被吞', () => {
    expect(parseExternalCliCommand('@claude --worktree --handoff 审一下 --dry-run 这段')).toEqual({
      kind: 'dispatch',
      profileId: 'claude',
      mode: 'worktree',
      delivery: 'handoff',
      prompt: '审一下 --dry-run 这段',
    });
    expect(parseExternalCliCommand('--read-only @gemini look')).toEqual({
      kind: 'dispatch',
      profileId: 'gemini',
      mode: 'read_only',
      prompt: 'look',
    });
    expect(parseExternalCliCommand('--profile codex --worker fix it')).toEqual({
      kind: 'dispatch',
      profileId: 'codex',
      delivery: 'worker',
      prompt: 'fix it',
    });
  });

  it('子命令 list / status / stop / diff', () => {
    expect(parseExternalCliCommand('list')).toEqual({ kind: 'list' });
    expect(parseExternalCliCommand('status ext_123')).toEqual({ kind: 'status', taskId: 'ext_123' });
    expect(parseExternalCliCommand('stop ext_123')).toEqual({ kind: 'stop', taskId: 'ext_123' });
    expect(parseExternalCliCommand('diff ext_abc-9')).toEqual({ kind: 'diff', taskId: 'ext_abc-9' });
  });

  it('缺任务 id、未知开关、空提示词都按错误返回', () => {
    expect(parseExternalCliCommand('status').kind).toBe('invalid');
    expect(parseExternalCliCommand('stop ../../etc').kind).toBe('invalid');
    expect(parseExternalCliCommand('--nope do it').kind).toBe('invalid');
    expect(parseExternalCliCommand('--profile').kind).toBe('invalid');
    expect(parseExternalCliCommand('@claude').kind).toBe('invalid');
    expect(parseExternalCliCommand('--worktree').kind).toBe('invalid');
  });

  it('命令元数据与内置命令注册表兼容', () => {
    const definition = createExternalCliCommandDefinition();
    expect(definition.command).toBe(EXTERNAL_CLI_COMMAND_NAME);
    expect(definition.actionId).toBe(EXTERNAL_CLI_COMMAND_ACTION_ID);
    expect(definition.title).toBeTruthy();
    expect(definition.body).toContain('/ext');
    expect(parseSlashInput('/ext list')).toEqual({ command: 'ext', args: 'list' });
  });

  it('英文界面下命令文案不留中文', () => {
    setActiveLocale('en-US');
    try {
      const definition = createExternalCliCommandDefinition();
      for (const value of [definition.title, definition.description, definition.argumentHint, definition.body]) {
        expect(value).not.toMatch(/[\u4e00-\u9fff]/);
      }
    } finally {
      setActiveLocale('zh-CN');
    }
  });
});