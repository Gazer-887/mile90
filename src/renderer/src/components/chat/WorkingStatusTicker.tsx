import { useStillness } from '@renderer/hooks/useWorkspaceMotion';
import type { OutputMotionSettings } from '@shared/desktop';
import { t, type TranslationKey } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useRef, useState } from 'react';

/**
 * 运行态阶段：由时间线按「最近一条工具 / 正文」推导，只用于挑选文案池。
 *
 * 阶段本身不参与任何定时器——定时器与轮换全部封闭在本组件内，
 * 父组件（TimelineList / App）不会因为文案轮换而重渲染。
 */
export type WorkingPhase = 'working' | 'thinking' | 'files' | 'command' | 'web' | 'reply';

/** 运行态文案风格：lively = 花信书卷轻俏皮话；minimal = 只留阶段名，全静止。 */
export type WorkingStatusStyle = 'lively' | 'minimal';

export interface WorkingStatusTickerProps {
  /** 当前阶段。 */
  phase: WorkingPhase;
  waitingIndicator?: OutputMotionSettings['waitingIndicator'];
  hasFirstChunk?: boolean;
  /** 最近一次新增量的时间戳（ms）。空闲与静默判定只看它。 */
  lastActivityAt: number;
  /**
   * 本轮内容增量签名（长度/工具态变化）：流式 message.delta 未刷新 updatedAt 时，
   * 依靠签名变化实时推进最近活动时间并立即退出空闲/静默态，避免高速吐字期误切 DOM。
   */
  activitySignature?: string;
  /** 轮次是否仍在运行；false 时本组件不渲染任何节点。 */
  active: boolean;
  /** 运行态文案风格，缺省 lively。 */
  style?: WorkingStatusStyle;
  /** 应用内「减弱动效」开关。 */
  reducedMotion?: boolean;
}

/** 空闲阈值：超过这么久没有任何新增量，才允许出现并轮换轻俏皮话。 */
export const IDLE_THRESHOLD_MS = 1200;
/** 静默提示阈值：超过这么久没有任何新增量，才提示「未卡死」。 */
export const SILENCE_NOTICE_MS = 8000;
/** 轮换间隔在 4–6 秒之间按固定序列取值，避免与呼吸节律同频。 */
const ROTATE_DELAYS_MS = [4200, 5400, 6000, 4800] as const;
/** 淡出时长，与 CSS 过渡一致。 */
const FADE_MS = 180;
/** 低频轮询：一次定时器同时判定空闲与静默，高速吐字期不反复建定时器。 */
const POLL_MS = 500;

/**
 * 键表用 `as const satisfies` 收窄成字面量联合：若退化成 `TranslationKey` 全集，
 * `t()` 会因为并集里存在带占位符的键而强制要求第二个参数。
 */
const PHASE_LABEL_KEYS = {
  working: 'team.workingPhaseWorking',
  thinking: 'team.workingPhaseThinking',
  files: 'team.workingPhaseFiles',
  command: 'team.workingPhaseCommand',
  web: 'team.workingPhaseWeb',
  reply: 'team.workingPhaseReply',
} as const satisfies Record<WorkingPhase, TranslationKey>;

const PHASE_LINE_KEYS = {
  working: ['team.workingLine.working.1', 'team.workingLine.working.2', 'team.workingLine.working.3'],
  thinking: [
    'team.workingLine.thinking.1',
    'team.workingLine.thinking.2',
    'team.workingLine.thinking.3',
  ],
  files: ['team.workingLine.files.1', 'team.workingLine.files.2', 'team.workingLine.files.3'],
  command: [
    'team.workingLine.command.1',
    'team.workingLine.command.2',
    'team.workingLine.command.3',
  ],
  web: ['team.workingLine.web.1', 'team.workingLine.web.2', 'team.workingLine.web.3'],
  reply: ['team.workingLine.reply.1', 'team.workingLine.reply.2', 'team.workingLine.reply.3'],
} as const satisfies Record<WorkingPhase, readonly TranslationKey[]>;

/**
 * 活跃前沿行：阶段标签扫光 + 7px 呼吸点 + 空闲期书卷轻俏皮话轮换。
 *
 * 全部动效只走 transform / opacity 的纯 CSS 合成层；高速吐字期不切 DOM 抢视线。
 * 定时器与 state 100% 封闭在本组件内部，不会触发父组件重渲染。
 */
export const WorkingStatusTicker: React.FC<WorkingStatusTickerProps> = React.memo(
  function WorkingStatusTicker({
    phase,
    lastActivityAt,
    activitySignature,
    active,
    style,
    waitingIndicator = 'shimmer',
    hasFirstChunk = false,
    reducedMotion,
  }) {
    useI18n();
    const still = useStillness(Boolean(reducedMotion)) || style === 'minimal' || waitingIndicator === 'none';
    const shimmer = !still && waitingIndicator === 'shimmer' && !hasFirstChunk;
    const lastActivityRef = useRef(lastActivityAt > 0 ? lastActivityAt : Date.now());
    const prevSignatureRef = useRef<string | undefined>(activitySignature);
    const prevActiveRef = useRef(active);
    const rotateCursorRef = useRef(0);
    const [idle, setIdle] = useState(false);
    const [lineIndex, setLineIndex] = useState(0);
    const [fading, setFading] = useState(false);
    const [waitedSeconds, setWaitedSeconds] = useState(0);

    // 真实增量到达（签名变化或时间戳前进）时立即推进活动锚点并清除空闲/静默态。
    useEffect(() => {
      if (!active) {
        prevActiveRef.current = false;
        prevSignatureRef.current = activitySignature;
        lastActivityRef.current = lastActivityAt > 0 ? lastActivityAt : Date.now();
        setIdle(false);
        setWaitedSeconds(0);
        setFading(false);
        return;
      }
      if (!prevActiveRef.current) {
        prevActiveRef.current = true;
        prevSignatureRef.current = activitySignature;
        lastActivityRef.current = lastActivityAt > 0 ? lastActivityAt : Date.now();
        return;
      }
      const signatureChanged =
        activitySignature !== undefined &&
        prevSignatureRef.current !== undefined &&
        activitySignature !== prevSignatureRef.current;
      prevSignatureRef.current = activitySignature;
      if (signatureChanged) {
        lastActivityRef.current = Math.max(lastActivityRef.current, lastActivityAt, Date.now());
        setIdle(false);
        setWaitedSeconds(0);
        setFading(false);
        return;
      }
      if (lastActivityAt > lastActivityRef.current) {
        lastActivityRef.current = lastActivityAt;
        if (Date.now() - lastActivityAt <= IDLE_THRESHOLD_MS) {
          setIdle(false);
          setWaitedSeconds(0);
          setFading(false);
        }
      }
    }, [active, lastActivityAt, activitySignature]);

    // 空闲 / 静默判定：低频轮询，只写本组件自己的 state。
    useEffect(() => {
      if (!active) {
        setIdle(false);
        setWaitedSeconds(0);
        setFading(false);
        return undefined;
      }
      let cancelled = false;
      let handle: number | null = null;
      const poll = (): void => {
        if (cancelled) return;
        const anchor = lastActivityRef.current;
        const elapsed = anchor > 0 ? Math.max(0, Date.now() - anchor) : 0;
        const nextIdle = elapsed > IDLE_THRESHOLD_MS;
        setIdle(nextIdle);
        if (!nextIdle) setFading(false);
        setWaitedSeconds(elapsed >= SILENCE_NOTICE_MS ? Math.floor(elapsed / 1000) : 0);
        handle = window.setTimeout(poll, POLL_MS);
      };
      handle = window.setTimeout(poll, POLL_MS);
      return () => {
        cancelled = true;
        if (handle !== null) window.clearTimeout(handle);
      };
    }, [active]);

    // 文案轮换：只在空闲且允许动效时跑；每 4–6 秒淡出 → 换句 → 淡入。
    useEffect(() => {
      if (!active || still || !idle) {
        setFading(false);
        return undefined;
      }
      let cancelled = false;
      let handle: number | null = null;
      const schedule = (delay: number, fn: () => void): void => {
        handle = window.setTimeout(() => {
          if (!cancelled) fn();
        }, delay);
      };
      const nextDelay = (): number => {
        const delay = ROTATE_DELAYS_MS[rotateCursorRef.current % ROTATE_DELAYS_MS.length];
        rotateCursorRef.current += 1;
        return delay;
      };
      const rotate = (): void => {
        setFading(true);
        schedule(FADE_MS, () => {
          setLineIndex((index) => index + 1);
          setFading(false);
          schedule(nextDelay(), rotate);
        });
      };
      schedule(nextDelay(), rotate);
      return () => {
        cancelled = true;
        if (handle !== null) window.clearTimeout(handle);
        setFading(false);
      };
    }, [active, still, idle, phase]);

    if (!active) return null;

    const lines = PHASE_LINE_KEYS[phase];
    const line = t(lines[lineIndex % lines.length]);

    return (
      <div
        data-testid="working-status-ticker"
        data-working-phase={phase}
        data-working-style={still ? 'minimal' : 'lively'}
        data-working-idle={idle ? 'true' : 'false'}
        className="working-status-ticker relative flex flex-wrap items-center gap-x-2 gap-y-1 py-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]"
      >
        <span
          aria-hidden="true"
          className={
            still ? 'working-status-dot working-status-dot--still' : 'working-status-dot'
          }
        />
        <span className="relative shrink-0 overflow-hidden whitespace-nowrap">
          {t(PHASE_LABEL_KEYS[phase])}
          {shimmer && <span aria-hidden="true" className="working-status-flow" />}
        </span>
        {still || !idle ? null : (
          <span
            aria-hidden="true"
            data-testid="working-status-line"
            className={
              fading
                ? 'working-status-line working-status-line--out'
                : 'working-status-line'
            }
          >
            {line}
          </span>
        )}
        {waitedSeconds > 0 ? (
          <span data-testid="working-status-waiting" className="min-w-0 truncate">
            {t('team.workingWaitingUpstream', { seconds: waitedSeconds })}
          </span>
        ) : null}
      </div>
    );
  },
);
