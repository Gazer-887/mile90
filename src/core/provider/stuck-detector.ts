import { createHash } from 'node:crypto';
import { isToolIdempotent } from '../tools/tool-idempotency.js';

const WINDOW = 12;
const NO_PROGRESS_STEPS = 6;

interface ToolObservation {
  name: string;
  signature?: string;
  contentText: string;
  isError: boolean;
  errorCode?: string | null;
  file?: string;
}

function outputFingerprint(content: string): string {
  try {
    const parsed = JSON.parse(content);
    if (parsed?.spilled === true && typeof parsed.spillId === 'string') {
      const { spillId: _unstableId, ...preview } = parsed;
      content = JSON.stringify(preview);
    }
  } catch { /* 普通文本直接计算指纹。 */ }
  return createHash('sha256').update(content).digest('hex');
}

interface Edit {
  file: string;
  before: string;
  after: string;
}

function readEdit(outcome: ToolObservation): Edit | null {
  if (!outcome.file || outcome.isError) return null;
  try {
    const result = JSON.parse(outcome.contentText) as { beforeHash?: unknown; afterHash?: unknown };
    const { beforeHash, afterHash } = result;
    return typeof beforeHash === 'string' && typeof afterHash === 'string' && beforeHash !== afterHash
      ? { file: outcome.file, before: beforeHash, after: afterHash } : null;
  } catch {
    return null;
  }
}

export interface StuckObservation {
  correction: string | null;
  pausedReason: string | null;
}

export class StuckDetector {
  private previousStep: string | null = null;
  private repeatedSteps = 0;
  private previousError: string | null = null;
  private repeatedErrors = 0;
  private noProgress = 0;
  private warned = false;
  private readonly recentEdits: Edit[] = [];
  private readonly recentReads: Array<Set<string>> = [];

  reset(): void {
    this.previousError = null;
    this.previousStep = null;
    this.repeatedSteps = 0;
    this.repeatedErrors = 0;
    this.noProgress = 0;
    this.warned = false;
    this.recentEdits.length = 0;
    this.recentReads.length = 0;
  }

  observe(outcomes: readonly ToolObservation[]): StuckObservation {
    if (!outcomes.length) return { correction: null, pausedReason: null };
    const step = JSON.stringify(outcomes.map((outcome) => [
      outcome.signature ?? outcome.name,
      outputFingerprint(outcome.contentText),
    ]));
    this.repeatedSteps = step === this.previousStep ? this.repeatedSteps + 1 : 1;
    this.previousStep = step;
    const fingerprints = new Set<string>();
    let reason = '';
    let progress = false;
    for (const outcome of outcomes) {
      if (outcome.isError) {
        const signature = `${outcome.name}:${outcome.errorCode ?? ''}:${outputFingerprint(outcome.contentText)}`;
        this.repeatedErrors = signature === this.previousError ? this.repeatedErrors + 1 : 1;
        this.previousError = signature;
        if (this.repeatedErrors >= 3) reason ||= `${outcome.name} 连续出现同一错误`;
        continue;
      }
      this.previousError = null;
      this.repeatedErrors = 0;
      if (isToolIdempotent(outcome.name)) {
        const signature = `${outcome.name}:${outputFingerprint(outcome.contentText)}`;
        progress ||= !this.recentReads.some((step) => step.has(signature));
        fingerprints.add(signature);
      } else {
        progress = true;
      }
      const edit = readEdit(outcome);
      if (edit) {
        this.recentEdits.push(edit);
        if (this.recentEdits.length > WINDOW) this.recentEdits.shift();
        const changes = this.recentEdits.filter((item) => item.file === edit.file);
        const tail = changes.slice(-4);
        if (tail.length === 4 && tail.every((item, index) => index === 0 ||
            item.before === tail[index - 1]!.after && item.after === tail[index - 1]!.before)) {
          reason ||= '同一文件在两个内容版本之间反复改动';
        }
      }
    }
    this.recentReads.push(fingerprints);
    if (this.recentReads.length > WINDOW) this.recentReads.shift();
    this.noProgress = progress ? 0 : this.noProgress + 1;
    if (this.noProgress >= NO_PROGRESS_STEPS) reason ||= '连续六个工具步骤没有新增结果';
    if (this.repeatedSteps >= NO_PROGRESS_STEPS) {
      return { correction: null, pausedReason: '连续六次工具调用未产生新结果' };
    }
    if (!reason) return { correction: null, pausedReason: null };
    if (this.warned) {
      return { correction: null, pausedReason: reason };
    }
    this.warned = true;
    this.previousError = null;
    this.repeatedErrors = 0;
    this.noProgress = 0;
    this.recentEdits.length = 0;
    this.recentReads.length = 0;
    return { correction: `[工具循环纠偏] ${reason}。停止重复尝试，先核对已有结果，再采用不同方案或说明阻塞。`, pausedReason: null };
  }
}
