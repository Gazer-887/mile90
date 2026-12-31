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
  type ResponsesInputItem,
  buildPromptCacheKey,
  buildResponsesInitialInput,
  readOptionalFiniteNonNegative,
  rejectedOpenAIField,
} from './message-mappers.js';
import { repeatedUnknownToolError, type ToolBatchResult } from './tool-batch-executor.js';
import { createPostToolStepState, runPostToolStep, trackPrunableOutput, makeStepCallId, observeProviderResponse, streamDisconnected, type ProtocolLoopInput } from './protocol-loop.js';

export async function* runOpenAIResponsesLoop(params: ProtocolLoopInput): AsyncIterable<ProviderStreamChunk> {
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

  const initial = buildResponsesInitialInput(
    request.messages,
    request.workspaceRoot,
    knownSecrets,
    request.turnTailStart,
  );
  const input: ResponsesInputItem[] = [...initial.input];
  const unknownToolCounts = new Map<string, number>();
  const stuckDetector = request.stuckDetector ?? new StuckDetector();
  const postStep = createPostToolStepState(params);
  const initialLength = input.length;
  let promptCacheKey: string | null = buildPromptCacheKey(request.sessionId, resolvedModelId);

  for (let stepIndex = 0; ; stepIndex += 1) {
    if (postStep.historyDirty) {
      // 只重建续接前缀，留下本次协议已配对的调用和返回。
      input.splice(0, initialLength, ...buildResponsesInitialInput(request.messages, request.workspaceRoot, knownSecrets, request.turnTailStart).input);
      postStep.historyDirty = false;
    }
    toolState.currentStepIndex = stepIndex;
    if (toolOptions?.refreshDefinitions) {
      toolOptions.definitions = toolOptions.refreshDefinitions();
    }
    // Responses API 的 function 工具为扁平结构（name/parameters 在顶层）。
    const responsesTools = toolOptions
      ? toolOptions.definitions
          .filter((d) => d.supported)
          .map((d) => ({
            type: 'function' as const,
            name: d.name,
            description: d.description,
            parameters: d.parameters,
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
      // 默认不在供应商侧留存对话；需要留存时由模型高级配置的 patch 覆盖为 true。
      store: false,
    };
    if (!injection.reasoningInjected && request.reasoningEffort) {
      payload.reasoning = { effort: request.reasoningEffort };
    }
    if (injection.patch) {
      payload = mergeModelRequestPatch(payload, injection.patch);
    }
    if (initial.instructions) payload.instructions = initial.instructions;
    if (responsesTools.length > 0) payload.tools = responsesTools;

    const makeBody = (): string => JSON.stringify({
      ...payload,
      ...(promptCacheKey !== null ? { prompt_cache_key: promptCacheKey } : {}),
      input,
    });

    const headers = buildProviderRequestHeaders({
      protocol: 'openai-responses',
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
        if (response.status !== 400 || signal.aborted || promptCacheKey === null) break;
        const rejected = rejectedOpenAIField(errText);
        if (rejected !== 'prompt_cache_key' && rejected !== 'unspecified') break;
        promptCacheKey = null;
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

    const readResponsesUsage = (raw: unknown): void => {
      if (typeof raw !== 'object' || raw === null) {
        return;
      }
      const u = raw as Record<string, unknown>;
      const inputDetails =
        typeof u.input_tokens_details === 'object' && u.input_tokens_details !== null
          ? (u.input_tokens_details as Record<string, unknown>)
          : null;
      const outputDetails =
        typeof u.output_tokens_details === 'object' && u.output_tokens_details !== null
          ? (u.output_tokens_details as Record<string, unknown>)
          : null;
      latestUsage = {
        inputTokens: readOptionalFiniteNonNegative(u.input_tokens),
        outputTokens: readOptionalFiniteNonNegative(u.output_tokens),
        cacheReadTokens: readOptionalFiniteNonNegative(inputDetails?.cached_tokens),
        reasoningTokens: readOptionalFiniteNonNegative(outputDetails?.reasoning_tokens),
        totalTokens: readOptionalFiniteNonNegative(u.total_tokens),
      };
    };

    const registerFunctionCallItem = (
      item: Record<string, unknown>,
      outputIndex: number,
    ): void => {
      const callId =
        typeof item.call_id === 'string' && item.call_id.trim()
          ? item.call_id.trim()
          : typeof item.id === 'string'
            ? item.id.trim()
            : '';
      const name = typeof item.name === 'string' ? item.name : '';
      const acc = toolCallsByIndex.get(outputIndex) ?? {
        id: '',
        name: '',
        argumentsText: '',
      };
      if (callId) {
        acc.id = callId;
      }
      if (name) {
        acc.name = name;
      }
      if (typeof item.arguments === 'string' && item.arguments.length > 0) {
        // output_item.done / response.completed 携带完整参数，覆盖增量累积。
        acc.argumentsText = item.arguments;
      }
      toolCallsByIndex.set(outputIndex, acc);
    };

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      // 非流式兜底：个别端点忽略 stream:true，直接返回完整响应 JSON。
      let jsonText: string;
      try {
        jsonText = await response.text();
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
          '读取模型响应失败',
          validated.providerId,
          () => t('errors.coreExt.provider.modelReadFailed'),
        );
      }
      if (signal.aborted) {
        if (!stepUsageEmitted) {
          yield buildUsageChunk('stopped');
        }
        return;
      }
      let full: Record<string, unknown>;
      try {
        full = JSON.parse(jsonText) as Record<string, unknown>;
      } catch {
        throw new CoreError('PROVIDER_ERROR', '模型接口返回了非 JSON 响应', {
          displayMessage: () => t('errors.coreExt.provider.modelInvalidJson'),
          recoverable: true,
        });
      }
      if (full.error !== undefined && full.error !== null) {
        const errMsg =
          typeof full.error === 'object' &&
          typeof (full.error as Record<string, unknown>).message === 'string'
            ? String((full.error as Record<string, unknown>).message)
            : JSON.stringify(full.error);
        throw sanitizeProviderError(
          { message: redactSecrets(errMsg, knownSecrets) },
          knownSecrets,
          '模型返回错误',
          validated.providerId,
          () => t('errors.coreExt.provider.modelResponseError'),
        );
      }
      readResponsesUsage(full.usage);
      const outputItems = Array.isArray(full.output) ? full.output : [];
      for (const [idx, rawItem] of outputItems.entries()) {
        if (typeof rawItem !== 'object' || rawItem === null) {
          continue;
        }
        const item = rawItem as Record<string, unknown>;
        if (item.type === 'function_call') {
          registerFunctionCallItem(item, idx);
        } else if (item.type === 'message' && Array.isArray(item.content)) {
          for (const rawPart of item.content) {
            if (typeof rawPart !== 'object' || rawPart === null) {
              continue;
            }
            const part = rawPart as Record<string, unknown>;
            if (part.type === 'output_text' && typeof part.text === 'string' && part.text.length > 0) {
              markOutput();
              assistantText += part.text;
              yield { type: 'text-delta', delta: part.text };
            }
          }
        } else if (item.type === 'reasoning' && Array.isArray(item.summary)) {
          for (const rawPart of item.summary) {
            if (typeof rawPart !== 'object' || rawPart === null) {
              continue;
            }
            const part = rawPart as Record<string, unknown>;
            if (part.type === 'summary_text' && typeof part.text === 'string' && part.text.length > 0) {
              markOutput();
              yield { type: 'reasoning-delta', delta: part.text };
            }
          }
        }
      }
      streamEnded = full.status === 'completed' || full.status === 'incomplete';
      if (full.status === 'completed') {
        stepFinishReason = 'stop';
      } else if (full.status === 'incomplete') {
        const details =
          typeof full.incomplete_details === 'object' && full.incomplete_details !== null
            ? (full.incomplete_details as Record<string, unknown>)
            : null;
        const reason = typeof details?.reason === 'string' ? details.reason : '';
        stepFinishReason =
          reason === 'max_output_tokens'
            ? 'length'
            : reason === 'content_filter'
              ? 'content_filter'
              : reason || 'incomplete';
      }
    } else {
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
            typeof parsed.type === 'string' ? parsed.type : (frame.event ?? '');

          if (eventType === 'error') {
            const errMsg =
              typeof parsed.message === 'string' && parsed.message.trim()
                ? parsed.message
                : JSON.stringify(parsed);
            throw sanitizeProviderError(
              { message: redactSecrets(errMsg, knownSecrets) },
              knownSecrets,
              '模型流式返回错误',
              validated.providerId,
              () => t('errors.coreExt.provider.modelStreamError'),
            );
          }

          if (eventType === 'response.output_text.delta') {
            const piece = typeof parsed.delta === 'string' ? parsed.delta : '';
            if (piece.length > 0) {
              markOutput();
              assistantText += piece;
              yield { type: 'text-delta', delta: piece };
            }
            continue;
          }

          if (eventType === 'response.reasoning_summary_text.delta') {
            const piece = typeof parsed.delta === 'string' ? parsed.delta : '';
            if (piece.length > 0) {
              markOutput();
              yield { type: 'reasoning-delta', delta: piece };
            }
            continue;
          }

          if (eventType === 'response.output_item.added') {
            const item =
              typeof parsed.item === 'object' && parsed.item !== null
                ? (parsed.item as Record<string, unknown>)
                : null;
            const outputIndex =
              typeof parsed.output_index === 'number' ? parsed.output_index : 0;
            if (item && item.type === 'function_call') {
              registerFunctionCallItem(item, outputIndex);
            }
            continue;
          }

          if (eventType === 'response.function_call_arguments.delta') {
            const piece = typeof parsed.delta === 'string' ? parsed.delta : '';
            const outputIndex =
              typeof parsed.output_index === 'number' ? parsed.output_index : 0;
            if (piece.length > 0) {
              const acc = toolCallsByIndex.get(outputIndex) ?? {
                id: '',
                name: '',
                argumentsText: '',
              };
              markOutput();
              acc.argumentsText += piece;
              toolCallsByIndex.set(outputIndex, acc);
            }
            continue;
          }

          if (eventType === 'response.output_item.done') {
            const item =
              typeof parsed.item === 'object' && parsed.item !== null
                ? (parsed.item as Record<string, unknown>)
                : null;
            const outputIndex =
              typeof parsed.output_index === 'number' ? parsed.output_index : 0;
            if (item && item.type === 'function_call') {
              registerFunctionCallItem(item, outputIndex);
            }
            continue;
          }

          if (eventType === 'response.completed') {
            streamEnded = true;
            const resp =
              typeof parsed.response === 'object' && parsed.response !== null
                ? (parsed.response as Record<string, unknown>)
                : null;
            if (resp) {
              readResponsesUsage(resp.usage);
              // 兜底：流式事件缺失时从最终 output 补齐 function_call。
              if (Array.isArray(resp.output)) {
                for (const [idx, rawItem] of resp.output.entries()) {
                  if (typeof rawItem !== 'object' || rawItem === null) {
                    continue;
                  }
                  const item = rawItem as Record<string, unknown>;
                  if (item.type === 'function_call') {
                    const existing = [...toolCallsByIndex.values()].some(
                      (acc) =>
                        acc.id !== '' &&
                        (acc.id === item.call_id || acc.id === item.id),
                    );
                    if (!existing) {
                      registerFunctionCallItem(item, idx);
                    }
                  }
                }
              }
              if (resp.status === 'completed') {
                stepFinishReason = 'stop';
              }
            }
            continue;
          }

          if (eventType === 'response.incomplete') {
            streamEnded = true;
            const resp =
              typeof parsed.response === 'object' && parsed.response !== null
                ? (parsed.response as Record<string, unknown>)
                : null;
            if (resp) {
              readResponsesUsage(resp.usage);
              const details =
                typeof resp.incomplete_details === 'object' &&
                resp.incomplete_details !== null
                  ? (resp.incomplete_details as Record<string, unknown>)
                  : null;
              const reason =
                typeof details?.reason === 'string' ? details.reason : '';
              stepFinishReason =
                reason === 'max_output_tokens'
                  ? 'length'
                  : reason === 'content_filter'
                    ? 'content_filter'
                    : reason || 'incomplete';
            }
            continue;
          }

          if (eventType === 'response.failed') {
            const resp =
              typeof parsed.response === 'object' && parsed.response !== null
                ? (parsed.response as Record<string, unknown>)
                : null;
            const errObj =
              resp && typeof resp.error === 'object' && resp.error !== null
                ? (resp.error as Record<string, unknown>)
                : null;
            const errMsg =
              typeof errObj?.message === 'string' && errObj.message.trim()
                ? errObj.message
                : '模型响应失败（response.failed）';
            throw sanitizeProviderError(
              { message: redactSecrets(errMsg, knownSecrets) },
              knownSecrets,
              '模型流式返回错误',
              validated.providerId,
              () => t('errors.coreExt.provider.modelStreamError'),
            );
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

      // 保留上步模型文本，维持上下文保真（与 chat-completions 循环一致）。
      if (assistantText.length > 0) {
        input.push({ role: 'assistant', content: assistantText });
      }
      for (const tc of collectedToolCalls) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: tc.argumentsText || '{}',
        });
      }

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
      const imageMessages: ResponsesInputItem[] = [];
      for (const outcome of batchResult.outcomes) {
        const output = { type: 'function_call_output' as const, call_id: outcome.id, output: outcome.contentText };
        input.push(output);
        const images = (outcome.contentParts ?? []).filter((part) => part.type === 'image');
        const imageMessage: ResponsesInputItem | null = images.length ? {
          role: 'user',
          content: images.map((part) => ({
            type: 'input_image',
            image_url: `data:${part.mimeType};base64,${part.dataBase64}`,
          })),
        } : null;
        if (imageMessage) imageMessages.push(imageMessage);
        trackPrunableOutput(postStep, request, outcome, (summary) => {
          output.output = summary;
          if (imageMessage) {
            const index = input.indexOf(imageMessage);
            if (index !== -1) input.splice(index, 1);
          }
        });
      }
      input.push(...imageMessages);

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
        input.push({ role: 'user', content: batchResult.correction });
      }

      // 插话：模型连续调工具时，用户可在工具步之间补充一句。
      // 不传钩子时整段跳过，行为与之前完全一致。
      for (const item of (await request.takePendingInjections?.()) ?? []) {
        input.push({ role: 'user', content: item.content });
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
