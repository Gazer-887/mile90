import { randomUUID } from 'node:crypto';
import type {
  CodeReviewReport,
  JsonValue,
  ReviewFindingStatus,
  ReviewGitDiffBundle,
  ReviewProgressEvent,
  ReviewReplyLocale,
  ReviewTarget,
} from '../../shared/contracts.js';
import { codeReviewStateKey } from '../../shared/contracts/review.js';
import type { RawProviderUsageInput } from '../../shared/contracts/session.js';
import { systemClock } from '../clock.js';
import type { ClockPort } from '../clock.js';
import type { ProviderPort, ProviderTurnRequest } from '../ports.js';
import type { DeepSeekToolName, ToolExecutorFn, ToolExecutorLike } from '../provider/types.js';
import { getToolSchemas } from '../tools/schemas.js';
import type { ToolSchemaDefinition } from '../tools/schemas.js';
import { buildReviewSystemPrompt, buildReviewUserPrompt } from './review-prompt.js';
import {
  REVIEW_MAX_EXPLANATION_CHARS,
  REVIEW_MAX_FINDING_BODY_CHARS,
  REVIEW_MAX_FINDING_TITLE_CHARS,
  REVIEW_MAX_RAW_FALLBACK_CHARS,
  parseReviewOutput,
  resolveReviewWorkspacePath,
  validateAndNormalizeFindings,
} from './review-parser.js';

export const REVIEW_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'search_code',
  'list_dir',
  'find_files',
  'read_tool_output',
]);

export const CODE_REVIEW_STATE_MAX_BYTES = 80 * 1024;
export const REVIEW_MAX_OUTPUT_CHARS = 256_000;
export const REVIEW_REPORT_RING_SIZE = 5;
const STATE_VERSION = 1;

export type ReviewToolExecutor = ToolExecutorFn | ToolExecutorLike;
export type ReviewToolName = DeepSeekToolName | (string & {});

export interface ReviewToolAdapter {
  getSchemas(): readonly ToolSchemaDefinition[];
  executeTool(
    name: ReviewToolName,
    args: Record<string, unknown>,
    context: {
      sessionId: string;
      turnId: string;
      callId: string;
      signal?: AbortSignal;
    },
  ): Promise<JsonValue>;
}

export interface ReviewDiffCollectorPort {
  collect(input: {
    workspaceRoot: string;
    target: ReviewTarget;
    signal: AbortSignal;
  }): Promise<ReviewGitDiffBundle>;
}

export interface ReviewProviderFactory {
  create(input: {
    workspaceRoot: string;
    toolExecutor: ReviewToolAdapter;
  }): Pick<ProviderPort, 'name' | 'streamTurn'>;
}

export interface ReviewStoragePort {
  getAppState(key: string): unknown;
  setAppState(key: string, value: unknown): void;
}

export interface StartReviewInput {
  sessionId: string;
  workspaceRoot: string;
  target: ReviewTarget;
  model: { providerId: string; modelId: string };
  replyLocale?: ReviewReplyLocale;
}

interface PersistedReviewState {
  version: typeof STATE_VERSION;
  reports: CodeReviewReport[];
}

interface ActiveReview {
  controller: AbortController;
  cancelled: boolean;
  reviewId: string;
  cancelEventEmitted: boolean;
}

function toolError(code: string, message: string): JsonValue {
  return { ok: false, code, message };
}

function isProtectedReviewPath(relativePath: string): boolean {
  const lowerPath = relativePath.toLowerCase();
  const segments = lowerPath.split('/').filter(Boolean);
  const baseName = segments.at(-1) ?? '';
  return segments.some((segment) =>
    segment === '.git' ||
    segment === 'node_modules' ||
    segment === '.ssh' ||
    segment === '.aws' ||
    segment === '.azure' ||
    segment === '.npmrc' ||
    segment === '.pypirc' ||
    segment === '.netrc' ||
    segment === '.git-credentials' ||
    segment === 'credentials.json' ||
    segment === 'secrets.json' ||
    segment === 'secrets.yaml' ||
    segment === 'secrets.yml' ||
    segment === 'api_database.env' ||
    segment === 'id_rsa' ||
    segment === 'id_ed25519' ||
    segment === 'id_ecdsa' ||
    segment === 'id_dsa',
  ) || baseName.startsWith('.env') || ['.pem', '.key', '.p12', '.pfx', '.sqlite', '.db'].some((extension) => baseName.endsWith(extension));
}

function assertReviewToolPath(args: Record<string, unknown>, workspaceRoot: string): string | null {
  if (typeof args.path !== 'string' || !args.path) return null;
  const resolved = resolveReviewWorkspacePath(args.path, workspaceRoot);
  if (!resolved) return 'The path is outside the workspace, invalid, or traverses a link.';
  if (isProtectedReviewPath(resolved.relativePath)) {
    return 'The path targets protected review content and is denied without approval.';
  }
  return null;
}

/**
 * 审查工具边界：白名单与路径校验都发生在宿主执行器之前。
 * 拒绝时返回结构化错误，绝不把请求送进可能弹出聊天审批卡的原执行链。
 */
export function createReviewToolFilter(
  toolExecutor: ReviewToolExecutor,
  workspaceRoot: string,
): ReviewToolAdapter {
  const execute = (name: string, args: Record<string, unknown>, context: Parameters<ReviewToolAdapter['executeTool']>[2]) =>
    typeof toolExecutor === 'function'
      ? toolExecutor(name as DeepSeekToolName, args, { ...context, signal: context.signal ?? new AbortController().signal })
      : toolExecutor.executeTool(name as DeepSeekToolName, args, context);
  return {
    getSchemas: () => getToolSchemas({ includeUnsupported: true }).filter((schema) => REVIEW_ALLOWED_TOOLS.has(schema.name)),
    async executeTool(name, args, context) {
      if (!REVIEW_ALLOWED_TOOLS.has(name)) {
        return toolError('REVIEW_TOOL_DENIED', `Tool is not allowed in an isolated code review: ${name}`);
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return toolError('REVIEW_TOOL_INVALID', 'Tool arguments must be an object.');
      }
      const pathError = assertReviewToolPath(args, workspaceRoot);
      if (pathError) return toolError('REVIEW_PATH_DENIED', pathError);
      try {
        return await execute(name, args, context) as JsonValue;      } catch (error) {
        return toolError('REVIEW_TOOL_FAILED', error instanceof Error ? error.message : String(error));
      }
    },
  };
}

function normalizeReviewTarget(target: ReviewTarget): ReviewTarget {
  switch (target.kind) {
    case 'uncommitted':
      return { kind: 'uncommitted' };
    case 'baseBranch':
      return { kind: 'baseBranch', baseBranch: target.baseBranch };
    case 'commit':
      return { kind: 'commit', sha: target.sha };
    case 'custom':
      return {
        kind: 'custom',
        instructions: target.instructions,
        ...(target.includeUncommittedDiff === undefined ? {} : { includeUncommittedDiff: target.includeUncommittedDiff }),
      };
  }
}

function isCodeReviewReport(value: unknown): value is CodeReviewReport {
  if (typeof value !== 'object' || value === null) return false;
  const report = value as Partial<CodeReviewReport>;
  return typeof report.id === 'string' &&
    typeof report.sessionId === 'string' &&
    typeof report.workspaceRoot === 'string' &&
    typeof report.createdAt === 'string' &&
    typeof report.overallVerdict === 'string' &&
    typeof report.overallExplanation === 'string' &&
    typeof report.overallConfidence === 'number' &&
    typeof report.target === 'object' && report.target !== null &&
    typeof report.model === 'object' && report.model !== null &&
    Array.isArray(report.findings);
}

function readPersistedState(storage: ReviewStoragePort, sessionId: string): PersistedReviewState {
  const raw = storage.getAppState(codeReviewStateKey(sessionId));
  if (typeof raw !== 'object' || raw === null) return { version: STATE_VERSION, reports: [] };
  const value = raw as { version?: unknown; reports?: unknown };
  if (value.version !== STATE_VERSION || !Array.isArray(value.reports)) {
    return { version: STATE_VERSION, reports: [] };
  }
  return {
    version: STATE_VERSION,
    reports: value.reports.filter(isCodeReviewReport).slice(0, REVIEW_REPORT_RING_SIZE),
  };
}

function truncateUtf8(value: string, maxBytes: number): string {
  const encoded = Buffer.from(value, 'utf8');
  if (encoded.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && end < encoded.length && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return encoded.subarray(0, end).toString('utf8');
}

function truncateField(value: string, maxChars: number, maxBytes: number): string {
  const charsBounded = value.length > maxChars ? value.slice(0, maxChars) : value;
  return truncateUtf8(charsBounded, maxBytes);
}

function normalizeReportForBudget(
  input: CodeReviewReport,
  maxBytes: number,
  previousCount = input.findings.length,
): CodeReviewReport {
  const normalized: CodeReviewReport = {
    ...input,
    overallExplanation: truncateField(input.overallExplanation, REVIEW_MAX_EXPLANATION_CHARS, 4_000),
    overallConfidence: Math.min(1, Math.max(0, input.overallConfidence)),
    findings: input.findings.slice(0, 50).map((finding) => ({
      ...finding,
      title: truncateField(finding.title, REVIEW_MAX_FINDING_TITLE_CHARS, 240),
      body: truncateField(finding.body, REVIEW_MAX_FINDING_BODY_CHARS, 6_000),
      codeLocation: finding.codeLocation ? {
        filePath: truncateField(finding.codeLocation.filePath, 4_096, 4_096),
        startLine: Math.max(1, Math.trunc(finding.codeLocation.startLine)),
        endLine: Math.max(1, Math.trunc(finding.codeLocation.endLine)),
      } : null,
    })),
    ...(input.rawFallbackText === undefined
      ? {}
      : { rawFallbackText: truncateField(input.rawFallbackText, REVIEW_MAX_RAW_FALLBACK_CHARS, 32_000) }),
    truncatedFiles: (input.truncatedFiles ?? []).slice(0, 200),
  };
  let result = normalized;
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes) return result;

  result = { ...result, rawFallbackText: undefined, truncatedFiles: undefined };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes) return result;

  const boundedCount = result.findings.length;
  const nextCount = Math.max(0, Math.floor(boundedCount / 2));
  if (nextCount < boundedCount) return normalizeReportForBudget({ ...result, findings: result.findings.slice(0, nextCount) }, maxBytes, boundedCount);

  if (result.findings.length < previousCount) return result;

  const totalChars = result.findings.reduce((sum, finding) => sum + finding.body.length, 0);
  const availableChars = Math.max(0, Math.floor(totalChars * 0.5));
  let used = 0;
  const shortenedFindings = result.findings.map((finding, index) => {
    const share = index === result.findings.length - 1
      ? Math.max(0, availableChars - used)
      : Math.floor(availableChars / result.findings.length);
    used += share;
    return { ...finding, body: finding.body.slice(0, share) };
  });
  if (shortenedFindings.some((finding, index) => finding.body !== result.findings[index]?.body)) {
    return normalizeReportForBudget({ ...result, findings: shortenedFindings }, maxBytes, result.findings.length);
  }

  result = { ...result, findings: [] };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes) return result;
  return result;
}

function serializeReports(reports: readonly CodeReviewReport[]): string {
  return JSON.stringify({ version: STATE_VERSION, reports: reports.slice(0, REVIEW_REPORT_RING_SIZE) });
}

/** 持久化按 UTF-8 字节计费；超限时先淘汰旧报告，再裁剪字段并保证写入前有界。 */
function writeBoundedReports(storage: ReviewStoragePort, sessionId: string, reports: readonly CodeReviewReport[]): void {
  const retained = reports.slice(0, REVIEW_REPORT_RING_SIZE).map((report) => normalizeReportForBudget(report, CODE_REVIEW_STATE_MAX_BYTES - 1_024));
  let serialized = serializeReports(retained);
  while (Buffer.byteLength(serialized, 'utf8') > CODE_REVIEW_STATE_MAX_BYTES && retained.length > 1) {
    retained.pop();
    serialized = serializeReports(retained);
  }
  if (Buffer.byteLength(serialized, 'utf8') > CODE_REVIEW_STATE_MAX_BYTES) {
    retained[0] = normalizeReportForBudget(retained[0]!, Math.floor(CODE_REVIEW_STATE_MAX_BYTES * 0.5));
    serialized = serializeReports(retained);
  }
  if (Buffer.byteLength(serialized, 'utf8') >= CODE_REVIEW_STATE_MAX_BYTES) {
    retained.splice(0, retained.length, normalizeReportForBudget(retained[0]!, CODE_REVIEW_STATE_MAX_BYTES / 2));
    serialized = serializeReports(retained);
  }
  storage.setAppState(codeReviewStateKey(sessionId), JSON.parse(serialized) as PersistedReviewState);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function appendBoundedOutput(current: string, delta: string): string {
  if (current.length >= REVIEW_MAX_OUTPUT_CHARS) return current;
  const available = REVIEW_MAX_OUTPUT_CHARS - current.length;
  const next = current + delta.slice(0, available);
  const lastCodeUnit = next.charCodeAt(next.length - 1);
  return lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? next.slice(0, -1) : next;
}

/** 无头、可注入的独立审查服务；不接触主会话历史、轮次或写租约。 */
export class CodeReviewService {
  private readonly storage: ReviewStoragePort;
  private readonly diffCollector: ReviewDiffCollectorPort;
  private readonly providerFactory: ReviewProviderFactory;
  private readonly recordAuxiliaryUsage?: (raw: RawProviderUsageInput) => void;
  private readonly clock: ClockPort;
  private readonly toolExecutor?: ReviewToolExecutor;
  private readonly activeReviews = new Map<string, ActiveReview>();
  private readonly listeners = new Set<(event: ReviewProgressEvent) => void>();

  constructor(options: {
    storage: ReviewStoragePort;
    diffCollector: ReviewDiffCollectorPort;
    providerFactory: ReviewProviderFactory;
    toolExecutor?: ReviewToolExecutor;
    recordAuxiliaryUsage?: (raw: RawProviderUsageInput) => void;
    clock?: ClockPort;
  }) {
    this.storage = options.storage;
    this.diffCollector = options.diffCollector;
    this.providerFactory = options.providerFactory;
    this.toolExecutor = options.toolExecutor;
    this.recordAuxiliaryUsage = options.recordAuxiliaryUsage;
    this.clock = options.clock ?? systemClock;
  }

  subscribe(listener: (event: ReviewProgressEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: ReviewProgressEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* 订阅者异常不能中断审查生命周期。 */ }
    }
  }

  async startReview(input: StartReviewInput): Promise<CodeReviewReport> {
    const existing = this.activeReviews.get(input.sessionId);
    if (existing) throw new Error('A code review is already in progress for this session.');
    const controller = new AbortController();
    const reviewId = randomUUID();
    const active: ActiveReview = { controller, cancelled: false, reviewId, cancelEventEmitted: false };
    this.activeReviews.set(input.sessionId, active);
    const turnId = `review:${reviewId}`;
    const callId = `review:${reviewId}:model`;
    const startedAt = this.clock.nowIso();
    const base = { reviewId, sessionId: input.sessionId };

    try {
      if (controller.signal.aborted) throw new DOMException('Review cancelled', 'AbortError');
      this.emit({ ...base, phase: 'collecting_diff', message: 'Collecting the bounded diff.' });
      const diffBundle = await this.diffCollector.collect({
        workspaceRoot: input.workspaceRoot,
        target: normalizeReviewTarget(input.target),
        signal: controller.signal,
      });
      if (controller.signal.aborted) throw new DOMException('Review cancelled', 'AbortError');
      if (!diffBundle.isGitRepo && input.target.kind !== 'custom') throw new Error('The selected workspace is not a Git repository.');

      const unavailableTools: ReviewToolExecutor = (name) => {
        throw new Error(`Review tool execution is unavailable for ${name}.`);
      };
      const toolAdapter = createReviewToolFilter(this.toolExecutor ?? unavailableTools, input.workspaceRoot);
      const provider = this.providerFactory.create({ workspaceRoot: input.workspaceRoot, toolExecutor: toolAdapter });
      const systemPrompt = buildReviewSystemPrompt(input.replyLocale ?? 'en-US');
      const userPrompt = buildReviewUserPrompt(normalizeReviewTarget(input.target), diffBundle, input.replyLocale ?? 'en-US');
      const request: ProviderTurnRequest = {
        sessionId: input.sessionId,
        turnId,
        callId,
        providerId: input.model.providerId,
        modelId: input.model.modelId,
        workspaceRoot: input.workspaceRoot,
        maxOutputTokens: 8_192,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      };
      let output = '';
      this.emit({ ...base, phase: 'inspecting', stepCount: 0, message: 'Inspecting changed code with read-only tools.' });
      const iterator = provider.streamTurn(request, controller.signal)[Symbol.asyncIterator]();
      let rejectAbort!: (error: DOMException) => void;
      const abortPromise = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
      const onAbort = () => {
        active.cancelEventEmitted = true;
        rejectAbort(new DOMException('Review cancelled', 'AbortError'));
      };
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener('abort', onAbort, { once: true });
      let drained = false;
      try {
        for (;;) {
          const next = await Promise.race([iterator.next(), abortPromise]);
          if (next.done) {
            drained = true;
            break;
          }
          const chunk = next.value;
          this.assertActive(active);
          if (chunk.type === 'usage') {
            this.recordAuxiliaryUsage?.({
              ...chunk.usage,
              sessionId: input.sessionId,
              turnId: null,
              role: 'auxiliary',
              createdAt: chunk.usage.createdAt ?? this.clock.nowIso(),
            });
          } else if (chunk.type === 'text-delta') {
            output = appendBoundedOutput(output, chunk.delta);
          }
        }
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
        if (!drained) {
          const closing = Promise.resolve().then(() => iterator.return?.()).catch(() => undefined);
          if (!controller.signal.aborted) await closing;
        }
      }
      this.assertActive(active);
      this.emit({ ...base, phase: 'finalizing', message: 'Validating and normalizing findings.' });
      this.assertActive(active);
      const parsed = parseReviewOutput(output);
      const reportToStore: CodeReviewReport = {
        id: reviewId,
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        target: normalizeReviewTarget(input.target),
        model: { ...input.model },
        overallVerdict: parsed.overallVerdict,
        overallExplanation: parsed.overallExplanation,
        overallConfidence: parsed.overallConfidence,
        findings: validateAndNormalizeFindings(parsed.findings, input.workspaceRoot),
        ...(parsed.rawFallbackText === undefined ? {} : { rawFallbackText: parsed.rawFallbackText }),
        headSha: diffBundle.headSha,
        dirtyDigest: diffBundle.dirtyDigest,
        truncatedFiles: diffBundle.truncatedFiles.slice(0, 200),
        createdAt: startedAt,
      };
      const report = normalizeReportForBudget(reportToStore, CODE_REVIEW_STATE_MAX_BYTES - 1_024);
      const state = readPersistedState(this.storage, input.sessionId);
      writeBoundedReports(this.storage, input.sessionId, [report, ...state.reports]);
      this.emit({ ...base, phase: 'completed', stepCount: 0, report });
      return report;
    } catch (error) {
      if (active.cancelEventEmitted) {
        throw new DOMException('Review cancelled', 'AbortError');
      }
      this.assertActive(active);
      this.emit({ ...base, phase: 'failed', error: errorMessage(error) });
      throw error;
    } finally {
      if (this.activeReviews.get(input.sessionId) === active) {
        this.activeReviews.delete(input.sessionId);
      }
    }
  }

  private assertActive(active: ActiveReview): void {
    if (active.cancelled || active.controller.signal.aborted) {
      throw new DOMException('Review cancelled', 'AbortError');
    }
  }

  cancelReview(sessionId: string): boolean {
    const active = this.activeReviews.get(sessionId);
    if (!active || active.cancelled) return false;
    active.cancelled = true;
    active.cancelEventEmitted = true;
    active.controller.abort();
    this.emit({
      reviewId: active.reviewId,
      sessionId,
      phase: 'cancelled',
      message: 'Code review cancelled.',
    });
    return true;
  }

  listReports(sessionId: string): CodeReviewReport[] {
    return readPersistedState(this.storage, sessionId).reports.map((report) => normalizeReportForBudget(report, CODE_REVIEW_STATE_MAX_BYTES - 1_024));
  }

  updateFindingStatus(
    sessionId: string,
    reportId: string,
    findingId: string,
    status: ReviewFindingStatus,
  ): boolean {
    const state = readPersistedState(this.storage, sessionId);
    const report = state.reports.find((item) => item.id === reportId);
    const finding = report?.findings.find((item) => item.id === findingId);
    if (!report || !finding) return false;
    finding.status = status;
    writeBoundedReports(this.storage, sessionId, state.reports);
    return true;
  }

  clearSessionReports(sessionId: string): boolean {
    this.storage.setAppState(codeReviewStateKey(sessionId), { version: STATE_VERSION, reports: [] });
    return true;
  }

  dispose(): void {
    const active = [...this.activeReviews.values()];
    this.activeReviews.clear();
    for (const item of active) {
      item.cancelled = true;
      item.cancelEventEmitted = true;
      item.controller.abort();
    }
    this.listeners.clear();
  }
}
