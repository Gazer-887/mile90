/**
 * GenUI 操作排队（G3「下一轮自动续跑」）。
 *
 * 放在 shared 而不是 renderer：它是纯数据折叠逻辑（无 DOM、无 React），
 * 渲染层与测试共用同一份，避免两套判定各自漂移。
 *
 * 底层能力说明（如实）：`ProviderPort.streamTurn` 一次调用内消息数组固定，
 * 模型正在生成时无法向同一轮注入用户消息。因此运行期间产生的界面操作不假装
 * 能插进当前轮，而是排进队列，本轮结束后作为**下一轮**的用户消息自动带上。
 *
 * 合并策略：一次续跑只发一条消息（避免多轮争抢会话租约），
 * 队列里每个操作按原顺序保留在 payload.actions 中，模型可逐条处理。
 */

export interface QueuedGenuiAction {
  /** 动作名（协议 action 字段）。 */
  action: string;
  payload: Record<string, unknown>;
  /** 入队时间（ISO），用于提示与排查。 */
  queuedAt: string;
  /** 来源描述（消息 id / 面板），便于模型与用户对上号。 */
  source?: string;
}

/** 队列上限：超出时丢弃最旧的一条并报告，避免无限堆积撑爆下一轮上下文。 */
export const GENUI_ACTION_QUEUE_LIMIT = 12;

export interface EnqueueResult {
  queue: QueuedGenuiAction[];
  /** 因上限被丢弃的条数（>0 时提示用户）。 */
  dropped: number;
}

/** 入队：超过上限时丢最旧的（用户刚做的操作比很早的更相关）。 */
export function enqueueGenuiAction(
  queue: readonly QueuedGenuiAction[],
  entry: QueuedGenuiAction,
): EnqueueResult {
  const next = [...queue, entry];
  if (next.length <= GENUI_ACTION_QUEUE_LIMIT) return { queue: next, dropped: 0 };
  const dropped = next.length - GENUI_ACTION_QUEUE_LIMIT;
  return { queue: next.slice(dropped), dropped };
}

/**
 * 把队列折叠成一次续跑调用的参数。
 * 返回 null 表示没有可发送的内容（空队列）。
 */
export function foldGenuiActions(
  queue: readonly QueuedGenuiAction[],
): { action: string; payload: Record<string, unknown> } | null {
  if (queue.length === 0) return null;
  if (queue.length === 1) {
    const [only] = queue;
    return { action: only!.action, payload: only!.payload };
  }
  return {
    action: 'genui-actions',
    payload: {
      type: 'genui-actions',
      count: queue.length,
      actions: queue.map((item) => ({
        action: item.action,
        payload: item.payload,
        ...(item.source === undefined ? {} : { source: item.source }),
        queuedAt: item.queuedAt,
      })),
    },
  };
}

/** 会话是否正在跑（running / 等待审批都算「本轮未结束」）。 */
export function isSessionRunning(statuses: readonly string[]): boolean {
  return statuses.some((status) => status === 'running' || status === 'waitingApproval');
}
