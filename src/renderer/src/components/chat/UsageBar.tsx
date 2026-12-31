import { useI18n } from '@renderer/i18n';
import React from 'react';
import type {
  CompactionStatus,
  MemberUsage,
  SessionUsageSummary,
  SubagentUsageItem,
  TeamMemberRole,
  UsageTotals,
} from '@shared/contracts';
import { TwinRailPopover, TwinRailPopoverContext, useTwinRailPopoverController, type TwinRailPopoverController } from './TwinRailPopover';
import { ContextXrayPanel } from '@renderer/components/chat/ContextXrayPanel';
import type { ContextXraySettingsSection } from '@shared/contracts';
import {
  summarizeSubagentUsage,
} from '@renderer/components/chat/subagent-store';
import {
  formatCompactCount,
  formatCount,
  formatPercent,
  formatRate,
} from '@renderer/utils/format';
import {
  cacheTone,
  clampRatio,
  contextTone,
  toCount,
  turnShares,
  usageComposition,
} from '@renderer/utils/usage';

/**
 * 团队用量（可选）：按成员分列的真实 token 数 + 团队合计。
 *
 * 口径（产品裁决）：只报真实 token，不换算金额、无阈值、无费用提醒；
 * 界面不出现货币符号与「费用/成本」字样——计价口径模糊易变，不该由产品替用户下结论。
 */
export interface UsageBarTeamUsage {
  /** 队名（胶囊/浮层已展示，这里只用于无障碍标题）。 */
  title: string | null;
  memberUsage: MemberUsage[];
  totalUsage: UsageTotals;
}

/** 命中率：只认「输入 > 0 且缓存读取 ≤ 输入」的记录，口径与后端 aggregateUsageTotals 一致。 */
function memberCacheRate(usage: MemberUsage | UsageTotals): number | null {
  const input = usage.inputTokens;
  const cacheRead = usage.cacheReadTokens;
  if (input === null || cacheRead === null || input <= 0 || cacheRead < 0 || cacheRead > input) {
    return null;
  }
  return cacheRead / input;
}

/**
 * 团队用量的聚合结果（纯函数，界面与测试共用一份算法）。
 *
 * 为什么不直接显示 `team.totalUsage`：成员明细与合计必须能对上账，
 * 用户第一眼做的事就是「把上面几个人加起来对一下」；两套来源一旦漂移，整块数字就不可信了。
 */
export function summarizeTeamUsage(memberUsage: readonly MemberUsage[], fallback: UsageTotals): {
  totalTokens: number;
  cacheRead: number;
  uncachedInput: number;
  output: number;
  cacheRate: number | null;
} {
  let inputTokens = 0;
  let cacheRead = 0;
  let output = 0;
  let totalTokens = 0;
  for (const member of memberUsage) {
    inputTokens += toCount(member.inputTokens);
    cacheRead += toCount(member.cacheReadTokens);
    output += toCount(member.outputTokens);
    totalTokens += toCount(member.totalTokens);
  }
  const resolvedTotal = totalTokens > 0 ? totalTokens : toCount(fallback.totalTokens);
  return {
    totalTokens: resolvedTotal,
    cacheRead,
    uncachedInput: Math.max(0, inputTokens - cacheRead),
    output,
    // 命中率同样用「各人之和」算：占比条与命中率若来自两条口径，会自相矛盾。
    cacheRate:
      inputTokens > 0 && cacheRead <= inputTokens ? cacheRead / inputTokens : memberCacheRate(fallback),
  };
}

export interface UsageBarSubagentsUsage {
  items: SubagentUsageItem[];
  total: UsageTotals;
}

export interface AllTokenUsageSummary {
  mainSessionTokens: number;
  subagentTokens: number;
  teamExtraTokens: number;
  teamTotalTokens: number;
  grandTotalTokens: number;
  cacheRead: number;
  uncachedInput: number;
  output: number;
  cacheRate: number | null;
  teamExtraMembers: MemberUsage[];
}

/**
 * 统一对账主会话 + 独立子代理 + 团队成员的真实 token 用量（只加总 token，不换算金额）。
 * 团队成员中的 coordinator 与主会话同源（member.sessionId === usage.sessionId），
 * 在全局合计里自动去重，避免把主会话数字算两遍。
 */
export function summarizeAllTokenUsage(input: {
  usage: SessionUsageSummary | null;
  subagents?: UsageBarSubagentsUsage | null;
  team?: UsageBarTeamUsage | null;
}): AllTokenUsageSummary {
  const { usage, subagents, team } = input;
  const mainSessionTokens = toCount(usage?.total.totalTokens);
  const subagentSummary = subagents
    ? summarizeSubagentUsage(subagents.items, subagents.total)
    : null;
  const subagentTokens = subagentSummary ? subagentSummary.totalTokens : 0;

  const teamTotalTokens = team
    ? summarizeTeamUsage(team.memberUsage, team.totalUsage).totalTokens
    : 0;
  const teamExtraMembers = team
    ? team.memberUsage.filter((member) => {
        if (!usage) return true;
        if (member.role === 'coordinator') return false;
        if (usage.sessionId && member.sessionId === usage.sessionId) return false;
        return true;
      })
    : [];
  const teamExtraTokens = team
    ? team.memberUsage.length > 0
      ? teamExtraMembers.reduce((sum, member) => sum + toCount(member.totalTokens), 0)
      : usage
        ? 0
        : toCount(team.totalUsage.totalTokens)
    : 0;

  const mainInput = toCount(usage?.total.inputTokens);
  const mainCache = toCount(usage?.total.cacheReadTokens);
  const mainOutput = toCount(usage?.total.outputTokens);

  const subInput = subagentSummary ? subagentSummary.inputTokens : 0;
  const subCache = subagentSummary ? subagentSummary.cacheRead : 0;
  const subOutput = subagentSummary ? subagentSummary.output : 0;

  let teamExtraInput = 0;
  let teamExtraCache = 0;
  let teamExtraOutput = 0;
  for (const member of teamExtraMembers) {
    teamExtraInput += toCount(member.inputTokens);
    teamExtraCache += toCount(member.cacheReadTokens);
    teamExtraOutput += toCount(member.outputTokens);
  }

  const totalInput = mainInput + subInput + teamExtraInput;
  const totalCache = mainCache + subCache + teamExtraCache;
  const totalOutput = mainOutput + subOutput + teamExtraOutput;

  return {
    mainSessionTokens,
    subagentTokens,
    teamExtraTokens,
    teamTotalTokens,
    grandTotalTokens: mainSessionTokens + subagentTokens + teamExtraTokens,
    cacheRead: totalCache,
    uncachedInput: Math.max(0, totalInput - totalCache),
    output: totalOutput,
    cacheRate:
      totalInput > 0 && totalCache <= totalInput
        ? totalCache / totalInput
        : (usage?.total.cacheHitRate ?? null),
    teamExtraMembers,
  };
}

export interface UsageBarProps {
  usage: SessionUsageSummary | null;
  subagents?: UsageBarSubagentsUsage | null;
  team?: UsageBarTeamUsage | null;
  /** 上下文透视镜（M6-5）：圆环浮层里列出上一轮注入清单；不传则不显示透视镜。 */
  sessionId?: string | null;
  compaction?: CompactionStatus | null;
  onOpenSettings?: (section: ContextXraySettingsSection) => void;
  withTopPadding?: boolean;
  /**
   * 下栏右段「硬件实时」的真实内容（由外层注入 `<HardwareStatusChip />`）。
   * 不传 = 用户关闭了硬件状态栏，底栏平滑退化为均布两段。
   */
  hardwareSlot?: React.ReactNode;
  railController?: TwinRailPopoverController;
  streaming?: boolean;
}

/** 角色短标签：渲染层不 import 内核模块（内核是 Node 侧），标签就地维护，与界面用词一致。 */
const TEAM_ROLE_KEYS = {
  coordinator: 'chat.usageCoordinator',
  executor: 'chat.usageExecutor',
  verifier: 'chat.usageVerifier',
  narrator: 'chat.usageNarrator',
  monitor: 'chat.usageMonitor',
} as const satisfies Record<TeamMemberRole, string>;

interface Segment {
  key: string;
  label: string;
  value: number;
  color: string;
}

/** 占比条：只表达构成比例，具体数值由紧邻图例给出，颜色不单独承载信息。 */
const ProportionBar: React.FC<{
  segments: Segment[];
  total?: number;
  ariaLabel: string;
}> = ({ segments, total, ariaLabel }) => {
  const sum = total ?? segments.reduce((acc, s) => acc + s.value, 0);
  return (
    <div
      role="img"
      aria-label={ariaLabel}
      className="flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-active)]"
    >
      {sum > 0
        ? segments
            .filter((s) => s.value > 0)
            .map((s) => (
              <span
                key={s.key}
                // 段宽由 flex 按比例分配：没有逐帧动画，就不会有逐帧重排。
                className="h-full"
                style={{
                  flexGrow: s.value,
                  flexBasis: 0,
                  backgroundColor: s.color,
                }}
              />
            ))
        : null}
    </div>
  );
};

const Legend: React.FC<{ segments: Segment[] }> = ({ segments }) => (
  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
    {segments.map((s) => (
      <span key={s.key} className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: s.color }}
        />
        <span className="text-[var(--text-muted)]">{s.label}</span>
        <span className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
          {formatCompactCount(s.value)}
        </span>
      </span>
    ))}
  </div>
);

const DetailRow: React.FC<{ label: string; value: string; title?: string }> = ({
  label,
  value,
  title,
}) => (
  <>
    <div className="text-[var(--text-secondary)]">{label}</div>
    <div
      className="text-right font-[family-name:var(--font-mono)] text-[var(--text-primary)] truncate"
      title={title ?? value}
    >
      {value}
    </div>
  </>
);

/**
 * 团队用量的浮层正文（按成员明细 + 团队合计）。
 *
 * 为什么单独抽成组件：它要被「真渲染」核验（截图与几何审计都调这一份），
 * 若内联在 UsageBar 的 Popover 里，核验只能靠手写替身 HTML——那等于自己画给自己看，不是证据。
 */
export const TeamUsagePanel: React.FC<{ team: UsageBarTeamUsage }> = ({ team }) => {
  const { t } = useI18n();
  const summary = summarizeTeamUsage(team.memberUsage, team.totalUsage);
  const segments: Segment[] = [
    { key: 'cache', label: t('chat.usageCacheRead'), value: summary.cacheRead, color: 'var(--status-success)' },
    { key: 'fresh', label: t('chat.usageUncachedInput'), value: summary.uncachedInput, color: 'var(--text-secondary)' },
    { key: 'out', label: t('chat.usageOutput'), value: summary.output, color: 'var(--status-readonly)' },
  ];

  return (
    // max-w-full：浮层在窄窗口里被 Radix 的 max-w-[calc(100vw-24px)] 限宽时必须跟着收，
    // 否则固定 340px 会在 320px 宽的窗口里横向顶破（实测见 evidence 的窄容器用例）。
    <div className="w-[340px] max-w-full space-y-2.5 text-[length:var(--fs-xs)]">
      <div className="flex items-baseline justify-between gap-2">
        <div className="font-medium text-[length:var(--fs-sm)] text-[var(--text-primary)]">
          {t('chat.usageTeamTitle')}
        </div>
        <div className="shrink-0 text-[var(--text-muted)]">{t('chat.usageTeamMemberCount', { count: team.memberUsage.length })}</div>
      </div>

      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[var(--text-muted)]">{t('chat.usageTeamTotal')}</div>
          <div className="font-[family-name:var(--font-mono)] text-[length:var(--fs-lg)] font-semibold leading-[var(--lh-tight)] text-[var(--text-primary)]">
            {formatCount(summary.totalTokens)}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-[var(--text-muted)]">{t('chat.usageCacheHit')}</div>
          <div
            className="font-[family-name:var(--font-mono)] text-[length:var(--fs-md)] font-semibold leading-[var(--lh-tight)]"
            style={{ color: cacheTone(summary.cacheRate) }}
          >
            {formatPercent(summary.cacheRate)}
          </div>
        </div>
      </div>

      <div className="space-y-1.5">
        <ProportionBar
          segments={segments}
          ariaLabel={t('chat.usageTeamBreakdown', { cache: formatCount(summary.cacheRead), fresh: formatCount(summary.uncachedInput), output: formatCount(summary.output) })}
        />
        <Legend segments={segments} />
      </div>

      <div className="max-h-56 overflow-y-auto thin-scrollbar space-y-1.5 border-y border-[var(--border-hairline)] py-1.5 pr-1">
        {team.memberUsage.map((member) => {
          // 未命中 = 输入 − 缓存读取，与既有 usageComposition 同一口径（夹到 0 防负值）。
          const memberUncached = Math.max(
            0,
            toCount(member.inputTokens) - toCount(member.cacheReadTokens),
          );
          const detail = t('chat.usageTeamMemberDetail', { input: formatCount(member.inputTokens), cache: formatCount(member.cacheReadTokens), fresh: formatCount(memberUncached), output: formatCount(member.outputTokens), calls: formatCount(member.callCount) });
          return (
            <div key={member.memberId} className="space-y-0.5" title={detail}>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[var(--text-primary)]">{member.role === 'coordinator' ? t('chat.usageCoordinatorName') : member.memberName}</span>
                  <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-active)] px-1 text-[var(--text-muted)]">
                    {t(TEAM_ROLE_KEYS[member.role])}
                  </span>
                </span>
                <span className="shrink-0 font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                  {formatCompactCount(member.totalTokens)}
                </span>
              </div>
              <div className="font-[family-name:var(--font-mono)] text-[var(--text-muted)]">
                {t('chat.usageInputOutputCompact', {
                  input: formatCompactCount(member.inputTokens),
                  cache: formatCompactCount(member.cacheReadTokens),
                  output: formatCompactCount(member.outputTokens),
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

/**
 * 独立子代理用量的浮层正文（按运行实例分列真实 token 数 + 子代理合计）。
 */
export const SubagentUsagePanel: React.FC<{ subagents: UsageBarSubagentsUsage }> = ({
  subagents,
}) => {
  const { t } = useI18n();
  const summary = summarizeSubagentUsage(subagents.items, subagents.total);
  const segments: Segment[] = [
    { key: 'cache', label: t('chat.usageCacheRead'), value: summary.cacheRead, color: 'var(--status-success)' },
    { key: 'fresh', label: t('chat.usageUncachedInput'), value: summary.uncachedInput, color: 'var(--text-secondary)' },
    { key: 'out', label: t('chat.usageOutput'), value: summary.output, color: 'var(--status-readonly)' },
  ];

  return (
    <div className="w-[340px] max-w-full space-y-2.5 text-[length:var(--fs-xs)]">
      <div className="flex items-baseline justify-between gap-2">
        <div className="font-medium text-[length:var(--fs-sm)] text-[var(--text-primary)]">
          {t('chat.usageSubagentTitle')}
        </div>
        <div className="shrink-0 text-[var(--text-muted)]">{t('chat.usageSubagentRunCount', { count: subagents.items.length })}</div>
      </div>

      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[var(--text-muted)]">{t('chat.usageSubagentTotal')}</div>
          <div className="font-[family-name:var(--font-mono)] text-[length:var(--fs-lg)] font-semibold leading-[var(--lh-tight)] text-[var(--text-primary)]">
            {formatCount(summary.totalTokens)}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-[var(--text-muted)]">{t('chat.usageCacheHit')}</div>
          <div
            className="font-[family-name:var(--font-mono)] text-[length:var(--fs-md)] font-semibold leading-[var(--lh-tight)]"
            style={{ color: cacheTone(summary.cacheRate) }}
          >
            {formatPercent(summary.cacheRate)}
          </div>
        </div>
      </div>

      <div className="space-y-1.5">
        <ProportionBar
          segments={segments}
          ariaLabel={t('chat.usageSubagentBreakdown', { cache: formatCount(summary.cacheRead), fresh: formatCount(summary.uncachedInput), output: formatCount(summary.output) })}
        />
        <Legend segments={segments} />
      </div>

      <div className="max-h-56 overflow-y-auto thin-scrollbar space-y-1.5 border-y border-[var(--border-hairline)] py-1.5 pr-1">
        {subagents.items.map((item) => {
          const itemUncached = Math.max(
            0,
            toCount(item.inputTokens) - toCount(item.cacheReadTokens),
          );
          const detail = t('chat.usageSubagentDetail', { input: formatCount(item.inputTokens), cache: formatCount(item.cacheReadTokens), fresh: formatCount(itemUncached), output: formatCount(item.outputTokens) });
          return (
            <div key={item.runId} className="space-y-0.5" title={detail}>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[var(--text-primary)]">{item.agentName}</span>
                  <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-active)] px-1 text-[var(--text-muted)]">
                    {t(item.tier === 'persistent' ? 'chat.usageSpecialist' : 'chat.usageTemporaryAgent')}
                  </span>
                </span>
                <span className="shrink-0 font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                  {formatCompactCount(item.totalTokens)}
                </span>
              </div>
              <div className="font-[family-name:var(--font-mono)] text-[var(--text-muted)]">
                {t('chat.usageInputOutputCompact', {
                  input: formatCompactCount(item.inputTokens),
                  cache: formatCompactCount(item.cacheReadTokens),
                  output: formatCompactCount(item.outputTokens),
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export const UsageBar: React.FC<UsageBarProps> = ({ usage, subagents, team, sessionId, compaction, onOpenSettings, withTopPadding = true, hardwareSlot = null, railController, streaming = false }) => {
  const { t } = useI18n();
  const localController = useTwinRailPopoverController();
  const controller = railController ?? localController;
  const setContextPopoverOpen = controller.onOpenChange('context');
  const rateText = formatRate(usage?.latestMainTokensPerSecond);
  const allSummary = summarizeAllTokenUsage({ usage, subagents, team });
  const totalText = formatCompactCount(allSummary.grandTotalTokens);
  const cacheRateText = formatPercent(allSummary.cacheRate);

  const cw = usage?.contextWindow;
  const ratio = cw?.utilizationRatio ?? null;
  const clampedRatio = clampRatio(ratio);
  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clampedRatio);
  const pctLabel = formatPercent(ratio);
  const ringColor = contextTone(ratio);

  const { cacheRead, uncachedInput, output: outputTokens } =
    allSummary.subagentTokens > 0 || allSummary.teamExtraTokens > 0
      ? {
          cacheRead: allSummary.cacheRead,
          uncachedInput: allSummary.uncachedInput,
          output: allSummary.output,
        }
      : usageComposition(usage?.total);
  const usageSegments: Segment[] = [
    { key: 'cache', label: t('chat.usageCacheRead'), value: cacheRead, color: 'var(--status-success)' },
    // 中性深色而非 --accent：用户自定义强调色可能很浅（实测浅粉对面板底色仅 2.43:1），
    // 占比条要传达比例，必须保证 3:1；强调色按规范只用于选中与焦点。
    { key: 'fresh', label: t('chat.usageUncachedInput'), value: uncachedInput, color: 'var(--text-secondary)' },
    { key: 'out', label: t('chat.usageOutput'), value: outputTokens, color: 'var(--status-readonly)' },
  ];

  const ctxCache = toCount(cw?.cacheReadTokens);
  const ctxFresh = toCount(cw?.uncachedInputTokens);
  const ctxSegments: Segment[] = [
    { key: 'cache', label: t('chat.usageCacheRead'), value: ctxCache, color: 'var(--mineral-layer-history)' },
    { key: 'fresh', label: t('chat.usageUncached'), value: ctxFresh, color: 'var(--mineral-layer-system)' },
  ];

  const turnEntries = usage ? Object.entries(usage.byTurn) : [];
  const shares = turnShares(turnEntries.map(([, totals]) => totals));

  // 团队合计以「各成员数字相加」为准（算法与浮层共用 summarizeTeamUsage，见其注释）。

  // 剪枝 / 压缩摘要只留一枚极轻状态点挂在「上下文」旁：底栏恒定单行，详情进浮层顶部状态卡。
  const compactionLabel = compaction?.shadowReady
    ? t('chat.usageCompactShadowReady')
    : compaction?.shadowPending
      ? t('chat.usageCompactShadowPending')
      : compaction && compaction.prunedToolCount > 0
        ? t('chat.usageCompactPruned', { count: compaction.prunedToolCount })
        : null;

  return (
    <div
      className={`composer-metrics tabular-nums text-[length:var(--fs-xs)] text-[var(--text-muted)] select-none ${withTopPadding ? 'pt-2' : ''}`}
      data-hardware-seg={hardwareSlot ? 'on' : 'off'}
    >
      <div className="composer-metrics-seg" data-metrics-seg="rate">
      <TwinRailPopover
        open={controller.isOpen('rate')}
        onOpenChange={controller.onOpenChange('rate')}
        align="center"
        ariaLabel={t('chat.usageSessionDetails')}
        header={<span className="font-medium">{t('chat.usageSessionTitle')}</span>}
        trigger={
          <button
            type="button"
            className="composer-metrics-rate inline-flex items-center gap-2.5 px-2 py-1 rounded-[var(--radius-tag)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color] duration-[var(--duration-micro)]"
            title={t('chat.usageSessionHint')}
          >
            <span className="inline-flex items-center gap-1">
              <span className="composer-rate-bars" data-streaming={streaming} aria-hidden="true">
                {[0.45, 0.8, 0.6, 1].map((scale) => (
                  <i key={scale} style={{ '--rate-scale': scale } as React.CSSProperties} />
                ))}
              </span>
              <span className="text-[var(--text-secondary)]">{rateText}</span>
            </span>
            <span aria-hidden="true" className="opacity-40">
              ·
            </span>
            <span>
              {t('chat.usageTotal')} <span className="text-[var(--text-secondary)]">{totalText}</span>
            </span>
            <span aria-hidden="true" className="opacity-40">
              ·
            </span>
            <span>
              {t('chat.usageCacheHit')}{' '}
              <span style={{ color: cacheTone(allSummary.cacheRate) }}>{cacheRateText}</span>
            </span>
          </button>
        }
      >
        <div className="space-y-3 text-[length:var(--fs-xs)]">

          <div className="flex items-end justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[var(--text-muted)]">{t('chat.usageTokenTotal')}</div>
              <div className="font-[family-name:var(--font-mono)] text-[length:var(--fs-lg)] font-semibold leading-[var(--lh-tight)] text-[var(--text-primary)]">
                {formatCount(allSummary.grandTotalTokens)}
              </div>
            </div>
            <div className="shrink-0 text-right">
              <div className="text-[var(--text-muted)]">{t('chat.usageCacheHit')}</div>
              <div
                className="font-[family-name:var(--font-mono)] text-[length:var(--fs-md)] font-semibold leading-[var(--lh-tight)]"
                style={{ color: cacheTone(allSummary.cacheRate) }}
              >
                {cacheRateText}
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <ProportionBar
              segments={usageSegments}
              ariaLabel={t('chat.usageBreakdown', { cache: formatCount(cacheRead), fresh: formatCount(uncachedInput), output: formatCount(outputTokens) })}
            />
            <Legend segments={usageSegments} />
          </div>

          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 py-2 border-y border-[var(--border-hairline)]">
            <DetailRow label={t('chat.usageMainInput')} value={formatCount(usage?.total.inputTokens)} />
            <DetailRow label={t('chat.usageReasoning')} value={formatCount(usage?.total.reasoningTokens)} />
            <DetailRow label={t('chat.usageMainSpeed')} value={formatRate(usage?.averageMainTokensPerSecond)} />
          </div>

          <div className="space-y-1">
            <div className="font-medium text-[var(--text-secondary)]">{t('chat.usageCallSources')}</div>
            <div className="flex justify-between text-[var(--text-muted)]">
              <span>{t('chat.usageMainCalls', { count: formatCount(usage?.main.callCount) })}</span>
              <span className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                {formatCount(usage?.main.totalTokens)}
              </span>
            </div>
            <div className="flex justify-between text-[var(--text-muted)]">
              <span>{t('chat.usageAuxiliaryCalls', { count: formatCount(usage?.auxiliary.callCount) })}</span>
              <span className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                {formatCount(usage?.auxiliary.totalTokens)}
              </span>
            </div>
            {subagents && (subagents.items.length > 0 || allSummary.subagentTokens > 0) ? (
              <div className="space-y-0.5 pt-1 border-t border-[var(--border-hairline)]">
                <div className="flex justify-between text-[var(--text-secondary)]">
                  <span>{t('chat.usageSubagentsCount', { count: subagents.items.length })}</span>
                  <span className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                    {formatCount(allSummary.subagentTokens)}
                  </span>
                </div>
                {subagents.items.map((item) => (
                  <div
                    key={item.runId}
                    className="flex justify-between pl-2 text-[var(--text-muted)]"
                  >
                    <span className="truncate">
                      {item.agentName} · {t(item.tier === 'persistent' ? 'chat.usageSpecialist' : 'chat.usageTemporaryAgent')}
                    </span>
                    <span className="font-[family-name:var(--font-mono)] shrink-0 text-[var(--text-secondary)]">
                      {formatCount(item.totalTokens)}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
            {team && team.memberUsage.length > 0 ? (
              <div className="space-y-0.5 pt-1 border-t border-[var(--border-hairline)]">
                <div className="flex justify-between text-[var(--text-secondary)]">
                  <span title={allSummary.teamExtraMembers.length < team.memberUsage.length ? t('chat.usageCoordinatorIncluded') : undefined}>
                    {t('chat.usageTeamMembersCount', { count: allSummary.teamExtraMembers.length })}
                  </span>
                  <span className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                    {formatCount(allSummary.teamExtraTokens)}
                  </span>
                </div>
                {allSummary.teamExtraMembers.map((member) => (
                  <div
                    key={member.memberId}
                    className="flex justify-between pl-2 text-[var(--text-muted)]"
                  >
                    <span className="truncate">
                      {member.role === 'coordinator' ? t('chat.usageCoordinatorName') : member.memberName} · {t(TEAM_ROLE_KEYS[member.role])}
                    </span>
                    <span className="font-[family-name:var(--font-mono)] shrink-0 text-[var(--text-secondary)]">
                      {formatCount(member.totalTokens)}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          {turnEntries.length > 0 ? (
            <div className="space-y-1 pt-1 border-t border-[var(--border-hairline)]">
              <div className="font-medium text-[var(--text-secondary)]">{t('chat.usageByTurn')}</div>
              <div className="max-h-32 overflow-y-auto thin-scrollbar space-y-0.5 pr-1">
                {turnEntries.map(([turnId, totals], idx) => {
                  const share = shares[idx] ?? 0;
                  return (
                    <div key={turnId} className="relative flex items-center justify-between gap-2 rounded-[var(--radius-badge)] px-1.5 py-0.5">
                      <span
                        aria-hidden="true"
                        className="absolute inset-y-0 left-0 rounded-[var(--radius-badge)] origin-left bg-[var(--bg-active)] transition-transform duration-[var(--duration-micro)]"
                        style={{ width: '100%', transform: `scaleX(${share})` }}
                      />
                      <span className="relative text-[var(--text-muted)] truncate">{t('chat.usageTurn', { index: idx + 1 })}</span>
                      <span className="relative font-[family-name:var(--font-mono)] shrink-0">
                        <span className="text-[var(--text-muted)]">{t('chat.usageInputCompact', { input: formatCompactCount(totals.inputTokens) })}</span>
                        <span className="text-[var(--text-muted)]"> / </span>
                        <span className="text-[var(--text-primary)]">{t('chat.usageOutputCompact', { output: formatCompactCount(totals.outputTokens) })}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
          {subagents && subagents.items.length > 0 ? (
            <div className="border-t border-[var(--border-hairline)] pt-2"><SubagentUsagePanel subagents={subagents} /></div>
          ) : null}
          {team && team.memberUsage.length > 0 ? (
            <div className="border-t border-[var(--border-hairline)] pt-2"><TeamUsagePanel team={team} /></div>
          ) : null}
        </div>
      </TwinRailPopover>
      </div>

      <div className="composer-metrics-seg" data-metrics-seg="context">

      <TwinRailPopover
        open={controller.isOpen('context')}
        onOpenChange={setContextPopoverOpen}
        align="center"
        ariaLabel={t('chat.usageContextDetails')}
        header={<span className="font-medium">{t('chat.usageContextUsage')}</span>}
        trigger={
          <button
            type="button"
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-[var(--radius-tag)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color] duration-[var(--duration-micro)]"
            title={t('chat.usageContextHint')}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 18 18"
              className="-rotate-90 shrink-0"
              aria-hidden="true"
            >
              <circle
                cx="9"
                cy="9"
                r={radius}
                fill="none"
                stroke="var(--border-strong)"
                strokeWidth="2.2"
              />
              {ratio !== null ? (
                <circle
                  cx="9"
                  cy="9"
                  r={radius}
                  fill="none"
                  stroke={ringColor}
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                />
              ) : null}
            </svg>
            <span>
              <span className="composer-metrics-context-label">{t('chat.usageContext')}{' '}</span><span style={{ color: ringColor }}>{pctLabel}</span>
            </span>
            {compactionLabel ? (
              <span
                className="composer-metrics-dot"
                data-compaction-status="true"
                aria-label={compactionLabel}
                title={compactionLabel}
              />
            ) : null}
          </button>
        }
      >
        {/* 底部安全留白：浮层贴着输入台正文上沿，「去设置」不能被视口底边裁掉。 */}
        <div className="space-y-2.5 pb-2.5 text-[length:var(--fs-xs)]">
          {compaction && compactionLabel ? (
            <div
              data-context-compaction-card="true"
              className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[var(--text-secondary)]"
            >
              {compaction.prunedToolCount > 0 ? (
                <div className="text-[var(--text-primary)]">{t('chat.usageCompactPruned', { count: compaction.prunedToolCount })}</div>
              ) : null}
              {compaction.shadowReady || compaction.shadowPending ? (
                <div className="text-[var(--text-primary)]">{compactionLabel}</div>
              ) : null}
              <span className="ml-1 text-[var(--text-muted)]">{t('chat.twinRailCompactionHint')}</span>
            </div>
          ) : null}

          <div className="flex items-end justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[var(--text-muted)]">{t('chat.usageContextUtilization')}</div>
              <div
                className="font-[family-name:var(--font-mono)] text-[length:var(--fs-lg)] font-semibold leading-[var(--lh-tight)]"
                style={{ color: ringColor }}
              >
                {pctLabel}
              </div>
            </div>
            <div
              className="min-w-0 shrink text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)] truncate"
              title={cw?.modelId ?? undefined}
            >
              {cw?.modelId ?? '—'}
            </div>
          </div>

          <ProportionBar
            segments={[
              { key: 'used', label: t('chat.usageContextUsed'), value: clampedRatio, color: ringColor },
              { key: 'free', label: t('chat.usageContextFree'), value: Math.max(0, 1 - clampedRatio), color: 'transparent' },
            ]}
            total={1}
            ariaLabel={t('chat.usageContextWindow', { percent: pctLabel, used: formatCount(cw?.usedTokens), max: formatCount(cw?.maxTokens) })}
          />

          <div className="space-y-1.5 pt-1 border-t border-[var(--border-hairline)]">
            <div className="text-[var(--text-secondary)]">{t('chat.usageContextBreakdownTitle')}</div>
            <ProportionBar
              segments={ctxSegments}
              ariaLabel={t('chat.usageContextBreakdown', { cache: formatCount(ctxCache), fresh: formatCount(ctxFresh) })}
            />
            <Legend segments={ctxSegments} />
          </div>

          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 pt-2 border-t border-[var(--border-hairline)]">
            <DetailRow label={t('chat.usageContextUsedCapacity')} value={formatCount(cw?.usedTokens)} />
            <DetailRow label={t('chat.usageContextLimit')} value={formatCount(cw?.maxTokens)} />
          </div>

          {sessionId ? (
            <ContextXrayPanel
              sessionId={sessionId}
              refreshKey={usage ? `${usage.total.callCount}:${usage.contextWindow.usedTokens ?? 0}:${compaction?.prunedToolCount ?? 0}` : 0}
              onOpenSettings={
                onOpenSettings
                  ? (section) => {
                      setContextPopoverOpen(false);
                      onOpenSettings(section);
                    }
                  : undefined
              }
            />
          ) : null}
        </div>
      </TwinRailPopover>
      </div>

      {hardwareSlot ? (
        <div className="composer-metrics-seg" data-metrics-seg="hardware">
          <TwinRailPopoverContext.Provider value={controller}>{hardwareSlot}</TwinRailPopoverContext.Provider>
        </div>
      ) : null}
    </div>
  );
};
