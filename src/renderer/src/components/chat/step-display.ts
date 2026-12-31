import type { Message, Turn } from '@shared/contracts';
import type { CollapsedReplyRetention, StepAutoCollapse, StepDisplayLevel } from '@shared/desktop';

export type ToolGroupKind = 'explore' | 'run' | 'change' | 'other';

export function groupAdjacentToolMessages(
  messages: readonly Message[],
  kindOf: (toolName: string | null | undefined) => ToolGroupKind,
) {
  const groups: Array<{ key: string; kind: ToolGroupKind; items: Message[] }> = [];
  for (const message of messages) {
    const kind = kindOf(message.toolName);
    const tail = groups.at(-1);
    if (tail?.kind === kind) tail.items.push(message);
    else groups.push({ key: kind + ':' + message.id, kind, items: [message] });
  }
  return groups;
}

// 只匹配整句预告，附带任何具体对象、结果或警告的文本留在正文。
export function isTrivialProgressChatter(text: string): boolean {
  const line = text.trim();
  return line.length <= 40 &&
    /^(?:让我看看|先查一下|先查看日志|正在检查|好的[，,]?\s*我先|let me check|i will inspect|checking|intermediate step)[.…。!！]*$/i.test(line);
}

export function classifyTurnReplies(input: {
  assistantMessages: readonly Message[];
  retention: CollapsedReplyRetention;
  turnStatus: Turn['status'];
  findTargetMessageId?: string | null;
  hasInteractiveContent: (message: Message) => boolean;
}) {
  const messages = input.assistantMessages;
  const finalReply = messages.findLast(m => m.role === 'assistant' && m.content.trim()) ?? null;
  const fallback = finalReply ?? messages.findLast(m => m.content.trim());
  const visibleReplies: Message[] = [];
  const asideMessages: Message[] = [];
  for (const message of messages) {
    if (message === fallback || message.id === input.findTargetMessageId || input.hasInteractiveContent(message)) {
      visibleReplies.push(message);
    } else if (message.content.trim()) {
      // 失败/停止轮次的原因与关键进展不受回复保留档位收走；运行中旁白仍归过程区，交互卡由 hasInteractiveContent 常驻。
      const keep = input.turnStatus === 'failed' || input.turnStatus === 'stopped' ||
        (input.retention === 'conclusions' && !isTrivialProgressChatter(message.content));
      (keep ? visibleReplies : asideMessages).push(message);
    }
  }
  return { finalReply, visibleReplies, asideMessages };
}

export function shouldAutoCollapseTurn(input: {
  stepDisplayLevel: StepDisplayLevel;
  stepAutoCollapse: StepAutoCollapse;
  turnStatus: Turn['status'];
  hasRunningSubagents?: boolean;
  hasFailedOrDenied?: boolean;
  hasSandboxBlocked?: boolean;
  userManuallyToggled: boolean;
  userSelectingText: boolean;
  userScrolledUp: boolean;
}): boolean {
  return input.stepAutoCollapse === 'on-complete' && input.turnStatus === 'completed' &&
    !input.hasRunningSubagents && !input.hasFailedOrDenied && !input.hasSandboxBlocked &&
    !input.userManuallyToggled && !input.userSelectingText && !input.userScrolledUp;
}
