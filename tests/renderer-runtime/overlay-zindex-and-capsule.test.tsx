import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import dialogSource from '../../src/renderer/src/components/ui/Dialog.tsx?raw';
import pickerSource from '../../src/renderer/src/components/chat/CollaborationPicker.tsx?raw';
import handoffSource from '../../src/renderer/src/components/chat/HandoffBanner.tsx?raw';
import attachmentPreviewSource from '../../src/renderer/src/components/chat/AttachmentPreview.tsx?raw';
import popoverSource from '../../src/renderer/src/components/ui/Popover.tsx?raw';
import modelPickerSource from '../../src/renderer/src/components/chat/ModelPicker.tsx?raw';
import dropdownMenuSource from '../../src/renderer/src/components/ui/DropdownMenu.tsx?raw';
import tooltipSource from '../../src/renderer/src/components/ui/Tooltip.tsx?raw';
import toastSource from '../../src/renderer/src/components/ui/Toast.tsx?raw';
import composerWorkBarSource from '../../src/renderer/src/components/chat/ComposerWorkBar.tsx?raw';
import composerSource from '../../src/renderer/src/components/chat/Composer.tsx?raw';
import approvalBannerSource from '../../src/renderer/src/components/chat/ApprovalBanner.tsx?raw';
import questionCardSource from '../../src/renderer/src/components/chat/QuestionCard.tsx?raw';
import { QuestionCard } from '../../src/renderer/src/components/chat/QuestionCard';
import {
  TOAST_DEFAULT_BOTTOM_INSET,
  resolveToastBottomInset,
} from '../../src/renderer/src/components/ui/Toast';
import settingsOverlaySource from '../../src/renderer/src/components/settings/SettingsOverlay.tsx?raw';
import workspacePanelSource from '../../src/renderer/src/components/chat/WorkspacePanel.tsx?raw';
import chatHeaderSource from '../../src/renderer/src/components/chat/ChatHeader.tsx?raw';
import { TeamCard } from '../../src/renderer/src/components/chat/WorkspacePanel';
import { StatusCapsuleSections } from '../../src/renderer/src/components/chat/StatusCapsuleSections';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index.js';
import type { BoardMessage, Team, TeamMember, TeamStatus } from '../../src/shared/contracts';

/**
 * 全站浮层 Z-Index 阶梯 & 状态胶囊团队卡回归（M4 收口）。
 *
 * 1. 源码门禁：验证全站浮层 Z-Index 严格单调递增，确保 DropdownMenu 不被 Popover/Dialog/SettingsOverlay 遮挡；
 * 2. 真渲染 TeamCard：2 人团队必须真画出 2 个 `data-team-badge`，且不出现 `data-team-badge-overflow`；
 * 3. 中栏常驻面板退场收口：菜单与 props 中不再保留「显示方式」「收起为胶囊」等废弃项，审批提示带成员名且 4500ms 自动消散。
 */

function extractZValues(source: string): number[] {
  const matches = [...source.matchAll(/\bz-(?:(\d+)|\[(\d+)\])/g)];
  return matches
    .map((m) => Number(m[1] ?? m[2]))
    .filter((n) => Number.isFinite(n));
}

const nowIso = '2026-11-21T12:00:00.000Z';

function makeMember(overrides: Partial<TeamMember> & { name: string }): TeamMember {
  return {
    id: `member_${overrides.name}`,
    teamId: 'team_1',
    role: 'executor',
    sessionId: `sess_${overrides.name}`,
    modelId: null,
    enableWrite: true,
    enableMcp: false,
    enableSubagent: false,
    workspaceMode: 'inherit',
    workspacePath: 'C:/workspace/mile90',
    spawnedByMemberId: null,
    state: 'working',
    createdAt: nowIso,
    ...overrides,
  };
}

describe('全站浮层 Z-Index 阶梯与状态胶囊团队卡回归', () => {
  it('全站浮层 Z-Index 严格单调递增：Settings(50) < Dialog(55) < AttachmentPreview(58/59) < Popover/ModelPicker(60) < Dropdown/ContextMenu(65) < Tooltip(70) < Toast(75)', () => {
    const settingsZ = extractZValues(settingsOverlaySource);
    const dialogZ = extractZValues(dialogSource);
    const previewZ = extractZValues(attachmentPreviewSource);
    const popoverZ = extractZValues(popoverSource);
    const modelPickerZ = extractZValues(modelPickerSource);
    const dropdownZ = extractZValues(dropdownMenuSource);
    const tooltipZ = extractZValues(tooltipSource);
    const toastZ = extractZValues(toastSource);

    expect(settingsZ).toContain(50);

    const defaultDialogZ = dialogZ.filter((value) => value === 55);
    expect(defaultDialogZ.length).toBeGreaterThanOrEqual(2);
    // 只提升从浮层打开的确认窗，默认对话框仍位于附件和 Popover 之下。
    expect(dialogZ.filter((value) => value !== 55)).toEqual([65, 66]);
    expect(dialogSource).toContain("abovePopover ? 'z-[65]' : 'z-[55]'");
    expect(dialogSource).toContain("abovePopover ? 'z-[66]' : 'z-[55]'");
    expect(65).toBeGreaterThan(popoverZ[0]!);
    expect(66).toBeLessThan(tooltipZ[0]!);

    // AttachmentPreview Overlay 58 / Content 59
    expect(previewZ).toEqual([58, 59]);

    // Popover & ModelPicker 均为 60
    expect(popoverZ).toEqual([60]);
    expect(modelPickerZ).toEqual([60]);

    // DropdownMenu 的 menuContentClass 覆盖 DropdownMenu / DropdownSub / ContextMenuContent / ContextMenuSub，且为 65
    expect(dropdownZ).toEqual([65]);
    expect(dropdownMenuSource).toContain('menuContentClass(size, className)');
    expect(dropdownMenuSource).toContain("menuContentClass(size, '')");
    expect(dropdownMenuSource).toContain("menuContentClass('default', '')");

    // Tooltip 70, Toast 75
    expect(tooltipZ).toEqual([70]);
    expect(toastZ).toEqual([75]);

    const ladder = [50, defaultDialogZ[0]!, previewZ[0]!, previewZ[1]!, popoverZ[0]!, dropdownZ[0]!, tooltipZ[0]!, toastZ[0]!];
    for (let i = 1; i < ladder.length; i += 1) {
      expect(ladder[i]).toBeGreaterThan(ladder[i - 1]!);
    }
  });

  it('TeamCard 真渲染（2 人团队）：成对画出 2 个 data-team-badge 且不存在 data-team-badge-overflow', () => {
    const team: Team = {
      id: 'team_1',
      coordinatorSessionId: 'sess_main',
      title: '双人协作组',
      teamReadonly: false,
      createdAt: nowIso,
      archivedAt: null,
    };
    const members: TeamMember[] = [
      makeMember({ name: 'coordinator', role: 'coordinator', state: 'working' }),
      makeMember({ name: '小研', role: 'executor', state: 'working' }),
    ];
    const status: TeamStatus = {
      team,
      members,
      channels: [],
      boardHeadSeq: 0,
      memberUsage: [],
      totalUsage: {
        callCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        cacheHitRate: null,
      },
    };
    const messages: BoardMessage[] = [];

    const html = renderToString(
      <TeamCard
        team={team}
        status={status}
        messages={messages}
        busy={null}
        onOpenBoard={() => undefined}
        onStopAll={() => undefined}
        onToggleReadonly={() => undefined}
        onDisband={() => undefined}
      />,
    );

    const badgeMatches = html.match(/data-team-badge=/g) ?? [];
    expect(badgeMatches.length).toBe(2);
    expect(html).not.toContain('data-team-badge-overflow');
    expect(html).toContain('双人协作组');
    expect(html).toContain('2 人');
  });

  it('TeamCard 菜单与胶囊/顶栏已彻底移除「显示方式」「收起为胶囊」及废弃 dock props，且保留 4500ms 审批提示自动消散', () => {
    // WorkspacePanel.tsx 内 TeamCard planCapsule 调用禁止窄窗折叠且宽幅 >= 480
    expect(workspacePanelSource).toContain('allowNarrowCollapse: false');
    expect(workspacePanelSource).toContain('containerWidth: 640');

    // 废弃菜单项与 props 彻底移除
    expect(workspacePanelSource).not.toContain('显示方式');
    expect(workspacePanelSource).not.toContain('收起为胶囊');
    expect(workspacePanelSource).not.toContain('teamDisplayMode');
    expect(workspacePanelSource).not.toContain('onSetTeamDisplayMode');
    expect(workspacePanelSource).not.toContain('teamDocked');
    expect(workspacePanelSource).not.toContain('onCollapseToCapsule');
    expect(chatHeaderSource).not.toContain('teamDisplayMode');
    expect(chatHeaderSource).not.toContain('onSetTeamDisplayMode');
    expect(chatHeaderSource).not.toContain('teamDocked');

    // 仅保留真实团队菜单操作
    expect(workspacePanelSource).toContain("title={t('team.teamReadonly')}");
    expect(workspacePanelSource).toContain("title={t('team.disbandTeam')}");

    // notice 4500ms 自动消散与审批提示带成员名
    expect(workspacePanelSource).toContain('setTimeout(() => setNotice(null), 4500)');
    expect(workspacePanelSource).toContain('clearTimeout(timer)');
    expect(workspacePanelSource).toContain("t('team.approvalRequestResult', { decision: actionLabel, name: approval.memberName })");
  });

  it('状态分组切换语言时保留折叠锚点，技能名称保持原文', () => {
    const initialLocale = getLocale();
    const renderSections = () => renderToString(
      <>
        <StatusCapsuleSections fileChanges={[]} messages={[]} usedSkills={['技能原名']} onOpenFileDiff={() => {}} />
        <StatusCapsuleSections fileChanges={[]} messages={[]} usedSkills={['另一个技能']} onOpenFileDiff={() => {}} />
      </>,
    );
    try {
      setActiveLocale('zh-CN');
      const zh = renderSections();
      setActiveLocale('en-US');
      const en = renderSections();
      const groupIds = (html: string) => Array.from(html.matchAll(/aria-controls="(capsule-section-used-skills-[^"]+)"/g), ([, id]) => id);
      const ids = groupIds(zh);
      expect(zh).toContain('已用技能');
      expect(en).toContain('Skills used');
      expect(en).toContain('技能原名');
      expect(en).toContain('另一个技能');
      expect(new Set(ids).size).toBe(2);
      expect(groupIds(en)).toEqual(ids);
      for (const id of ids) {
        expect(id).toMatch(/^capsule-section-used-skills-[a-zA-Z0-9_-]+$/);
        expect(en).toContain('id="' + id + '"');
      }
    } finally {
      setActiveLocale(initialLocale);
    }
  });

  it('Toast 底部避让实测输入台顶边：长高时不压住权限与模型选择器，无输入台时回落默认边距', () => {
    // 输入台顶边 700、视口 900 → 提示落在 900-700+12 = 212px 处，即输入台上方 12px。
    expect(resolveToastBottomInset(900, { top: 700, height: 200 })).toBe(212);
    // 输入台长高（附件区 + 队列区 + 报错条）顶边上移到 500 → 避让同步抬高，不写死像素。
    expect(resolveToastBottomInset(900, { top: 500, height: 400 })).toBe(412);
    // 矮输入台不得把提示压到默认边距之下。
    expect(resolveToastBottomInset(900, { top: 860, height: 40 })).toBe(TOAST_DEFAULT_BOTTOM_INSET);
    // 无输入台（设置页等）/ 零尺寸 / 已滚出视口：没有要避让的对象，回落默认。
    expect(resolveToastBottomInset(900, null)).toBe(TOAST_DEFAULT_BOTTOM_INSET);
    expect(resolveToastBottomInset(900, { top: 700, height: 0 })).toBe(TOAST_DEFAULT_BOTTOM_INSET);
    expect(resolveToastBottomInset(900, { top: 900, height: 200 })).toBe(TOAST_DEFAULT_BOTTOM_INSET);
    expect(resolveToastBottomInset(900, { top: 950, height: 200 })).toBe(TOAST_DEFAULT_BOTTOM_INSET);

    // 真接线门禁：纯函数对不代表组件用了它。必须实测 rect、按结果定位、并跟住输入台换节点。
    // 锚点必须是输入台专属标记：审批卡与提问卡复用 .composer-surface 且排在输入台之前，
    // 按类名取首个会量到卡片（Codex 第 23 轮 Standards P2）。
    expect(toastSource).toContain("document.querySelector('[data-composer-input]')");
    expect(toastSource).not.toContain("document.querySelector('.composer-surface')");
    expect(composerSource).toContain('data-composer-input=""');
    // 卡片确实复用同一皮肤 —— 这正是不能用类名当锚点的原因（前提校准）。
    expect(approvalBannerSource).toContain('composer-surface');
    expect(questionCardSource).toContain('composer-surface');
    expect(toastSource).toContain('resolveToastBottomInset(');
    expect(toastSource).toContain('{ bottom: `${bottomInset}px` }');
    expect(toastSource).not.toContain('bottom-20');
    expect(toastSource).toContain('new ResizeObserver');
    expect(toastSource).toContain('new MutationObserver(rebind)');
    // 自激循环防护：同值不写 state（Toast 自身增删也会触发 MutationObserver）。
    expect(toastSource).toContain('setBottomInset((prev) => (prev === next ? prev : next))');
    // 每条提示出现时重测 + 下一帧复测：ResizeObserver 不报纯位置移动，
    // 附件校验等异步内容也会在本帧之后才把输入台撑高（真窗实测曾因此压进去 45px）。
    expect(toastSource).toContain('measureRef.current()');
    expect(toastSource).toContain('window.requestAnimationFrame(() => measureRef.current())');
    expect(toastSource).toContain('}, [items.length]);');
  });

  it('只有贴便签成功提示选择顶栏下方的居中槽位', () => {
    expect(composerWorkBarSource).toMatch(/tone: 'success',\s+message: t\('chat\.todoNoteSaved'\),\s+placement: 'top'/);
    expect(composerWorkBarSource).toContain("toast?.show({ tone: 'error', message: t('chat.todoNoteFailed') })");
    expect(toastSource).toContain("placement = 'bottom'");
    expect(toastSource).toContain('item.placement === placement');
    expect(toastSource).toContain("{ top: 'calc(var(--topbar-h) + 12px)' }");
  });
});

describe('非高危弹窗使用无遮罩轻抽屉', () => {
  it('ModalDialog 的 light 变体去掉 Overlay 且 modal=false，默认仍是有遮罩模态', () => {
    expect(dialogSource).toContain("variant?: 'modal' | 'light'");
    expect(dialogSource).toContain('modal={!light}');
    expect(dialogSource).toContain('{light ? null : (');
    expect(dialogSource).toMatch(/\{light \? null : \(\s*<RadixDialog\.Overlay\b[^]*?bg-\[var\(--bg-scrim\)\] backdrop-blur-\[2px\]/);
    const lightPlacement = dialogSource.match(/light\s*\? '([^']*origin-right)'/);
    expect(lightPlacement?.[1]).toContain('top-[calc(var(--topbar-h)+12px)]');
    expect(lightPlacement?.[1]).toContain('w-[min(420px,calc(100vw-24px))]');
    expect(lightPlacement?.[1]).not.toMatch(/backdrop|bg-scrim|translate-y/);
  });

  it('协作选择器与交接单预览都改用 light，其它高危对话框不受影响', () => {
    for (const source of [pickerSource, handoffSource]) {
      expect(source).toMatch(/<ModalDialog\s+open=[^]*?\n\s+variant="light"\s+getReturnFocus=/);
    }
    expect(dialogSource).toContain("variant = 'modal'");
    expect(dialogSource).toContain('onCloseAutoFocus=');
  });
});

describe('轻抽屉的加号菜单焦点接力', () => {
  it('非模态抽屉接住菜单退出动画归还的那次 focusin，且不吞掉真正的外部交互', () => {
    // 真实「+ → 团队」曾因 DropdownMenu 退出动画归还焦点，被非模态 Dialog
    // 判为外部交互而立刻关闭抽屉（Codex 第 31 轮 P1）。
    expect(dialogSource).toContain('enteredFromMenu');
    expect(dialogSource).toContain("event.detail.originalEvent.type === 'focusin'");
    expect(dialogSource).toContain('dismissedOutside');
    expect(dialogSource).toContain('getReturnFocus');
    expect(dialogSource).toContain('queueMicrotask');
    // 成对断言：既要拦下那一次，也不能把背景点击一律吞掉。
    expect(dialogSource).toContain('dismissedOutside.current = true');
  });
});

it('宿主确认卡只显示固定选项，普通问答仍能自定义', () => {
  const render = (choiceOnly: boolean) => renderToString(<QuestionCard
    request={{ id: 'confirm', sessionId: 'main', turnId: 'turn', callId: 'call', createdAt: '', expiresAt: '',
      questions: [{ question: '保存档案？', options: [{ label: '确认保存' }, { label: '取消' }], choiceOnly }] }}
    onRespond={async () => undefined} />);
  expect(render(true)).toContain('确认保存');
  expect(render(true)).not.toContain('其他（自定义）');
  expect(render(false)).toContain('其他（自定义）');
});
