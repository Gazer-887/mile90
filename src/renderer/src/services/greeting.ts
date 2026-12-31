import { t, type TranslationKey } from '@shared/i18n/index.js';

// 初始界面问候语：按本地时间给出日常打招呼用语（纯函数，便于测试与复用）。
// 说明：这里产出的是真实问候文案；「随时间变化」是需求，不是贴到界面上的文本。

interface GreetingBucket {
  /** 起始小时（含），半开区间 [from, to) */
  from: number;
  to: number;
  lines: readonly TranslationKey[];
}

const BUCKETS = [
  { from: 5, to: 9, lines: ['workbench.greetingMorning', 'workbench.greetingMorningPlan', 'workbench.greetingMorningEasy'] },
  { from: 9, to: 12, lines: ['workbench.greetingLateMorning', 'workbench.greetingLateMorningReady'] },
  { from: 12, to: 14, lines: ['workbench.greetingNoon', 'workbench.greetingNoonRest'] },
  { from: 14, to: 18, lines: ['workbench.greetingAfternoon', 'workbench.greetingAfternoonContinue'] },
  { from: 18, to: 23, lines: ['workbench.greetingEvening', 'workbench.greetingEveningPlan'] },
  { from: 23, to: 24, lines: ['workbench.greetingLateNight', 'workbench.greetingLateNightEasy'] },
  { from: 0, to: 5, lines: ['workbench.greetingLateNight', 'workbench.greetingLateNightAwake'] },
] as const satisfies readonly GreetingBucket[];

export function greetingLinesForHour(hour: number): readonly string[] {
  const normalized = ((Math.trunc(hour) % 24) + 24) % 24;
  const bucket = BUCKETS.find((b) => normalized >= b.from && normalized < b.to);
  return bucket ? bucket.lines.map((key) => t(key)) : [t('workbench.greetingHello')];
}

export function resolveGreeting(now: Date = new Date(), seed: number = Math.random()): string {
  const lines = greetingLinesForHour(now.getHours());
  const clampedSeed = Number.isFinite(seed) ? Math.min(0.999999, Math.max(0, seed)) : 0;
  const index = Math.floor(clampedSeed * lines.length);
  return lines[index] ?? lines[0] ?? t('workbench.greetingHello');
}
