import { t } from '../../shared/i18n/index.js';
import { plainObject } from '../../shared/model-config/json-safety.js';
import { mergeModelRequestPatch } from '../../shared/model-config/request.js';
import { CoreError } from '../errors.js';
import type { ProviderStreamChunk } from '../ports.js';
import { sanitizeProviderError } from './config.js';
import { buildGeminiInitialMessages, readGeminiCandidate, readGeminiUsage, type GeminiPart } from './message-mappers.js';
import {
  buildProviderRequestHeaders, fetchWithRateLimitRetry, iterateSseEvents,
  parseHttpErrorMessage, parseRetryAfterMs, providerRedirectMode, sseFirstFrameTimeoutMs,
} from './protocol-http.js';
import { createPostToolStepState, runPostToolStep, trackPrunableOutput, makeStepCallId, observeProviderResponse, streamDisconnected, type ProtocolLoopInput } from './protocol-loop.js';
import { StuckDetector } from './stuck-detector.js';
import { repeatedUnknownToolError, type ToolBatchResult } from './tool-batch-executor.js';

const SCHEMA_FIELDS = new Set([
  'title', 'description', 'format', 'nullable', 'enum', 'required', 'default',
  'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems',
  'minProperties', 'maxProperties', 'propertyOrdering',
]);

function geminiSchema(schema: unknown): Record<string, unknown> {
  if (!plainObject(schema)) return {};
  const result = Object.fromEntries(Object.entries(schema).filter(([key]) => SCHEMA_FIELDS.has(key)));
  const type = schema.type;
  if (typeof type === 'string') result.type = type.toUpperCase();
  if (Array.isArray(type)) {
    const types = type.filter((item): item is string => typeof item === 'string');
    const nonNull = types.filter((item) => item.toLowerCase() !== 'null');
    if (nonNull.length === 1) {
      result.type = nonNull[0].toUpperCase();
      if (types.length > nonNull.length) result.nullable = true;
    } else if (types.length > 0) {
      result.anyOf = types.map((item) => ({ type: item.toUpperCase() }));
    }
  }
  if (plainObject(schema.properties)) {
    result.properties = Object.fromEntries(Object.entries(schema.properties).map(([key, child]) => [key, geminiSchema(child)]));
  }
  if (plainObject(schema.items)) result.items = geminiSchema(schema.items);
  if (Array.isArray(schema.anyOf)) result.anyOf = schema.anyOf.map(geminiSchema);
  return result;
}

export async function* runGeminiLoop(params: ProtocolLoopInput): AsyncIterable<ProviderStreamChunk> {
  const { request, validated, endpoint, resolvedModelId, apiKey, knownSecrets, toolOptions, toolState, injection, signal, clock } = params;
  const { contents, systemInstruction } = buildGeminiInitialMessages(request.messages, request.workspaceRoot, knownSecrets);
  const generationConfig: Record<string, unknown> = {};
  if (request.maxOutputTokens != null) generationConfig.maxOutputTokens = request.maxOutputTokens;
  if (request.thinkingMode === 'enabled' || (request.reasoningEffort && request.thinkingMode !== 'disabled')) {
    generationConfig.thinkingConfig = { includeThoughts: true };
  }
  const base = Object.keys(generationConfig).length ? { generationConfig } : {};
  // 模型映射可设置 generationConfig 内的 temperature、thinkingBudget 或 thinkingLevel。
  const payload = injection.patch ? mergeModelRequestPatch(base, injection.patch) : base;
  const headers = buildProviderRequestHeaders({
    protocol: 'gemini', authMode: validated.authMode, requestIdentity: validated.requestIdentity,
    apiKey, sessionId: request.sessionId, accept: 'text/event-stream', contentType: 'application/json',
    customHeaders: validated.customHeaders,
  });
  const redirect = providerRedirectMode(validated.authMode, validated.customHeaders);
  const onResponse = observeProviderResponse(params.onResponse, validated.providerId, resolvedModelId);
  const unknownToolCounts = new Map<string, number>();
  const stuckDetector = request.stuckDetector ?? new StuckDetector();
  const postStep = createPostToolStepState(params);
  const initialLength = contents.length;

  for (let stepIndex = 0; ; stepIndex += 1) {
    if (postStep.historyDirty) {
      // 只重建续接前缀，留下本次协议已配对的调用和返回。
      contents.splice(0, initialLength, ...buildGeminiInitialMessages(request.messages, request.workspaceRoot, knownSecrets).contents);
      postStep.historyDirty = false;
    }
    if (signal.aborted) return;
    toolState.currentStepIndex = stepIndex;
    if (toolOptions?.refreshDefinitions) toolOptions.definitions = toolOptions.refreshDefinitions();
    const declarations = toolOptions?.definitions.filter((tool) => tool.supported).map((tool) => ({
      name: tool.name, description: tool.description, parameters: geminiSchema(tool.parameters),
    })) ?? [];
    const body = JSON.stringify({
      ...payload, contents, systemInstruction,
      ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
    });
    const startedAt = performance.now();
    let firstOutputAt: number | null = null;
    let lastOutputAt: number | null = null;
    let usageMetadata: Record<string, unknown> = {};
    const buildUsage = (status: 'completed' | 'failed' | 'stopped'): ProviderStreamChunk => {
      const stats = readGeminiUsage(usageMetadata);
      return { type: 'usage', usage: {
        callId: makeStepCallId(request.callId, stepIndex), role: 'main', providerId: validated.providerId,
        modelId: resolvedModelId, status, inputTokens: stats?.inputTokens ?? null, outputTokens: stats?.outputTokens ?? null,
        cacheReadTokens: stats?.cacheReadTokens ?? null, cacheWriteTokens: null, reasoningTokens: stats?.reasoningTokens ?? null,
        totalTokens: stats?.totalTokens ?? null, cacheInclusion: stats?.cacheInclusion ?? null,
        contextInputTokens: stats?.inputTokens ?? null, contextWindowTokens: params.contextWindowTokens,
        totalDurationMs: Math.round(performance.now() - startedAt) || null,
        outputDurationMs: firstOutputAt !== null && lastOutputAt !== null ? Math.round(lastOutputAt - firstOutputAt) || null : null,
        createdAt: clock.nowIso(),
      } };
    };
    const parts: GeminiPart[] = [];
    const calls: Array<{ id: string; call: NonNullable<GeminiPart['functionCall']> }> = [];
    let finishReason: string | null = null;

    try {
      const response = await fetchWithRateLimitRetry(
        params.fetchImpl, endpoint, { method: 'POST', headers, body, redirect, signal },
        signal, () => clock.nowMs(), request.routeFallback ?? (request.routeTools !== undefined), onResponse,
      );
      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw sanitizeProviderError({
          statusCode: response.status,
          retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after'), clock.nowMs()),
          message: parseHttpErrorMessage(errorText, response.status),
        }, knownSecrets, undefined, validated.providerId, undefined, {
          providerId: validated.providerId,
          modelId: resolvedModelId,
        });
      }
      if (!response.body) throw streamDisconnected();
      for await (const frame of iterateSseEvents(response.body, signal, sseFirstFrameTimeoutMs(request.thinkingMode, request.reasoningEffort))) {
        const data = frame.data.trim();
        if (data === '[DONE]') {
          finishReason ??= 'STOP';
          break;
        }
        let parsed: unknown;
        try { parsed = JSON.parse(data); } catch { continue; }
        if (!plainObject(parsed)) continue;
        if (parsed.error != null) throw new CoreError('PROVIDER_ERROR', parseHttpErrorMessage(data, 200), { recoverable: true });
        if (plainObject(parsed.usageMetadata)) usageMetadata = { ...usageMetadata, ...parsed.usageMetadata };
        const candidate = readGeminiCandidate(parsed);
        finishReason = candidate.finishReason ?? finishReason;
        for (const part of candidate.parts) {
          const call = part.functionCall;
          if (call && typeof call.name === 'string' && call.name.trim()) {
            calls.push({ id: `${makeStepCallId(request.callId, stepIndex)}_gemini_tc_${calls.length}`, call });
          }
          // 保留原始 part 的顺序和边界，签名必须随服务器返回的原 part 重放。
          parts.push(part);
          if (call || part.text) {
            lastOutputAt = performance.now();
            firstOutputAt ??= lastOutputAt;
          }
          if (typeof part.text === 'string' && part.text.length) {
            yield { type: part.thought === true ? 'reasoning-delta' : 'text-delta', delta: part.text };
          }
        }
      }
      if (!signal.aborted && !finishReason) throw streamDisconnected();
    } catch (err) {
      if (signal.aborted) {
        yield buildUsage('stopped');
        return;
      }
      yield buildUsage('failed');
      if (request.routeTools && !(err instanceof CoreError) && parts.length > 0) throw streamDisconnected();
      throw sanitizeProviderError(err, knownSecrets, 'Gemini 模型请求失败', validated.providerId);
    }

    if (signal.aborted) {
      yield buildUsage('stopped');
      return;
    }
    if (finishReason !== 'STOP') {
      const lengthLimit = finishReason === 'MAX_TOKENS';
      const filtered = ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(finishReason ?? '');
      yield buildUsage('failed');
      yield { type: 'finish', finishReason: lengthLimit ? 'length' : filtered ? 'content-filter' : 'error' };
      throw sanitizeProviderError(new CoreError('PROVIDER_ERROR', `Gemini 生成提前结束（${finishReason}）`, {
        recoverable: true,
      }), knownSecrets);
    }
    if (calls.length === 0) {
      yield buildUsage('completed');
      yield { type: 'finish', finishReason: 'stop' };
      return;
    }
    if (!toolOptions) {
      yield buildUsage('failed');
      throw new CoreError('HOST_MISCONFIG', '模型请求调用工具，但当前未注入工具执行器', {
        displayMessage: () => t('errors.coreExt.provider.noToolExecutor'), recoverable: false,
      });
    }

    let batch: ToolBatchResult;
    try {
      batch = await params.executeToolCallBatch({
        items: calls.map(({ id, call }) => ({ id, name: call.name, preParsedInput: call.args ?? {} })),
        toolOptions, toolState, request, stepIndex, signal, unknownToolCounts, stuckDetector,
      });
    } catch (err) {
      yield buildUsage('failed');
      throw err;
    }
    if (batch.aborted || signal.aborted) {
      yield buildUsage('stopped');
      return;
    }
    yield buildUsage('completed');

    const outputs = new Map(batch.outcomes.map((outcome) => [outcome.id, outcome]));
    const resultParts: GeminiPart[] = [];
    const screenshotImages: GeminiPart[] = [];
    for (const { id, call } of calls) {
      const outcome = outputs.get(id);
      const response = { output: outcome?.contentText ?? '工具未完成' };
      resultParts.push({ functionResponse: { name: call.name, ...(call.id ? { id: call.id } : {}), response } });
      if (!outcome) continue;
      const images: GeminiPart[] = (outcome.contentParts ?? []).filter((part) => part.type === 'image')
        .map((part) => ({ inlineData: { mimeType: part.mimeType, data: part.dataBase64 } }));
      screenshotImages.push(...images);
      trackPrunableOutput(postStep, request, outcome, (summary) => {
        response.output = summary;
        for (const image of images) {
          const index = resultParts.indexOf(image);
          if (index !== -1) resultParts.splice(index, 1);
        }
      });
    }
    resultParts.push(...screenshotImages);
    contents.push({ role: 'model', parts }, { role: 'user', parts: resultParts });
    const postFinish = await runPostToolStep(params, postStep, batch, readGeminiUsage(usageMetadata)?.inputTokens ?? null, stuckDetector);
    if (postFinish) {
      yield { type: 'finish', finishReason: postFinish };
      return;
    }
    if (batch.repeatedUnknownTool) {
      yield { type: 'finish', finishReason: 'tool-calls' };
      throw repeatedUnknownToolError(batch.repeatedUnknownTool.name, batch.repeatedUnknownTool.count);
    }
    const pending = await request.takePendingInjections?.() ?? [];
    const followUp = [batch.correction, ...pending.map((item) => item.content)].filter((text): text is string => Boolean(text));
    if (followUp.length) contents.push({ role: 'user', parts: followUp.map((text) => ({ text })) });
  }
}
