import type { NdjsonEmitter } from './stdout-guard.js';
import type { SessionRunnerEvent, SessionRunnerResult } from './session-runner.js';

/**
 * CLI 输出适配层：把统一会话事件渲染成交互式文本、无头文本或 NDJSON。
 *
 * 单独成文件是为了让 `index.ts` 只保留参数解析与生命周期编排；三个适配器
 * 共享同一套事件语义，后续 `m90 acp` 也可以复用其中一种渲染策略。
 */

export interface CliTextIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface CliOutputAdapter {
  onEvent(event: SessionRunnerEvent): void;
  complete(result: SessionRunnerResult): void;
}

export function formatMetric(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  return String(value);
}

export function formatRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  return `${value.toFixed(1)} tok/s`;
}

export function formatCacheRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  return `${(value * 100).toFixed(1)}%`;
}

/** 交互式 run / resume 的文本渲染，保持既有输出格式不变。 */
export function createInteractiveAdapter(io: CliTextIo, mode: 'run' | 'resume'): CliOutputAdapter {
  let printedReasoningHeader = false;
  let printedTextHeader = false;
  return {
    onEvent(event: SessionRunnerEvent): void {
      switch (event.type) {
        case 'session.start':
          if (mode === 'run') {
            io.stdout(`[session] ${event.sessionId}\n`);
          }
          break;
        case 'thinking.delta':
          if (!printedReasoningHeader) {
            io.stdout('[思考] ');
            printedReasoningHeader = true;
          }
          io.stdout(event.delta);
          break;
        case 'text.delta':
          if (printedReasoningHeader && !printedTextHeader) {
            io.stdout('\n');
          }
          printedTextHeader = true;
          io.stdout(event.delta);
          break;
        case 'tool.result':
          if (mode === 'run') {
            io.stdout(`\n[工具:${event.toolName}] status=${event.status}\n`);
          }
          break;
        case 'file.changed':
          if (mode === 'run') {
            io.stdout(
              `\n[文件:${event.operation}] ${event.path} (+${event.addedLines ?? 0} -${event.removedLines ?? 0})\n`,
            );
          }
          break;
        default:
          break;
      }
    },
    complete(result: SessionRunnerResult): void {
      if (printedTextHeader || printedReasoningHeader) {
        io.stdout('\n');
      }
      if (mode === 'run') {
        io.stdout(
          `[完成] status=${result.status} totalTokens=${formatMetric(result.usage.total.totalTokens)} cacheHit=${formatCacheRate(result.usage.total.cacheHitRate)}\n`,
        );
      } else {
        io.stdout(
          `会话 ${result.sessionId} 状态=${result.status} 恢复中断轮次=${result.recoveredStaleRun ? '是' : '否'}\n`,
        );
      }
    },
  };
}

/** 无头文本模式：stdout 只留助手正文，诊断与工具进度走 stderr，方便直接管道消费。 */
export function createPrintTextAdapter(io: CliTextIo): CliOutputAdapter {
  let printedText = false;
  let textEndsWithNewline = true;
  let printedThinking = false;
  return {
    onEvent(event: SessionRunnerEvent): void {
      switch (event.type) {
        case 'thinking.delta':
          if (!printedThinking) {
            io.stderr('[思考] ');
            printedThinking = true;
          }
          io.stderr(event.delta);
          break;
        case 'text.delta':
          printedText = true;
          textEndsWithNewline = event.delta.endsWith('\n');
          io.stdout(event.delta);
          break;
        case 'tool.result':
          io.stderr(`[工具:${event.toolName}] status=${event.status}\n`);
          break;
        case 'file.changed':
          io.stderr(
            `[文件:${event.operation}] ${event.path} (+${event.addedLines ?? 0} -${event.removedLines ?? 0})\n`,
          );
          break;
        default:
          break;
      }
    },
    complete(): void {
      if (printedText && !textEndsWithNewline) {
        io.stdout('\n');
      }
      if (printedThinking) {
        io.stderr('\n');
      }
    },
  };
}

/** 把归一化会话事件映射成 NDJSON 协议行。 */
export function emitNdjson(emitter: NdjsonEmitter, event: SessionRunnerEvent): void {
  switch (event.type) {
    case 'session.start':
      emitter.emit('session.start', {
        sessionId: event.sessionId,
        resumed: event.resumed,
        permissionMode: event.permissionMode,
        workspaceRoot: event.workspaceRoot,
      });
      break;
    case 'turn.start':
      emitter.emit('turn.start', { sessionId: event.sessionId, turnId: event.turnId });
      break;
    case 'thinking.delta':
      emitter.emit('thinking.delta', { sessionId: event.sessionId, delta: event.delta });
      break;
    case 'text.delta':
      emitter.emit('text.delta', { sessionId: event.sessionId, delta: event.delta });
      break;
    case 'tool.call':
      emitter.emit('tool.call', {
        sessionId: event.sessionId,
        toolName: event.toolName,
        callId: event.callId,
        content: event.content,
      });
      break;
    case 'tool.result':
      emitter.emit('tool.result', {
        sessionId: event.sessionId,
        toolName: event.toolName,
        callId: event.callId,
        status: event.status,
        isError: event.isError,
      });
      break;
    case 'turn.end':
      emitter.emit('turn.end', {
        sessionId: event.sessionId,
        turnId: event.turnId,
        status: event.status,
        usage: event.usage,
      });
      break;
    case 'error':
      emitter.emit('error', {
        sessionId: event.sessionId,
        code: event.code,
        message: event.message,
      });
      break;
    case 'approval.auto_denied':
      emitter.emit('approval.auto_denied', {
        sessionId: event.sessionId,
        toolName: event.toolName,
        reason: event.reason,
      });
      break;
    case 'question.auto_cancelled':
      emitter.emit('question.auto_cancelled', {
        sessionId: event.sessionId,
        requestId: event.requestId,
      });
      break;
    case 'file.changed':
      // NDJSON 协议暂不定义文件变更事件；文本/交互模式仍会渲染。
      break;
    default:
      break;
  }
}