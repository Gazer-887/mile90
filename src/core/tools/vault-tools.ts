import { isExactHttpsOrigin, parseVaultScopeOrigin } from '../../shared/vault.js';
export { parseVaultScopeOrigin };
import { z } from 'zod';
import type { JsonValue } from '../../shared/contracts.js';
import { validationError } from '../errors.js';
import type { ToolSchemaDefinition } from './schemas.js';

export const VAULT_TOOL_NAMES = ['vault_list', 'vault_request_credential', 'browser_fill_secret', 'desktop_fill_secret'] as const;
export type VaultToolName = typeof VAULT_TOOL_NAMES[number];
export type VaultToolSchemaDefinition = ToolSchemaDefinition & { name: VaultToolName };
export function isVaultToolName(name: string): name is VaultToolName {
  return VAULT_TOOL_NAMES.some(n => n === name);
}

export function parseExactHttpsOrigin(raw: string) {
  if (!isExactHttpsOrigin(raw)) throw validationError('请指定精确的 HTTPS 来源');
  return raw;
}

const field = z.string().min(1).refine(s => s.trim() === s).optional();
const hwnd = z.string().min(1).max(64).refine(s => s === s.trim());
const list = z.object({ origin: field, pageId: field, hwnd: hwnd.optional() }).strict();
const request = list.extend({ action: z.enum(['fill', 'login']), documentId: field, targetId: field }).strict();
const target = z.object({ ref: field, selector: field, text: field }).strict()
  .refine(t => !!(t.ref || t.selector || t.text)).optional();
const fill = request.omit({ origin: true, hwnd: true }).extend({
  ref: z.string().trim().regex(/^vault_ref_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i),
  usernameTarget: target, passwordTarget: target, submitTarget: target,
}).strict();
const node = z.string().min(1).max(256).refine(s => s === s.trim()).optional();
export const desktopFill = z.object({
  ref: fill.shape.ref, hwnd, usernameNodeId: node, passwordNodeId: node,
  targetId: field, action: z.literal('fill').optional(),
}).strict().refine(t => t.usernameNodeId !== t.passwordNodeId);
export type VaultContext = { sessionId: string; turnId: string; callId: string; signal?: AbortSignal };
export interface VaultToolPorts {
  fillDesktopSecret?(input: z.infer<typeof desktopFill>, context: VaultContext): Promise<JsonValue>;
  fillSecret(input: z.infer<typeof fill>, context: VaultContext): Promise<JsonValue>;
  isAvailable(): boolean;
  listForOrigin(input: z.infer<typeof list>, context: { sessionId: string }): Promise<JsonValue>;
  requestCredential(input: z.infer<typeof request>, context: VaultContext): Promise<JsonValue>;
}

export function buildVaultToolSchemas(options?: { includeBrowserFill?: boolean; includeDesktopFill?: boolean }): VaultToolSchemaDefinition[] {
  const text = { type: 'string', minLength: 1 };
  const common = { type: 'object', additionalProperties: false };
  const properties = { origin: { ...text, description: '精确 HTTPS 或 app:// 来源' }, pageId: text, hwnd: { ...text, maxLength: 64 } };
  const hint = { ...common, minProperties: 1, properties: { ref: text, selector: text, text } };
  const schemas: VaultToolSchemaDefinition[] = [
    { name: 'vault_list', supported: true, description: '必须绑定单个精确来源、已授权窗口或打开的页签，禁止全库枚举，仅返回脱敏摘要与状态。',
      parameters: { ...common, properties } },
    { name: 'vault_request_credential', supported: true, description: '桌面请求必须提供 hwnd 且仅限 fill。向用户请求本机凭证授权，仅返回非敏状态或临时引用，绝不返回明文。',
      parameters: { ...common, required: ['action'], properties: { ...properties,
        action: { type: 'string', enum: ['fill', 'login'] }, documentId: text, targetId: text } } },
  ];
  if (options?.includeBrowserFill === true) schemas.push({
    name: 'browser_fill_secret', supported: true, description: '用授权引用填写登录表单并交还用户。login 仅尝试一次提交，不能推断登录成功。禁止传入明文。',
    parameters: { ...common, required: ['ref', 'action'], properties: {
      ref: text, action: { type: 'string', enum: ['fill', 'login'] }, pageId: text, documentId: text,
      targetId: text, usernameTarget: hint, passwordTarget: hint, submitTarget: hint } },
  });
  if (options?.includeDesktopFill) schemas.push({
    name: 'desktop_fill_secret', supported: true, description: '仅后台填写已检查的账号或密码控件，至少指定一个控件，填后交还人工，禁止明文与提交。',
    parameters: { ...common, required: ['ref', 'hwnd'], properties: {
      ref: text, hwnd: properties.hwnd, usernameNodeId: { ...text, maxLength: 256 },
      passwordNodeId: { ...text, maxLength: 256 }, targetId: text, action: { type: 'string', enum: ['fill'] },
    } },
  });
  return schemas;
}

function validateScope(input: z.infer<typeof list>) {
  if (input.origin) {
    try { parseVaultScopeOrigin(input.origin); } catch { throw validationError('请指定精确的 HTTPS 或 app:// 来源'); }
  }
  const desktop = input.hwnd || input.origin?.startsWith('app://');
  if (desktop && input.pageId) throw validationError('窗口与页签互斥');
  return desktop;
}

export async function runVaultTool(name: VaultToolName, rawArgs: unknown, port: VaultToolPorts, context: VaultContext) {
  if (name === 'browser_fill_secret') {
    const parsed = fill.safeParse(rawArgs);
    if (!parsed.success) throw validationError('网页代填参数无效');
    return port.fillSecret(parsed.data, context);
  }
  if (name === 'desktop_fill_secret') {
    const parsed = desktopFill.safeParse(rawArgs);
    if (!parsed.success || !port.fillDesktopSecret) throw validationError('桌面代填参数无效');
    return port.fillDesktopSecret(parsed.data, context);
  }
  if (name === 'vault_request_credential') {
    const parsed = request.safeParse(rawArgs);
    if (!parsed.success) throw validationError('凭证请求参数无效');
    const input = parsed.data;
    if (validateScope(input) && (!input.hwnd || input.action !== 'fill')) throw validationError('桌面仅支持指定窗口代填');
    return port.requestCredential(input, context);
  }
  const parsed = list.safeParse(rawArgs);
  if (!parsed.success) throw validationError('凭证请求参数无效');
  const input = parsed.data;
  validateScope(input);
  if (!input.origin && !input.pageId && !input.hwnd) throw validationError('请指定来源或页签');
  return port.listForOrigin(input, { sessionId: context.sessionId });
}
