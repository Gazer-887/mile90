import { t, translate } from './i18n/index.js';

/**
 * 工具能力目录与白名单归一化（**单一真源**）。
 *
 * 为什么放在 shared：这份表同时被两处消费——
 * - 渲染层设置页（「行为与工具」按能力启停）；
 * - 宿主装配（把 `disabledToolNames(...)` 交给 `createToolExecutor` 的 `omitTools`，
 *   并在 `executeTool` 分发侧做第二道拒绝）。
 * 放在任何一侧都会让另一侧要么 import 对方（层次倒挂），要么抄一份（两套规则必然漂移：
 * 设置页关了「浏览器」，宿主只认得旧名单 → 假生效）。
 *
 * 口径（协调员裁决 board #131 方案 A）：
 * - `TOOL_CAPABILITIES` 是能力 → 真实工具名的映射。工具名以 `schemas.ts` 的 `TOOL_SCHEMAS` 为准；
 *   新增工具忘了登记 → 它不属于任何能力 → 永远关不掉，这是**故意的 fail-open 提醒**，
 *   由 `tests/renderer-runtime/team-settings-regression.test.tsx` 的门禁盯着。
 * - 存档是**稀疏表**：只记关掉的（`{browser:false}`），全开即 `{}`。
 *   缺键=启用，于是将来新增能力不会被历史配置意外关闭。
 */

/** 能力 id → 是否启用。缺省/缺失 id 一律视为启用。 */
export type ToolCapabilityPrefs = Record<string, boolean>;

export interface ToolCapability {
  id: ToolCapabilityId;
  label: string;
  desc: string;
  tools: readonly string[];
}

const TOOL_CAPABILITY_DEFINITIONS = [
  {
    id: 'read',
    tools: ['read_file', 'list_dir', 'find_files', 'search_code', 'file_history', 'read_tool_output', 'inspect_app', 'workbench_show'],
  },
  {
    id: 'write',
    tools: ['write_file', 'edit_file'],
  },
  {
    id: 'delete',
    tools: ['delete_file'],
  },
  {
    id: 'command',
    tools: ['run_command', 'manage_task'],
  },
  {
    id: 'wakeup',
    tools: ['schedule_wakeup'],
  },
  {
    id: 'plan',
    tools: ['todo_write', 'todo_read', 'exit_plan_mode', 'goal_manage'],
  },
  {
    id: 'ask',
    tools: ['ask_user_question'],
  },
  {
    id: 'web',
    tools: ['web_search', 'fetch_url'],
  },
  {
    id: 'browser',
    tools: [
      'browser_navigate',
      'browser_snapshot',
      'browser_screenshot',
      'browser_full_screenshot',
      'browser_pdf',
      'browser_click',
      'browser_type',
      'browser_fill_secret',
      'browser_select',
      'browser_check',
      'browser_scroll',
      'browser_hover',
      'browser_focus',
      'browser_keypress',
      'browser_upload',
      'browser_wait',
      'browser_tab',
      'browser_console',
      'browser_network',
      'browser_cookie',
      'browser_eval',
      'browser_back',
      'browser_forward',
      'browser_reload',
    ],
  },
  {
    id: 'team',
    tools: ['team', 'post_message', 'read_board', 'team_wait', 'send_message', 'schedule'],
  },
  {
    id: 'subagent',
    tools: ['subagent'],
  },
  {
    id: 'memory',
    tools: ['memory', 'scratchpad_manage'],
  },
] as const;

type ToolCapabilityId = (typeof TOOL_CAPABILITY_DEFINITIONS)[number]['id'];

export function toolCapabilityLabel(id: ToolCapabilityId): string {
  return t(`settings.toolCapability.${id}.label`);
}

export const TOOL_CAPABILITIES: readonly ToolCapability[] = TOOL_CAPABILITY_DEFINITIONS.map((definition) => ({
  ...definition,
  // 运行态自检会把此标签写进工具结果，保持原有措辞。
  label: translate('zh-CN', `settings.toolCapability.${definition.id}.label`),
  get desc() { return t(`settings.toolCapability.${definition.id}.description`); },
}));

/**
 * 白名单的**接线口径**：执行器装配在 `createToolExecutor` → `getToolSchemas({ omitTools })`，
 * 已有「按名单裁剪工具表」的入口（团队角色裁剪就在用它），所以接线不是新造机制：
 * ①宿主把 `disabledToolNames(settings.toolCapabilities)` 作为 `omitTools` 传进 `createToolExecutor`；
 * ②`executeTool` 分发侧同样对 omitTools 命中项直接拒（照团队工具「硬调也拒」先例）——
 *   只裁 schema 挡不住模型硬调，两层都要。
 */
export function defaultToolCapabilityPrefs(): ToolCapabilityPrefs {
  return Object.fromEntries(TOOL_CAPABILITIES.map((cap) => [cap.id, true]));
}

/**
 * 把存档合进当前能力表：未知 id 丢弃（能力下线后不留幽灵项），
 * 缺失 id 补 true（新增能力不会被历史上的存档挤成关闭）。
 */
export function resolveToolCapabilityPrefs(stored: unknown): ToolCapabilityPrefs {
  const prefs = defaultToolCapabilityPrefs();
  if (!stored || typeof stored !== 'object') return prefs;
  const record = stored as Record<string, unknown>;
  for (const cap of TOOL_CAPABILITIES) {
    if (typeof record[cap.id] === 'boolean') prefs[cap.id] = record[cap.id] as boolean;
  }
  return prefs;
}

/**
 * 稀疏化：只写被关掉的能力，全开时是 `{}`。
 *
 * 为什么不直接把 8 个键全写进库：`{}` 的语义是「全启用」，于是将来新增的能力
 * （用户存档里没有这个键）自动可用；写满 8 键会让配置看起来像「用户亲手勾过这 8 项」，
 * 误导后来者，也让「新增能力默认可用」这条保证依赖读取时的补全而不是表的语义。
 */
export function toToolCapabilityPrefsPatch(prefs: ToolCapabilityPrefs): ToolCapabilityPrefs {
  const sparse: ToolCapabilityPrefs = {};
  for (const cap of TOOL_CAPABILITIES) {
    if (prefs[cap.id] === false) sparse[cap.id] = false;
  }
  return sparse;
}

/** 派生给执行器的「关掉的工具名」清单（宿主直接透传给 omitTools）。 */
export function disabledToolNames(prefs: ToolCapabilityPrefs): string[] {
  return TOOL_CAPABILITIES.filter((cap) => prefs[cap.id] === false).flatMap((cap) => [...cap.tools]);
}
