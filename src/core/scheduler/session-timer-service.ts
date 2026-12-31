import type {
  CreateSessionTimerInput,
  SessionTimer,
  SessionTimerSnapshot,
} from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { validationError } from '../errors.js';

/**
 * 主会话响应式定时唤醒（M12-1）。
 *
 * 与团队 `schedule` / `team_timers` **彻底解耦**：那套是「团队成员到点被唤醒去读留言板」，
 * 这套是「主会话自己睡下、到点由内核把它叫醒」。两者共用一张表就会让
 * 「这个定时器到底归谁管」变成不可判定的问题，而取消语义又完全不同
 * （团队那套按成员名取消，这套按唤醒来源 id 取消）。
 *
 * **只做一次性唤醒**：`cron_expr` / `max_iterations` / `exact_timing` 是落表预留列，
 * 工具参数里不暴露——没实现的调度能力一旦暴露，模型就会用它并拿到一个不生效的承诺。
 */

/** 最短 1 秒：再短就不是「睡下等」，而是模型该直接继续干。 */
export const SESSION_TIMER_MIN_SECONDS = 1;
/** 最长 24 小时：超过一天的等待用户早就关掉应用了，定时器只会变成重启后的过期残留。 */
export const SESSION_TIMER_MAX_SECONDS = 86_400;
/**
 * 重启后的宽限：定时的时刻已过去不超过 5 分钟仍然补唤醒。
 *
 * 为什么要有宽限：用户可能只是重启应用或机器休眠，`fire_at` 落在重启那一小段里，
 * 直接标 `expired` 会让「我明明定了 10 分钟的闹钟」变成一句没发生的事。
 * 超过 5 分钟的按过期处理——那已经过了模型设想的语境，硬补会把陈旧上下文喂给模型。
 */
export const SESSION_TIMER_RESTART_GRACE_MS = 300_000;

/** 定时器调度端口：默认真 setTimeout（unref）；单测注入可手动触发的假调度器。 */
export interface SessionTimerSchedulerPort {
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

export const defaultSessionTimerScheduler: SessionTimerSchedulerPort = {
  setTimer(fn, delayMs) {
    const handle = setTimeout(fn, Math.max(0, delayMs));
    (handle as unknown as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimer(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/** 服务实际需要的存储能力（SqliteStorage 已全部实现）。 */
export interface SessionTimerStoragePort {
  createSessionTimer(input: {
    sessionId: string;
    prompt: string;
    reason?: string | null;
    fireAt: string;
    timerCondition?: string;
    cancelToken?: string | null;
  }): SessionTimer;
  getSessionTimer(timerId: string): SessionTimer | null;
  listSessionTimers(sessionId: string): SessionTimer[];
  getPendingSessionTimer(sessionId: string): SessionTimer | null;
  listDueSessionTimers(nowIso: string): SessionTimer[];
  listPendingSessionTimers(): SessionTimer[];
  updateSessionTimerStatus(timerId: string, status: SessionTimer['status']): SessionTimer;
  cancelSessionTimersByCondition(sessionId: string, senderId: string | null): SessionTimer[];
  /**
   * 可选：读取会话元信息（SqliteStorage.getSession 不过滤 deleted_at）。
   * 用于软删期间跳过待触发闹钟，避免 8 秒撤销恢复前把定时器提前标成 fired/expired。
   */
  getSession?(sessionId: string): { deletedAt: string | null } | null;
}

export interface SessionTimerServiceOptions {
  storage: SessionTimerStoragePort;
  clock?: ClockPort;
  scheduler?: SessionTimerSchedulerPort;
  /**
   * 到点唤醒：由 SessionService 提供（内部唤醒通道）。
   *
   * 返回 false = 这次没唤醒成（会话正忙已挂起待唤醒槽 / 会话不存在）；
   * 服务层据此决定是否保留定时器等下一次扫描。
   */
  wake: (timer: SessionTimer) => boolean | Promise<boolean>;
  /** 定时器状态变化通知（界面倒计时条据此刷新）。 */
  onChanged?: (sessionId: string) => void;
}

export class SessionTimerService {
  private readonly storage: SessionTimerStoragePort;
  private readonly clock: ClockPort;
  private readonly scheduler: SessionTimerSchedulerPort;
  private readonly wake: (timer: SessionTimer) => boolean | Promise<boolean>;
  private readonly onChanged: ((sessionId: string) => void) | undefined;
  private readonly handles = new Map<string, unknown>();
  /**
   * 「本轮到此收尾」请求（sessionId 级）：工具层登记、运行器在工具步边界消费。
   *
   * 与团队 `teamHooks.consumeParkRequest` 同构：工具层看不到轮次状态机，
   * 只能留标记；由运行器在每轮工具步之间唯一的公共边界消费，拿到就优雅收尾。
   */
  private readonly parkRequests = new Set<string>();
  private disposed = false;

  constructor(options: SessionTimerServiceOptions) {
    this.storage = options.storage;
    this.clock = options.clock ?? systemClock;
    this.scheduler = options.scheduler ?? defaultSessionTimerScheduler;
    this.wake = options.wake;
    this.onChanged = options.onChanged;
  }

  /**
   * 登记定时器并挂上句柄。
   *
   * 参数校验放在这里而不是工具层：工具层只是模型参数的搬运工，
   * 真正的边界（1 秒 ~ 24 小时、提示词非空）必须由持有时钟的一方判。
   */
  schedule(input: CreateSessionTimerInput): SessionTimer {
    const prompt = input.prompt.trim();
    if (prompt.length === 0) throw validationError('定时唤醒需要一句唤醒提示词');
    const seconds = input.durationSeconds;
    if (!Number.isInteger(seconds) || seconds < SESSION_TIMER_MIN_SECONDS || seconds > SESSION_TIMER_MAX_SECONDS) {
      throw validationError(
        `定时唤醒的等待时长必须是 ${SESSION_TIMER_MIN_SECONDS} 到 ${SESSION_TIMER_MAX_SECONDS} 秒之间的整数（当前 ${seconds}）`,
      );
    }
    const condition = input.timerCondition ?? 'never';
    // 条件与来源 id 合并存一列：两者不一致就等于「条件指向 A、取消按 B」，永远取消不掉。
    if (input.cancelToken && input.cancelToken !== condition) {
      throw validationError('取消条件与唤醒来源标识必须一致');
    }
    if (condition === 'never' || condition === 'any') {
      if (input.cancelToken) throw validationError('取消条件为 never / any 时不应带唤醒来源标识');
    } else if (!input.cancelToken) {
      throw validationError(`定时唤醒的取消条件「${condition}」需要同时给出唤醒来源标识`);
    }

    const fireAt = new Date(this.clock.nowMs() + seconds * 1000).toISOString();
    // 先记下旧的 pending：存储层会把它们标 cancelled，但内存句柄得由本服务清。
    // 不清的后果：被顶掉的闹钟到点照样触发一次——库里已是 cancelled，扫描不会再兑现，
    // 于是句柄白挂；但若将来扫描口径变化就会重复唤醒。
    const superseded = this.storage.getPendingSessionTimer(input.sessionId);
    const timer = this.storage.createSessionTimer({
      sessionId: input.sessionId,
      prompt,
      reason: input.reason ?? null,
      fireAt,
      timerCondition: condition,
    });
    if (superseded && superseded.id !== timer.id) this.clearHandle(superseded.id);
    this.arm(timer);
    this.onChanged?.(timer.sessionId);
    return timer;
  }

  /** 工具层登记「本轮到此收尾」（`schedule_wakeup` 调用）。 */
  requestPark(sessionId: string): void {
    this.parkRequests.add(sessionId);
  }

  /**
   * 消费收尾请求：拿到 true 就优雅收尾。
   *
   * 必须在工具步边界**和**轮次收尾前各消费一次：多数 provider 会在工具步边界调钩子，
   * 但注入器可能不调（测试替身/未来适配器）；留着不清会让下一次唤醒一开轮就被判「该睡下」，
   * 等于这个会话永久哑掉。
   */
  consumeParkRequest(sessionId: string): boolean {
    return this.parkRequests.delete(sessionId);
  }

  /** 界面倒计时条与 `manage_task` 查询用。 */
  list(sessionId: string): SessionTimerSnapshot[] {
    return this.storage.listSessionTimers(sessionId).map((timer) => ({
      id: timer.id,
      sessionId: timer.sessionId,
      prompt: timer.prompt,
      reason: timer.reason,
      fireAt: timer.fireAt,
      status: timer.status,
    }));
  }

  getPending(sessionId: string): SessionTimer | null {
    return this.storage.getPendingSessionTimer(sessionId);
  }

  async wakeNow(timerId: string): Promise<boolean> {
    const timer = this.storage.getSessionTimer(timerId);
    if (this.disposed || timer?.status !== 'pending') return false;
    if (this.isSessionSoftDeleted(timer.sessionId)) return false;
    const fired = this.storage.updateSessionTimerStatus(timerId, 'fired');
    if (fired.status !== 'fired') return false;
    this.clearHandle(timerId);
    this.onChanged?.(timer.sessionId);
    return await this.wake(fired);
  }

  /** 手动取消（`manage_task` / 界面「取消」）。 */
  cancel(timerId: string): SessionTimer | null {
    const existing = this.storage.getSessionTimer(timerId);
    if (!existing) return null;
    const updated = this.storage.updateSessionTimerStatus(timerId, 'cancelled');
    this.clearHandle(timerId);
    this.onChanged?.(existing.sessionId);
    return updated;
  }

  /**
   * 早取消：用户主动发话或某个来源回调到了。
   *
   * `senderId` 为 null = 用户主动介入（取消 `any` 与 `never`）；
   * 非 null = 只取消 `cancel_token` 精确等于它的定时器。
   * 返回被取消的定时器，调用方据此知道要不要继续走「已被取消」提示。
   */
  cancelByCondition(sessionId: string, senderId: string | null): SessionTimer[] {
    const cancelled = this.storage.cancelSessionTimersByCondition(sessionId, senderId);
    for (const timer of cancelled) this.clearHandle(timer.id);
    if (cancelled.length > 0) this.onChanged?.(sessionId);
    return cancelled;
  }

  /**
   * 到点扫描：把 `fire_at <= now` 的 pending 定时器全部兑现。
   *
   * 先落库再唤醒（与团队定时器同一条纪律）：唤醒崩了也不会每次重启都重复触发同一次。
   */
  async sweep(nowIso?: string): Promise<{ fired: number; skipped: number }> {
    if (this.disposed) return { fired: 0, skipped: 0 };
    const now = nowIso ?? this.clock.nowIso();
    const due = this.storage.listDueSessionTimers(now);
    let fired = 0;
    let skipped = 0;
    for (const timer of due) {
      this.clearHandle(timer.id);
      // 已取消/已过期的不会被这条查询捞到，但并发下状态可能在读之后变过，再核一次。
      const fresh = this.storage.getSessionTimer(timer.id);
      if (!fresh || fresh.status !== 'pending') continue;
      // 会话处于软删态（废纸篓/8 秒撤销窗口）：直接跳过且绝不标 fired，恢复后照常存活触发。
      if (this.isSessionSoftDeleted(timer.sessionId)) {
        skipped += 1;
        continue;
      }
      this.storage.updateSessionTimerStatus(timer.id, 'fired');
      this.onChanged?.(timer.sessionId);
      let woken: boolean;
      try {
        woken = await this.wake(timer);
      } catch {
        // 唤醒失败不复活定时器：已标 fired，再试只会重复喂同一段提示词。
        woken = false;
      }
      if (woken) fired += 1;
      else skipped += 1;
    }
    return { fired, skipped };
  }

  /**
   * 重启巡检：恢复未到点的句柄，把超宽限的标 `expired`。
   *
   * 返回过期列表，供界面在顶部给一句轻提示（而不是让人以为闹钟丢了）。
   */
  restore(): { armed: number; expired: SessionTimer[] } {
    const nowMs = this.clock.nowMs();
    const pending = this.storage.listPendingSessionTimers();
    const expired: SessionTimer[] = [];
    let armed = 0;
    for (const timer of pending) {
      if (this.isSessionSoftDeleted(timer.sessionId)) {
        // 软删会话在废纸篓中保留原 pending 状态，不提前标 expired 也不提前挂起。
        continue;
      }
      const fireMs = Date.parse(timer.fireAt);
      if (!Number.isFinite(fireMs)) {
        // 时间形状坏了：标过期而不是无限期挂着。
        expired.push(this.storage.updateSessionTimerStatus(timer.id, 'expired'));
        continue;
      }
      if (fireMs <= nowMs - SESSION_TIMER_RESTART_GRACE_MS) {
        expired.push(this.storage.updateSessionTimerStatus(timer.id, 'expired'));
        continue;
      }
      this.arm(timer);
      armed += 1;
    }
    return { armed, expired };
  }

  /**
   * 软删撤销/废纸篓恢复后重新挂起该会话仍处于 pending 的定时器。
   * 若 fireAt 在软删窗口内已到期，arm(delay=0) 会立刻排入下一次扫描唤醒。
   */
  rearmSession(sessionId: string): number {
    if (this.disposed || this.isSessionSoftDeleted(sessionId)) return 0;
    const timers = this.storage.listSessionTimers(sessionId);
    let armed = 0;
    for (const timer of timers) {
      if (timer.status !== 'pending') continue;
      const fireMs = Date.parse(timer.fireAt);
      if (!Number.isFinite(fireMs)) continue;
      this.arm(timer);
      armed += 1;
    }
    if (armed > 0) this.onChanged?.(sessionId);
    return armed;
  }

  /** 应用退出/服务销毁：清掉全部句柄，不改库状态（重启后 restore 会接手）。 */
  dispose(): void {
    this.disposed = true;
    this.parkRequests.clear();
    for (const timerId of [...this.handles.keys()]) this.clearHandle(timerId);
  }

  private isSessionSoftDeleted(sessionId: string): boolean {
    const owner = this.storage.getSession?.(sessionId);
    return owner?.deletedAt != null;
  }

  private arm(timer: SessionTimer): void {
    this.clearHandle(timer.id);
    const delayMs = Date.parse(timer.fireAt) - this.clock.nowMs();
    this.handles.set(
      timer.id,
      this.scheduler.setTimer(() => {
        this.handles.delete(timer.id);
        void this.sweep();
      }, Math.max(0, delayMs)),
    );
  }

  private clearHandle(timerId: string): void {
    const handle = this.handles.get(timerId);
    if (handle === undefined) return;
    this.handles.delete(timerId);
    this.scheduler.clearTimer(handle);
  }
}
