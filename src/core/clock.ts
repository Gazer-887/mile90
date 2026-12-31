export interface ClockPort {
  nowMs(): number;
  nowIso(): string;
}

export class SystemClock implements ClockPort {
  nowMs(): number {
    return Date.now();
  }

  nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }
}

export const systemClock: ClockPort = new SystemClock();
