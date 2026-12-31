import type { DesktopAutomationWindowInfo } from '../../shared/desktop.js';
import { td } from '../../shared/i18n/desktop-automation.js';
import { validationError } from '../errors.js';

/**
 * 原生后台桌面 UIA 工具族（Wave 4 P4-A）。
 *
 * 三个原子工具：`desktop_list_windows`、`desktop_inspect_window`、`desktop_act_window`。
 * 仅用于外部 Windows 桌面软件的后台 UIA 协同；代码编辑、Shell 命令与网页任务
 * 始终优先使用自家工作台内置工具、终端和内置浏览器。
 */
export const DESKTOP_TOOL_NAMES = [
  'desktop_list_windows',
  'desktop_inspect_window',
  'desktop_act_window',
] as const;

export type DesktopToolName = (typeof DESKTOP_TOOL_NAMES)[number];

export const DESKTOP_TOOL_ACTIONS = [
  'invoke',
  'set_value',
  'toggle',
  'select',
  'scroll',
  'expand', 'click', 'double_click', 'right_click', 'type_text', 'press_key', 'hotkey', 'drag',
] as const;

export type DesktopToolAction = (typeof DESKTOP_TOOL_ACTIONS)[number];

const modifiers = ['ctrl', 'shift', 'alt', 'win'] as const;
const directions = ['up', 'down', 'left', 'right'] as const;
const buttons = ['left', 'right', 'middle'] as const;
const coords = ['fromX', 'fromY', 'toX', 'toY'] as const;
const optionalNode = ['scroll', 'press_key', 'hotkey', 'drag'];
type Modifier = typeof modifiers[number];

export interface DesktopActWindowInput {
  hwnd: string;
  action: DesktopToolAction;
  nodeId?: string;
  value?: string;
  key?: string;
  keys?: string[];
  modifiers?: Modifier[];
  direction?: typeof directions[number];
  amount?: number;
  by?: 'line' | 'page';
  button?: typeof buttons[number];
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  durationMs?: number;
  steps?: number;
}

function canonicalKey(key: string) {
  const name = key.trim().toLowerCase();
  return name === 'control' ? 'ctrl' : name === 'windows' ? 'win' : name;
}

export function forbiddenHotkey(keys: string[]) {
  const names = new Set(keys.map(canonicalKey));
  return (names.has('win') && names.has('l')) ||
    (names.has('ctrl') && names.has('alt') && (names.has('del') || names.has('delete')));
}

export interface DesktopToolSchemaDefinition {
  name: DesktopToolName;
  description: string;
  parameters: Record<string, unknown>;
  supported: boolean;
}

export interface DesktopToolPorts {
  isEnabled(): boolean;
  listWindows(sessionId?: string | null): Promise<DesktopAutomationWindowInfo[]>;
  inspectWindow(hwnd: string, sessionId?: string | null): Promise<unknown>;
  actWindow(
    input: DesktopActWindowInput,
    sessionId?: string | null,
  ): Promise<unknown>;
}

export function isDesktopToolName(name: string): name is DesktopToolName {
  return (DESKTOP_TOOL_NAMES as readonly string[]).includes(name);
}

/** 按当前激活语言生成工具声明（与 `t()` 同口径，不固死模块加载语言）。 */
export function buildDesktopToolSchemas(): DesktopToolSchemaDefinition[] {
  return [
    {
      name: 'desktop_list_windows',
      supported: true,
      description: td('toolListDescription'),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: 'desktop_inspect_window',
      supported: true,
      description: td('toolInspectDescription'),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['hwnd'],
        properties: {
          hwnd: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            description: td('toolInspectHwndParam'),
          },
        },
      },
    },
    {
      name: 'desktop_act_window',
      supported: true,
      description: td('toolActDescription'),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['hwnd', 'action'],
        allOf: [
          { if: { properties: { action: { not: { enum: optionalNode } } } }, then: { required: ['nodeId'] } },
          ...Object.entries({ drag: coords, press_key: ['key'], hotkey: ['keys'], type_text: ['value'] })
            .map(([action, required]) => ({
              if: { properties: { action: { const: action } } },
              then: { required, ...(action === 'type_text' ? { properties: { value: { minLength: 1 } } } : {}) },
            })),
        ],
        properties: {
          hwnd: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            description: td('toolActHwndParam'),
          },
          nodeId: {
            type: 'string',
            minLength: 1,
            maxLength: 256,
            description: td('toolActNodeIdParam'),
          },
          action: {
            type: 'string',
            enum: [...DESKTOP_TOOL_ACTIONS],
            description: td('toolActActionParam'),
          },
          value: {
            type: 'string',
            maxLength: 32_768,
            description: td('toolActValueParam'),
          },
          key: { type: 'string', pattern: '^\\S{1,32}$', description: td('toolActKeyParam') },
          keys: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'string', pattern: '^\\S{1,32}$' }, description: td('toolActKeysParam') },
          modifiers: { type: 'array', items: { type: 'string', enum: modifiers }, description: td('toolActModifiersParam') },
          direction: { type: 'string', enum: directions, description: td('toolActDirectionParam') },
          amount: { type: 'integer', minimum: 1, maximum: 50, description: td('toolActAmountParam') },
          by: { type: 'string', enum: ['line', 'page'], description: td('toolActByParam') },
          button: { type: 'string', enum: buttons, description: td('toolActButtonParam') },
          ...Object.fromEntries(coords.map(k => [k, { type: 'number', minimum: 0, description: td('toolActDragCoordParam') }])),
          durationMs: { type: 'integer', minimum: 0, maximum: 10000, description: td('toolActDurationMsParam') },
          steps: { type: 'integer', minimum: 1, maximum: 200, description: td('toolActStepsParam') },
        },
      },
    },
  ];
}

function asObject(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {};
  }
  return args as Record<string, unknown>;
}

function assertAllowedKeys(input: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(input)) {
    if (!allowedSet.has(key)) {
      throw validationError(td('errorInvalidAction', { action: key }));
    }
  }
}

export async function runDesktopTool(
  name: DesktopToolName,
  args: unknown,
  ports: DesktopToolPorts,
  context?: { sessionId?: string | null },
): Promise<unknown> {
  if (args === null || (args !== undefined && (typeof args !== 'object' || Array.isArray(args)))) {
    throw validationError(td('errorInvalidAction', { action: 'args' }));
  }
  const input = asObject(args);
  const sessionId = typeof context?.sessionId === 'string' && context.sessionId.trim()
    ? context.sessionId.trim()
    : null;

  if (name === 'desktop_list_windows') {
    assertAllowedKeys(input, []);
    return { windows: await ports.listWindows(sessionId) };
  }
  if (name === 'desktop_inspect_window') {
    assertAllowedKeys(input, ['hwnd']);
    if (typeof input.hwnd !== 'string' || input.hwnd.length === 0 || input.hwnd.length > 64) {
      throw validationError(td('errorInvalidWindowId'));
    }
    const hwnd = input.hwnd.trim();
    if (!hwnd) {
      throw validationError(td('errorInvalidWindowId'));
    }
    return ports.inspectWindow(hwnd, sessionId);
  }
  return ports.actWindow(validateDesktopAction(input), sessionId);
}

export function validateDesktopAction(input: Record<string, unknown>): DesktopActWindowInput {
  assertAllowedKeys(input, ['hwnd', 'nodeId', 'action', 'value', 'key', 'keys', 'modifiers',
    'direction', 'amount', 'by', 'button', ...coords, 'durationMs', 'steps']);
  const invalid = (action: string) => validationError(td('errorInvalidAction', { action }));
  if (typeof input.hwnd !== 'string' || !input.hwnd.trim() || input.hwnd.length > 64) {
    throw validationError(td('errorInvalidWindowId'));
  }
  const action = input.action as DesktopToolAction;
  if (!DESKTOP_TOOL_ACTIONS.includes(action)) throw invalid(String(action));
  const result: DesktopActWindowInput = { hwnd: input.hwnd.trim(), action };
  if (!optionalNode.includes(action) || input.nodeId !== undefined) {
    if (typeof input.nodeId !== 'string' || !input.nodeId.trim() || input.nodeId.length > 256) throw invalid('nodeId');
    result.nodeId = input.nodeId.trim();
  }
  if (input.value !== undefined) {
    if (typeof input.value !== 'string' || input.value.length > 32768) throw invalid('value');
    result.value = input.value;
  }
  if (action === 'type_text' && !result.value) throw invalid('value');
  const keyName = (key: unknown) => {
    if (typeof key !== 'string' || !/^\S{1,32}$/.test(key.trim())) throw invalid('key');
    return key.trim();
  };
  if (action === 'press_key' || input.key !== undefined) result.key = keyName(input.key);
  if (input.modifiers !== undefined) {
    if (!Array.isArray(input.modifiers) || !input.modifiers.every(m => modifiers.includes(m))) throw invalid('modifiers');
    result.modifiers = [...new Set<Modifier>(input.modifiers)];
  }
  if (action === 'hotkey' || input.keys !== undefined) {
    if (!Array.isArray(input.keys) || input.keys.length < 2 || input.keys.length > 4) throw invalid('keys');
    const keys = Array.from(input.keys, k => canonicalKey(keyName(k)));
    const last = keys.pop()!;
    const isModifier = (k: string) => modifiers.includes(k as Modifier);
    if (!keys.every(isModifier) || isModifier(last)) throw invalid('keys');
    result.keys = [...new Set(keys), last];
  }
  if ((result.keys && forbiddenHotkey(result.keys)) ||
      (result.key && forbiddenHotkey([...(result.modifiers ?? []), result.key]))) {
    throw validationError(td('errorForbiddenHotkey'));
  }
  const direction = input.direction === undefined && action === 'scroll' ? result.value || 'down' : input.direction;
  if (direction !== undefined) {
    if (!directions.includes(direction as typeof directions[number])) throw invalid('direction');
    result.direction = direction as typeof directions[number];
  }
  if (input.by !== undefined) {
    if (input.by !== 'line' && input.by !== 'page') throw invalid('by');
    result.by = input.by;
  }
  if (input.button !== undefined) {
    if (!buttons.includes(input.button as typeof buttons[number])) throw invalid('button');
    result.button = input.button as typeof buttons[number];
  }
  for (const k of coords) {
    const n = input[k];
    if (action !== 'drag' && n === undefined) continue;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw invalid(k);
    result[k] = n;
  }
  for (const [k, min, max] of [['amount', 1, 50], ['durationMs', 0, 10000], ['steps', 1, 200]] as const) {
    const n = input[k];
    if (n === undefined) continue;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw invalid(k);
    result[k] = n;
  }
  return result;
}
