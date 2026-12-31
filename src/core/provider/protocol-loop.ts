import { t } from '../../shared/i18n/index.js';
import { type ModelOptionInjection } from '../../shared/model-config/index.js';
import { type ClockPort } from '../clock.js';
import { CoreError } from '../errors.js';
import { spillToolOutput } from '../tools/tool-output-spill.js';
import type { StuckDetector } from './stuck-detector.js';
import { type ValidatedGenericProviderConfig } from './config.js';
import { type BuildToolSetOptions,type ToolLoopExecutionState } from './tools.js';
import { type ToolBatchInput,type ToolBatchResult,type ToolCallBatchOutcome } from './tool-batch-executor.js';
import { TOOL_LOOP_PAUSED, type LoopTurnRequest, type ProviderResponseObserver } from './types.js';

export function makeStepCallId(baseCallId: string, stepIndex: number): string {
  return stepIndex === 0 ? baseCallId : `${baseCallId}_step_${stepIndex}`;
}


export function streamDisconnected(): CoreError {
  return new CoreError('PROVIDER_ERROR', '模型流在终止帧到达前中断', {
    displayMessage: () => t('errors.coreExt.provider.streamDisconnected'),
    recoverable: true, detail: 'stream_disconnected',
  });
}

export interface ProtocolLoopInput {
  request: LoopTurnRequest;
  validated: ValidatedGenericProviderConfig;
  endpoint: string;
  resolvedModelId: string;
  apiKey: string;
  knownSecrets: readonly string[];
  toolOptions: BuildToolSetOptions | null;
  toolState: ToolLoopExecutionState;
  contextWindowTokens: number | null;
  injection: ModelOptionInjection;
  signal: AbortSignal;
  clock: ClockPort;
  fetchImpl: typeof globalThis.fetch;
  onResponse?: ProviderResponseObserver;
  maxToolSteps: number;
  executeToolCallBatch: (batch: ToolBatchInput) => Promise<ToolBatchResult>;
}

export function observeProviderResponse(
  observer: ProviderResponseObserver | undefined,
  providerId: string,
  modelId: string,
  accountId?: string | null,
): ((response: Response, nowMs: number) => void) | undefined {
  if (!observer) return undefined;
  return (response, nowMs) => observer({ ...(accountId ? { accountId } : {}), providerId, modelId, status: response.status, headers: response.headers, nowMs });
}

interface PrunableOutput {
  fromCheckpoint?: boolean;
  stepIndex: number;
  outcome: ToolCallBatchOutcome;
  replace: (summary: string) => void;
}

export function createPostToolStepState(params: ProtocolLoopInput) {
  const { request } = params;
  const budget = request.toolStepBudget ?? { completed: 0 };
  budget.pauseAt ??= params.maxToolSteps;
  const state = { budget, outputs: [] as PrunableOutput[], historyDirty: false };
  for (const item of request.checkpointTools ?? []) {
    const message = request.messages[item.index];
    if (message?.role !== 'tool' || typeof message.content !== 'string') continue;
    state.outputs.push({
      stepIndex: item.step,
      fromCheckpoint: true,
      outcome: { id: item.id, storageId: item.id, signature: item.signature, name: item.name,
        contentText: message.content, isError: false },
      replace: (summary) => {
        message.content = summary;
        state.historyDirty = true;
      },
    });
  }
  state.outputs.sort((left, right) => left.stepIndex - right.stepIndex);
  return state;
}

function compactSpilledOutput(content: string, spillDir?: string, sessionId?: string, hasInlineMedia = false): string {
  let existing: {
    spilled?: boolean; spillId?: string; headPreview?: string; summary?: string; ok?: boolean; code?: string;
    output?: { spilled?: boolean; headPreview?: string; summary?: string } | string;
    isError?: boolean; errorCode?: string;
  };
  try { existing = JSON.parse(content) ?? {}; } catch { existing = {}; }
  const nested = typeof existing.output === 'object' && existing.output !== null ? existing.output : undefined;
  const knownSpill = (existing.spilled === true || nested?.spilled === true) &&
    typeof existing.spillId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(existing.spillId);
  if (!knownSpill && ((content.length <= 512 && !hasInlineMedia) || !spillDir || !sessionId)) return content;
  const spill = !knownSpill && spillDir && sessionId ? spillToolOutput(spillDir, sessionId, content) : null;
  const preview = existing.headPreview ?? existing.summary ?? nested?.headPreview ?? nested?.summary ?? existing.output;
  const spillId = spill?.spillId ?? existing.spillId;
  return JSON.stringify({
    spilled: true,
    spillId,
    summary: (spill?.headPreview ?? (typeof preview === 'string' ? preview : content)).slice(0, 300),
    notice: '使用 read_tool_output 和 spillId 查看原始工具输出。',
    ...(existing.ok === false || existing.isError ? { ok: false, code: existing.code ?? existing.errorCode } : {}),
  });
}

export async function runPostToolStep(
  params: ProtocolLoopInput,
  state: ReturnType<typeof createPostToolStepState>,
  batch: ToolBatchResult,
  inputTokens: number | null,
  stuckDetector: StuckDetector,
): Promise<'stop' | typeof TOOL_LOOP_PAUSED | null> {
  state.budget.completed += 1;
  if (params.signal.aborted || params.request.endToolBatch?.()) return 'stop';
  if (batch.repeatedUnknownTool) return null;
  const window = params.contextWindowTokens;
  if (window && inputTokens !== null && inputTokens / window >= 0.78) {
    const firstRecent = state.budget.completed - 10;
    let count = 0;
    for (const entry of state.outputs) {
      if (entry.stepIndex >= firstRecent) break;
      count += 1;
      const { outcome } = entry;
      try {
        const summary = compactSpilledOutput(outcome.contentText, params.toolOptions?.spillDir, params.request.sessionId,
          outcome.contentParts?.some((part) => part.type === 'image'));
        if (summary === outcome.contentText) continue;
        entry.replace(summary);
        if (outcome.storageId) params.request.prunedToolOutputs?.set(outcome.storageId, summary);
        const completed = params.request.routeTools?.completed;
        const previous = outcome.signature ? completed?.get(outcome.signature) : undefined;
        if (previous && outcome.signature && (previous.contentText === outcome.contentText || entry.fromCheckpoint)) {
          completed?.set(outcome.signature, { contentText: summary, isError: previous.isError, errorCode: previous.errorCode });
        }
      } catch {
        // 保留原输出，避免生成无法读取的指针。
      }
    }
    state.outputs.splice(0, count);
  }

  const pauseAt = state.budget.pauseAt ?? 0;
  const atLimit = pauseAt > 0 && state.budget.completed >= pauseAt;
  const reason = batch.pausedReason ?? (atLimit
    ? t('errors.coreExt.provider.loopSoftLimit', { steps: pauseAt }) : null);
  if (!reason) return null;
  const decision = await params.request.confirmLoopContinue?.(reason) ?? 'stop';
  if (decision === 'stop') return TOOL_LOOP_PAUSED;
  stuckDetector.reset();
  if (decision === 'unlimited') state.budget.pauseAt = 0;
  else if (atLimit) state.budget.pauseAt = pauseAt + params.maxToolSteps;
  return null;
}

export function trackPrunableOutput(
  state: ReturnType<typeof createPostToolStepState>,
  request: LoopTurnRequest,
  outcome: ToolCallBatchOutcome,
  replace: PrunableOutput['replace'],
): void {
  if (outcome.name === 'activate_skill' || outcome.name === 'read_tool_output') return;
  const stepIndex = state.budget.completed;
  if (outcome.storageId) request.toolOutputSteps?.set(outcome.storageId, { step: stepIndex, signature: outcome.signature });
  state.outputs.push({ stepIndex, outcome, replace });
}
