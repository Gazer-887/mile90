import type { BuiltinCommandActionId } from './contracts.js';

/**
 * 内置斜杠命令的共享元数据：命令名 + 动作 ID。
 *
 * 无头核心与渲染进程共同消费这份元数据：核心用它组装命令定义，渲染层的命令速查
 * 直接读它列命令，从而避免渲染进程反向导入 `core/`。这里只允许放 ASCII 标识，
 * 一切展示文案（名称、说明、参数提示）统一走 i18n。
 */
export interface BuiltinCommandMetadata {
  readonly command: string;
  readonly actionId: BuiltinCommandActionId;
}

export const BUILTIN_COMMAND_METADATA: readonly BuiltinCommandMetadata[] = [
  { command: 'btw', actionId: 'open_btw' },
  { command: 'plan', actionId: 'toggle_plan' },
  { command: 'goal', actionId: 'set_goal' },
  { command: 'compact', actionId: 'compact_session' },
  { command: 'team', actionId: 'open_team' },
  { command: 'model', actionId: 'open_model_picker' },
  { command: 'clear', actionId: 'new_session' },
  { command: 'skills', actionId: 'open_skills' },
  { command: 'mcp', actionId: 'open_mcp' },
  { command: 'commands', actionId: 'open_commands' },
  { command: 'review', actionId: 'open_review' },
  { command: 'help', actionId: 'open_help' },
  { command: 'guide', actionId: 'open_guide' },
  { command: 'ext', actionId: 'open_external_cli' },
];
