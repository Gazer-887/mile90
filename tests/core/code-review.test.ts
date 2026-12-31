import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import type { ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import type { ToolExecutorFn } from '../../src/core/provider/types.js';
import {
  CODE_REVIEW_STATE_KEY_PREFIX,
  codeReviewStateKey,
  type CodeReviewReport,
  type ReviewFindingInput,
  type ReviewGitDiffBundle,
  type ReviewPriority,
  type ReviewProgressEvent,
  type ReviewTarget,
} from '../../src/shared/contracts.js';
import {
  buildReviewSystemPrompt,
  buildReviewUserPrompt,
} from '../../src/core/review/review-prompt.js';
import {
  parseReviewOutput,
  validateAndNormalizeFindings,
} from '../../src/core/review/review-parser.js';
import {
  CODE_REVIEW_STATE_MAX_BYTES,
  CodeReviewService,
  REVIEW_ALLOWED_TOOLS,
  createReviewToolFilter,
  type ReviewDiffCollectorPort,
  type ReviewProviderFactory,
  type ReviewToolAdapter,
  type ReviewToolExecutor,
} from '../../src/core/review/review-service.js';
import { createIsolatedTestContext } from './test-helpers.js';

function makeDiffBundle(overrides: Partial<ReviewGitDiffBundle> = {}): ReviewGitDiffBundle {
  return {
    isGitRepo: true,
    repoTopLevel: '/repo',
    headSha: 'abc123',
    dirtyDigest: 'dirty456',
    branch: 'feat/review',
    summary: '1 file changed, 2 insertions(+)',
    diffText: 'diff --git a/src/a.ts b/src/a.ts\n+export const value = 1;',
    truncatedFiles: [],
    omittedBinaryFiles: [],
    untrackedFiles: [],
    ...overrides,
  };
}

function makeFinding(
  priority: ReviewPriority,
  confidence: number,
  overrides: Partial<ReviewFindingInput> = {},
): ReviewFindingInput {
  return {
    title: `${priority} finding`,
    body: 'The changed branch returns before releasing the lock.',
    priority,
    confidence,
    codeLocation: { filePath: 'src/a.ts', startLine: 1, endLine: 2 },
    ...overrides,
  };
}

function makeModelOutput(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    overallVerdict: 'request_changes',
    overallExplanation: 'One correctness issue needs a fix.',
    overallConfidence: 0.92,
    findings: [makeFinding('P1', 0.88)],
    ...overrides,
  });
}

function makeStorage() {
  const values = new Map<string, unknown>();
  return {
    values,
    getAppState(key: string): unknown {
      return values.get(key);
    },
    setAppState(key: string, value: unknown): void {
      values.set(key, structuredClone(value));
    },
  };
}

function makeWorkspaceFile(ctx: ReturnType<typeof createIsolatedTestContext>): void {
  fs.mkdirSync(path.join(ctx.workspaceDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ctx.workspaceDir, 'src', 'a.ts'), 'one\ntwo\nthree\n', 'utf8');
}

function makeProviderFactory(
  output: string | ((request: ProviderTurnRequest, signal: AbortSignal) => AsyncIterable<ProviderStreamChunk>) = makeModelOutput(),
): ReviewProviderFactory {
  return {
    create: () => ({
      name: 'review-test-provider',
      async *streamTurn(request, signal) {
        if (typeof output === 'function') {
          yield* output(request, signal);
          return;
        }
        yield { type: 'text-delta', delta: output };
        yield { type: 'finish', finishReason: 'stop' };
      },
    }),
  };
}

describe('review prompt', () => {
  test('four targets produce bounded, instruction-free review context', () => {
    const ctx = createIsolatedTestContext('jsll-review-prompt-');
    try {
      const targets: ReviewTarget[] = [
        { kind: 'uncommitted' },
        { kind: 'baseBranch', baseBranch: 'main' },
        { kind: 'commit', sha: 'deadbeef' },
        { kind: 'custom', instructions: 'Focus on the parser regression.', includeUncommittedDiff: true },
      ];
      const expected = ['uncommitted', 'main', 'deadbeef', 'Focus on the parser regression.'];
      for (const [index, target] of targets.entries()) {
        const prompt = buildReviewUserPrompt(target, makeDiffBundle({
          summary: 'SUMMARY-MARKER',
          diffText: 'DIFF-MARKER',
          truncatedFiles: ['large.ts'],
          omittedBinaryFiles: ['image.png'],
          untrackedFiles: ['new.ts'],
        }), 'zh-CN');
        assert.ok(prompt.includes(expected[index]!));
        assert.ok(prompt.includes('SUMMARY-MARKER'));
        assert.ok(prompt.includes('DIFF-MARKER'));
        assert.ok(prompt.includes('large.ts'));
        assert.ok(prompt.includes('image.png'));
        assert.ok(prompt.includes('new.ts'));
        assert.equal(prompt.includes('AGENTS.md'), false);
      }
      assert.equal(buildReviewSystemPrompt('zh-CN').includes('AGENTS.md'), false);
      assert.equal(buildReviewSystemPrompt('en-US').includes('AGENTS.md'), false);
    } finally {
      ctx.cleanup();
    }
  });
});

describe('review parser', () => {
  test('parses plain JSON, fenced JSON, and surrounding prose', () => {
    const output = makeModelOutput();
    assert.equal(parseReviewOutput(output).rawFallbackText, undefined);
    assert.equal(parseReviewOutput(`\`\`\`json\n${output}\n\`\`\``).rawFallbackText, undefined);
    assert.equal(parseReviewOutput(`Review follows:\n${output}\nEnd.`).rawFallbackText, undefined);
  });

  test('broken JSON degrades to a comment with raw fallback text', () => {
    const parsed = parseReviewOutput('{ not valid json');
    assert.equal(parsed.overallVerdict, 'comment');
    assert.deepEqual(parsed.findings, []);
    assert.equal(parsed.rawFallbackText, '{ not valid json');
  });

  test('normalizes paths, rejects escapes, clamps lines, and sorts findings', () => {
    const ctx = createIsolatedTestContext('jsll-review-parser-');
    try {
      makeWorkspaceFile(ctx);
      fs.writeFileSync(path.join(ctx.rootDir, 'outside.ts'), 'outside\n', 'utf8');
      const normalized = validateAndNormalizeFindings([
        makeFinding('P3', 0.99),
        makeFinding('P0', 0.7),
        makeFinding('P2', 0.8),
        makeFinding('P1', 0.6),
        makeFinding('P1', 0.95, {
          codeLocation: { filePath: './src/a.ts', startLine: 2, endLine: 99 },
        }),
        makeFinding('P1', 0.99, {
          title: 'missing',
          codeLocation: { filePath: 'src/missing.ts', startLine: 1, endLine: 1 },
        }),
        makeFinding('P1', 0.99, {
          title: 'escape',
          codeLocation: { filePath: '../outside.ts', startLine: 1, endLine: 1 },
        }),
        makeFinding('P1', 0.99, {
          title: 'start outside',
          codeLocation: { filePath: 'src/a.ts', startLine: 99, endLine: 100 },
        }),
        makeFinding('P1', 0.99, {
          title: 'absolute',
          codeLocation: { filePath: path.join(ctx.workspaceDir, 'src', 'a.ts'), startLine: 1, endLine: 1 },
        }),
      ], ctx.workspaceDir);

      assert.deepEqual(normalized.map((item) => item.priority), ['P0', 'P1', 'P1', 'P1', 'P1', 'P1', 'P1', 'P2', 'P3']);
      const clamped = normalized.find((item) => item.title === 'P1 finding' && item.confidence === 0.95);
      assert.deepEqual(clamped?.codeLocation, { filePath: 'src/a.ts', startLine: 2, endLine: 3 });
      assert.equal(normalized.find((item) => item.title === 'missing')?.codeLocation, null);
      assert.equal(normalized.find((item) => item.title === 'escape')?.codeLocation, null);
      assert.equal(normalized.find((item) => item.title === 'start outside')?.codeLocation, null);
      assert.deepEqual(normalized.find((item) => item.title === 'absolute')?.codeLocation, {
        filePath: 'src/a.ts',
        startLine: 1,
        endLine: 1,
      });
      assert.ok(normalized.every((item) => item.id && item.status === 'open'));
    } finally {
      ctx.cleanup();
    }
  });

  test('sorts before applying the 50-finding cap', () => {
    const findings = [
      ...Array.from({ length: 50 }, () => makeFinding('P3', 0.99)),
      makeFinding('P0', 0.8),
      makeFinding('P1', 0.9),
    ];
    const normalized = validateAndNormalizeFindings(findings, '/unused');
    assert.equal(normalized.length, 50);
    assert.equal(normalized[0]?.priority, 'P0');
    assert.equal(normalized[1]?.priority, 'P1');
    assert.equal(normalized.at(-1)?.priority, 'P3');
  });

  test('preserves valid non-BMP text while removing lone surrogates', () => {
    const ctx = createIsolatedTestContext('jsll-review-unicode-');
    try {
      makeWorkspaceFile(ctx);
      const report = makeModelOutput({
        overallExplanation: 'valid \u{1F600} text',
        findings: [makeFinding('P1', 0.9, { body: 'valid \u{1F600} body' })],
      });
      const withLoneSurrogate = report.replace('valid', `valid\uD800`);
      const parsed = parseReviewOutput(withLoneSurrogate);
      assert.equal(parsed.rawFallbackText, undefined);
      assert.equal(parsed.overallExplanation, 'valid \u{1F600} text');
      assert.equal(validateAndNormalizeFindings(parsed.findings, ctx.workspaceDir)[0]?.body, 'valid \u{1F600} body');
    } finally {
      ctx.cleanup();
    }
  });

  test('rejects a symlink or junction that resolves outside the workspace', () => {
    const ctx = createIsolatedTestContext('jsll-review-link-');
    try {
      makeWorkspaceFile(ctx);
      const outsideDir = path.join(ctx.rootDir, 'outside');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'secret.ts'), 'outside\n', 'utf8');
      const linkPath = path.join(ctx.workspaceDir, 'linked');
      fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      const [finding] = validateAndNormalizeFindings([
        makeFinding('P0', 1, {
          codeLocation: { filePath: 'linked/secret.ts', startLine: 1, endLine: 1 },
        }),
      ], ctx.workspaceDir);
      assert.equal(finding?.codeLocation, null);
    } finally {
      ctx.cleanup();
    }
  });
});

describe('review tool filter', () => {
  test('exposes exactly five read-only tools and fails closed before execution', async () => {
    const ctx = createIsolatedTestContext('jsll-review-tools-');
    try {
      makeWorkspaceFile(ctx);
      fs.writeFileSync(path.join(ctx.workspaceDir, '.env'), 'SECRET=value\n', 'utf8');
      const external = createIsolatedTestContext('jsll-review-tools-external-');
      try {
        fs.writeFileSync(path.join(external.workspaceDir, 'outside.ts'), 'outside\n', 'utf8');
        const executor = vi.fn<ToolExecutorFn>(async () => ({ ok: true, content: 'read' }));
        const filter = createReviewToolFilter(executor satisfies ReviewToolExecutor, ctx.workspaceDir);
        assert.deepEqual([...REVIEW_ALLOWED_TOOLS].sort(), [
          'find_files',
          'list_dir',
          'read_file',
          'read_tool_output',
          'search_code',
        ]);
        assert.deepEqual(filter.getSchemas().map((schema) => schema.name).sort(), [...REVIEW_ALLOWED_TOOLS].sort());

        const context = {
          sessionId: 'session-1',
          turnId: 'review-turn',
          callId: 'review-call',
          signal: new AbortController().signal,
        };
        const deniedWrite = await filter.executeTool('write_file', { path: 'src/a.ts', content: 'x' }, context);
        const deniedCommand = await filter.executeTool('run_command', { command: 'whoami' }, context);
        const deniedEdit = await filter.executeTool('edit_file', { path: 'src/a.ts', oldText: 'one', newText: 'two' }, context);
        const deniedDelete = await filter.executeTool('delete_file', { path: 'src/a.ts' }, context);
        const deniedApproval = await filter.executeTool('ask_user_question', { questions: [] }, context);
        const escaped = await filter.executeTool('read_file', { path: '../outside.ts' }, context);
        const absoluteOutside = await filter.executeTool('read_file', { path: path.join(external.workspaceDir, 'outside.ts') }, context);
        const sensitive = await filter.executeTool('read_file', { path: '.env' }, context);
        for (const denied of [deniedWrite, deniedCommand, deniedEdit, deniedDelete, deniedApproval, escaped, absoluteOutside, sensitive]) {
          assert.equal((denied as { ok?: boolean }).ok, false);
        }
        assert.equal(executor.mock.calls.length, 0);

        const allowed = await filter.executeTool('read_file', { path: 'src/a.ts' }, context);
        assert.deepEqual(allowed, { ok: true, content: 'read' });
        assert.equal(executor.mock.calls.length, 1);
        assert.equal(executor.mock.calls[0]?.[0], 'read_file');
        assert.equal(executor.mock.calls[0]?.[1].path, 'src/a.ts');

        const failingFilter = createReviewToolFilter(async () => { throw new Error('read failed'); }, ctx.workspaceDir);
        assert.deepEqual(await failingFilter.executeTool('read_file', { path: 'src/a.ts' }, context), {
          ok: false,
          code: 'REVIEW_TOOL_FAILED',
          message: 'read failed',
        });
      } finally {
        external.cleanup();
      }
    } finally {
      ctx.cleanup();
    }
  });
});

describe('CodeReviewService', () => {
  test('runs an isolated review, emits ordered progress, and records auxiliary usage', async () => {
    const ctx = createIsolatedTestContext('jsll-review-service-');
    try {
      makeWorkspaceFile(ctx);
      const storage = makeStorage();
      const recordAuxiliaryUsage = vi.fn();
      const events: ReviewProgressEvent[] = [];
      let capturedTools: ReviewToolAdapter | undefined;
      let capturedRequest: ProviderTurnRequest | undefined;
      const diffCollector: ReviewDiffCollectorPort = {
        collect: vi.fn(async () => makeDiffBundle({ summary: 'COLLECTED', diffText: 'DIFF-SECRET-MARKER' })),
      };
      const providerFactory: ReviewProviderFactory = {
        create: ({ toolExecutor }) => {
          capturedTools = toolExecutor;
          return {
            name: 'review-test-provider',
            async *streamTurn(request, signal) {
              capturedRequest = request;
              assert.equal(signal.aborted, false);
              yield {
                type: 'usage',
                usage: {
                  callId: 'usage-call',
                  role: 'main',
                  providerId: 'provider-1',
                  modelId: 'model-1',
                  status: 'completed',
                  inputTokens: 100,
                  outputTokens: 20,
                  createdAt: '2026-12-05T00:00:00.000Z',
                },
              };
              yield { type: 'text-delta', delta: makeModelOutput() };
              yield { type: 'finish', finishReason: 'stop' };
            },
          };
        },
      };
      const service = new CodeReviewService({
        storage,
        diffCollector,
        providerFactory,
        recordAuxiliaryUsage,
      });
      const unsubscribe = service.subscribe((event) => events.push(event));
      try {
        const report = await service.startReview({
          sessionId: 'session-1',
          workspaceRoot: ctx.workspaceDir,
          target: { kind: 'uncommitted' },
          model: { providerId: 'provider-1', modelId: 'model-1' },
          replyLocale: 'zh-CN',
        });

        assert.deepEqual(events.map((event) => event.phase), [
          'collecting_diff',
          'inspecting',
          'finalizing',
          'completed',
        ]);
        assert.equal(events.at(-1)?.report?.id, report.id);
        assert.equal(report.headSha, 'abc123');
        assert.equal(report.dirtyDigest, 'dirty456');
        assert.equal(report.findings[0]?.status, 'open');
        assert.equal(report.findings[0]?.id, 'finding-1');
        assert.equal(report.overallVerdict, 'request_changes');
        assert.equal(report.overallExplanation, 'One correctness issue needs a fix.');
        assert.deepEqual(capturedTools?.getSchemas().map((schema) => schema.name).sort(), [...REVIEW_ALLOWED_TOOLS].sort());
        assert.equal(capturedRequest?.messages.length, 2);
        assert.equal(capturedRequest?.messages.some((message) => message.content === 'DIFF-SECRET-MARKER'), false);
        assert.equal(JSON.stringify(capturedRequest?.messages).includes('DIFF-SECRET-MARKER'), true);
        assert.equal(recordAuxiliaryUsage.mock.calls.length, 1);
        assert.deepEqual(recordAuxiliaryUsage.mock.calls[0]?.[0], {
          callId: 'usage-call',
          createdAt: '2026-12-05T00:00:00.000Z',
          inputTokens: 100,
          modelId: 'model-1',
          outputTokens: 20,
          providerId: 'provider-1',
          role: 'auxiliary',
          sessionId: 'session-1',
          status: 'completed',
          turnId: null,
        });
        assert.equal(storage.values.has(codeReviewStateKey('session-1')), true);
        assert.equal(JSON.stringify(storage.values.get(codeReviewStateKey('session-1'))).includes('DIFF-SECRET-MARKER'), false);
      } finally {
        unsubscribe();
        service.dispose();
      }
    } finally {
      ctx.cleanup();
    }
  });

  test('rejects a concurrent review for the same session', async () => {    const ctx = createIsolatedTestContext('jsll-review-single-flight-');
    try {
      makeWorkspaceFile(ctx);
      let release!: () => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const providerFactory: ReviewProviderFactory = {
        create: () => ({
          name: 'blocking-review-provider',
          async *streamTurn() {
            markStarted();
            await gate;
            yield { type: 'text-delta', delta: makeModelOutput() };
          },
        }),
      };
      const service = new CodeReviewService({
        storage: makeStorage(),
        diffCollector: { collect: async () => makeDiffBundle() },
        providerFactory,
      });
      try {
        const first = service.startReview({
          sessionId: 'session-1',
          workspaceRoot: ctx.workspaceDir,
          target: { kind: 'uncommitted' },
          model: { providerId: 'provider-1', modelId: 'model-1' },
        });
        await started;
        await expect(service.startReview({
          sessionId: 'session-1',
          workspaceRoot: ctx.workspaceDir,
          target: { kind: 'uncommitted' },
          model: { providerId: 'provider-1', modelId: 'model-1' },
        })).rejects.toThrow(/in progress/i);
        release();
        await first;
      } finally {
        service.dispose();
      }
    } finally {
      ctx.cleanup();
    }
  });

  test('cancel aborts the active review and emits cancelled', async () => {
    const ctx = createIsolatedTestContext('jsll-review-cancel-');
    try {
      makeWorkspaceFile(ctx);
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const providerFactory: ReviewProviderFactory = {
        create: () => ({
          name: 'cancel-review-provider',
          async *streamTurn(_request, signal) {
            markStarted();
            if (signal.aborted) {
              yield { type: 'finish', finishReason: 'cancelled' };
              return;
            }
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
            });
          },
        }),
      };
      const service = new CodeReviewService({
        storage: makeStorage(),
        diffCollector: { collect: async () => makeDiffBundle() },
        providerFactory,
      });
      const events: ReviewProgressEvent[] = [];
      const unsubscribe = service.subscribe((event) => events.push(event));
      try {
        const pending = service.startReview({
          sessionId: 'session-1',
          workspaceRoot: ctx.workspaceDir,
          target: { kind: 'uncommitted' },
          model: { providerId: 'provider-1', modelId: 'model-1' },
        });
        await started;
        const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        assert.equal(service.cancelReview('session-1'), true);
        await rejection;
        assert.equal(events.at(-1)?.phase, 'cancelled');
        assert.equal(events.at(-1)?.reviewId, events[0]?.reviewId);
        assert.equal(events.filter((event) => event.phase === 'cancelled').length, 1);
        assert.equal(events.some((event) => event.phase === 'completed'), false);
        assert.equal(service.cancelReview('session-1'), false);
      } finally {
        unsubscribe();
        service.dispose();
      }
    } finally {
      ctx.cleanup();
    }
  });

  test('cancel aborts even when the provider ignores the abort signal', async () => {
    const ctx = createIsolatedTestContext('jsll-review-cancel-ignore-');
    try {
      makeWorkspaceFile(ctx);
      let releaseProvider!: () => void;
      const providerGate = new Promise<void>((resolve) => { releaseProvider = resolve; });
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const service = new CodeReviewService({
        storage: makeStorage(),
        diffCollector: { collect: async () => makeDiffBundle() },
        providerFactory: {
          create: () => ({
            name: 'signal-ignoring-provider',
            async *streamTurn() {
              markStarted();
              await providerGate;
              yield { type: 'text-delta', delta: makeModelOutput() };
            },
          }),
        },
      });
      const events: ReviewProgressEvent[] = [];
      const unsubscribe = service.subscribe((event) => events.push(event));
      try {
        const pending = service.startReview({ sessionId: 'session-1', workspaceRoot: ctx.workspaceDir, target: { kind: 'uncommitted' }, model: { providerId: 'p', modelId: 'm' } });
        await started;
        assert.equal(service.cancelReview('session-1'), true);
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        assert.equal(events.filter((event) => event.phase === 'cancelled').length, 1);
        releaseProvider();
      } finally {
        releaseProvider();
        unsubscribe();
        service.dispose();
      }
    } finally {
      ctx.cleanup();
    }
  });

  test('keeps the newest five reports, updates status, and clears a session', async () => {
    const ctx = createIsolatedTestContext('jsll-review-ring-');
    try {
      makeWorkspaceFile(ctx);
      const storage = makeStorage();
      const service = new CodeReviewService({
        storage,
        diffCollector: { collect: async () => makeDiffBundle() },
        providerFactory: makeProviderFactory(),
      });
      try {
        const reports: CodeReviewReport[] = [];
        for (let index = 0; index < 6; index += 1) {
          reports.push(await service.startReview({
            sessionId: 'session-1',
            workspaceRoot: ctx.workspaceDir,
            target: { kind: 'uncommitted' },
            model: { providerId: 'provider-1', modelId: 'model-1' },
          }));
        }
        const listed = service.listReports('session-1');
        assert.equal(listed.length, 5);
        assert.equal(listed[0]?.id, reports[5]?.id);
        assert.equal(listed.some((report) => report.id === reports[0]?.id), false);
        assert.ok(Buffer.byteLength(JSON.stringify(storage.values.get(codeReviewStateKey('session-1'))), 'utf8') < CODE_REVIEW_STATE_MAX_BYTES);

        assert.equal(listed[0]?.findings.length, 1, JSON.stringify(listed[0]));
        const findingId = listed[0]!.findings[0]!.id;
        assert.equal(service.updateFindingStatus('session-1', listed[0]!.id, findingId, 'sent_to_fix'), true);
        assert.equal(service.listReports('session-1')[0]?.findings[0]?.status, 'sent_to_fix');
        assert.equal(service.updateFindingStatus('session-1', 'missing', findingId, 'dismissed'), false);

        assert.equal(service.clearSessionReports('session-1'), true);
        assert.deepEqual(service.listReports('session-1'), []);
        assert.deepEqual(storage.values.get(codeReviewStateKey('session-1')), { version: 1, reports: [] });
      } finally {
        service.dispose();
      }
    } finally {
      ctx.cleanup();
    }
  });

  test('evicts the oldest report when two individually valid reports exceed the byte budget', async () => {
    const storage = makeStorage();
    const findings = Array.from({ length: 9 }, () => makeFinding('P1', 0.9, { body: '问'.repeat(2_000), codeLocation: null }));
    const service = new CodeReviewService({
      storage,
      diffCollector: { collect: async () => makeDiffBundle() },
      providerFactory: makeProviderFactory(makeModelOutput({ findings })),
    });
    const input = {
      sessionId: 'session-1', workspaceRoot: process.cwd(), target: { kind: 'uncommitted' as const },
      model: { providerId: 'provider-1', modelId: 'model-1' },
    };
    const first = await service.startReview(input);
    const second = await service.startReview(input);
    assert.ok(Buffer.byteLength(JSON.stringify([first, second])) > CODE_REVIEW_STATE_MAX_BYTES);
    assert.deepEqual(service.listReports(input.sessionId).map(report => report.id), [second.id]);
    assert.equal(service.updateFindingStatus(input.sessionId, second.id, second.findings[0]!.id, 'dismissed'), true);
  });

  test('bounds model output and persisted state below 100 KB', async () => {
    const ctx = createIsolatedTestContext('jsll-review-size-');
    try {
      makeWorkspaceFile(ctx);
      const storage = makeStorage();
      const findings = Array.from({ length: 60 }, (_, index) => makeFinding(
        index % 2 === 0 ? 'P1' : 'P2',
        0.9,
        { title: `finding-${index}`, body: '问'.repeat(2_000) },
      ));
      const service = new CodeReviewService({
        storage,
        diffCollector: { collect: async () => makeDiffBundle() },
        providerFactory: makeProviderFactory(makeModelOutput({ findings })),
      });
      try {
        const report = await service.startReview({
          sessionId: 'session-1',
          workspaceRoot: ctx.workspaceDir,
          target: { kind: 'uncommitted' },
          model: { providerId: 'provider-1', modelId: 'model-1' },
        });
        assert.ok(report.findings.length <= 50);
        const stateBytes = Buffer.byteLength(JSON.stringify(storage.values.get(codeReviewStateKey('session-1'))), 'utf8');
        assert.ok(stateBytes < 100 * 1024, `state bytes: ${stateBytes}`);
        assert.ok(stateBytes < CODE_REVIEW_STATE_MAX_BYTES);
      } finally {
        service.dispose();
      }
    } finally {
      ctx.cleanup();
    }
  });

  test('allows different sessions to review concurrently and disposes active tasks', async () => {
    const ctx = createIsolatedTestContext('jsll-review-multi-session-');
    try {
      makeWorkspaceFile(ctx);
      const gates = new Map<string, { started: Promise<void>; markStarted: () => void }>();
      for (const sessionId of ['session-a', 'session-b']) {
        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => { markStarted = resolve; });
        gates.set(sessionId, { started, markStarted });
      }
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => { unblock = resolve; });
      const service = new CodeReviewService({
        storage: makeStorage(),
        diffCollector: { collect: async () => makeDiffBundle() },
        providerFactory: {
          create: () => ({
            name: 'multi-session-provider',
            async *streamTurn(request, signal) {
              if (signal.aborted) return;
              gates.get(request.sessionId)!.markStarted();
              await blocked;
              yield { type: 'text-delta', delta: makeModelOutput() };
            },
          }),
        },
      });
      const events: ReviewProgressEvent[] = [];
      const unsubscribe = service.subscribe((event) => events.push(event));
      try {
        const first = service.startReview({ sessionId: 'session-a', workspaceRoot: ctx.workspaceDir, target: { kind: 'uncommitted' }, model: { providerId: 'p', modelId: 'm' } });
        const second = service.startReview({ sessionId: 'session-b', workspaceRoot: ctx.workspaceDir, target: { kind: 'uncommitted' }, model: { providerId: 'p', modelId: 'm' } });
        await Promise.all([gates.get('session-a')!.started, gates.get('session-b')!.started]);
        assert.equal(events.filter((event) => event.phase === 'inspecting').length, 2);
        service.dispose();
        unblock();
        await Promise.all([
          expect(first).rejects.toMatchObject({ name: 'AbortError' }),
          expect(second).rejects.toMatchObject({ name: 'AbortError' }),
        ]);
      } finally {
        unblock();
        unsubscribe();
        service.dispose();
      }
    } finally {
      ctx.cleanup();
    }
  });

  test('reports failed reviews without persisting a partial report', async () => {
    const ctx = createIsolatedTestContext('jsll-review-failed-');
    try {
      makeWorkspaceFile(ctx);
      const storage = makeStorage();
      const service = new CodeReviewService({
        storage,
        diffCollector: { collect: async () => makeDiffBundle({ isGitRepo: false }) },
        providerFactory: makeProviderFactory(),
      });
      const events: ReviewProgressEvent[] = [];
      const unsubscribe = service.subscribe((event) => events.push(event));
      try {
        await expect(service.startReview({
          sessionId: 'session-1',
          workspaceRoot: ctx.workspaceDir,
          target: { kind: 'uncommitted' },
          model: { providerId: 'provider-1', modelId: 'model-1' },
        })).rejects.toThrow('not a Git repository');
        assert.deepEqual(events.map((event) => event.phase), ['collecting_diff', 'failed']);
        assert.equal(events[1]?.error, 'The selected workspace is not a Git repository.');
        assert.deepEqual(service.listReports('session-1'), []);
      } finally {
        unsubscribe();
        service.dispose();
      }
    } finally {
      ctx.cleanup();
    }
  });

  test('closes the provider stream if auxiliary usage cannot be recorded', async () => {
    let closed = false;
    const service = new CodeReviewService({
      storage: makeStorage(),
      diffCollector: { collect: async () => makeDiffBundle() },
      providerFactory: makeProviderFactory(async function* () {
        try {
          yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } } as ProviderStreamChunk;
          yield { type: 'text-delta', delta: makeModelOutput() };
        } finally {
          closed = true;
        }
      }),
      recordAuxiliaryUsage: () => { throw new Error('usage write failed'); },
    });
    await assert.rejects(service.startReview({
      sessionId: 'session-1', workspaceRoot: process.cwd(), target: { kind: 'uncommitted' },
      model: { providerId: 'provider-1', modelId: 'model-1' },
    }), /usage write failed/);
    assert.equal(closed, true);
    assert.deepEqual(service.listReports('session-1'), []);
  });

  test('stores only bounded raw fallback text when the model JSON is broken', async () => {
    const ctx = createIsolatedTestContext('jsll-review-fallback-');
    try {
      makeWorkspaceFile(ctx);
      const storage = makeStorage();
      const service = new CodeReviewService({
        storage,
        diffCollector: { collect: async () => makeDiffBundle() },
        providerFactory: makeProviderFactory(`broken-json-${'x'.repeat(200_000)}`),
      });
      try {
        const report = await service.startReview({
          sessionId: 'session-1',
          workspaceRoot: ctx.workspaceDir,
          target: { kind: 'uncommitted' },
          model: { providerId: 'provider-1', modelId: 'model-1' },
        });
        assert.equal(report.overallVerdict, 'comment');
        assert.deepEqual(report.findings, []);
        assert.ok((report.rawFallbackText?.length ?? 0) <= 32_000);
        assert.ok(Buffer.byteLength(JSON.stringify(storage.values.get(codeReviewStateKey('session-1'))), 'utf8') < 100 * 1024);
      } finally {
        service.dispose();
      }
    } finally {
      ctx.cleanup();
    }
  });
});

test('shared state key prefix is stable', () => {
  assert.equal(CODE_REVIEW_STATE_KEY_PREFIX, 'session:codeReview.v1:');
  assert.equal(codeReviewStateKey('abc'), 'session:codeReview.v1:abc');
});
