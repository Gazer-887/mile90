import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import { AlarmClock } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import type { useSessionTimers } from '@renderer/hooks/useSessionTimers';

/** 把剩余秒数说成人话：小时/分钟/秒，不出现「3672 秒」这种读不动的数字。 */
function formatRemaining(seconds: number): string {
  if (seconds <= 0) return t('team.timerSoon');
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours > 0) return t('team.timerHours', { hours: hours, minutes: minutes });
  if (minutes > 0) return t('team.timerMinutes', { minutes: minutes, seconds: rest });
  return t('team.timerSeconds', { seconds: rest });
}

/**
 * 主会话定时唤醒倒计时条（M12-1）。
 *
 * 平时**整条不渲染**：没有待触发定时器时输入台上方不留任何痕迹。
 * 出现时只给三样东西：还有多久、为什么定（模型自己写的理由）、两个动作（立即唤醒 / 取消）。
 * 不展示定时器 id、路径或内部字段——用户要的是「它什么时候叫醒我」。
 */
export function SessionTimerBar({ timers }: { timers: ReturnType<typeof useSessionTimers> }) {
  useI18n();
  const { available, pending, remainingSeconds, busy, cancel, wakeNow } = timers;
  if (!available || !pending) return null;

  const description = pending.reason?.trim() || pending.prompt.trim();
  return (
    <div
      className="flex shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] px-3 py-1"
      role="status"
    >
      <AlarmClock className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
      <p
        className="min-w-0 flex-1 truncate text-[length:var(--fs-sm)] text-[var(--text-secondary)]"
        title={description}
      >
        {formatRemaining(remainingSeconds)}
        {description ? ` · ${description}` : ''}
      </p>
      <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
        <Button
          size="sm"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void wakeNow()}
        >
          {t('team.wakeNow')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void cancel()}
        >
          {t('team.cancel')}
        </Button>
      </div>
    </div>
  );
}
