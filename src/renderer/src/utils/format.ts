import { t } from '@shared/i18n/index.js';

export function formatCount(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '—';
  }
  return value.toLocaleString('en-US');
}

export function formatCompactCount(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '—';
  }
  if (value === 0) return '0';
  if (value >= 1_000_000) {
    const n = value / 1_000_000;
    return `${n >= 10 ? n.toFixed(0) : n.toFixed(1)}M`;
  }
  if (value >= 1_000) {
    const n = value / 1_000;
    return `${n >= 100 ? n.toFixed(0) : n.toFixed(1)}k`;
  }
  return String(Math.round(value));
}

export function formatRate(tokensPerSecond: number | null | undefined): string {
  if (typeof tokensPerSecond !== 'number' || !Number.isFinite(tokensPerSecond)) {
    return '—';
  }
  if (tokensPerSecond === 0) return '0 tok/s';
  return `${tokensPerSecond >= 10 ? Math.round(tokensPerSecond) : tokensPerSecond.toFixed(1)} tok/s`;
}

export function formatPercent(ratio: number | null | undefined): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) {
    return '—';
  }
  if (ratio === 0) return '0%';
  const pct = ratio * 100;
  return `${pct >= 10 || Number.isInteger(pct) ? Math.round(pct) : pct.toFixed(1)}%`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
    return '—';
  }
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatRelativeTime(isoString: string | null | undefined): string {
  if (!isoString) return '—';
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return '—';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return t('workbench.relativeTimeNow');
  if (diffSec < 3600) return t('workbench.relativeTimeMinutes', { count: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t('workbench.relativeTimeHours', { count: Math.floor(diffSec / 3600) });
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 格式化未来执行时间（U15）：杜绝把未来计划展示成「刚刚」。 */
export function formatUpcomingTime(
  isoString: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!isoString) return '—';
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return '—';
  const diffMs = ts - nowMs;
  if (diffMs <= 0) return t('workbench.upcomingTimeDue');
  if (diffMs < 60_000) return t('workbench.upcomingTimeWithinMinute');
  if (diffMs < 60 * 60_000) return t('workbench.upcomingTimeMinutes', { count: Math.ceil(diffMs / 60_000) });

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const target = new Date(ts);
  const now = new Date(nowMs);
  const timeStr = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86_400_000);

  if (dayDiff === 0) return t('workbench.upcomingTimeToday', { time: timeStr });
  if (dayDiff === 1) return t('workbench.upcomingTimeTomorrow', { time: timeStr });
  if (target.getFullYear() === now.getFullYear()) {
    return `${target.getMonth() + 1}/${target.getDate()} ${timeStr}`;
  }
  return `${target.getFullYear()}/${target.getMonth() + 1}/${target.getDate()} ${timeStr}`;
}

/**
 * 便签底部的紧凑时间戳（3.0-R2-5）：当天只写「今天 18:12」，跨天写「12-08 18:12」，
 * 跨年补年份。完整创建/修改时间由调用方放进 title，不占版面。
 */
export function formatCompactStamp(isoString: string | null | undefined, nowMs: number = Date.now()): string {
  if (!isoString) return '';
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return '';
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const target = new Date(ts);
  const now = new Date(nowMs);
  const time = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  if (startOfTarget === startOfToday) return t('workbench.scratchpadStampToday', { time });
  const monthDay = `${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}`;
  if (target.getFullYear() === now.getFullYear()) return `${monthDay} ${time}`;
  return `${target.getFullYear()}-${monthDay} ${time}`;
}

/** 便签 hover 提示里的完整时间（本地时区，精确到分钟）。 */
export function formatStampDetail(isoString: string | null | undefined): string {
  if (!isoString) return '—';
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return '—';
  const d = new Date(ts);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function extractBaseName(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/');
  return parts.at(-1) || filePath;
}

export function extractDirPath(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return idx > 0 ? norm.slice(0, idx) : '';
}

export function getContrastForeground(hexColor: string): '#ffffff' | '#111827' {
  const cleaned = hexColor.replace('#', '');
  if (cleaned.length !== 6) return '#ffffff';
  const r = parseInt(cleaned.slice(0, 2), 16) / 255;
  const g = parseInt(cleaned.slice(2, 4), 16) / 255;
  const b = parseInt(cleaned.slice(4, 6), 16) / 255;
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
  return luminance > 0.42 ? '#111827' : '#ffffff';
}
