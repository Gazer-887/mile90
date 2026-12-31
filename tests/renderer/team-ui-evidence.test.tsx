import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import { TeamBoardView } from '../../src/renderer/src/components/team/TeamBoardView';
import { TeamBadge } from '../../src/renderer/src/components/team/team-badge';
import { ApprovalDrawer } from '../../src/renderer/src/components/team/TeamApprovalDrawer';
import { fromTeamPendingApproval } from '../../src/renderer/src/components/team/team-approvals';
import {
  TEAM_ROLE_LABELS,
  TEAM_STATE_LABELS,
} from '../../src/renderer/src/components/team/team-view-model';
import { TeamCard } from '../../src/renderer/src/components/chat/WorkspacePanel';
import { ComposerTwinRail } from '../../src/renderer/src/components/chat/ComposerTwinRail';
import type {
  BoardMessage,
  MemberUsage,
  Session,
  Team,
  TeamChannel,
  TeamMember,
  TeamPendingApproval,
  TeamStatus,
  TeamView,
} from '../../src/shared/contracts';
import type { TeamSnapshot } from '../../src/renderer/src/components/team/team-store';

/**
 * 团队 UI 证据渲染（真组件 SSR + **真构建产物 CSS**）。
 *
 * 为什么不是手写替身 HTML：替身只能证明「我想让它长这样」。
 * 这里用真实的 TeamBoardView / ComposerTwinRail / TeamCard 渲染，
 * 再把 `out/renderer/assets/index-*.css` 挂进页面——截图就是用户会看到的东西。
 *
 * 产物落 `evidence/m4-team-ui/`，由 scripts/probe 用真 Electron 打开截图。
 */

const OUT_DIR = process.env.JIUSHILILU_TEAM_EVIDENCE_DIR ?? path.join(process.cwd(), 'evidence', 'm4-team-ui');
const nowIso = '2026-11-21T06:00:00.000Z';

const team: Team = {
  id: 'team_1',
  coordinatorSessionId: 'sess_main',
  title: '前端攻坚组',
  teamReadonly: false,
  createdAt: nowIso,
  archivedAt: null,
};

function member(
  id: string,
  name: string,
  role: TeamMember['role'],
  state: TeamMember['state'],
  extra: Partial<TeamMember> = {},
): TeamMember {
  return {
    id,
    teamId: team.id,
    name,
    role,
    sessionId: `sess_${id}`,
    modelId: null,
    enableWrite: role === 'executor',
    enableMcp: false,
    enableSubagent: false,
    workspaceMode: 'inherit',
    workspacePath: 'C:/workspace/mile90',
    spawnedByMemberId: null,
    state,
    createdAt: nowIso,
    ...extra,
  };
}

const members: TeamMember[] = [
  member('m_coord', 'coordinator', 'coordinator', 'working'),
  member('m_yan', '小研', 'executor', 'working', {
    modelId: 'deepseek-chat',
    workspaceMode: 'share',
    workspacePath: 'C:/mock-data/Mile90TeamWorkspaces/team_1/小研',
  }),
  member('m_ma', '小码', 'executor', 'waiting', {
    modelId: 'deepseek-reasoner',
    workspaceMode: 'branch',
    workspacePath: 'C:/mock-data/Mile90TeamWorkspaces/team_1/小码',
  }),
  member('m_shen', '小审', 'verifier', 'working', {
    enableWrite: false,
    workspaceMode: 'branch',
    workspacePath: 'C:/mock-data/Mile90TeamWorkspaces/team_1/小审',
  }),
  member('m_narr', '叙述者', 'narrator', 'waiting'),
  member('m_mon', '监哨', 'monitor', 'waiting'),
];

const channels: TeamChannel[] = [
  { teamId: team.id, name: 'main', members: [], createdBy: 'coordinator', createdAt: nowIso },
  { teamId: team.id, name: '前端', members: ['小研'], createdBy: 'coordinator', createdAt: nowIso },
];

function msg(
  seq: number,
  sender: string,
  text: string,
  extra: Partial<BoardMessage> = {},
): BoardMessage {
  return {
    seq,
    teamId: team.id,
    sender,
    text,
    mentions: [],
    channel: 'main',
    kind: 'post',
    dmTo: null,
    createdAt: nowIso,
    ...extra,
  };
}

// 用真实场景的留言：它决定六态派生，也决定界面上的角标——造数据等于造假证据。
const messages: BoardMessage[] = [
  msg(
    41,
    'coordinator',
    '分工：小研负责工具组按角色裁剪，小码负责数据层收口。写权划分：executor.ts 归小研，sqlite-storage.ts 归小码，不要越界。',
    { mentions: ['小研', '小码'] },
  ),
  msg(
    42,
    '小码',
    '数据层 v16 七张表已落地，克隆库演练通过：完整性检查 ok，外键 0，业务表行数全等。我收口了，先睡下。',
    { mentions: ['coordinator'] },
  ),
  msg(43, 'system', '小码 已睡下（不消耗）', { kind: 'system' }),
  msg(
    44,
    '小研',
    '工具面裁剪完成，复核员现在拿不到写文件与跑命令工具。麻烦复核审批闸是否仍按会话挡位走。',
    { mentions: ['小审'] },
  ),
  msg(
    45,
    '小审',
    '复核发现：小研与小码都动了 executor.ts 的同一段。我只有只读权限，无法判定合并顺序，需要用户拍板。',
    { mentions: ['coordinator'] },
  ),
  msg(
    46,
    'coordinator',
    '收到，已向用户发起提问卡（来自小审）。得到答复前两位都不要继续改 executor.ts。',
    { mentions: ['all'] },
  ),
  msg(47, 'system', '叙述者已更新摘要（截至 #46）', { kind: 'system' }),
];

const memberUsage: MemberUsage[] = [
  {
    memberId: 'm_coord', memberName: 'coordinator', role: 'coordinator', sessionId: 'sess_m_coord',
    callCount: 12, inputTokens: 88_000, uncachedInputTokens: 32_000, outputTokens: 15_000,
    cacheReadTokens: 56_000, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 103_000,
  },
  {
    memberId: 'm_yan', memberName: '小研', role: 'executor', sessionId: 'sess_m_yan',
    callCount: 9, inputTokens: 52_000, uncachedInputTokens: 20_000, outputTokens: 11_000,
    cacheReadTokens: 32_000, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 63_000,
  },
  {
    memberId: 'm_ma', memberName: '小码', role: 'executor', sessionId: 'sess_m_ma',
    callCount: 7, inputTokens: 44_000, uncachedInputTokens: 18_000, outputTokens: 9_000,
    cacheReadTokens: 26_000, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 53_000,
  },
  {
    memberId: 'm_shen', memberName: '小审', role: 'verifier', sessionId: 'sess_m_shen',
    callCount: 5, inputTokens: 26_000, uncachedInputTokens: 11_000, outputTokens: 5_000,
    cacheReadTokens: 15_000, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 31_000,
  },
  {
    memberId: 'm_narr', memberName: '叙述者', role: 'narrator', sessionId: 'sess_m_narr',
    callCount: 3, inputTokens: 14_000, uncachedInputTokens: 6_000, outputTokens: 3_000,
    cacheReadTokens: 8_000, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 17_000,
  },
];

const status: TeamStatus = {
  team,
  members,
  channels,
  boardHeadSeq: 47,
  memberUsage,
  totalUsage: {
    inputTokens: 224_000, outputTokens: 43_000, cacheReadTokens: 137_000,
    cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 267_000,
  } as TeamStatus['totalUsage'],
};

const view: TeamView = {
  teamId: team.id,
  viewJson: JSON.stringify({
    headline: '正在按角色裁剪工具组；数据层与内核已完成，小审在等你定合并顺序。',
    phase: '阶段 3/5',
    asOfSeq: 47,
    tasks: [
      { title: '数据层 v16', state: 'done', body: '七张新表落地，克隆库演练通过，业务表零丢失。' },
      { title: '工具组与权限', state: 'run', body: '复核员只读已验证；审批闸继承正在补测试。' },
      { title: '副本合并口径', state: 'wait', body: '两名执行员改到同一文件，需要你定合并顺序。' },
      { title: '界面与看板', state: 'wait', body: '等工具组收口后开工，成员睡下不消耗。' },
    ],
    risks: ['小研与小码都可能改到 executor.ts，建议协调员先划分写权。'],
  }),
  viewHtml:
    '<h3 style="margin:8px 0;font-size:14px">进度一览</h3><p style="font-size:13px;color:#4b5563">叙述者的自定义页（沙箱 iframe，CSP 限死外链）。</p>',
  prefsMd: null,
  asOfSeq: 47,
  updatedAt: nowIso,
};

const snapshot: TeamSnapshot = {
  phase: 'ready',
  error: null,
  team,
  status,
  messages,
  view,
  lastSeenSeq: 44,
  loadedAt: Date.now(),
};

const session: Session = {
  id: 'sess_main',
  title: 'M4 多 Agent 团队',
  projectId: null,
  workspaceRoot: 'C:/workspace/mile90',
  workMode: 'chat',
  permissionMode: 'ask',
  providerId: 'deepseek',
  modelId: 'deepseek-chat',
  activeTurnId: null,
  status: 'running',
  draftText: '',
  draftUpdatedAt: null,
  kind: 'main',
  parentSessionId: null,
  archivedAt: null,
  pinnedAt: null,
  starredAt: null,
  deletedAt: null,
  sectionId: null,
  createdAt: nowIso,
  updatedAt: nowIso,
};

const noop = () => undefined;
const closedRail = { isOpen: () => false, onOpenChange: () => noop };

// ---------------------------------------------------------------- 成员审批（P0-2）
// 用宿主聚合形状（TeamPendingApproval）造真数据，经 fromTeamPendingApproval 转成
// 渲染层形状——与真机走的是同一条转换路径，不是手搓一个假 request。
// actionType 是契约必填字段（#243 已落 2053811）：按类型自适应文案与风险排序都靠它。
function pendingApproval(
  overrides: Partial<TeamPendingApproval> & { memberId: string; memberName: string; approvalId: string },
): TeamPendingApproval {
  return {
    teamId: team.id,
    sessionId: `sess_${overrides.memberId}`,
    toolName: 'write_file',
    actionType: 'write',
    summary: '写入 src/core/team-service.ts（+12 行）',
    consequence: '会改动这个文件的内容。',
    isProtectedPath: false,
    isCrossWorkspace: false,
    sendsToModel: false,
    requestedAt: nowIso,
    expiresAt: '2026-11-21T06:02:00.000Z',
    state: 'pending',
    decision: null,
    ...overrides,
  };
}

const approvals = [
  fromTeamPendingApproval(
    pendingApproval({
      memberId: 'm_yan', memberName: '小研', approvalId: 'ap_1',
      toolName: 'write_file', actionType: 'write', summary: '写入 src/core/team-service.ts（+12 行）',
    }),
  ),
  fromTeamPendingApproval(
    pendingApproval({
      memberId: 'm_shen', memberName: '小审', approvalId: 'ap_2',
      toolName: 'read_file', actionType: 'crossWorkspace', summary: '读取小研副本里的 executor.ts',
      isCrossWorkspace: true, consequence: '目标在当前工作区之外。',
    }),
  ),
  fromTeamPendingApproval(
    pendingApproval({
      memberId: 'm_ma', memberName: '小码', approvalId: 'ap_3',
      toolName: 'run_command', actionType: 'exec', summary: '执行 git add -A && git commit',
      consequence: '命令会以当前用户身份运行。',
    }),
  ),
];
// 一条结果态（已批准）：证明卡片不凭空蒸发，转结论停留。
const settledApproval = {
  ...fromTeamPendingApproval(
    pendingApproval({
      memberId: 'm_yan', memberName: '小研', approvalId: 'ap_0',
      state: 'resolved', decision: 'approved',
    }),
  ),
  settledAt: Date.now(),
};

function buildCssHref(renderer = path.resolve('out', 'renderer')): string {
  const assets = path.join(renderer, 'assets');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  const links = [...html.matchAll(/<link\b(?=[^>]*\brel="stylesheet")[^>]*\bhref="\.\/assets\/(index-[\w-]+\.css)"/g)];
  if (links.length !== 1) throw new Error('构建入口未引用唯一的主样式');
  const css = path.join(assets, links[0]![1]!);
  const info = fs.lstatSync(css);
  if (!info.isFile() || !info.size) throw new Error('构建入口引用的主样式无效');
  return pathToFileURL(css).href;
}

interface Scene {
  file: string;
  title: string;
  note: string;
  body: string;
  width: number;
  theme: 'light' | 'dark';
}

// 测试跑两次要能覆盖到同一批页面（指纹变了也得对）：每个页面除了静态链接，
// 再带一段脚本在加载时按 `*.css` 重新定位当前构建产物——构建指纹一变，
// 静态链接就会 404，截图会变成「没有样式」，而那是最容易被误读成「设计不好」的假证据。
const CSS_RESOLVER = `
  window.__fixCss = () => {
    const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]'));
    for (const link of links) {
      if (link.dataset.probed === '1') continue;
      link.dataset.probed = '1';
      fetch(link.href).then((r) => { if (!r.ok) throw new Error('missing'); }).catch(() => {
        // 构建产物指纹变了：换用页面同目录的 resolve-css.txt 里记的当前文件名。
        return fetch('./resolve-css.txt').then((r) => (r.ok ? r.text() : '')).then((name) => {
          if (name && name.trim()) link.href = 'file:///' + name.trim();
        });
      });
    }
  };
`;

function page(scene: Scene): string {
  return `<!doctype html>
<html lang="zh-CN" data-theme="${scene.theme}">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="${buildCssHref()}">
<script>${CSS_RESOLVER}window.addEventListener('DOMContentLoaded', () => window.__fixCss());</script>
<style>
  html, body { margin:0; padding:0; background: var(--bg-canvas); color: var(--text-primary); }
  body { font-family: var(--font-sans); }
  .wrap { width:${scene.width}px; padding:14px; box-sizing:border-box; }
  .label { font-size:12px; color:var(--text-muted); margin:0 0 8px; line-height:1.5; }
  .label b { color: var(--text-secondary); font-weight:600; }
</style>
</head>
<body><div class="wrap">
  <p class="label"><b>${scene.title}</b><br>${scene.note}</p>
  ${scene.body}
</div></body></html>`;
}

function scenes(): Scene[] {
  const badgeStates = (
    <div className="flex flex-wrap items-center gap-3">
      <TeamBadge role="coordinator" state="working" size={30} name="协调员" />
      <TeamBadge role="executor" state="working" size={26} name="小研" />
      <TeamBadge role="verifier" state="needs-you" size={26} name="小审" />
      <TeamBadge role="executor" state="waiting-peer" size={26} name="小码" />
      <TeamBadge role="executor" state="parked" size={26} name="小码" />
      <TeamBadge role="executor" state="done" size={26} name="小研" />
      <TeamBadge role="executor" state="stopped" size={26} name="小码" />
      <TeamBadge role="executor" state="failed" size={26} name="小研" />
      <TeamBadge role="narrator" state="working" size={26} name="叙述者" />
      <TeamBadge role="executor" state="archived" size={26} name="已终止" />
    </div>
  );

  const capsule = (
    <div className="max-w-[340px] rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)]">
      {/* 浮层正文在 SSR 里不挂载（Radix 只在 open 时渲染），所以这里直接渲染真团队卡。 */}
      <TeamCard
        team={team}
        status={status}
        messages={messages}
        busy={null}
        onOpenBoard={noop}
        onStopAll={noop}
        onToggleReadonly={noop}
        onDisband={noop}
      />
    </div>
  );

  // 带成员审批的团队卡（P0-2）：团队卡下方直接给批准/拒绝行。
  const capsuleWithApprovals = (
    <div className="max-w-[340px] rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)]">
      <TeamCard
        team={team}
        status={status}
        messages={messages}
        busy={null}
        onOpenBoard={noop}
        onStopAll={noop}
        onToggleReadonly={noop}
        onDisband={noop}
        approvals={[...approvals, settledApproval]}
        onRespondApproval={noop}
        approvalBusyId={null}
      />
    </div>
  );

  const capsuleTrigger = (
    <div style={{ width: 560 }}>
      <ComposerTwinRail
        sessionStatus="running"
        teamMembers={members.length}
        pendingApprovals={1}
        controller={closedRail}
      />
      {capsuleWithApprovals}
    </div>
  );

  const board = (
    <div style={{ height: 780 }}>
      <TeamBoardView
        sessionId={session.id}
        snapshot={snapshot}
        modelOptions={[
          { id: 'deepseek-chat', label: 'DeepSeek Chat' },
          { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
        ]}
        onCreateTeam={noop}
        onToggleSystemMember={noop}
        systemSwitches={{ narrator: true, monitor: false }}
      />
    </div>
  );

  const membersTabBoard = (
    <div style={{ height: 780 }}>
      <TeamBoardView
        sessionId={session.id}
        snapshot={snapshot}
        modelOptions={[
          { id: 'deepseek-chat', label: 'DeepSeek Chat' },
          { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
        ]}
        initialTab="members"
      />
    </div>
  );

  const emptyBoard = (
    <div style={{ height: 480 }}>
      <TeamBoardView
        sessionId={session.id}
        snapshot={{ ...snapshot, phase: 'empty', team: null, status: null, messages: [], view: null }}
        modelOptions={[]}
        onCreateTeam={noop}
      />
    </div>
  );

  const narrow = (
    <div className="space-y-3">
      <div style={{ height: 430 }}>
        <TeamBoardView
          sessionId={session.id}
          snapshot={snapshot}
          modelOptions={[]}
          onCreateTeam={noop}
        />
      </div>
      {/* 容器查询与输入台同宽，由证据页布局引擎计算。 */}
      <div className="composer-assembly" style={{ width: 280 }}>
        <ComposerTwinRail
          sessionStatus="running"
          teamMembers={members.length}
          pendingApprovals={1}
          controller={closedRail}
        />
      </div>
      <div>{capsule}</div>
    </div>
  );

  // 审批页（P0-2）：真组件渲染待决清单 + 一条结果态，按危险度排序。
  const approvalDrawer = (
    <div style={{ height: 620 }} className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)]">
      <ApprovalDrawer
        approvals={[...approvals, settledApproval]}
        members={members}
        messages={messages}
        onRefresh={noop}
        onShowMember={noop}
      />
    </div>
  );

  // 原始数据页（U2）：三个页签必须是中文「成员/留言板/总览」，不是英文 key。
  const rawTabOpen = (
    <div style={{ height: 480 }}>
      <TeamBoardView
        sessionId={session.id}
        snapshot={snapshot}
        modelOptions={[]}
        onCreateTeam={noop}
        initialTab="raw"
      />
    </div>
  );

  return [
    {
      file: 'team-01-badges-light.html',
      title: '① 徽章八态（30 / 26px）',
      note: '角色语义色描边 + 角标：! 等你拍板 / 时钟 等队友 / ✓ 已交付 / 断点 已停下 / 叹号 出错；睡下与归档降透明。',
      body: renderToString(badgeStates),
      width: 520,
      theme: 'light',
    },
    {
      file: 'team-02-capsule-light.html',
      title: '② 状态胶囊（宽容器：徽章串 + 摘要 + diff）',
      note: '上：胶囊收起态（≤300px，含徽章串/摘要/diff）。下：浮层团队卡两行。',
      body: renderToString(
        <div className="space-y-4">
          {capsuleTrigger}
          {capsule}
        </div>,
      ),
      width: 640,
      theme: 'light',
    },
    {
      file: 'team-03-members-light.html',
      title: '③ 团队成员页（v3 分组卡片）',
      note: '协调员置顶 + 工作中/待命/已归档分组 + 搜索框 + 看会话实体按键。',
      body: renderToString(membersTabBoard),
      width: 800,
      theme: 'light',
    },
    {
      file: 'team-04-board-light.html',
      title: '④ 团队看板 v3（平级水平标签 + 留言板）',
      note: '单一清爽顶栏（无冗余关闭键/底部重复栏），760px 内容居中，默认展示留言板。',
      body: renderToString(board),
      width: 800,
      theme: 'light',
    },
    {
      file: 'team-05-empty-light.html',
      title: '⑤ 空态（无队也能开页签）',
      note: '组建团队（主按键）+「正在留意团队出现」，不留白屏也不假装有队。',
      body: renderToString(emptyBoard),
      width: 520,
      theme: 'light',
    },
    {
      file: 'team-06-board-dark.html',
      title: '④ 团队看板（深色）',
      note: '同一份组件与令牌，深色下徽章描边、状态点与卡片层次仍成立。',
      body: renderToString(board),
      width: 540,
      theme: 'dark',
    },
    {
      file: 'team-07-capsule-dark.html',
      title: '② 状态胶囊（深色）',
      note: '深色令牌下徽章串与摘要的对比度，以及危险按键的红描边（不用实心红底）。',
      body: renderToString(
        <div className="space-y-4">
          {capsuleTrigger}
          {capsule}
        </div>,
      ),
      width: 640,
      theme: 'dark',
    },
    {
      file: 'team-08-narrow-320.html',
      title: '⑥ 窄窗 320px（容器查询口径）',
      note: '页面容器 320px：看板与留言流不得横向溢出。胶囊按**所在容器**判窄——本页容器 300px < 480 阈值，应回退 240 并把徽章串缩成计数徽 N·M。',
      body: renderToString(narrow),
      width: 320,
      theme: 'light',
    },
    {
      file: 'team-09-approvals-light.html',
      title: '⑦ 成员审批直达（P0-2，浅色）',
      note: '上：胶囊浮层团队卡下方的紧凑批准/拒绝行（含一条已批准结果态）。下：看板审批抽屉——按影响从大到小排，每条说清做什么/后果/风险，批准/拒绝实体键，结果态留痕不蒸发。',
      body: renderToString(
        <div className="space-y-4">
          {capsuleWithApprovals}
          {approvalDrawer}
        </div>,
      ),
      width: 420,
      theme: 'light',
    },
    {
      file: 'team-10-approvals-dark.html',
      title: '⑦ 成员审批直达（P0-2，深色）',
      note: '深色令牌下审批行的琥珀提示、批准主键与结果态对比度仍成立；危险/拒绝不用实心红底。',
      body: renderToString(
        <div className="space-y-4">
          {capsuleWithApprovals}
          {approvalDrawer}
        </div>,
      ),
      width: 420,
      theme: 'dark',
    },
    {
      file: 'team-12-raw-tab.html',
      title: '⑧ 原始数据页（U2 中文页签）',
      note: '三个页签必须是中文「成员 / 留言板 / 总览」，不是英文 key（members/board/view）。aria-pressed 仍正确，只读 JSON 可复制。',
      body: renderToString(rawTabOpen),
      width: 800,
      theme: 'light',
    },
  ];
}

describe('团队 UI 证据渲染', () => {
  it('只使用当前入口引用的样式，缺失或空文件不能回退到旧构建', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'css test-'));
    try {
      fs.mkdirSync(path.join(root, 'assets'));
      fs.writeFileSync(path.join(root, 'assets/index-a.css'), 'old');
      fs.writeFileSync(path.join(root, 'index.html'), '<link rel="stylesheet" crossorigin href="./assets/index-b.css">');
      const css = path.join(root, 'assets/index-b.css');
      expect(() => buildCssHref(root)).toThrow();
      fs.writeFileSync(css, '');
      expect(() => buildCssHref(root)).toThrow();
      fs.writeFileSync(css, 'current');
      expect(buildCssHref(root)).toBe(pathToFileURL(css).href);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('产出全部场景（真组件 + 真构建 CSS）', () => {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const list = scenes();
    for (const scene of list) {
      const html = page(scene);
      fs.writeFileSync(path.join(OUT_DIR, scene.file), html, 'utf8');
      // 自我校验：页面里必须有真实内容，不能是空壳（否则截图证明不了任何事）。
      // 徽章页只画徽章、不画队名，所以队名断言只对「有团队上下文」的场景生效。
      expect(html).toContain('data-theme=');
      expect(html.length).toBeGreaterThan(900);
      expect(html).toContain(buildCssHref());
      if (html.includes('data-twin-rail="true"')) {
        expect(html).toContain('data-twin-rail-item="team"');
        expect(html).toContain('data-twin-rail-pending="true"');
        expect(html).not.toContain('data-capsule-state=');
      }
      // 徽章页只画徽章、空态页故意没有队——两者都不该出现队名，其余的必须有。
      if (!scene.file.includes('badges') && !scene.file.includes('empty')) {
        expect(html, `${scene.file} 缺团队标题`).toContain('前端攻坚组');
      }
    }
    // 构建指纹变了也能对得上：页面脚本按这个清单重新定位当前构建产物 CSS。
    fs.writeFileSync(
      path.join(OUT_DIR, 'resolve-css.txt'),
      path.join(process.cwd(), 'out', 'renderer', 'assets', path.basename(buildCssHref()))
        .replace(/\\/g, '/'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(OUT_DIR, 'manifest.json'),
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          cssSource: buildCssHref(),
          scenes: list.map((scene) => ({
            file: scene.file,
            title: scene.title,
            width: scene.width,
            theme: scene.theme,
          })),
        },
        null,
        2,
      ),
      'utf8',
    );
    // 顺带把「文案纪律」在真渲染产物上再验一遍（源码门禁看的是代码，这里看的是输出）。
    const forbidden = ['Swarm', '金额', '费用', '成本', '计价', '租约'];
    for (const scene of list) {
      const html = page(scene);
      for (const word of forbidden) {
        expect(html.includes(word), `${scene.file} 渲染产物出现禁用词 ${word}`).toBe(false);
      }
    }
    // 角色名真在页面上（防止「渲染了但一个字没有」）。
    expect(page(list[0]!).includes(TEAM_ROLE_LABELS.executor)).toBe(true);
    expect(page(list[0]!).includes(TEAM_STATE_LABELS['needs-you'])).toBe(true);
  });
});
