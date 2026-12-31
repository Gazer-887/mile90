import { useI18n } from '@renderer/i18n';
import { t } from '@shared/i18n/index.js';
import React from 'react';
import { Bot, Check, Clock, TriangleAlert } from 'lucide-react';
import type { TeamMemberRole } from '@shared/contracts';
// 团队界面的局部样式（徽章六态动画/抽屉滑出/沙箱 iframe 尺寸）。
// 挂在徽章这个**唯一视觉基元**上而不是 main.tsx：看板、胶囊、常驻面板都必然用到徽章，
// 所以只要团队 UI 被加载，样式一定在；删掉整个 team 目录也不在应用壳留残渣。
import './team.css';
import { useTeamReducedMotion } from './team-motion';
import {
  TEAM_ROLE_LABELS,
  TEAM_ROLE_TONE,
  TEAM_STATE_LABELS,
  type TeamDisplayState,
} from './team-view-model';

/**
 * 成员徽章：Lucide `Bot` 方形机器人（既定选型，不引第二套图标、不用 emoji）。
 *
 * 为什么统一机器人形而不是首字/头像：成员是**同一类东西**，靠名字区分才是稳定的；
 * 首字在中文名里往往撞（小研/小码），emoji 又会引入各自的语感。角色辨识交给描边颜色
 * + 角色词，状态交给角标——这两件事都不依赖徽章内部的字形。
 *
 * 状态只用**角标**表达（! / 时钟 / ✓ / 断点 / 叹号）而不是换图标：
 * 换主体图形会让同一成员在不同时刻看起来像两个不同的人。
 */
export interface TeamBadgeProps {
  role: TeamMemberRole;
  state: TeamDisplayState;
  /** 18 = 胶囊内 / 26 = 花名册与团队卡 / 30 = 看板头部。 */
  size?: number;
  /** 名字：悬停提示与无障碍名称都要它。 */
  name: string;
  /** 有「等你拍板」的成员时，成员抽屉图标上点小黄点用。 */
  className?: string;
  /**
   * 是否挂动画元素。缺省跟随 `TeamReducedMotionProvider`（全局偏好），
   * 只有需要强制静止的场合（如归档区）才显式传 false。
   */
  animate?: boolean;
}

const STATE_SUFFIX: Partial<Record<TeamDisplayState, string>> = {
  get 'needs-you'() { return t('team.badgeNeedsDecision'); },
  get 'waiting-peer'() { return t('team.badgeWaitingForReply'); },
  get parked() { return t('team.badgeParked'); },
  get done() { return t('team.stateDone'); },
  get stopped() { return t('team.stateStopped'); },
  get failed() { return t('team.stateFailed'); },
  get archived() { return t('team.stateArchived'); },
};

/** 角标几何：跟尺寸走，18px 徽章上仍要认得清。 */
function cornerSize(size: number): number {
  return size <= 18 ? 11 : size <= 26 ? 12 : 13;
}

export const TeamBadge: React.FC<TeamBadgeProps> = ({
  role,
  state,
  size = 26,
  name,
  className = '',
  animate,
}) => {
  useI18n();
  const motionAllowed = useTeamReducedMotion();
  const animated = animate ?? !motionAllowed;
  const tone = TEAM_ROLE_TONE[role];
  const corner = cornerSize(size);
  const boxStyle: React.CSSProperties = {
    width: size,
    height: size,
    borderRadius: 5,
    borderColor: tone,
    color: tone,
    // 睡下/已归档用透明度降噪：它们在轴上存在，但不该抢注意力。
    opacity: state === 'parked' ? 0.45 : state === 'archived' ? 0.4 : 1,
    // 出错用实心描边（不只靠颜色），断网般的红描边在缩略尺寸下也看得见。
    borderWidth: state === 'failed' ? 2 : 1.5,
  };
  const label = `${name} · ${TEAM_ROLE_LABELS[role]} · ${TEAM_STATE_LABELS[state]}`;

  const cornerNode = (() => {
    if (state === 'needs-you') {
      return (
        <span
          aria-hidden="true"
          className={animated ? 'team-badge-corner team-badge-corner--ask team-badge-alert' : 'team-badge-corner team-badge-corner--ask'}
          style={{ width: corner, height: corner, fontSize: Math.round(corner * 0.74) }}
        >
          !
        </span>
      );
    }
    if (state === 'waiting-peer') {
      return (
        <span
          aria-hidden="true"
          className="team-badge-corner team-badge-corner--peer"
          style={{ width: corner, height: corner }}
        >
          <Clock style={{ width: corner - 3, height: corner - 3 }} strokeWidth={2.4} />
        </span>
      );
    }
    if (state === 'done') {
      return (
        <span
          aria-hidden="true"
          className="team-badge-corner team-badge-corner--success"
          style={{ width: corner, height: corner }}
        >
          <Check style={{ width: corner - 3, height: corner - 3 }} strokeWidth={3} />
        </span>
      );
    }
    if (state === 'stopped') {
      return (
        <span
          aria-hidden="true"
          className="team-badge-corner team-badge-corner--stop"
          style={{ width: corner, height: corner }}
        >
          <span
            className="team-badge-stop-mark"
            style={{ width: Math.round(corner * 0.42), height: 2 }}
          />
        </span>
      );
    }
    if (state === 'failed') {
      return (
        <span
          aria-hidden="true"
          className="team-badge-corner team-badge-corner--danger"
          style={{ width: corner, height: corner }}
        >
          <TriangleAlert style={{ width: corner - 4, height: corner - 4 }} strokeWidth={2.6} />
        </span>
      );
    }
    return null;
  })();

  return (
    <span
      role="img"
      aria-label={label}
      title={`${label}${STATE_SUFFIX[state] ? ` · ${STATE_SUFFIX[state]}` : ''}`}
      data-team-badge={state}
      data-role={role}
      className={['team-badge relative inline-flex shrink-0 items-center justify-center', className]
        .filter(Boolean)
        .join(' ')}
      style={boxStyle}
    >
      {state === 'working' && animated ? <span aria-hidden="true" className="team-badge-breathe" /> : null}
      {state === 'needs-you' && animated ? <span aria-hidden="true" className="team-badge-hop" /> : null}
      <Bot style={{ width: Math.round(size * 0.62), height: Math.round(size * 0.62) }} strokeWidth={2} aria-hidden="true" />
      {cornerNode}
    </span>
  );
};

/** 溢出的成员：`+2` 计数徽（虚线描边，明确表示「还有，但没画」）。 */
export const TeamBadgeOverflow: React.FC<{ count: number; size?: number; names?: string[] }> = ({
  count,
  size = 18,
  names = [],
}) => {
  const { locale } = useI18n();
  const label = t('team.overflowMembers', { count });
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-[5px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] font-[family-name:var(--font-mono)] text-[var(--text-muted)]"
      style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.5)) }}
      title={names.length > 0 ? t('team.overflowMembersNamed', { count, names: new Intl.ListFormat(locale).format(names) }) : label}
      aria-label={label}
      data-team-badge-overflow={count}
    >
      {`+${count}`}
    </span>
  );
};

/**
 * 徽章串：一排徽章 + 溢出计数。
 * 溢出数只报**没画出来的**（不是全队人数），否则「3 个徽章 + +4」会和「5 人团队」打架。
 */
export const TeamBadgeRow: React.FC<{
  badges: ReadonlyArray<{ memberId: string; name: string; role: TeamMemberRole; state: TeamDisplayState }>;
  overflow: number | null;
  overflowNames?: string[];
  size?: number;
  className?: string;
}> = ({ badges, overflow, overflowNames = [], size = 26, className = '' }) => (
  <span className={['inline-flex items-center gap-[5px]', className].filter(Boolean).join(' ')}>
    {badges.map((badge) => (
      <TeamBadge
        key={badge.memberId}
        role={badge.role}
        state={badge.state}
        size={size}
        name={badge.name}
      />
    ))}
    {overflow !== null && overflow > 0 ? (
      <TeamBadgeOverflow count={overflow} size={size} names={overflowNames} />
    ) : null}
  </span>
);