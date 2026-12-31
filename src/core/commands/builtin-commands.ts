import { t } from '../../shared/i18n/index.js';
import { BUILTIN_COMMAND_METADATA, type BuiltinCommandMetadata } from '../../shared/builtin-commands.js';
import type { BuiltinCommandActionId } from '../../shared/contracts.js';
import { createExternalCliCommandDefinition } from '../../shared/external-cli-command.js';

export interface BuiltinCommandDefinition {
  command: string;
  title: string;
  description: string;
  argumentHint: string | null;
  actionId: BuiltinCommandActionId;
  body: string;
}

function builtinMeta(command: string): BuiltinCommandMetadata {
  const found = BUILTIN_COMMAND_METADATA.find((item) => item.command === command);
  if (!found) throw new Error(`Unknown builtin command: ${command}`);
  return found;
}

export const BUILTIN_COMMANDS: readonly BuiltinCommandDefinition[] = [
  {
    ...builtinMeta('btw'),
    title: '侧边对话',
    description: '随手追问当前对话，不打断主会话。',
    argumentHint: '[问题]',
    body: '输入 `/btw` 打开侧边对话，或输入 `/btw 问题` 以已完成的主会话历史开始一段只读侧边对话。',
  },
  {
    ...builtinMeta('plan'),
    title: '计划模式',
    description: '切换当前会话的计划模式；若附带任务描述，则进入计划模式并直接提交该任务。',
    argumentHint: '[任务描述]',
    body: [
      '# /plan — 计划模式',
      '',
      '用于控制当前会话是否在动手修改代码前先输出完整实施计划。',
      '',
      '- 不带参数执行 `/plan`：在「计划模式」与「普通模式」之间切换。',
      '- 附带任务描述执行 `/plan 重构命令解析器`：自动开启计划模式并将任务描述发送给助手先做方案设计。',
    ].join('\n'),
  },
  {
    ...builtinMeta('goal'),
    title: '持续目标',
    description: '为当前会话设定、暂停、恢复或清除长程持续目标。',
    argumentHint: '[目标描述 | pause | resume | clear]',
    body: [
      '# /goal — 持续目标',
      '',
      '为长程复杂任务设置跨轮次持续对齐的目标约束，支持以下子命令：',
      '',
      '- `/goal <目标描述>`：设定新的持续目标并激活。',
      '- `/goal pause`：暂停当前持续目标。',
      '- `/goal resume`：恢复已暂停的持续目标。',
      '- `/goal clear`：清除当前会话的持续目标。',
    ].join('\n'),
  },
  {
    ...builtinMeta('compact'),
    title: '压缩上下文',
    description: '手动压缩当前会话的早期对话历史为结构化摘要，释放上下文窗口空间。',
    argumentHint: '[保留要点]',
    body: [
      '# /compact — 压缩上下文',
      '',
      '将当前会话中较早的对话轮次压缩为精炼的系统摘要，仅保留最近若干轮完整上下文。',
      '',
      '- `/compact`：按默认策略压缩早期消息。',
      '- `/compact 保留鉴权设计与接口字段约定`：在压缩摘要中重点保留指定关键信息。',
    ].join('\n'),
  },
  {
    ...builtinMeta('team'),
    title: '团队协作',
    description: '输入任务即可即时组队，或打开当前团队看板。',
    argumentHint: '[任务描述]',
    body: [
      '# /team — 团队协作',
      '',
      '- `/team`：打开团队看板或选择团队。',
      '- `/team <任务描述>`：把任务发给当前团队，没有团队时即时组队。',
    ].join('\n'),
  },
  {
    ...builtinMeta('model'),
    title: '切换模型',
    description: '打开模型选择器，可附带关键字快速过滤目标模型。',
    argumentHint: '[模型关键字]',
    body: [
      '# /model — 切换模型',
      '',
      '打开当前会话的模型切换面板。',
      '',
      '- `/model`：打开模型列表。',
      '- `/model claude`：打开并按关键字定位匹配的模型。',
    ].join('\n'),
  },
  {
    ...builtinMeta('clear'),
    title: '新建会话',
    description: '在当前项目下开启一个全新的空白对话会话。',
    argumentHint: null,
    body: [
      '# /clear — 新建会话',
      '',
      '结束当前话题的上下文延续，在当前工作区下创建并切换到新的空白会话。',
    ].join('\n'),
  },
  {
    ...builtinMeta('skills'),
    title: '技能管理',
    description: '打开设置中的「技能与规则」管理面板。',
    argumentHint: null,
    body: [
      '# /skills — 技能管理',
      '',
      '直达设置页的「技能与规则」面板，查看、启停或新建项目/全局技能与条件规则。',
    ].join('\n'),
  },
  {
    ...builtinMeta('mcp'),
    title: 'MCP 服务器',
    description: '打开设置中的「MCP 服务器」配置面板。',
    argumentHint: null,
    body: [
      '# /mcp — MCP 服务器',
      '',
      '直达设置页的「MCP 服务器」面板，管理外部工具协议服务连接。',
    ].join('\n'),
  },
  {
    ...builtinMeta('commands'),
    title: '命令设置',
    description: '打开设置中的「命令」管理面板，查看、编辑或新建自定义斜杠命令。',
    argumentHint: null,
    body: [
      '# /commands — 命令设置',
      '',
      '直达设置页的「命令」面板，管理内置命令、项目命令、全局命令与技能快捷入口。',
    ].join('\n'),
  },
  {
    ...builtinMeta('review'),
    title: t('errors.hostStage.reviewCommandTitle'),
    description: t('errors.hostStage.reviewCommandDescription'),
    argumentHint: null,
    body: t('errors.hostStage.reviewCommandBody'),
  },
  {
    ...builtinMeta('help'),
    title: t('errors.hostStage.helpCommandTitle'),
    description: t('errors.hostStage.helpCommandDescription'),
    argumentHint: null,
    body: t('errors.hostStage.helpCommandBody'),
  },
  {
    ...builtinMeta('guide'),
    title: t('errors.hostStage.guideCommandTitle'),
    description: t('errors.hostStage.guideCommandDescription'),
    argumentHint: '[问题]',
    body: t('errors.hostStage.guideCommandBody'),
  },
  {
    ...createExternalCliCommandDefinition(),
    ...builtinMeta('ext'),
  },
];
