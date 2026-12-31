import { unwrapAllComposerChips } from '../../shared/composer-chips.js';
import type { Message } from '../../shared/contracts.js';
import type { ProviderContentPart, ProviderTurnRequest } from '../ports.js';

type ContextMessage = ProviderTurnRequest['messages'][number];

/** 只投影中性正文和图片。协议私有的签名、思考块及原始工具配对留在原请求内。 */
export function sanitizeRouteHistory(messages: ContextMessage[]): ContextMessage[] {
  return messages.map(({ role, content, toolName }) => ({
    role,
    content: typeof content === 'string' ? content : content.flatMap<ProviderContentPart>(part => {
      if (part.type === 'text') return [{ type: 'text', text: part.text }];
      if (part.type === 'image') return [{ type: 'image', mimeType: part.mimeType, dataBase64: part.dataBase64 }];
      return [];
    }),
    ...(toolName ? { toolName } : {}),
  }));
}

/** 只使用已经落盘的工具结果和插话，以中性消息回放，避免合成跨协议调用 ID。 */
export function buildRouteCheckpoint(rows: Message[], originalUserId: string, assistantText: string): ContextMessage[] {
  const checkpoint: ContextMessage[] = [];
  for (const row of rows) {
    if (row.id === originalUserId) continue;
    if (row.role === 'user') {
      checkpoint.push({ role: 'user', content: unwrapAllComposerChips(row.content) });
    } else if (row.role === 'tool' && (row.status === 'completed' || row.status === 'failed')) {
      checkpoint.push({ role: 'tool', content: row.content, toolName: row.toolName });
    }
  }
  if (assistantText) checkpoint.push({ role: 'assistant', content: assistantText });
  if (checkpoint.length) checkpoint.push({
    role: 'user',
    content: '[模型续接] 从已有正文末尾直接继续，保留已完成的工作。不要复述已经发送的正文，也不要重复执行上文已有结果的工具调用。',
  });
  return checkpoint;
}
