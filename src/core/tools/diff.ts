import { redactSensitiveText } from '../security/redactor.js';

export interface DiffResult {
  addedLines: number;
  removedLines: number;
  patch: string;
  truncated: boolean;
}

const DEFAULT_MAX_LCS_LINES = 1200;
const DEFAULT_MAX_LCS_CELLS = 250_000;
const DEFAULT_MAX_PATCH_CHARS = 32_768;
const DEFAULT_CONTEXT_LINES = 3;

export function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  if (sampleLen === 0) {
    return false;
  }
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const b = buf[i]!;
    if (b === 0) {
      return true;
    }
    if (b < 0x07 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      controlCount += 1;
    }
  }
  return controlCount / sampleLen > 0.2;
}

function splitTextLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

type DiffOp =
  | { type: 'eq'; line: string; oldIdx: number; newIdx: number }
  | { type: 'del'; line: string; oldIdx: number }
  | { type: 'add'; line: string; newIdx: number };

function buildLcsOps(
  oldMid: readonly string[],
  newMid: readonly string[],
  prefixLen: number,
): DiffOp[] {
  const m = oldMid.length;
  const n = newMid.length;
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);

  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    const oldLine = oldMid[i]!;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldLine === newMid[j]) {
        dp[rowOffset + j] = (dp[nextRowOffset + j + 1] ?? 0) + 1;
      } else {
        const down = dp[nextRowOffset + j] ?? 0;
        const right = dp[rowOffset + j + 1] ?? 0;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldMid[i] === newMid[j]) {
      ops.push({
        type: 'eq',
        line: oldMid[i]!,
        oldIdx: prefixLen + i,
        newIdx: prefixLen + j,
      });
      i += 1;
      j += 1;
    } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)) {
      ops.push({ type: 'del', line: oldMid[i]!, oldIdx: prefixLen + i });
      i += 1;
    } else {
      ops.push({ type: 'add', line: newMid[j]!, newIdx: prefixLen + j });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'del', line: oldMid[i]!, oldIdx: prefixLen + i });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'add', line: newMid[j]!, newIdx: prefixLen + j });
    j += 1;
  }
  return ops;
}

function formatUnifiedHunks(
  displayPath: string,
  allOps: readonly DiffOp[],
  contextLines: number,
  maxPatchChars: number,
): { patch: string; truncated: boolean } {
  const changeIndices: number[] = [];
  for (let idx = 0; idx < allOps.length; idx += 1) {
    if (allOps[idx]!.type !== 'eq') {
      changeIndices.push(idx);
    }
  }
  if (changeIndices.length === 0) {
    return { patch: '', truncated: false };
  }

  const groups: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(allOps.length - 1, idx + contextLines);
    const prev = groups[groups.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = end;
    } else {
      groups.push({ start, end });
    }
  }

  const out: string[] = [`--- a/${displayPath}`, `+++ b/${displayPath}`];
  let totalLen = out[0]!.length + out[1]!.length + 2;
  let truncated = false;

  for (const g of groups) {
    let oldStart = Number.MAX_SAFE_INTEGER;
    let newStart = Number.MAX_SAFE_INTEGER;
    let oldCount = 0;
    let newCount = 0;
    const hunkLines: string[] = [];

    for (let k = g.start; k <= g.end; k += 1) {
      const op = allOps[k]!;
      if (op.type === 'eq') {
        oldStart = Math.min(oldStart, op.oldIdx + 1);
        newStart = Math.min(newStart, op.newIdx + 1);
        oldCount += 1;
        newCount += 1;
        hunkLines.push(` ${op.line}`);
      } else if (op.type === 'del') {
        oldStart = Math.min(oldStart, op.oldIdx + 1);
        oldCount += 1;
        hunkLines.push(`-${op.line}`);
      } else {
        newStart = Math.min(newStart, op.newIdx + 1);
        newCount += 1;
        hunkLines.push(`+${op.line}`);
      }
    }

    if (oldStart === Number.MAX_SAFE_INTEGER) oldStart = 0;
    if (newStart === Number.MAX_SAFE_INTEGER) newStart = 0;

    const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
    const block = [header, ...hunkLines].join('\n');
    if (totalLen + block.length + 1 > maxPatchChars) {
      const remaining = Math.max(0, maxPatchChars - totalLen - 32);
      if (remaining > 0) {
        out.push(block.slice(0, remaining));
      }
      out.push('... [patch truncated]');
      truncated = true;
      break;
    }
    out.push(block);
    totalLen += block.length + 1;
  }

  return { patch: out.join('\n'), truncated };
}

export function computeBoundedLineDiff(
  displayPath: string,
  beforeText: string,
  afterText: string,
  options?: {
    isProtectedPath?: boolean;
    maxPatchChars?: number;
  },
): DiffResult {
  const maxPatchChars = options?.maxPatchChars ?? DEFAULT_MAX_PATCH_CHARS;
  const oldLines = splitTextLines(beforeText);
  const newLines = splitTextLines(afterText);

  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > prefixLen &&
    newEnd > prefixLen &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const oldMid = oldLines.slice(prefixLen, oldEnd);
  const newMid = newLines.slice(prefixLen, newEnd);

  if (oldMid.length === 0 && newMid.length === 0) {
    return {
      addedLines: 0,
      removedLines: 0,
      patch: '',
      truncated: false,
    };
  }

  let addedLines = 0;
  let removedLines = 0;
  let rawPatch: string;
  let truncated = false;

  if (
    oldMid.length <= DEFAULT_MAX_LCS_LINES &&
    newMid.length <= DEFAULT_MAX_LCS_LINES &&
    oldMid.length * newMid.length <= DEFAULT_MAX_LCS_CELLS
  ) {
    const allOps: DiffOp[] = [];
    for (let p = 0; p < prefixLen; p += 1) {
      allOps.push({ type: 'eq', line: oldLines[p]!, oldIdx: p, newIdx: p });
    }
    const midOps = buildLcsOps(oldMid, newMid, prefixLen);
    for (const op of midOps) {
      if (op.type === 'add') addedLines += 1;
      if (op.type === 'del') removedLines += 1;
      allOps.push(op);
    }
    const suffixCount = oldLines.length - oldEnd;
    for (let s = 0; s < suffixCount; s += 1) {
      allOps.push({
        type: 'eq',
        line: oldLines[oldEnd + s]!,
        oldIdx: oldEnd + s,
        newIdx: newEnd + s,
      });
    }

    if (options?.isProtectedPath) {
      rawPatch = `--- a/${displayPath}\n+++ b/${displayPath}\n[REDACTED: protected file diff content omitted; +${addedLines} -${removedLines}]`;
    } else {
      const formatted = formatUnifiedHunks(
        displayPath,
        allOps,
        DEFAULT_CONTEXT_LINES,
        maxPatchChars,
      );
      rawPatch = formatted.patch;
      truncated = formatted.truncated;
    }
  } else {
    const oldCounts = new Map<string, number>();
    for (const line of oldMid) {
      oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
    }
    let commonMid = 0;
    for (const line of newMid) {
      const cnt = oldCounts.get(line) ?? 0;
      if (cnt > 0) {
        oldCounts.set(line, cnt - 1);
        commonMid += 1;
      }
    }
    removedLines = oldMid.length - commonMid;
    addedLines = newMid.length - commonMid;
    truncated = true;
    rawPatch = options?.isProtectedPath
      ? `--- a/${displayPath}\n+++ b/${displayPath}\n[REDACTED: protected file large diff omitted; +${addedLines} -${removedLines}]`
      : [
          `--- a/${displayPath}`,
          `+++ b/${displayPath}`,
          `@@ -${prefixLen + 1},${oldMid.length} +${prefixLen + 1},${newMid.length} @@`,
          `[diff truncated: changed window (${oldMid.length}x${newMid.length} lines) exceeds bounded LCS limit]`,
        ].join('\n');
  }

  const redactedPatch = redactSensitiveText(rawPatch, { redactEnvAssignments: true }).text;
  return {
    addedLines,
    removedLines,
    patch: redactedPatch,
    truncated,
  };
}
