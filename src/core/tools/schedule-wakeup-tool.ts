import type { JsonValue } from '../../shared/contracts.js';
import { validationError } from '../errors.js';
import type { SessionTimerService } from '../scheduler/session-timer-service.js';

/**
 * `schedule_wakeup` 的「本轮到此收尾」标记。
 *
 * 与团队 `team_wait` 完全同构：工具层看不到轮次状态机，只登记一个标记，
 * 由运行器在工具步边界消费后优雅收尾（轮次记 completed、零租约、不暂停队列）。
 *
 * 为什么不能复用 `TEAM_WAIT_RESULT_KIND`：那条标记的语义是「成员睡下等留言板」，
 * 而后台任务/子代理回调按 `cancel_token` 精确取消时，会把两种唤醒混为一谈。
 */
export const SCHEDULE_WAKEUP_RESULT_KIND = 'schedule_wakeup_park';

export function isScheduleWakeupParkResult(output: unknown): boolean {
  return (
    typeof output === 'object' &&
    output !== null &&
    (output as Record<string, unknown>).kind === SCHEDULE_WAKEUP_RESULT_KIND
  );
}

interface ScheduleWakeupArgs {
  durationSeconds: number;
  prompt: string;
  timerCondition: string;
  reason: string | null;
}

function readArgs(raw: unknown): ScheduleWakeupArgs {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw validationError('schedule_wakeup 参数必须为对象');
  }
  const obj = raw as Record<string, unknown>;
  const duration = obj.duration_seconds;
  if (typeof duration !== 'number' || !Number.isInteger(duration)) {
    throw validationError('schedule_wakeup 参数 duration_seconds 必须为整数秒');
  }
  const promptRaw = obj.prompt;
  if (typeof promptRaw !== 'string' || promptRaw.trim().length === 0) {
    throw validationError('schedule_wakeup 参数 prompt 必须为非空字符串');
  }
  const conditionRaw = obj.timer_condition;
  if (conditionRaw !== undefined && typeof conditionRaw !== 'string') {
    throw validationError('schedule_wakeup 参数 timer_condition 必须为字符串');
  }
  const reasonRaw = obj.reason;
  if (reasonRaw !== undefined && typeof reasonRaw !== 'string') {
    throw validationError('schedule_wakeup 参数 reason 必须为字符串');
  }
  return {
    durationSeconds: duration,
    prompt: promptRaw.trim(),
    timerCondition: conditionRaw?.trim() || 'never',
    reason: reasonRaw?.trim() || null,
  };
}

/**
 * 登记一次性定时唤醒。
 *
 * `timer_condition` 传具体 id 时，它同时就是 `cancelToken`——「谁吵醒我」必须由
 * 同一个值表达，分两处传就会漂移成「条件指向 A、取消按 B」，结果是永远取消不掉。
 */
export function runScheduleWakeupTool(
  timers: SessionTimerService,
  rawArgs: unknown,
  context: { sessionId: string },
): JsonValue {
  const args = readArgs(rawArgs);
  const byId = args.timerCondition !== 'never' && args.timerCondition !== 'any';
  const timer = timers.schedule({
    sessionId: context.sessionId,
    prompt: args.prompt,
    reason: args.reason,
    durationSeconds: args.durationSeconds,
    timerCondition: args.timerCondition,
    cancelToken: byId ? args.timerCondition : null,
  });
  // 登记「本轮到此收尾」：运行器在工具步边界消费后优雅收尾（轮次记 completed、零租约）。
  timers.requestPark(context.sessionId);
  return {
    ok: true,
    kind: SCHEDULE_WAKEUP_RESULT_KIND,
    parked: true,
    timerId: timer.id,
    fireAt: timer.fireAt,
    timerCondition: timer.timerCondition,
    message: `已定闹钟：${timer.fireAt} 唤醒本会话。本轮到此收尾，到点由内核把提示词喂回给你。`,
  };
}
