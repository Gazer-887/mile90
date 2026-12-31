import { t } from '../../shared/i18n/index.js';
import { StuckDetector } from './stuck-detector.js';
import { mergeModelRequestPatch } from '../../shared/model-config/request.js';
import { CoreError } from '../errors.js';
import type { ProviderStreamChunk } from '../ports.js';
import { redactSecrets,sanitizeProviderError } from './config.js';
import {
buildProviderRequestHeaders,
iterateSseEvents, sseFirstFrameTimeoutMs,
parseHttpErrorMessage,
parseRetryAfterMs,
fetchWithRateLimitRetry,
providerRedirectMode,
} from './protocol-http.js';
import {
  ANTHROPIC_CACHE_CONTROL,
  type AnthropicContentBlock,
  type AnthropicMessage,
  buildAnthropicInitialMessages,
  readOptionalFiniteNonNegative,
  withAnthropicHistoryCache,
} from './message-mappers.js';
import { repeatedUnknownToolError, type ToolBatchResult } from './tool-batch-executor.js';
import { createPostToolStepState, runPostToolStep, trackPrunableOutput, makeStepCallId, observeProviderResponse, streamDisconnected, type ProtocolLoopInput } from './protocol-loop.js';

const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;

export async function* runAnthropicLoop(params: ProtocolLoopInput): AsyncIterable<ProviderStreamChunk> {
  const {
    request,
    validated,
    endpoint,
    resolvedModelId,
    apiKey,
    knownSecrets,
    toolOptions,
    toolState,
    contextWindowTokens,
    injection,
    signal,
  } = params;

  const initial = buildAnthropicInitialMessages(
    request.messages,
    request.workspaceRoot,
    knownSecrets,
    request.turnTailStart,
  );
  const messages: AnthropicMessage[] = [...initial.messages];
  const unknownToolCounts = new Map<string, number>();
  const stuckDetector = request.stuckDetector ?? new StuckDetector();
  const postStep = createPostToolStepState(params);
  const initialLength = messages.length;
  let includeCacheControl = true;
  let historyEnd = initial.historyEnd;

  for (let stepIndex = 0; ; stepIndex += 1) {
    if (postStep.historyDirty) {
      // 只重建续接前缀，留下本次协议已配对的调用和返回。
      messages.splice(0, initialLength, ...buildAnthropicInitialMessages(request.messages, request.workspaceRoot, knownSecrets, request.turnTailStart).messages);
      postStep.historyDirty = false;
    }
    toolState.currentStepIndex = stepIndex;
    if (toolOptions?.refreshDefinitions) {
      toolOptions.definitions = toolOptions.refreshDefinitions();
    }
    const anthropicTools = toolOptions
      ? toolOptions.definitions
          .filter((d) => d.supported)
          .map((d) => ({
            name: d.name,
            description: d.description,
            input_schema: d.parameters,
          }))
      : [];
    const stepStartedAtMs = performance.now();
    let firstOutputAtMs: number | null = null;
    let lastOutputAtMs: number | null = null;
    let stepUsageEmitted = false;

    const markOutput = () => {
      const now = performance.now();
      if (firstOutputAtMs === null) {
        firstOutputAtMs = now;
      }
      lastOutputAtMs = now;
    };

    const computeDurations = () => {
      const wallMs = performance.now() - stepStartedAtMs;
      const totalDurationMs = wallMs >= 1 ? Math.round(wallMs) : null;
      const outputDurationMs =
        firstOutputAtMs !== null &&
        lastOutputAtMs !== null &&
        lastOutputAtMs - firstOutputAtMs >= 1
          ? Math.round(lastOutputAtMs - firstOutputAtMs)
          : null;
      return { outputDurationMs, totalDurationMs };
    };

    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let cacheReadTokens: number | null = null;
    let cacheWriteTokens: number | null = null;

    const readContextInputTokens = () => inputTokens === null
      ? null : inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
    const buildUsageChunk = (
      status: 'completed' | 'failed' | 'stopped',
    ): ProviderStreamChunk => {
      const { outputDurationMs, totalDurationMs } = computeDurations();
      const cacheInclusion =
        inputTokens !== null && (cacheReadTokens !== null || cacheWriteTokens !== null) ? 'exclusive' : null;
      return {
        type: 'usage',
        usage: {
          callId: makeStepCallId(request.callId, stepIndex),
          role: 'main',
          providerId: validated.providerId,
          modelId: resolvedModelId,
          status,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens: null,
          totalTokens: null,
          cacheInclusion,
          outputDurationMs,
          totalDurationMs,
          contextInputTokens: readContextInputTokens(),
          contextWindowTokens,
          createdAt: params.clock.nowIso(),
        },
      };
    };

    let payload: Record<string, unknown> = {
      model: resolvedModelId,
      max_tokens: DEFAULT_ANTHROPIC_MAX_TOKENS,
      stream: true,
    };
    // 思考开关：Anthropic 面用 thinking.type（DeepSeek 官方 A 面即此口径）。
    if (request.thinkingMode !== undefined) {
      payload.thinking = { type: request.thinkingMode };
    }
    if (injection.patch) {
      payload = mergeModelRequestPatch(payload, injection.patch);
    }

    const cachedMessages = includeCacheControl ? withAnthropicHistoryCache(messages, historyEnd) : messages;
    const hasCacheControl = initial.system !== null || anthropicTools.length > 0 || cachedMessages !== messages;
    const makeBody = (): string => {
      const body = { ...payload };
      if (initial.system) {
        body.system = includeCacheControl
          ? [{ type: 'text', text: initial.system, cache_control: ANTHROPIC_CACHE_CONTROL }]
          : initial.system;
      }
      if (anthropicTools.length > 0) {
        body.tools = includeCacheControl
          ? anthropicTools.map((tool, index) => index === anthropicTools.length - 1
            ? { ...tool, cache_control: ANTHROPIC_CACHE_CONTROL }
            : tool)
          : anthropicTools;
      }
      body.messages = includeCacheControl ? cachedMessages : messages;
      return JSON.stringify(body);
    };

    const headers = buildProviderRequestHeaders({
      protocol: 'anthropic',
      authMode: validated.authMode,
      requestIdentity: validated.requestIdentity,
      apiKey,
      sessionId: request.sessionId,
      accept: 'text/event-stream, application/json',
      contentType: 'application/json',
      customHeaders: validated.customHeaders,
    });
    const redirect = providerRedirectMode(validated.authMode, validated.customHeaders);
    const onResponse = observeProviderResponse(params.onResponse, validated.providerId, resolvedModelId);

    let response: Response;
    let errText = '';
    try {
      for (;;) {
        response = await fetchWithRateLimitRetry(
          params.fetchImpl,
          endpoint,
          { method: 'POST', headers, body: makeBody(), redirect, signal },
          signal,
          () => params.clock.nowMs(),
          request.routeFallback ?? (request.routeTools !== undefined),
          onResponse,
        );
        if (response.ok || signal.aborted) break;
        errText = await response.text().catch(() => '');
        if (response.status !== 400 || signal.aborted || !includeCacheControl || !hasCacheControl) break;
        if (!/\bcache_control\b/i.test(errText)) break;
        includeCacheControl = false;
      }
    } catch (err) {
      if (signal.aborted) {
        if (!stepUsageEmitted) {
          yield buildUsageChunk('stopped');
        }
        return;
      }
      throw sanitizeProviderError(
        err,
        knownSecrets,
        `无法连接模型端点 ${endpoint}`,
        validated.providerId,
        () => t('errors.coreExt.provider.endpointUnreachable', { endpoint }),
      );
    }

    if (!response.ok) {
      if (signal.aborted) {
        yield buildUsageChunk('stopped');
        return;
      }
      yield buildUsageChunk('failed');
      throw sanitizeProviderError(
        {
          statusCode: response.status,
          retryAfterMs: parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null, params.clock.nowMs()),
          message: redactSecrets(
            parseHttpErrorMessage(errText, response.status),
            knownSecrets,
          ),
        },
        knownSecrets,
        `模型请求被拒绝（HTTP ${response.status}）`,
        validated.providerId,
        () => t('errors.coreExt.provider.requestRejected', { status: response.status }),
        { providerId: validated.providerId, modelId: resolvedModelId },
      );
    }

    if (!response.body) {
      if (request.routeTools) throw streamDisconnected();
      throw new CoreError('PROVIDER_ERROR', '上游模型接口未返回流式响应体', {
        displayMessage: () => t('errors.coreExt.provider.missingStreamBody'),
        recoverable: true,
      });
    }

    interface AnthropicBlockAcc {
      type: 'text' | 'thinking' | 'tool_use';
      text: string;
      thinking: string;
      signature: string;
      id: string;
      name: string;
      inputJson: string;
      initialInput: Record<string, unknown> | null;
    }

    const blocks = new Map<number, AnthropicBlockAcc>();
    let streamEnded = false;
    let stopReason: string | null = null;

    try {
      for await (const frame of iterateSseEvents(response.body, signal, sseFirstFrameTimeoutMs(request.thinkingMode, request.reasoningEffort))) {
        if (signal.aborted) {
          if (!stepUsageEmitted) {
            stepUsageEmitted = true;
            yield buildUsageChunk('stopped');
          }
          return;
        }

        const rawData = frame.data.trim();
        if (!rawData || rawData === '[DONE]') {
          continue;
        }

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawData) as Record<string, unknown>;
        } catch {
          continue;
        }

        const eventType =
          (typeof parsed.type === 'string' ? parsed.type : null) ?? frame.event;

        if (eventType === 'error') {
          const errObj =
            typeof parsed.error === 'object' && parsed.error !== null
              ? (parsed.error as Record<string, unknown>)
              : parsed;
          const msg =
            typeof errObj.message === 'string'
              ? errObj.message
              : JSON.stringify(errObj);
          throw sanitizeProviderError(
            { message: redactSecrets(msg, knownSecrets) },
            knownSecrets,
            'Anthropic 模型流式返回错误',
            validated.providerId,
            () => t('errors.coreExt.provider.anthropicStreamError'),
          );
        }

        if (eventType === 'message_start') {
          const msgObj =
            typeof parsed.message === 'object' && parsed.message !== null
              ? (parsed.message as Record<string, unknown>)
              : null;
          const usageObj =
            msgObj && typeof msgObj.usage === 'object' && msgObj.usage !== null
              ? (msgObj.usage as Record<string, unknown>)
              : null;
          if (usageObj) {
            inputTokens =
              readOptionalFiniteNonNegative(usageObj.input_tokens) ?? inputTokens;
            cacheReadTokens =
              readOptionalFiniteNonNegative(usageObj.cache_read_input_tokens) ??
              cacheReadTokens;
            cacheWriteTokens =
              readOptionalFiniteNonNegative(usageObj.cache_creation_input_tokens) ??
              cacheWriteTokens;
            outputTokens =
              readOptionalFiniteNonNegative(usageObj.output_tokens) ?? outputTokens;
          }
          continue;
        }

        if (eventType === 'content_block_start') {
          const index =
            typeof parsed.index === 'number' && Number.isInteger(parsed.index)
              ? parsed.index
              : blocks.size;
          const cb =
            typeof parsed.content_block === 'object' && parsed.content_block !== null
              ? (parsed.content_block as Record<string, unknown>)
              : null;
          if (!cb) {
            continue;
          }
          const cbType = typeof cb.type === 'string' ? cb.type : 'text';
          if (cbType === 'thinking') {
            const initThinking =
              typeof cb.thinking === 'string' ? cb.thinking : '';
            const acc: AnthropicBlockAcc = {
              type: 'thinking',
              text: '',
              thinking: initThinking,
              signature: typeof cb.signature === 'string' ? cb.signature : '',
              id: '',
              name: '',
              inputJson: '',
              initialInput: null,
            };
            blocks.set(index, acc);
            if (initThinking.length > 0) {
              markOutput();
              yield { type: 'reasoning-delta', delta: initThinking };
            }
          } else if (cbType === 'tool_use') {
            const initInput =
              typeof cb.input === 'object' &&
              cb.input !== null &&
              !Array.isArray(cb.input) &&
              Object.keys(cb.input as Record<string, unknown>).length > 0
                ? (cb.input as Record<string, unknown>)
                : null;
            blocks.set(index, {
              type: 'tool_use',
              text: '',
              thinking: '',
              signature: '',
              id: typeof cb.id === 'string' ? cb.id.trim() : '',
              name: typeof cb.name === 'string' ? cb.name.trim() : '',
              inputJson: '',
              initialInput: initInput,
            });
          } else {
            const initText = typeof cb.text === 'string' ? cb.text : '';
            blocks.set(index, {
              type: 'text',
              text: initText,
              thinking: '',
              signature: '',
              id: '',
              name: '',
              inputJson: '',
              initialInput: null,
            });
            if (initText.length > 0) {
              markOutput();
              yield { type: 'text-delta', delta: initText };
            }
          }
          continue;
        }

        if (eventType === 'content_block_delta') {
          const index =
            typeof parsed.index === 'number' && Number.isInteger(parsed.index)
              ? parsed.index
              : 0;
          const delta =
            typeof parsed.delta === 'object' && parsed.delta !== null
              ? (parsed.delta as Record<string, unknown>)
              : null;
          if (!delta) {
            continue;
          }
          const acc = blocks.get(index);
          const deltaType = typeof delta.type === 'string' ? delta.type : '';
          if (deltaType === 'text_delta' && typeof delta.text === 'string') {
            if (acc) {
              acc.text += delta.text;
            }
            if (delta.text.length > 0) {
              markOutput();
              yield { type: 'text-delta', delta: delta.text };
            }
          } else if (
            deltaType === 'thinking_delta' &&
            typeof delta.thinking === 'string'
          ) {
            if (acc) {
              acc.thinking += delta.thinking;
            }
            if (delta.thinking.length > 0) {
              markOutput();
              yield { type: 'reasoning-delta', delta: delta.thinking };
            }
          } else if (
            deltaType === 'signature_delta' &&
            typeof delta.signature === 'string'
          ) {
            if (acc) {
              acc.signature += delta.signature;
            }
          } else if (
            deltaType === 'input_json_delta' &&
            typeof delta.partial_json === 'string'
          ) {
            if (acc) {
              acc.inputJson += delta.partial_json;
            }
            if (delta.partial_json.length > 0) {
              markOutput();
            }
          }
          continue;
        }

        if (eventType === 'message_delta') {
          const delta =
            typeof parsed.delta === 'object' && parsed.delta !== null
              ? (parsed.delta as Record<string, unknown>)
              : null;
          if (delta && typeof delta.stop_reason === 'string') {
            stopReason = delta.stop_reason;
          }
          const usageObj =
            typeof parsed.usage === 'object' && parsed.usage !== null
              ? (parsed.usage as Record<string, unknown>)
              : null;
          if (usageObj) {
            outputTokens =
              readOptionalFiniteNonNegative(usageObj.output_tokens) ?? outputTokens;
            inputTokens =
              readOptionalFiniteNonNegative(usageObj.input_tokens) ?? inputTokens;
            cacheReadTokens =
              readOptionalFiniteNonNegative(usageObj.cache_read_input_tokens) ??
              cacheReadTokens;
            cacheWriteTokens =
              readOptionalFiniteNonNegative(usageObj.cache_creation_input_tokens) ??
              cacheWriteTokens;
          }
          continue;
        }

        if (eventType === 'message_stop') {
          streamEnded = true;
          break;
        }
      }
    } catch (err) {
      if (signal.aborted) {
        if (!stepUsageEmitted) {
          yield buildUsageChunk('stopped');
        }
        return;
      }
      if (!stepUsageEmitted) {
        yield buildUsageChunk('failed');
      }
      if (request.routeTools && !(err instanceof CoreError)) throw streamDisconnected();
      throw sanitizeProviderError(
        err,
        knownSecrets,
        '读取 Anthropic 流式响应失败',
        validated.providerId,
        () => t('errors.coreExt.provider.anthropicStreamReadFailed'),
      );
    }

    if (signal.aborted) {
      if (!stepUsageEmitted) {
        yield buildUsageChunk('stopped');
      }
      return;
    }

    if (request.routeTools && !streamEnded) {
      yield buildUsageChunk('failed');
      throw streamDisconnected();
    }

    const orderedBlocks = [...blocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, block]) => block);

    const toolUseBlocks = orderedBlocks
      .filter((b) => b.type === 'tool_use' && b.name.length > 0)
      .map((b, idx) => ({
        ...b,
        id: b.id || `${request.callId}_step_${stepIndex}_tu_${idx}`,
      }));

    const shouldRunTools =
      toolUseBlocks.length > 0 &&
      stopReason !== 'max_tokens' &&
      stopReason !== 'refusal';

    if (shouldRunTools) {
      if (!toolOptions) {
        yield buildUsageChunk('failed');
        throw new CoreError('HOST_MISCONFIG', '模型请求调用工具，但当前未注入工具执行器', {
          displayMessage: () => t('errors.coreExt.provider.noToolExecutor'),
          recoverable: false,
        });
      }

      const assistantContentBlocks: AnthropicContentBlock[] = [];
      const parsedInputs = new Map<string, Record<string, unknown>>();
      const parseErrors = new Map<
        string,
        { ok: false; code: string; message: string }
      >();

      for (const block of orderedBlocks) {
        if (block.type === 'thinking' && block.thinking.length > 0) {
          assistantContentBlocks.push({
            type: 'thinking',
            thinking: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
          });
        } else if (block.type === 'text' && block.text.length > 0) {
          assistantContentBlocks.push({ type: 'text', text: block.text });
        }
      }

      for (const tu of toolUseBlocks) {
        const trimmedJson = tu.inputJson.trim();
        let parsedInput: Record<string, unknown> = {};
        if (trimmedJson.length > 0) {
          try {
            const val = JSON.parse(trimmedJson) as unknown;
            if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
              parsedInput = val as Record<string, unknown>;
            } else {
              parseErrors.set(tu.id, {
                ok: false,
                code: 'VALIDATION_ERROR',
                message: `工具 ${tu.name} 参数必须为 JSON 对象`,
              });
            }
          } catch {
            parseErrors.set(tu.id, {
              ok: false,
              code: 'VALIDATION_ERROR',
              message: `工具 ${tu.name} 参数 JSON 解析失败`,
            });
          }
        } else if (tu.initialInput) {
          parsedInput = tu.initialInput;
        }
        parsedInputs.set(tu.id, parsedInput);
        assistantContentBlocks.push({
          type: 'tool_use',
          id: tu.id,
          name: tu.name,
          input: parsedInput,
        });
      }

      messages.push({
        role: 'assistant',
        content: assistantContentBlocks,
      });

      let batchResult: ToolBatchResult;
      try {
        batchResult = await params.executeToolCallBatch({
          items: toolUseBlocks.map((tu) => ({
            id: tu.id,
            name: tu.name,
            preParsedInput: parsedInputs.get(tu.id) ?? {},
            preParseError: parseErrors.get(tu.id),
          })),
          toolOptions,
          toolState,
          request,
          stepIndex,
          signal,
          unknownToolCounts,
          stuckDetector,
        });
      } catch (toolErr) {
        yield buildUsageChunk('failed');
        throw toolErr;
      }
      if (batchResult.aborted) {
        yield buildUsageChunk('stopped');
        return;
      }
      const toolResultBlocks: AnthropicContentBlock[] = batchResult.outcomes.map((outcome) => ({
        type: 'tool_result',
        tool_use_id: outcome.id,
        content: outcome.contentParts?.map((part) => part.type === 'image'
          ? { type: 'image', source: { type: 'base64', media_type: part.mimeType, data: part.dataBase64 } }
          : { type: 'text', text: part.text }) ?? outcome.contentText,
        ...(outcome.isError ? { is_error: true } : {}),
      }));

      batchResult.outcomes.forEach((outcome, index) => {
        const result = toolResultBlocks[index];
        if (result?.type === 'tool_result') {
          trackPrunableOutput(postStep, request, outcome, (summary) => { result.content = summary; });
        }
      });
      messages.push({
        role: 'user',
        content: toolResultBlocks,
      });
      historyEnd = messages.length - 1;

      yield buildUsageChunk('completed');

      const finishReason = await runPostToolStep(params, postStep, batchResult, readContextInputTokens(), stuckDetector);
      if (finishReason) {
        yield { type: 'finish', finishReason };
        return;
      }
      if (batchResult.repeatedUnknownTool) {
        yield { type: 'finish', finishReason: 'tool-calls' };
        throw repeatedUnknownToolError(
          batchResult.repeatedUnknownTool.name,
          batchResult.repeatedUnknownTool.count,
        );
      }
      if (batchResult.correction) {
        messages.push({ role: 'user', content: batchResult.correction });
      }

      // 插话：模型连续调工具时，用户可在工具步之间补充一句。
      // 不传钩子时整段跳过，行为与之前完全一致。
      for (const item of (await request.takePendingInjections?.()) ?? []) {
        messages.push({ role: 'user', content: item.content });
      }

      continue;
    }

    const normalizedFinish =
      stopReason === null ||
      stopReason === 'end_turn' ||
      stopReason === 'stop_sequence'
        ? 'stop'
        : stopReason === 'max_tokens'
          ? 'length'
          : stopReason === 'refusal'
            ? 'content-filter'
            : stopReason;

    const isNormalStop = normalizedFinish === 'stop';
    yield buildUsageChunk(isNormalStop ? 'completed' : 'failed');
    yield { type: 'finish', finishReason: normalizedFinish };

    if (isNormalStop) {
      return;
    }

    if (normalizedFinish === 'length') {
      throw new CoreError(
        'PROVIDER_ERROR',
        '模型输出达到长度上限而被截断（finishReason=length）',
        { displayMessage: () => t('errors.coreExt.provider.outputTruncated'), recoverable: true, detail: 'max_tokens' },
      );
    }

    if (normalizedFinish === 'content-filter') {
      throw new CoreError(
        'PROVIDER_ERROR',
        '模型输出因触发内容安全过滤而中止（finishReason=content-filter）',
        { displayMessage: () => t('errors.coreExt.provider.contentFiltered'), recoverable: false, detail: 'refusal' },
      );
    }

    throw new CoreError(
      'PROVIDER_ERROR',
      redactSecrets(
        `模型生成异常结束（finishReason=${normalizedFinish}）`,
        knownSecrets,
      ),
      { displayMessage: () => redactSecrets(t('errors.coreExt.provider.finishAbnormal', { reason: normalizedFinish }), knownSecrets), recoverable: true, detail: normalizedFinish },
    );
  }
}
