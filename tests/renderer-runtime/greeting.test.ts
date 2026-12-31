import { describe, expect, it } from 'vitest';
import { greetingLinesForHour, resolveGreeting } from '../../src/renderer/src/services/greeting';

describe('初始界面问候语（随时间变化）', () => {
  it('按时段给出对应问候', () => {
    expect(greetingLinesForHour(5)).toContain('早上好');
    expect(greetingLinesForHour(8)).toContain('早上好');
    expect(greetingLinesForHour(9)).toContain('上午好');
    expect(greetingLinesForHour(11)).toContain('上午好');
    expect(greetingLinesForHour(12)).toContain('中午好');
    expect(greetingLinesForHour(13)).toContain('中午好');
    expect(greetingLinesForHour(14)).toContain('下午好');
    expect(greetingLinesForHour(17)).toContain('下午好');
    expect(greetingLinesForHour(18)).toContain('晚上好');
    expect(greetingLinesForHour(22)).toContain('晚上好');
    expect(greetingLinesForHour(23)).toContain('夜深了');
    expect(greetingLinesForHour(0)).toContain('夜深了');
    expect(greetingLinesForHour(4)).toContain('夜深了');
  });

  it('越界小时按 24 取模归一', () => {
    expect(greetingLinesForHour(-1)).toEqual(greetingLinesForHour(23));
    expect(greetingLinesForHour(24)).toEqual(greetingLinesForHour(0));
    expect(greetingLinesForHour(25)).toEqual(greetingLinesForHour(1));
  });

  it('resolveGreeting 取当组内文案，且随选取变化', () => {
    const at7 = new Date(2026, 10, 14, 7, 0, 0);
    const lines = greetingLinesForHour(7);
    expect(lines).toContain(resolveGreeting(at7, 0));
    expect(resolveGreeting(at7, 0)).toBe(lines[0]);
    expect(resolveGreeting(at7, 0.999)).toBe(lines[lines.length - 1]);
  });

  it('任何时刻都返回非空问候', () => {
    for (let h = 0; h < 24; h += 1) {
      const line = resolveGreeting(new Date(2026, 10, 14, h, 30, 0), 0.5);
      expect(typeof line).toBe('string');
      expect(line.trim().length).toBeGreaterThan(0);
    }
  });

  it('问候语不得把「随时间变化」这类需求文字当成文案（理解力红线）', () => {
    for (let h = 0; h < 24; h += 1) {
      for (const line of greetingLinesForHour(h)) {
        expect(line).not.toMatch(/随时间|打招呼用语|日常问候|文案|主题/);
      }
    }
  });
});
