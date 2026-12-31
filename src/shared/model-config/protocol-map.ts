import type { ProviderProtocol } from '../contracts.js';
import type { ModelApiFormat } from './types.js';

/** 线上协议 → 公开参考数据 apiFormat。厂商差异（端点/认证/目录）在预设层，不参与这里。 */
export function protocolToModelApiFormat(
  protocol: ProviderProtocol,
): ModelApiFormat | null {
  switch (protocol) {
    case 'openai-compatible':
      return 'openai-chat-completions';
    case 'openai-responses':
      return 'openai-responses';
    case 'anthropic':
      return 'anthropic-messages';
    case 'gemini':
      return 'gemini-generate-content';
    default:
      return null;
  }
}
