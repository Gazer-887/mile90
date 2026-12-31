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
  buildOpenAIInitialMessages,
  buildPromptCacheKey,
  readOptionalFiniteNonNegative,
  rejectedOpenAIField,
} from './message-mappers.js';
import { repeatedUnknownToolError, type ToolBatchResult } from './tool-batch-executor.js';
import { createPostToolStepState, runPostToolStep, trackPrunableOutput, makeStepCallId, observeProviderResponse, streamDisconnected, type ProtocolLoopInput } from './protocol-loop.js';

export async function* runOpenAICompatibleLoop(params: ProtocolLoopInput): AsyncIterable<ProviderStreamChunk> {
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

  const messages = buildOpenAIInitialMessages(
    request.messages,
    request.workspaceRoot,
    knownSecrets,
  );

  const unknownToolCounts = new Map<string, number>();
  const stuckDetector = request.stuckDetector ?? new StuckDetector();
  const postStep = createPostToolStepState(params);
  const initialLength = messages.length;
  let includeStreamOptions = true;
  let promptCacheKey: string | null = buildPromptCacheKey(request.sessionId, resolvedModelId);

  for (let stepIndex = 0; ; stepIndex += 1) {
    if (postStep.historyDirty) {
      // 只重建续接前缀，留下本次协议已配对的调用和返回。
      messages.splice(0, initialLength, ...buildOpenAIInitialMessages(request.messages, request.workspaceRoot, knownSecrets));
      postStep.historyDirty = false;
    }
    toolState.currentStepIndex = stepIndex;
    if (toolOptions?.refreshDefinitions) {
      toolOptions.definitions = toolOptions.refreshDefinitions();
    }
    const openAITools = toolOptions
      ? toolOptions.definitions
          .filter((d) => d.supported)
          .map((d) => ({
            type: 'function' as const,
            function: {
              name: d.name,
              description: d.description,
              parameters: d.parameters,
            },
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

    const buildUsageChunk = (
      status: 'completed' | 'failed' | 'stopped',
      stats?: {
        inputTokens: number | null;
        outputTokens: number | null;
        cacheReadTokens: number | null;
        reasoningTokens: number | null;
        totalTokens: number | null;
      },
    ): ProviderStreamChunk => {
      const { outputDurationMs, totalDurationMs } = computeDurations();
      const inputTokens = stats?.inputTokens ?? null;
      const cacheReadTokens = stats?.cacheReadTokens ?? null;
      return {
        type: 'usage',
        usage: {
          callId: makeStepCallId(request.callId, stepIndex),
          role: 'main',
          providerId: validated.providerId,
          modelId: resolvedModelId,
          status,
          inputTokens,
          outputTokens: stats?.outputTokens ?? null,
          cacheReadTokens,
          cacheWriteTokens: null,
          reasoningTokens: stats?.reasoningTokens ?? null,
          totalTokens: stats?.totalTokens ?? null,
          cacheInclusion:
            inputTokens !== null && cacheReadTokens !== null ? 'inclusive' : null,
          outputDurationMs,
          totalDurationMs,
          contextInputTokens: inputTokens,
          contextWindowTokens,
          createdAt: params.clock.nowIso(),
        },
      };
    };

    let payload: Record<string, unknown> = {
      model: resolvedModelId,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (!injection.reasoningInjected && request.reasoningEffort) {
      payload.reasoning_effort = request.reasoningEffort;
    }
    if (injection.patch) {
      payload = mergeModelRequestPatch(payload, injection.patch);
    }
    if (openAITools.length > 0) payload.tools = openAITools;

    const makeBody = (): string => {
      const body = { ...payload };
      if (promptCacheKey !== null) body.prompt_cache_key = promptCacheKey;
      if (!includeStreamOptions) delete body.stream_options;
      return JSON.stringify({ ...body, messages });
    };

    const headers = buildProviderRequestHeaders({
      protocol: 'openai-compatible',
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
        if (response.status !== 400 || signal.aborted) break;

        const rejected = rejectedOpenAIField(errText);
        if (promptCacheKey !== null && (rejected === 'prompt_cache_key' || rejected === 'unspecified')) {
          promptCacheKey = null;
        } else if (includeStreamOptions && (rejected === 'stream_options' || rejected === 'unspecified')) {
          includeStreamOptions = false;
        } else {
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

    let assistantText = '';
    let streamEnded = false;
    let stepFinishReason: string | null = null;
    let latestUsage: {
      inputTokens: number | null;
      outputTokens: number | null;
      cacheReadTokens: number | null;
      reasoningTokens: number | null;
      totalTokens: number | null;
    } | undefined;

    const toolCallsByIndex = new Map<
      number,
      { id: string; name: string; argumentsText: string }
    >();

    try {
      for await (const frame of iterateSseEvents(response.body, signal, sseFirstFrameTimeoutMs(request.thinkingMode, request.reasoningEffort))) {
        if (signal.aborted) {
          if (!stepUsageEmitted) {
            stepUsageEmitted = true;
            yield buildUsageChunk('stopped', latestUsage);
          }
          return;
        }

        const rawData = frame.data.trim();
        if (!rawData) {
          continue;
        }
        if (rawData === '[DONE]') {
          streamEnded = true;
          break;
        }

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawData) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (parsed.error !== undefined && parsed.error !== null) {
          const errMsg =
            typeof parsed.error === 'object' &&
            typeof (parsed.error as Record<string, unknown>).message === 'string'
              ? String((parsed.error as Record<string, unknown>).message)
              : JSON.stringify(parsed.error);
          throw sanitizeProviderError(
            { message: redactSecrets(errMsg, knownSecrets) },
            knownSecrets,
            '模型流式返回错误',
            validated.providerId,
            () => t('errors.coreExt.provider.modelStreamError'),
          );
        }

        if (typeof parsed.usage === 'object' && parsed.usage !== null) {
          const u = parsed.usage as Record<string, unknown>;
          const promptDetails =
            typeof u.prompt_tokens_details === 'object' &&
            u.prompt_tokens_details !== null
              ? (u.prompt_tokens_details as Record<string, unknown>)
              : null;
          const completionDetails =
            typeof u.completion_tokens_details === 'object' &&
            u.completion_tokens_details !== null
              ? (u.completion_tokens_details as Record<string, unknown>)
              : null;

          latestUsage = {
            inputTokens: readOptionalFiniteNonNegative(u.prompt_tokens),
            outputTokens: readOptionalFiniteNonNegative(u.completion_tokens),
            cacheReadTokens:
              readOptionalFiniteNonNegative(u.prompt_cache_hit_tokens) ??
              readOptionalFiniteNonNegative(promptDetails?.cached_tokens),
            reasoningTokens: readOptionalFiniteNonNegative(
              completionDetails?.reasoning_tokens,
            ),
            totalTokens: readOptionalFiniteNonNegative(u.total_tokens),
          };
        }

        const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
        const choice = choices[0] as Record<string, unknown> | undefined;
        if (!choice) {
          continue;
        }

        if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
          stepFinishReason = choice.finish_reason;
          streamEnded = true;
        }

        const delta =
          typeof choice.delta === 'object' && choice.delta !== null
            ? (choice.delta as Record<string, unknown>)
            : null;
        if (!delta) {
          continue;
        }

        const reasoningPiece =
          typeof delta.reasoning_content === 'string'
            ? delta.reasoning_content
            : typeof delta.reasoning === 'string'
              ? delta.reasoning
              : '';
        if (reasoningPiece.length > 0) {
          markOutput();
          yield { type: 'reasoning-delta', delta: reasoningPiece };
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          markOutput();
          assistantText += delta.content;
          yield { type: 'text-delta', delta: delta.content };
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const rawTc of delta.tool_calls) {
            if (typeof rawTc !== 'object' || rawTc === null) {
              continue;
            }
            const tc = rawTc as Record<string, unknown>;
            const idx =
              typeof tc.index === 'number' && Number.isInteger(tc.index)
                ? tc.index
                : 0;
            let acc = toolCallsByIndex.get(idx);
            if (!acc) {
              acc = {
                id: '',
                name: '',
                argumentsText: '',
              };
              toolCallsByIndex.set(idx, acc);
            }
            if (typeof tc.id === 'string' && tc.id.trim()) {
              acc.id = tc.id.trim();
            }
            const fn =
              typeof tc.function === 'object' && tc.function !== null
                ? (tc.function as Record<string, unknown>)
                : null;
            if (fn) {
              if (typeof fn.name === 'string' && fn.name.trim()) {
                acc.name += fn.name;
              }
              if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
                markOutput();
                acc.argumentsText += fn.arguments;
              }
            }
          }
        }
      }
    } catch (err) {
      if (signal.aborted) {
        if (!stepUsageEmitted) {
          yield buildUsageChunk('stopped', latestUsage);
        }
        return;
      }
      if (!stepUsageEmitted) {
        yield buildUsageChunk('failed', latestUsage);
      }
      if (request.routeTools && !(err instanceof CoreError)) throw streamDisconnected();
      throw sanitizeProviderError(
        err,
        knownSecrets,
        '读取模型流式响应失败',
        validated.providerId,
        () => t('errors.coreExt.provider.modelStreamReadFailed'),
      );
    }

    if (signal.aborted) {
      if (!stepUsageEmitted) {
        yield buildUsageChunk('stopped', latestUsage);
      }
      return;
    }

    if (request.routeTools && !streamEnded) {
      yield buildUsageChunk('failed', latestUsage);
      throw streamDisconnected();
    }

    const collectedToolCalls = [...toolCallsByIndex.entries()]
      .sort(([a], [b]) => a - b)
      .map(([idx, tc]) => ({
        id: tc.id || `${request.callId}_step_${stepIndex}_tc_${idx}`,
        name: tc.name.trim(),
        argumentsText: tc.argumentsText,
      }))
      .filter((tc) => tc.name.length > 0);

    const shouldRunTools =
      collectedToolCalls.length > 0 &&
      stepFinishReason !== 'length' &&
      stepFinishReason !== 'content_filter';

    if (shouldRunTools) {
      if (!toolOptions) {
        yield buildUsageChunk('failed', latestUsage);
        throw new CoreError('HOST_MISCONFIG', '模型请求调用工具，但当前未注入工具执行器', {
          displayMessage: () => t('errors.coreExt.provider.noToolExecutor'),
          recoverable: false,
        });
      }

      messages.push({
        role: 'assistant',
        content: assistantText || null,
        tool_calls: collectedToolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.argumentsText || '{}',
          },
        })),
      });

      let batchResult: ToolBatchResult;
      try {
        batchResult = await params.executeToolCallBatch({
          items: collectedToolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            rawArgumentsText: tc.argumentsText,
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
        yield buildUsageChunk('failed', latestUsage);
        throw toolErr;
      }
      if (batchResult.aborted) {
        yield buildUsageChunk('stopped', latestUsage);
        return;
      }
      const imageMessages: Array<(typeof messages)[number]> = [];
      for (const outcome of batchResult.outcomes) {
        const output = { role: 'tool' as const, tool_call_id: outcome.id, content: outcome.contentText };
        messages.push(output);
        const images = (outcome.contentParts ?? []).filter((part) => part.type === 'image');
        const imageMessage: (typeof messages)[number] | null = images.length ? {
          role: 'user',
          content: images.map((part) => ({
            type: 'image_url',
            image_url: { url: `data:${part.mimeType};base64,${part.dataBase64}` },
          })),
        } : null;
        if (imageMessage) imageMessages.push(imageMessage);
        trackPrunableOutput(postStep, request, outcome, (summary) => {
          output.content = summary;
          if (imageMessage) {
            const index = messages.indexOf(imageMessage);
            if (index !== -1) messages.splice(index, 1);
          }
        });
      }
      messages.push(...imageMessages);

      yield buildUsageChunk('completed', latestUsage);

      const finishReason = await runPostToolStep(params, postStep, batchResult, latestUsage?.inputTokens ?? null, stuckDetector);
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
      stepFinishReason === null || stepFinishReason === 'stop'
        ? 'stop'
        : stepFinishReason === 'length'
          ? 'length'
          : stepFinishReason === 'content_filter'
            ? 'content-filter'
            : stepFinishReason;

    const isNormalStop = normalizedFinish === 'stop';
    yield buildUsageChunk(isNormalStop ? 'completed' : 'failed', latestUsage);
    yield { type: 'finish', finishReason: normalizedFinish };

    if (isNormalStop) {
      return;
    }

    if (normalizedFinish === 'length') {
      throw new CoreError(
        'PROVIDER_ERROR',
        '模型输出达到长度上限而被截断（finishReason=length）',
        { displayMessage: () => t('errors.coreExt.provider.outputTruncated'), recoverable: true, detail: 'length' },
      );
    }

    if (normalizedFinish === 'content-filter') {
      throw new CoreError(
        'PROVIDER_ERROR',
        '模型输出因触发内容安全过滤而中止（finishReason=content-filter）',
        { displayMessage: () => t('errors.coreExt.provider.contentFiltered'), recoverable: false, detail: 'content_filter' },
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
