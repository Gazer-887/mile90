import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type {
  ReviewCodeLocation,
  ReviewFinding,
  ReviewFindingInput,
  ReviewPriority,
  ReviewVerdict,
} from '../../shared/contracts.js';
import { evaluatePath, type PathEvaluation } from '../security/path-guard.js';

export const REVIEW_MAX_FINDINGS = 50;
export const REVIEW_MAX_FINDING_TITLE_CHARS = 240;
export const REVIEW_MAX_FINDING_BODY_CHARS = 6_000;
export const REVIEW_MAX_EXPLANATION_CHARS = 4_000;
export const REVIEW_MAX_RAW_FALLBACK_CHARS = 32_000;
export const REVIEW_MAX_LOCATION_LINES = 10;

const prioritySchema = z.enum(['P0', 'P1', 'P2', 'P3']);
const verdictSchema = z.enum(['pass', 'comment', 'request_changes']);
const codeLocationSchema = z.object({
  filePath: z.string(),
  startLine: z.number().int(),
  endLine: z.number().int(),
});

export const reviewOutputSchema = z.object({
  overallVerdict: verdictSchema,
  overallExplanation: z.string(),
  overallConfidence: z.number().min(0).max(1),
  findings: z.array(z.object({
    title: z.string(),
    body: z.string(),
    priority: prioritySchema,
    confidence: z.number().min(0).max(1),
    codeLocation: codeLocationSchema.nullable(),
  })),
});

export type ReviewOutputEvent = z.infer<typeof reviewOutputSchema>;

export interface ParsedReviewOutput {
  overallVerdict: ReviewVerdict;
  overallExplanation: string;
  overallConfidence: number;
  findings: ReviewFindingInput[];
  rawFallbackText?: string;
}

export interface ResolvedReviewPath {
  relativePath: string;
  absolutePath: string;
  evaluation: PathEvaluation;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function hasForeignAbsoluteSyntax(filePath: string): boolean {
  if (process.platform === 'win32') return false;
  return path.win32.isAbsolute(filePath) || /^[a-zA-Z]:/.test(filePath);
}

/**
 * 复用宿主路径守卫解析真实路径：拒绝 .. 逃逸、符号链接/Junction、设备路径与跨工作区。
 * 返回工作区相对 POSIX 路径，供模型报告与工具参数共用同一套边界判据。
 */
export function resolveReviewWorkspacePath(
  filePath: string,
  workspaceRoot: string,
): ResolvedReviewPath | null {
  if (
    typeof filePath !== 'string' ||
    filePath.length === 0 ||
    filePath.length > 4_096 ||
    filePath.includes('\0') ||
    filePath !== filePath.trim() ||
    hasForeignAbsoluteSyntax(filePath)
  ) {
    return null;
  }
  try {
    const evaluation = evaluatePath(filePath, workspaceRoot);
    if (
      !evaluation.ok ||
      !evaluation.canonicalRealPath ||
      !evaluation.workspaceRootReal ||
      evaluation.isCrossWorkspace ||
      !isInsideRoot(evaluation.workspaceRootReal, evaluation.canonicalRealPath)
    ) {
      return null;
    }
    return {
      relativePath: path.relative(evaluation.workspaceRootReal, evaluation.canonicalRealPath).split(path.sep).join('/'),
      absolutePath: evaluation.canonicalRealPath,
      evaluation,
    };
  } catch {
    return null;
  }
}

function countFileLines(absolutePath: string): number | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(absolutePath, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    let newlines = 0;
    let lastByte: number | null = null;
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      for (let index = 0; index < bytesRead; index += 1) {
        if (buffer[index] === 0x0a) newlines += 1;
      }
      lastByte = buffer[bytesRead - 1]!;
    }
    if (lastByte === null) return 0;
    return newlines + (lastByte === 0x0a ? 0 : 1);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* 只读句柄关闭失败不改变判定。 */ }
    }
  }
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const truncated = value.slice(0, maxChars);
  const lastCodeUnit = truncated.charCodeAt(truncated.length - 1);
  return lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff
    ? truncated.slice(0, -1)
    : truncated;
}

function normalizeLocation(
  location: ReviewCodeLocation | null,
  workspaceRoot: string,
  lineCountCache: Map<string, number | null>,
): ReviewCodeLocation | null {
  if (!location) return null;
  const resolved = resolveReviewWorkspacePath(location.filePath, workspaceRoot);
  if (!resolved || resolved.evaluation.targetStat?.isFile !== true) return null;
  if (!lineCountCache.has(resolved.absolutePath)) {
    lineCountCache.set(resolved.absolutePath, countFileLines(resolved.absolutePath));
  }
  const actualLineCount = lineCountCache.get(resolved.absolutePath) ?? null;
  if (actualLineCount === null || actualLineCount === 0) return null;

  const startLine = Math.max(1, Math.trunc(location.startLine));
  if (startLine > actualLineCount) return null;
  const requestedEnd = Math.max(startLine, Math.trunc(location.endLine));
  const endLine = Math.min(
    actualLineCount,
    requestedEnd,
    startLine + REVIEW_MAX_LOCATION_LINES - 1,
  );
  return { filePath: resolved.relativePath, startLine, endLine };
}

const PRIORITY_ORDER: Record<ReviewPriority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

/** 确定性后置校验：只保留可在当前工作区核实且行号有效的定位。 */
export function validateAndNormalizeFindings(
  findings: readonly ReviewFindingInput[],
  workspaceRoot: string,
): ReviewFinding[] {
  const lineCountCache = new Map<string, number | null>();
  return [...findings]
    .sort((left, right) =>
      PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority] ||
      clampConfidence(right.confidence) - clampConfidence(left.confidence),
    )
    .slice(0, REVIEW_MAX_FINDINGS)
    .map((finding, index) => ({
      id: `finding-${index + 1}`,
      title: truncateText(finding.title, REVIEW_MAX_FINDING_TITLE_CHARS),
      body: truncateText(finding.body, REVIEW_MAX_FINDING_BODY_CHARS),
      priority: finding.priority,
      confidence: clampConfidence(finding.confidence),
      codeLocation: normalizeLocation(finding.codeLocation, workspaceRoot, lineCountCache),
      status: 'open' as const,
    }));
}

function extractBalancedObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

function fallback(rawText: string): ParsedReviewOutput {
  return {
    overallVerdict: 'comment',
    overallExplanation: '',
    overallConfidence: 0,
    findings: [],
    rawFallbackText: truncateText(rawText, REVIEW_MAX_RAW_FALLBACK_CHARS),
  };
}

/** 去掉 BOM 与未配对的 UTF-16 代理项，保留合法的非 BMP 字符。 */
export function normalizeReviewOutputText(rawText: string): string {
  let normalized = '';
  for (const character of rawText) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint < 0xd800 || codePoint > 0xdfff) normalized += character;
  }
  return normalized.replace(/^\uFEFF/, '');
}

/** 解析失败绝不抛出；原始正文有界保留供界面兜底展示。 */
export function parseReviewOutput(rawText: string): ParsedReviewOutput {
  const text = typeof rawText === 'string' ? normalizeReviewOutputText(rawText) : '';
  const jsonCandidates = [text.trim()];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) jsonCandidates.push(fenced[1].trim());
  const balanced = extractBalancedObject(text);
  if (balanced) jsonCandidates.push(balanced);

  for (const candidate of jsonCandidates) {
    if (!candidate) continue;
    try {
      const parsed = reviewOutputSchema.safeParse(JSON.parse(candidate));
      if (parsed.success) {
        return {
          overallVerdict: parsed.data.overallVerdict,
          overallExplanation: truncateText(parsed.data.overallExplanation, REVIEW_MAX_EXPLANATION_CHARS),
          overallConfidence: clampConfidence(parsed.data.overallConfidence),
          findings: parsed.data.findings.map((finding) => ({
            ...finding,
            title: truncateText(finding.title, REVIEW_MAX_FINDING_TITLE_CHARS),
            body: truncateText(finding.body, REVIEW_MAX_FINDING_BODY_CHARS),
          })),
        };
      }
    } catch {
      // 继续尝试围栏或平衡对象提取。
    }
  }
  return fallback(rawText);
}



