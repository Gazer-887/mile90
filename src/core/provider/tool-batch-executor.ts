import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { isToolIdempotent } from '../tools/tool-idempotency.js';
import { raceWithAbort } from './protocol-http.js';
import type { StuckDetector } from './stuck-detector.js';
import { sortJsonForCanonicalKey } from '../canonical-json.js';
import { CoreError } from '../errors.js';
import type { ProviderTurnRequest } from '../ports.js';
import { executeBoundedToolCall,type BuildToolSetOptions,type ToolLoopExecutionState } from './tools.js';
import { type DeepSeekToolEvent,type DeepSeekToolSchemaDefinition } from './types.js';
import type { ProviderContentPart } from '../ports.js';

const READONLY_CONCURRENT_TOOL_NAMES = new Set([
  'read_file',
  'list_dir',
  'find_files',
  'search_code',
  'inspect_app',
  'read_tool_output',
  'activate_skill',
]);

const READONLY_TOOL_CONCURRENCY_LIMIT = 4;

interface ToolCallBatchItem {
  id: string;
  name: string;
  rawArgumentsText?: string;
  preParsedInput?: unknown;
  preParseError?: { ok: false; code: string; message: string };
}

export interface ToolCallBatchOutcome {
  signature?: string;
  storageId?: string;
  id: string;
  name: string;
  contentText: string;
  isError: boolean;
  errorCode?: string | null;
  file?: string;
  contentParts?: ProviderContentPart[];
}

const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BROWSER_CAPTURE_FILE_RE = /^browser-(?:viewport|full)-[A-Za-z0-9_.-]+\.png$/i;

export function modelSupportsVision(request: ProviderTurnRequest): boolean {
  if (typeof request.supportsVision === 'boolean') return request.supportsVision;
  return /(?:vision|claude|gemini|gpt-4o|gpt-4\.1|gpt-5|gpt-6|o[134]|kimi-k2\.5|qwen.*vl)/i.test(request.modelId);
}

function isAllowedScreenshotPath(file: string, workspaceRoot: string): boolean {
  if (!path.isAbsolute(file)) return false;
  if (workspaceRoot.trim()) {
    const root = path.resolve(workspaceRoot);
    const relative = path.relative(root, file);
    if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      return true;
    }
  }
  const parentDir = path.dirname(file);
  const grandParentDir = path.dirname(parentDir);
  return (
    path.basename(parentDir).toLowerCase() === 'captures' &&
    path.basename(grandParentDir).toLowerCase() === 'browser' &&
    BROWSER_CAPTURE_FILE_RE.test(path.basename(file))
  );
}

export function screenshotPart(request: ProviderTurnRequest, name: string, contentText: string): ProviderContentPart[] | undefined {
  if (!modelSupportsVision(request) || !['browser_screenshot', 'browser_full_screenshot'].includes(name)) return undefined;
  let value: unknown;
  try { value = JSON.parse(contentText); } catch { return undefined; }
  if (!value || typeof value !== 'object') return undefined;
  const attachment = (value as Record<string, unknown>).attachment;
  if (!attachment || typeof attachment !== 'object') return undefined;
  const rec = attachment as Record<string, unknown>;
  if (rec.mimeType !== 'image/png' || typeof rec.path !== 'string' || !rec.path.trim()) return undefined;
  const file = path.resolve(rec.path);
  if (!isAllowedScreenshotPath(file, request.workspaceRoot)) return undefined;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > MAX_SCREENSHOT_BYTES) return undefined;
    const bytes = fs.readFileSync(file);
    if (bytes.length < PNG_MAGIC.length || !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return undefined;
    if (rec.sha256 !== undefined) {
      if (typeof rec.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(rec.sha256)) return undefined;
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== rec.sha256.toLowerCase()) return undefined;
    }
    return [{ type: 'text', text: contentText }, { type: 'image', mimeType: 'image/png', dataBase64: bytes.toString('base64') }];
  } catch { return undefined; }
}

function buildToolCallSignature(
  toolName: string,
  parsedInput: unknown,
  fallbackRaw?: string,
): string {
  if (parsedInput !== undefined) {
    try {
      return `${toolName}:${JSON.stringify(sortJsonForCanonicalKey(parsedInput))}`;
    } catch {
      // fall through to raw fallback
    }
  }
  return `${toolName}:${(fallbackRaw ?? '').trim()}`;
}

function trackUnknownToolAttempt(params: {
  unknownToolCounts: Map<string, number>;
  definitions: readonly DeepSeekToolSchemaDefinition[];
  toolName: string;
  isError: boolean;
  errorCode: string | null;
}): { name: string; count: number } | null {
  if (!params.isError || params.errorCode !== 'UNSUPPORTED') {
    return null;
  }
  const isSupportedInTable = params.definitions.some(
    (d) => d.name === params.toolName && d.supported,
  );
  if (isSupportedInTable) {
    return null;
  }
  const count = (params.unknownToolCounts.get(params.toolName) ?? 0) + 1;
  params.unknownToolCounts.set(params.toolName, count);
  return count >= 2 ? { name: params.toolName, count } : null;
}

export function repeatedUnknownToolError(toolName: string, count: number): CoreError {
  return new CoreError(
    'PROVIDER_ERROR',
    `模型连续尝试调用不可用工具「${toolName}」（已触发 ${count} 次），已提前停止工具循环以避免空转。请改用当前可用工具或直接输出文本回复。`,
    { recoverable: true, detail: 'repeated_unknown_tool' },
  );
}

export interface ToolBatchInput {
  items: readonly ToolCallBatchItem[];
  toolOptions: BuildToolSetOptions;
  toolState: ToolLoopExecutionState;
  request: ProviderTurnRequest;
  stepIndex: number;
  signal: AbortSignal;
  unknownToolCounts: Map<string, number>;
  stuckDetector: StuckDetector;
}

export interface ToolBatchResult {
  aborted: boolean;
  outcomes: ToolCallBatchOutcome[];
  repeatedUnknownTool: { name: string; count: number } | null;
  correction: string | null;
  pausedReason?: string | null;
}

export async function executeToolCallBatch(
  params: ToolBatchInput,
  onToolEvent?: (event: DeepSeekToolEvent) => void | Promise<void>,
): Promise<ToolBatchResult> {
  const parsedEntries = params.items.map((item) => {
    if (item.preParseError) {
      return { item, parsedInput: {} as unknown, parseError: item.preParseError };
    }
    if (item.preParsedInput !== undefined) {
      return { item, parsedInput: item.preParsedInput, parseError: null };
    }
    const trimmedArgs = (item.rawArgumentsText ?? '').trim();
    if (trimmedArgs.length === 0) {
      return { item, parsedInput: {} as unknown, parseError: null };
    }
    try {
      return { item, parsedInput: JSON.parse(trimmedArgs) as unknown, parseError: null };
    } catch {
      return {
        item,
        parsedInput: {} as unknown,
        parseError: {
          ok: false as const,
          code: 'VALIDATION_ERROR',
          message: `工具 ${item.name} 参数 JSON 解析失败`,
        },
      };
    }
  });

  const runSingleEntry = async (
    entry: (typeof parsedEntries)[number],
  ): Promise<ToolCallBatchOutcome> => {
    const { item, parsedInput, parseError } = entry;
    const { routeTools, callId } = params.request;
    const toolCallId = routeTools && routeTools.namespaceCalls !== false ? `${callId}:${params.stepIndex}:${item.id}` : item.id;
    if (parseError) {
      params.toolState.recordedToolCallIds.add(toolCallId);
      await onToolEvent?.({
        type: 'tool-call',
        sessionId: params.request.sessionId,
        turnId: params.request.turnId,
        callId: params.request.callId,
        stepIndex: params.stepIndex,
        toolCallId,
        toolName: item.name,
        input: {},
      });
      await onToolEvent?.({
        type: 'tool-result',
        sessionId: params.request.sessionId,
        turnId: params.request.turnId,
        callId: params.request.callId,
        stepIndex: params.stepIndex,
        toolCallId,
        toolName: item.name,
        input: {},
        output: parseError,
        isError: true,
        errorCode: 'VALIDATION_ERROR',
        durationMs: 0,
      });
      return {
        id: item.id,
        name: item.name,
        contentText: JSON.stringify(parseError),
        isError: true,
        errorCode: 'VALIDATION_ERROR',
      };
    }

    const signature = buildToolCallSignature(item.name, parsedInput, item.rawArgumentsText);
    const pending = routeTools?.inFlight;
    if (routeTools?.interrupted?.has(signature)) {
      return {
        id: item.id, name: item.name, isError: true, errorCode: 'VALIDATION_ERROR',
        contentText: JSON.stringify({ ok: false, message: '上一尝试的操作状态未知，请先用只读工具核实磁盘现状后再决定是否重做。' }),
      };
    }
    const replay = routeTools?.replay.get(signature);
    if (replay) return { id: item.id, name: item.name, signature, ...replay };
    if (!isToolIdempotent(item.name)) pending?.set(toolCallId, signature);
    const res = await executeBoundedToolCall({ toolCallId, toolName: item.name, rawInput: parsedInput, options: params.toolOptions });
    params.signal.throwIfAborted();
    const contentText = typeof res.output === 'string' ? res.output : JSON.stringify(res.output);
    const result = {
      contentText,
      isError: res.isError,
      errorCode: res.errorCode,
      contentParts: screenshotPart(params.request, item.name, contentText),
    };
    routeTools?.completed.set(signature, result);
    pending?.delete(toolCallId);
    const rawPath = parsedInput && typeof parsedInput === 'object' && 'path' in parsedInput ? parsedInput.path : null;
    const file = ['write_file', 'edit_file'].includes(item.name) && typeof rawPath === 'string'
      ? path.resolve(params.request.workspaceRoot, rawPath) : undefined;
    return { id: item.id, name: item.name, storageId: toolCallId, signature, file: process.platform === 'win32' ? file?.toLowerCase() : file, ...result };
  };

  const executeEntry = async (entry: (typeof parsedEntries)[number]) => {
    try {
      return await raceWithAbort(() => runSingleEntry(entry), params.signal);
    } catch (error) {
      if (!params.signal.aborted) throw error;
      return null;
    }
  };

  let repeatedUnknownTool: { name: string; count: number } | null = null;

  const recordOutcome = (outcome: ToolCallBatchOutcome): void => {
    repeatedUnknownTool = trackUnknownToolAttempt({
      unknownToolCounts: params.unknownToolCounts,
      definitions: params.toolOptions.definitions,
      toolName: outcome.name,
      isError: outcome.isError,
      errorCode: outcome.errorCode ?? null,
    });
  };

  const isConcurrentSubagentRun = (entry: (typeof parsedEntries)[number]): boolean => {
    if (entry.parseError || entry.item.name !== 'subagent') {
      return false;
    }
    if (
      typeof entry.parsedInput !== 'object' ||
      entry.parsedInput === null ||
      Array.isArray(entry.parsedInput)
    ) {
      return false;
    }
    const action = (entry.parsedInput as Record<string, unknown>).action;
    return action === undefined || action === 'run';
  };

  const canRunConcurrently =
    parsedEntries.length > 1 &&
    (parsedEntries.every(
      (entry) => !entry.parseError && READONLY_CONCURRENT_TOOL_NAMES.has(entry.item.name),
    ) ||
      parsedEntries.every(isConcurrentSubagentRun));

  if (canRunConcurrently) {
    const outcomes = new Array<ToolCallBatchOutcome>(parsedEntries.length);
    let nextIdx = 0;
    const workerCount = Math.min(READONLY_TOOL_CONCURRENCY_LIMIT, parsedEntries.length);
    const worker = async (): Promise<void> => {
      while (nextIdx < parsedEntries.length) {
        if (params.signal.aborted) return;
        const idx = nextIdx;
        nextIdx += 1;
        const outcome = await executeEntry(parsedEntries[idx]!);
        if (!outcome) return;
        outcomes[idx] = outcome;
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (params.signal.aborted) {
      return {
        aborted: true,
        outcomes: [],
        repeatedUnknownTool: null,
        correction: null,
      };
    }
    for (const outcome of outcomes) {
      recordOutcome(outcome);
      if (repeatedUnknownTool) {
        break;
      }
    }
    return {
      aborted: false,
      outcomes,
      repeatedUnknownTool,
      correction: null,
      ...(repeatedUnknownTool ? {} : params.stuckDetector.observe(outcomes)),
    };
  }

  const outcomes: ToolCallBatchOutcome[] = [];
  for (const entry of parsedEntries) {
    const outcome = await executeEntry(entry);
    if (!outcome || params.signal.aborted) {
      return {
        aborted: true,
        outcomes,
        repeatedUnknownTool: null,
        correction: null,
      };
    }
    outcomes.push(outcome);
    recordOutcome(outcome);
    if (repeatedUnknownTool || params.request.endToolBatch?.()) {
      break;
    }
  }
  return {
    aborted: false,
    outcomes,
    repeatedUnknownTool,
    correction: null,
    ...(repeatedUnknownTool || params.signal.aborted ? {} : params.stuckDetector.observe(outcomes)),
  };
}
