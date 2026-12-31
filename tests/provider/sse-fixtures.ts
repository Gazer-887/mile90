import type { ProviderConfigPublic } from '../../src/shared/contracts.js';
import type { CredentialPort, StoragePort } from '../../src/core/ports.js';
import type { NetworkAuthorizationRequest } from '../../src/core/provider/types.js';

export interface SseFrameSpec {
  data: unknown | '[DONE]';
  delayMs?: number;
}

/**
 * 构造真实字节流 SSE 响应，支持按任意字节切片（含把多字节 UTF-8 汉字/Emoji 从中间劈开）。
 */
export function createChunkedSseResponse(
  frames: readonly SseFrameSpec[],
  options: {
    status?: number;
    splitEveryBytes?: number;
    headers?: Record<string, string>;
  } = {},
): Response {
  const encoder = new TextEncoder();
  const splitSize = options.splitEveryBytes ?? 0;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (const frame of frames) {
          if (frame.delayMs && frame.delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, frame.delayMs));
          }
          const payload =
            frame.data === '[DONE]'
              ? 'data: [DONE]\n\n'
              : `data: ${JSON.stringify(frame.data)}\n\n`;
          const bytes = encoder.encode(payload);

          if (splitSize > 0 && bytes.length > splitSize) {
            for (let offset = 0; offset < bytes.length; offset += splitSize) {
              controller.enqueue(bytes.subarray(offset, offset + splitSize));
            }
          } else {
            controller.enqueue(bytes);
          }
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  return new Response(stream, {
    status: options.status ?? 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      ...options.headers,
    },
  });
}

/**
 * 构造受控挂起、可被 AbortSignal 中断的字节流 SSE 响应。
 */
export function createAbortableSseResponse(params: {
  initialFrames: readonly SseFrameSpec[];
  signal?: AbortSignal;
}): Response {
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const frame of params.initialFrames) {
        if (frame.delayMs && frame.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, frame.delayMs));
        }
        const payload =
          frame.data === '[DONE]'
            ? 'data: [DONE]\n\n'
            : `data: ${JSON.stringify(frame.data)}\n\n`;
        controller.enqueue(encoder.encode(payload));
      }

      if (params.signal?.aborted) {
        controller.error(new DOMException('Aborted', 'AbortError'));
        return;
      }

      params.signal?.addEventListener(
        'abort',
        () => {
          try {
            controller.error(new DOMException('Aborted', 'AbortError'));
          } catch {
            // ignore already closed stream
          }
        },
        { once: true },
      );
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
    },
  });
}

export class InMemoryCredentialPort implements CredentialPort {
  private readonly keys = new Map<string, string>();

  async hasKey(providerId: string): Promise<boolean> {
    return this.keys.has(providerId);
  }

  async setKey(providerId: string, apiKey: string): Promise<void> {
    this.keys.set(providerId, apiKey);
  }

  async getKey(providerId: string): Promise<string | null> {
    return this.keys.get(providerId) ?? null;
  }

  async deleteKey(providerId: string): Promise<void> {
    this.keys.delete(providerId);
  }
}

export function createTestNetworkAuthorizer(
  mode: 'approve' | 'deny' = 'approve',
  recorded: NetworkAuthorizationRequest[] = [],
) {
  return async (request: NetworkAuthorizationRequest): Promise<void> => {
    recorded.push(request);
    if (mode === 'deny') {
      const { approvalDenied } = await import('../../src/core/errors.js');
      throw approvalDenied('测试拒绝外发网络请求');
    }
  };
}

export function officialDeepSeekConfigInput(
  overrides: Partial<Omit<ProviderConfigPublic, 'hasApiKey' | 'updatedAt'>> = {},
) {
  return {
    id: overrides.id ?? 'deepseek',
    name: overrides.name ?? 'DeepSeek 官方',
    protocol: overrides.protocol ?? ('deepseek' as const),
    baseUrl: overrides.baseUrl ?? 'https://api.deepseek.com',
    defaultModelId: overrides.defaultModelId ?? 'deepseek-flash',
  };
}

export type MinimalProviderStorage = Pick<
  StoragePort,
  'getProviderConfig' | 'getSession'
>;
