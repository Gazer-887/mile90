import type { PermissionMode, Session, SessionDetail } from '@shared/contracts';
import type { AppSettings } from '@renderer/types/bridge';
import { formatErrorMessage } from '@renderer/services/host-bridge';

const CANVAS_PADDING_X = 12;
const PANE_GAP_X = 2;
const PANE_SEPARATOR_X = 4;

interface CanvasLayoutFlags {
  inlineLeft: boolean;
  workbench: boolean;
}

export function canvasChromeWidth(flags: CanvasLayoutFlags): number {
  const children = 1 + (flags.inlineLeft ? 2 : 0) + (flags.workbench ? 2 : 0);
  const separators = (flags.inlineLeft ? 1 : 0) + (flags.workbench ? 1 : 0);
  return (
    CANVAS_PADDING_X +
    PANE_GAP_X * Math.max(0, children - 1) +
    PANE_SEPARATOR_X * separators
  );
}

export function createEmptyDetail(session: Session): SessionDetail {
  return {
    session,
    turns: [],
    messages: [],
    events: [],
    fileChanges: [],
    approvalAudits: [],
    // 新会话尚无模型维护的待办与目标；空值即真值，不伪造占位条目。
    todos: [],
    goal: null,
    genuiPanels: [],
    queuedMessages: [],
    queuePaused: null,
    messageFeedback: {},
    usage: {
      sessionId: session.id,
      total: {
        callCount: 0,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        cacheHitRate: null,
      },
      main: {
        callCount: 0,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        cacheHitRate: null,
      },
      auxiliary: {
        callCount: 0,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        cacheHitRate: null,
      },
      latestMainTokensPerSecond: null,
      averageMainTokensPerSecond: null,
      contextWindow: {
        modelId: null,
        providerId: null,
        usedTokens: null,
        maxTokens: null,
        utilizationRatio: null,
        cacheReadTokens: null,
        uncachedInputTokens: null,
      },
      byTurn: {},
    },
  };
}

export function resolveInitialPermissionMode(
  settings: Pick<AppSettings, 'defaultPermissionMode' | 'rememberPermissionMode' | 'lastPermissionMode'>,
): PermissionMode {
  if (settings.rememberPermissionMode && settings.lastPermissionMode) {
    return settings.lastPermissionMode;
  }
  return settings.defaultPermissionMode ?? 'full';
}

export function isApprovalDeniedError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown };
    if (rec.code === 'APPROVAL_DENIED') return true;
    if (typeof rec.message === 'string' && rec.message.includes('APPROVAL_DENIED')) {
      return true;
    }
  }
  if (typeof err === 'string' && err.includes('APPROVAL_DENIED')) {
    return true;
  }
  return formatErrorMessage(err).code === 'APPROVAL_DENIED';
}

/** 外部服务器提示词斜杠命令（M6-5）：`/mcp:<服务器>:<提示词>`。 */
export function isMcpPromptCommandText(text: string): boolean {
  return /^\s*\/mcp:/i.test(text);
}
