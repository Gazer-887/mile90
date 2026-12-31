import type { JsonValue, Session } from '../../shared/contracts.js';
import { validationError } from '../errors.js';
import type { McpClientManager } from '../mcp/client-manager.js';
import { redactMcpText } from '../mcp/config.js';
import type { ToolExecutionContext, ToolServiceDeps } from './file-tools.js';
import type { ToolSchemaDefinition } from './schemas.js';

export const MCP_MANAGEMENT_SCHEMA: ToolSchemaDefinition = {
  name: 'mcp_manage', supported: true,
  description: '经用户点选确认后导入无明文凭证的服务器配置，或测试已登记且获信任的服务器连接。请从用户给出的配置或内视快照获取实际服务器名称。',
  parameters: {
    type: 'object', required: ['action'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['import', 'probe'] },
      name: { type: 'string', maxLength: 48 },
      json: { type: 'string', maxLength: 131_072 },
    },
  },
};

export function mcpManagementHookInput(input: unknown): JsonValue {
  const action = (input as { action?: unknown } | null)?.action;
  return { action: action === 'import' || action === 'probe' ? action : '未知操作' };
}

export async function runMcpManagement(input: {
  args: Record<string, unknown>;
  manager: McpClientManager;
  session: Session;
  context: ToolExecutionContext;
  askUserQuestions: NonNullable<ToolServiceDeps['askUserQuestions']>;
  assertAllowed(): void;
}): Promise<JsonValue> {
  const { args, manager, session, context, askUserQuestions, assertAllowed } = input;
  const workspaceRoot = session.workspaceRoot;
  const ask = async (question: string, description: string) => {
    const answer = await askUserQuestions({ ...context, questions: [{
      question, header: '服务器管理', options: [{ label: '确认', description }, { label: '取消' }],
    }] });
    return !answer.cancelled && answer.answers[question] === '确认';
  };
  if (args.action === 'import' && typeof args.json === 'string' && Object.keys(args).length === 2) {
    const config = { json: args.json, workspaceRoot };
    const preview = manager.previewConfig(config);
    if (preview.secretCount) throw validationError('配置含明文凭证，请在设置中导入并加密保存');
    if (!preview.servers.length) throw validationError('没有可导入的服务器');
    const names = preview.servers.map((name) => redactMcpText(name)).join('、');
    if (!(await ask('是否导入这份服务器配置？', `服务器：${names}。导入后，启用的服务器可在会话中启动或连接。`))) {
      return { ok: false, message: '用户取消了导入' };
    }
    assertAllowed();
    // 同名项交由设置页确认，防止等待答复期间有其他窗口提交更新。
    if (preview.conflicts.length) throw validationError('存在同名服务器，请在设置页确认替换');
    await manager.saveConfig(config);
    return { ok: true, servers: preview.servers };
  }
  if (args.action === 'probe' && typeof args.name === 'string' && Object.keys(args).length === 2) {
    const name = args.name;
    const select = () => manager.listOverview(workspaceRoot).servers.filter((row) => row.name === name && row.enabled && row.status !== 'disabled');
    const [server] = select();
    if (!server || server.status === 'untrusted') throw validationError('找不到已启用、获信任的同名服务器');
    const expected = manager.probeIdentity({ id: server.id, workspaceRoot });
    if (!(await ask('是否测试这台服务器的连接？', `测试「${server.name}」可能启动本地程序或连接已配置的网址。`))) {
      return { ok: false, message: '用户取消了测试' };
    }
    assertAllowed();
    const after = await manager.probe({ id: server.id, workspaceRoot }, context.signal, expected);
    const current = after.servers.find((row) => row.id === server.id);
    return { ok: current?.status === 'connected', name: current?.name ?? null, status: current?.status ?? null, error: current?.error ?? null };
  }
  throw validationError('导入须提供配置，测试连接须提供服务器名称');
}
