import { createHash } from 'node:crypto';
import type { ProviderProtocol } from '../../shared/contracts.js';
import { plainObject } from '../../shared/model-config/json-safety.js';
import type { CompleteOnceResult,CompleteOnceUsage,ProviderContentPart,ProviderTurnRequest } from '../ports.js';
import { sanitizeOutboundText, shouldPreserveWorkspacePaths } from './config.js';
import { parseHttpErrorMessage } from './protocol-http.js';

export function buildPromptCacheKey(sessionId: string, resolvedModelId: string): string {
  const digest = createHash('sha256').update(`${sessionId}:${resolvedModelId}`).digest('hex');
  return `jsll:${digest.slice(0, 24)}`;
}

export function rejectedOpenAIField(
  errorText: string,
): 'prompt_cache_key' | 'stream_options' | 'unspecified' | null {
  if (/\bprompt_cache_key\b/i.test(errorText)) {
    const unsupported = /\b(?:unknown|unrecognized|unsupported)(?:_(?:field|parameter|argument))?\b|\b(?:not supported|not allowed|not permitted|extra_forbidden)\b/i;
    return unsupported.test(errorText) ? 'prompt_cache_key' : null;
  }
  if (/\bstream_options\b/i.test(errorText)) return 'stream_options';
  const message = parseHttpErrorMessage(errorText, 400);
  return /^(?:unknown|unrecognized)\s+(?:field|(?:request\s+)?(?:parameter|argument))\.?$/i.test(message)
    ? 'unspecified'
    : null;
}

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null | OpenAIUserContentPart[];
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
}

/** OpenAI Chat 的多模态 content part：文本与 data URL 图片。 */
type OpenAIUserContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export const ANTHROPIC_CACHE_CONTROL = { type: 'ephemeral' } as const;

export interface AnthropicContentBlock {
  type: 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'image';
  cache_control?: typeof ANTHROPIC_CACHE_CONTROL;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | AnthropicContentBlock[];
  is_error?: boolean;
  /** image 块：base64 内联来源。 */
  source?: {
    type: 'base64';
    media_type: string;
    data: string;
  };
}

export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

export function buildOpenAIInitialMessages(
  messages: ProviderTurnRequest['messages'],
  workspaceRoot: string,
  knownSecrets: readonly (string | null | undefined)[],
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') {
      out.push({
        role: 'system',
        content: typeof msg.content === 'string' ? msg.content : contentPartsToPlainText(msg.content),
      });
      continue;
    }
    if (msg.role === 'user' || msg.role === 'assistant') {
      out.push({
        role: msg.role,
        content: toOpenAIContent(msg.content),
      });
      continue;
    }
    const plain = typeof msg.content === 'string' ? msg.content : contentPartsToPlainText(msg.content);
    if (msg.role === 'tool' && plain.trim().length > 0) {
      const sanitized = sanitizeOutboundText(plain, {
        workspaceRoot,
        knownSecrets,
        preserveWorkspacePaths: shouldPreserveWorkspacePaths(msg.toolName),
      });
      out.push({
        role: 'assistant',
        content: `[历史工具执行记录 · ${msg.toolName ?? 'tool'}]\n${sanitized}`,
      });
    }
  }
  return out;
}

/**
 * 核心 content parts → OpenAI Chat 形状。
 * 纯文本仍给字符串（老端点对 parts 数组更挑剔），只有含图片时才升级为数组。
 */
export function toOpenAIContent(
  content: string | ProviderContentPart[],
): string | null | OpenAIUserContentPart[] {
  if (typeof content === 'string') {
    return content;
  }
  if (!content.some((part) => part.type === 'image')) {
    return contentPartsToPlainText(content);
  }
  const parts: OpenAIUserContentPart[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text.length > 0) parts.push({ type: 'text', text: part.text });
    } else {
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${part.mimeType};base64,${part.dataBase64}` },
      });
    }
  }
  return parts;
}

/** 丢弃图片、只保留文本：给不支持图片的链路（系统提示、工具历史）兜底。 */
function contentPartsToPlainText(content: string | ProviderContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n\n');
}

export type GeminiPart = {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: { output: string }; id?: string };
};

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export function toGeminiParts(content: string | ProviderContentPart[]): GeminiPart[] {
  return typeof content === 'string' ? (content ? [{ text: content }] : [])
    : content.flatMap<GeminiPart>((part) => part.type === 'image'
      ? [{ inlineData: { mimeType: part.mimeType, data: part.dataBase64 } }]
      : part.text ? [{ text: part.text }] : []);
}

export function buildGeminiInitialMessages(
  messages: ProviderTurnRequest['messages'],
  workspaceRoot: string,
  knownSecrets: readonly string[],
): { contents: GeminiContent[]; systemInstruction?: { parts: GeminiPart[] } } {
  const contents: GeminiContent[] = [];
  const system: string[] = [];
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'assistant') {
      const parts = toGeminiParts(message.content);
      if (parts.length) contents.push({ role: message.role === 'user' ? 'user' : 'model', parts });
      continue;
    }
    const text = contentPartsToPlainText(message.content);
    if (!text.trim()) continue;
    if (message.role === 'system') system.push(text);
    if (message.role === 'tool') {
      // 跨轮持久化消息只有工具结果正文，没有可成对重放的原生调用和签名。
      contents.push({ role: 'model', parts: [{
        text: `[历史工具执行记录 · ${message.toolName ?? 'tool'}]\n${sanitizeOutboundText(text, {
          workspaceRoot,
          knownSecrets,
          preserveWorkspacePaths: shouldPreserveWorkspacePaths(message.toolName),
        })}`,
      }] });
    }
  }
  return { contents, ...(system.length ? { systemInstruction: { parts: [{ text: system.join('\n\n') }] } } : {}) };
}

export function readGeminiCandidate(payload: Record<string, unknown>): {
  parts: GeminiPart[];
  finishReason: string | null;
} {
  const first: unknown = Array.isArray(payload.candidates) ? payload.candidates[0] : null;
  const candidate = plainObject(first) ? first : null;
  const content = candidate?.content;
  const feedback = payload.promptFeedback;
  const reason = candidate?.finishReason ?? (plainObject(feedback) ? feedback.blockReason : null);
  return {
    parts: plainObject(content) && Array.isArray(content.parts) ? content.parts.filter(plainObject) as GeminiPart[] : [],
    finishReason: typeof reason === 'string' && reason !== 'FINISH_REASON_UNSPECIFIED' && reason !== 'BLOCK_REASON_UNSPECIFIED' ? reason : null,
  };
}

export function readGeminiUsage(metadata: unknown): Omit<CompleteOnceUsage, 'totalDurationMs'> | null {
  if (!plainObject(metadata)) return null;
  const inputTokens = readOptionalFiniteNonNegative(metadata.promptTokenCount);
  const cacheReadTokens = readOptionalFiniteNonNegative(metadata.cachedContentTokenCount);
  return {
    inputTokens,
    outputTokens: readOptionalFiniteNonNegative(metadata.candidatesTokenCount),
    cacheReadTokens,
    cacheWriteTokens: null,
    reasoningTokens: readOptionalFiniteNonNegative(metadata.thoughtsTokenCount),
    totalTokens: readOptionalFiniteNonNegative(metadata.totalTokenCount),
    cacheInclusion: inputTokens !== null && cacheReadTokens !== null ? 'inclusive' : null,
  };
}

export type ResponsesInputItem =
  | {
      role: 'user' | 'assistant' | 'system';
      content: string | Array<{ type: 'input_text'; text: string } | { type: 'input_image'; image_url: string }>;
    }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string };

export function buildResponsesInitialInput(
  messages: ProviderTurnRequest['messages'],
  workspaceRoot: string,
  knownSecrets: readonly (string | null | undefined)[],
  turnTailStart = messages.length,
): { instructions: string | null; input: ResponsesInputItem[] } {
  const systemParts: string[] = [];
  const input: ResponsesInputItem[] = [];
  for (const [index, msg] of messages.entries()) {
    if (msg.role === 'system') {
      const plain = contentPartsToPlainText(msg.content);
      if (plain.trim()) {
        if (index < turnTailStart) systemParts.push(plain);
        else input.push({ role: 'system', content: plain });
      }
      continue;
    }
    if (msg.role === 'user' || msg.role === 'assistant') {
      input.push({ role: msg.role, content: toResponsesContent(msg.content) });
      continue;
    }
    const plain = contentPartsToPlainText(msg.content);
    if (msg.role === 'tool' && plain.trim().length > 0) {
      const sanitized = sanitizeOutboundText(plain, {
        workspaceRoot,
        knownSecrets,
        preserveWorkspacePaths: shouldPreserveWorkspacePaths(msg.toolName),
      });
      input.push({
        role: 'assistant',
        content: `[历史工具执行记录 · ${msg.toolName ?? 'tool'}]\n${sanitized}`,
      });
    }
  }
  return {
    instructions: systemParts.length > 0 ? systemParts.join('\n\n') : null,
    input,
  };
}

/** 核心 content parts → Responses 形状：input_text / input_image（data URL）。 */
export function toResponsesContent(
  content: string | ProviderContentPart[],
): string | Array<{ type: 'input_text'; text: string } | { type: 'input_image'; image_url: string }> {
  if (typeof content === 'string') {
    return content;
  }
  if (!content.some((part) => part.type === 'image')) {
    return contentPartsToPlainText(content);
  }
  return content.map((part) =>
    part.type === 'text'
      ? { type: 'input_text' as const, text: part.text }
      : {
          type: 'input_image' as const,
          image_url: `data:${part.mimeType};base64,${part.dataBase64}`,
        },
  );
}

export function buildAnthropicInitialMessages(
  messages: ProviderTurnRequest['messages'],
  workspaceRoot: string,
  knownSecrets: readonly (string | null | undefined)[],
  turnTailStart?: number,
): { system: string | null; messages: AnthropicMessage[]; historyEnd: number } {
  const systemParts: string[] = [];
  const merged: AnthropicMessage[] = [];
  const historyLimit = turnTailStart ?? messages.length - 1;
  let historyEnd = -1;

  for (const [index, msg] of messages.entries()) {
    let item: AnthropicMessage;
    if (msg.role === 'system') {
      const plain = contentPartsToPlainText(msg.content);
      if (!plain.trim()) continue;
      if (turnTailStart === undefined || index < turnTailStart) {
        systemParts.push(plain);
        continue;
      }
      // Messages API 只有 user/assistant 消息角色，将本轮补充上下文随用户输入发送。
      item = { role: 'user', content: plain };
    } else if (msg.role === 'user' || msg.role === 'assistant') {
      item = { role: msg.role, content: toAnthropicContent(msg.content) };
    } else if (msg.role === 'tool') {
      const plain = contentPartsToPlainText(msg.content);
      if (!plain.trim()) continue;
      const sanitized = sanitizeOutboundText(plain, {
        workspaceRoot,
        knownSecrets,
        preserveWorkspacePaths: shouldPreserveWorkspacePaths(msg.toolName),
      });
      item = {
        role: 'assistant',
        content: `[历史工具执行记录 · ${msg.toolName ?? 'tool'}]\n${sanitized}`,
      };
    } else {
      continue;
    }

    // 兼容要求 user/assistant 交替的端点，保留同角色消息合并及其中的图片块。
    const prev = merged.at(-1);
    if (prev?.role === item.role) {
      prev.content = mergeAnthropicContent(prev.content, item.content);
    } else {
      merged.push(item);
    }
    if (index < historyLimit) {
      historyEnd = merged.length - 1;
    } else if (historyEnd === merged.length - 1) {
      // 上一条历史消息和动态尾部合并时，断点退至前一条完整历史消息。
      historyEnd -= 1;
    }
  }

  return {
    system: systemParts.length > 0 ? systemParts.join('\n\n') : null,
    messages: merged,
    historyEnd,
  };
}

export function withAnthropicHistoryCache(
  messages: AnthropicMessage[],
  historyEnd: number,
): AnthropicMessage[] {
  const message = messages[historyEnd];
  if (!message) return messages;
  const content: AnthropicContentBlock[] = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : message.content;
  const last = content.at(-1);
  if (!last || last.type === 'thinking' || (last.type === 'text' && !last.text?.trim())) return messages;

  const cached = [...messages];
  cached[historyEnd] = {
    role: message.role,
    content: [...content.slice(0, -1), { ...last, cache_control: ANTHROPIC_CACHE_CONTROL }],
  };
  return cached;
}

/** 核心 content parts → Anthropic 形状：text 块与 base64 image 块。 */
export function toAnthropicContent(
  content: string | ProviderContentPart[],
): string | AnthropicContentBlock[] {
  if (typeof content === 'string') {
    return content;
  }
  if (!content.some((part) => part.type === 'image')) {
    return contentPartsToPlainText(content);
  }
  const blocks: AnthropicContentBlock[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text.length > 0) blocks.push({ type: 'text', text: part.text });
    } else {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: part.mimeType,
          data: part.dataBase64,
        },
      });
    }
  }
  return blocks;
}

function mergeAnthropicContent(
  left: string | AnthropicContentBlock[],
  right: string | AnthropicContentBlock[],
): string | AnthropicContentBlock[] {
  if (typeof left === 'string' && typeof right === 'string') {
    return `${left}\n\n${right}`;
  }
  const leftBlocks: AnthropicContentBlock[] =
    typeof left === 'string' ? [{ type: 'text', text: left }] : left;
  const rightBlocks: AnthropicContentBlock[] =
    typeof right === 'string' ? [{ type: 'text', text: right }] : right;
  return [...leftBlocks, ...rightBlocks];
}

export function readOptionalFiniteNonNegative(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

/**
 * 从非流式响应体里取出补全文本。
 * 判官只关心一行结论，取不到文本时返回空串由调用方回退规则链。
 */
export function extractCompletionText(protocol: ProviderProtocol, raw: string): string {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return '';
  }
  if (typeof json !== 'object' || json === null) return '';
  const obj = json as Record<string, unknown>;

  if (protocol === 'gemini') {
    return readGeminiCandidate(obj).parts.flatMap((part) =>
      part.thought !== true && typeof part.text === 'string' ? [part.text] : []).join('');
  }

  if (protocol === 'anthropic') {
    const blocks = Array.isArray(obj.content) ? obj.content : [];
    const parts = blocks
      .map((block) => {
        if (typeof block !== 'object' || block === null) return '';
        const b = block as Record<string, unknown>;
        return b.type === 'text' && typeof b.text === 'string' ? b.text : '';
      })
      .filter((t) => t.length > 0);
    return parts.join('\n');
  }

  if (protocol === 'openai-responses') {
    if (typeof obj.output_text === 'string' && obj.output_text.trim()) {
      return obj.output_text;
    }
    const output = Array.isArray(obj.output) ? obj.output : [];
    const parts: string[] = [];
    for (const item of output) {
      if (typeof item !== 'object' || item === null) continue;
      const node = item as Record<string, unknown>;
      const content = Array.isArray(node.content) ? node.content : [];
      for (const c of content) {
        if (typeof c !== 'object' || c === null) continue;
        const cc = c as Record<string, unknown>;
        if (typeof cc.text === 'string') parts.push(cc.text);
      }
    }
    return parts.join('\n');
  }

  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first = choices[0];
  if (typeof first !== 'object' || first === null) return '';
  const message = (first as Record<string, unknown>).message;
  if (typeof message !== 'object' || message === null) return '';
  const content = (message as Record<string, unknown>).content;
  return typeof content === 'string' ? content : '';
}

/**
 * 解析单次非流式补全的完整结果（正文、真实用量与是否因输出上限截断）。
 */
export function extractCompletionDetails(
  protocol: ProviderProtocol,
  raw: string,
  totalDurationMs: number,
): CompleteOnceResult {
  const text = extractCompletionText(protocol, raw);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { text, usage: null, truncated: false, finishReason: null };
  }
  if (typeof json !== 'object' || json === null) {
    return { text, usage: null, truncated: false, finishReason: null };
  }
  const obj = json as Record<string, unknown>;
  const safeDuration = Math.max(0, Math.round(totalDurationMs));

  if (protocol === 'gemini') {
    const { finishReason } = readGeminiCandidate(obj);
    const usage = readGeminiUsage(obj.usageMetadata);
    return {
      text,
      usage: usage ? { ...usage, totalDurationMs: safeDuration } : null,
      truncated: finishReason === 'MAX_TOKENS',
      finishReason,
    };
  }

  if (protocol === 'anthropic') {
    const stopReason = typeof obj.stop_reason === 'string' ? obj.stop_reason : null;
    const u =
      typeof obj.usage === 'object' && obj.usage !== null
        ? (obj.usage as Record<string, unknown>)
        : null;
    const usage: CompleteOnceUsage | null = u
      ? {
          inputTokens: readOptionalFiniteNonNegative(u.input_tokens),
          outputTokens: readOptionalFiniteNonNegative(u.output_tokens),
          cacheReadTokens: readOptionalFiniteNonNegative(u.cache_read_input_tokens),
          cacheWriteTokens: readOptionalFiniteNonNegative(u.cache_creation_input_tokens),
          reasoningTokens: null,
          totalTokens: null,
          cacheInclusion: 'exclusive',
          totalDurationMs: safeDuration,
        }
      : null;
    return {
      text,
      usage,
      truncated: stopReason === 'max_tokens',
      finishReason: stopReason,
    };
  }

  if (protocol === 'openai-responses') {
    const status = typeof obj.status === 'string' ? obj.status : null;
    const incompleteDetails =
      typeof obj.incomplete_details === 'object' && obj.incomplete_details !== null
        ? (obj.incomplete_details as Record<string, unknown>)
        : null;
    const incompleteReason =
      typeof incompleteDetails?.reason === 'string' ? incompleteDetails.reason : null;
    const finishReason = status === 'incomplete' ? (incompleteReason ?? 'incomplete') : status;
    const u =
      typeof obj.usage === 'object' && obj.usage !== null
        ? (obj.usage as Record<string, unknown>)
        : null;
    const inputDetails =
      u && typeof u.input_tokens_details === 'object' && u.input_tokens_details !== null
        ? (u.input_tokens_details as Record<string, unknown>)
        : null;
    const outputDetails =
      u && typeof u.output_tokens_details === 'object' && u.output_tokens_details !== null
        ? (u.output_tokens_details as Record<string, unknown>)
        : null;
    const usage: CompleteOnceUsage | null = u
      ? {
          inputTokens: readOptionalFiniteNonNegative(u.input_tokens),
          outputTokens: readOptionalFiniteNonNegative(u.output_tokens),
          cacheReadTokens: readOptionalFiniteNonNegative(inputDetails?.cached_tokens),
          cacheWriteTokens: null,
          reasoningTokens: readOptionalFiniteNonNegative(outputDetails?.reasoning_tokens),
          totalTokens: readOptionalFiniteNonNegative(u.total_tokens),
          cacheInclusion: 'inclusive',
          totalDurationMs: safeDuration,
        }
      : null;
    return {
      text,
      usage,
      truncated:
        status === 'incomplete' &&
        (incompleteReason === 'max_output_tokens' || incompleteReason === null),
      finishReason,
    };
  }

  // openai-compatible
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first =
    typeof choices[0] === 'object' && choices[0] !== null
      ? (choices[0] as Record<string, unknown>)
      : null;
  const finishReason = typeof first?.finish_reason === 'string' ? first.finish_reason : null;
  const u =
    typeof obj.usage === 'object' && obj.usage !== null
      ? (obj.usage as Record<string, unknown>)
      : null;
  const promptDetails =
    u && typeof u.prompt_tokens_details === 'object' && u.prompt_tokens_details !== null
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : null;
  const completionDetails =
    u && typeof u.completion_tokens_details === 'object' && u.completion_tokens_details !== null
      ? (u.completion_tokens_details as Record<string, unknown>)
      : null;
  const usage: CompleteOnceUsage | null = u
    ? {
        inputTokens: readOptionalFiniteNonNegative(u.prompt_tokens),
        outputTokens: readOptionalFiniteNonNegative(u.completion_tokens),
        cacheReadTokens:
          readOptionalFiniteNonNegative(u.prompt_cache_hit_tokens) ??
          readOptionalFiniteNonNegative(promptDetails?.cached_tokens),
        cacheWriteTokens: null,
        reasoningTokens: readOptionalFiniteNonNegative(completionDetails?.reasoning_tokens),
        totalTokens: readOptionalFiniteNonNegative(u.total_tokens),
        cacheInclusion: 'inclusive',
        totalDurationMs: safeDuration,
      }
    : null;
  return {
    text,
    usage,
    truncated: finishReason === 'length',
    finishReason,
  };
}
