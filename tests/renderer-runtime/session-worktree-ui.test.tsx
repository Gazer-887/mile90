import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Project } from '@shared/contracts';
import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree, textOf,
} from './plan18-stage2-ui-harness';
import { LeftSidebar, type LeftSidebarProps, type SidebarOrgActions } from '../../src/renderer/src/components/sidebar/LeftSidebar';
import { NewSessionView, type NewSessionViewProps } from '../../src/renderer/src/components/chat/NewSessionView';
import { WorktreeCreateDialog } from '../../src/renderer/src/components/chat/WorktreeCreateDialog';
import { WorktreeBadge } from '../../src/renderer/src/components/chat/WorktreeBadge';
import {
  generateWorktreeBranchName,
  isWorktreeDirtyError,
  validateWorktreeBranchName,
  type SessionWorktreeInfo,
  type WorktreeCleanupOutcome,
} from '../../src/renderer/src/hooks/useSessionWorktree';

const stamp = '2026-12-04T00:00:00.000Z';

function defer<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function flush(mounted: ReturnType<typeof mountReactTree>) {
  for (let step = 0; step < 6; step += 1) await Promise.resolve();
  mounted.flush();
}

function buttons(tree: React.ReactNode, label?: string) {
  return findElements(tree, (element) => element.type === 'button' && (
    label === undefined ||
    element.props['aria-label'] === label ||
    extractNodeText(element.props.children as React.ReactNode) === label
  ));
}

function click(mounted: ReturnType<typeof mountReactTree>, label: string, count = 1) {
  const button = buttons(mounted.tree, label)[0];
  expect(button, label).toBeDefined();
  expect(button.props.disabled, label).not.toBe(true);
  const onClick = button.props.onClick as (event: { defaultPrevented: boolean; preventDefault?: () => void }) => void;
  for (let index = 0; index < count; index += 1) {
    onClick({ defaultPrevented: false, preventDefault: () => undefined });
  }
}

/** 触发器是开关：菜单已开时再点会把它关回去，所以先看当前状态。 */
async function openBadgeMenu(mounted: ReturnType<typeof mountReactTree>) {
  const trigger = buttons(mounted.tree, `独立副本分支 ${makeWorktree().branch}`)[0];
  expect(trigger, '顶栏微标触发器').toBeDefined();
  if (!extractNodeText(mounted.tree).includes('清理独立副本')) {
    (trigger.props.onClick as () => void)();
    await flush(mounted);
  }
  expect(extractNodeText(mounted.tree)).toContain('清理独立副本');
}

function inputs(tree: React.ReactNode) {
  return findElements(tree, (element) => element.type === 'input');
}

const noop = () => undefined;
const noopAsync = async () => undefined;

function makeProject(over: Partial<Project> = {}): Project {
  return {
    id: 'proj_git',
    name: '示例项目',
    rootPath: 'D:/demo',
    createdAt: stamp,
    updatedAt: stamp,
    ...over,
  };
}

function makeOrg(): SidebarOrgActions {
  return {
    renameSession: noopAsync,
    setPinned: noopAsync,
    setStarred: noopAsync,
    setArchived: noopAsync,
    moveToSection: noopAsync,
    requestDelete: noop,
    restoreSession: noopAsync,
    listArchived: async () => [],
    listDeleted: async () => [],
    sections: [],
    createSection: noopAsync,
    renameSection: noopAsync,
    requestDeleteSection: noop,
    renameProject: noopAsync,
    requestRemoveProject: noop,
    copy: noopAsync,
  };
}

function sidebarProps(over: Partial<LeftSidebarProps> = {}): LeftSidebarProps {
  return {
    projects: [],
    activeProjectId: null,
    sessions: [],
    activeSessionId: null,
    onSelectProject: noop,
    onCreateProject: noopAsync,
    onSelectSession: noop,
    onNewSession: noop,
    onCollapse: noop,
    onOpenSettings: noop,
    org: makeOrg(),
    ...over,
  };
}

function newSessionProps(over: Partial<NewSessionViewProps> = {}): NewSessionViewProps {
  return {
    leftCollapsed: false,
    onExpandLeft: noop,
    projects: [makeProject()],
    selectedProjectId: 'proj_git',
    onSelectProject: noop,
    draft: '',
    onDraftChange: noop,
    onCreateAndSend: noopAsync,
    permissionMode: 'full',
    onPermissionModeChange: noop,
    workMode: 'chat',
    onWorkModeChange: noop,
    providers: [],
    modelMetadata: [],
    selectedProviderId: null,
    selectedModelId: null,
    onSelectModel: noop,
    reasoningEffort: null,
    onReasoningEffortChange: noop,
    reasoningSliderEffect: 'minimal',
    reducedMotion: true,
    onOpenProviderSettings: noop,
    error: null,
    onDismissError: noop,
    ...over,
  };
}

function makeWorktree(over: Partial<SessionWorktreeInfo> = {}): SessionWorktreeInfo {
  return {
    sessionId: 'sess_wt',
    path: 'C:/Users/demo/JiushililuWorkspaces/sessions/sess_wt',
    branch: 'feat/独立副本',
    mainRepo: 'D:/demo',
    createdAt: stamp,
    cleanedAt: null,
    ...over,
  };
}

describe('B3-2 独立副本入口与弹窗（真实组件入口）', () => {
  it('侧栏右键菜单只在探测为 Git 仓库的项目上出现独立副本入口', () => {
    const project = makeProject();
    const openMenu = (gitProjectIds: readonly string[]) => {
      browserFixture.activeEnv = new FakeBrowserEnv({});
      const mounted = mountReactTree(<LeftSidebar {...sidebarProps({
        projects: [project], gitProjectIds, onNewWorktreeSession: noop,
      })} />);
      activeUnmounts.push(mounted.unmount);
      const trigger = findElements(mounted.tree, (element) => typeof element.props.onContextMenu === 'function')[0];
      expect(trigger, '项目行必须提供右键菜单').toBeDefined();
      (trigger.props.onContextMenu as (event: unknown) => void)({
        preventDefault: () => undefined, defaultPrevented: false, target: null, currentTarget: null,
        nativeEvent: { button: 2 },
      });
      mounted.flush();
      return extractNodeText(mounted.tree);
    };
    const gitText = openMenu(['proj_git']);
    expect(gitText).toContain('在独立副本中新建…');
    // 普通「+」与「在新会话中打开」不受影响。
    expect(gitText).toContain('在新会话中打开');

    expect(openMenu([])).not.toContain('在独立副本中新建…');

    const noHandlerHtml = renderToString(React.createElement(LeftSidebar, sidebarProps({
      projects: [project],
      gitProjectIds: ['proj_git'],
    })));
    expect(textOf(noHandlerHtml)).not.toContain('在独立副本中新建…');
  });

  it('新建页工作目录旁按探测结果显示入口，已选分支时给出可取消的独立副本胶囊', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const onOpenWorktreeDialog = vi.fn();
    const onCancelWorktreePending = vi.fn();

    const hidden = mountReactTree(<NewSessionView {...newSessionProps({ worktreeEntryAvailable: false })} />);
    activeUnmounts.push(hidden.unmount);
    expect(buttons(hidden.tree, '在独立副本中新建…')).toHaveLength(0);

    const mounted = mountReactTree(<NewSessionView {...newSessionProps({
      worktreeEntryAvailable: true,
      onOpenWorktreeDialog,
      worktreePendingBranch: 'feat/独立副本',
      onCancelWorktreePending,
    })} />);
    activeUnmounts.push(mounted.unmount);

    const entry = buttons(mounted.tree, '在独立副本中新建…')[0];
    expect(entry).toBeDefined();
    (entry.props.onClick as () => void)();
    expect(onOpenWorktreeDialog).toHaveBeenCalledTimes(1);

    expect(extractNodeText(mounted.tree)).toContain('独立副本 · feat/独立副本');
    click(mounted, '取消独立副本');
    expect(onCancelWorktreePending).toHaveBeenCalledTimes(1);

    // 未选分支时不显示胶囊，也就没有可误点的取消键。
    const clean = mountReactTree(<NewSessionView {...newSessionProps({
      worktreeEntryAvailable: true,
      onOpenWorktreeDialog,
    })} />);
    activeUnmounts.push(clean.unmount);
    expect(buttons(clean.tree, '取消独立副本')).toHaveLength(0);
  });

  it('分支名弹窗：留空自动生成、非法输入就地报错并保留输入、互斥时禁用确认', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const onConfirm = vi.fn();
    const mounted = mountReactTree(
      <WorktreeCreateDialog
        open
        projectName="示例项目"
        onOpenChange={noop}
        onConfirm={onConfirm}
      />,
    );
    activeUnmounts.push(mounted.unmount);

    // 留空即自动生成：不需要先点「自动生成」。
    click(mounted, '创建');
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const autoBranch = onConfirm.mock.calls[0][0] as string;
    expect(validateWorktreeBranchName(autoBranch)).toBeNull();
    expect(autoBranch.startsWith('jiushililu/')).toBe(true);

    // 非法分支名：弹内报错、输入保留、不提交。
    const field = inputs(mounted.tree)[0];
    (field.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'feat/含 空格' } });
    await flush(mounted);
    click(mounted, '创建');
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(inputs(mounted.tree)[0].props.value).toBe('feat/含 空格');
    expect(extractNodeText(mounted.tree)).toContain('分支名不能包含空格');

    // 「自动生成」给出可直接用的名字并清掉错误。
    click(mounted, '自动生成');
    expect(validateWorktreeBranchName(String(inputs(mounted.tree)[0].props.value))).toBeNull();
    expect(extractNodeText(mounted.tree)).not.toContain('分支名不能包含空格');

    // 与选队协作互斥：说明原因并禁用确认键。
    const blocked = mountReactTree(
      <WorktreeCreateDialog
        open
        projectName="示例项目"
        initialBranch="feat/ok"
        blockedReason="独立副本会话不能和选队协作同时使用，请先在输入台取消选队。"
        onOpenChange={noop}
        onConfirm={onConfirm}
      />,
    );
    activeUnmounts.push(blocked.unmount);
    expect(extractNodeText(blocked.tree)).toContain('请先在输入台取消选队');
    expect(buttons(blocked.tree, '创建')[0].props.disabled).toBe(true);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('宿主拒绝原因回到弹内提示，且保留上次输入的分支名', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const onConfirm = vi.fn();
    const mounted = mountReactTree(
      <WorktreeCreateDialog
        open
        projectName="示例项目"
        initialBranch="feat/已存在"
        error="这个分支已经存在，请换一个名字。"
        onOpenChange={noop}
        onConfirm={onConfirm}
      />,
    );
    activeUnmounts.push(mounted.unmount);
    expect(extractNodeText(mounted.tree)).toContain('这个分支已经存在，请换一个名字。');
    expect(inputs(mounted.tree)[0].props.value).toBe('feat/已存在');
    // 用户改掉分支名后可以直接再提交。
    (inputs(mounted.tree)[0].props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'feat/新名字' },
    });
    await flush(mounted);
    click(mounted, '创建');
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('feat/新名字');
  });
});

describe('B3-2 顶栏 Worktree 微标与清理确认', () => {
  it('干净副本直接清理：只发 force=false，清理后不再提供入口', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const worktree = makeWorktree();
    const onCleanup = vi.fn<() => Promise<WorktreeCleanupOutcome>>().mockResolvedValue({
      status: 'cleaned',
      worktree: { ...worktree, cleanedAt: stamp },
    });
    const onCleaned = vi.fn();
    const mounted = mountReactTree(
      <WorktreeBadge worktree={worktree} onCleanup={onCleanup} onCleaned={onCleaned} />,
    );
    activeUnmounts.push(mounted.unmount);

    const trigger = buttons(mounted.tree, `独立副本分支 ${worktree.branch}`)[0];
    expect(trigger).toBeDefined();
    expect(String(trigger.props.title)).toContain(worktree.path);
    expect(extractNodeText(mounted.tree)).toContain(worktree.branch);

    click(mounted, `独立副本分支 ${worktree.branch}`);
    expect(extractNodeText(mounted.tree)).toContain('清理独立副本');
    click(mounted, '清理独立副本');
    await flush(mounted);

    expect(onCleanup).toHaveBeenCalledExactlyOnceWith({ sessionId: worktree.sessionId, force: false });
    expect(onCleaned).toHaveBeenCalledTimes(1);
    // 菜单收起，不再提供二次清理入口。
    expect(extractNodeText(mounted.tree)).not.toContain('清理独立副本');
  });

  it('有未提交改动时必须二次确认，force=true 只在用户点下确认键之后才发出', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const worktree = makeWorktree();
    const onCleanup = vi.fn<(input: { sessionId: string; force: boolean }) => Promise<WorktreeCleanupOutcome>>()
      // force=false 一律被拒（宿主发现未提交改动）；只有用户点下危险键发出的 force=true 才真清。
      .mockImplementation(async ({ force }) => (force
        ? { status: 'cleaned', worktree: { ...worktree, cleanedAt: stamp } }
        : { status: 'dirty', message: '这个副本里还有没提交的改动，清理后无法恢复。' }));
    const mounted = mountReactTree(<WorktreeBadge worktree={worktree} onCleanup={onCleanup} />);
    activeUnmounts.push(mounted.unmount);

    await openBadgeMenu(mounted);
    click(mounted, '清理独立副本');
    await flush(mounted);

    // 第一次只试 force=false，宿主拒绝后停在确认弹窗。
    expect(onCleanup).toHaveBeenCalledExactlyOnceWith({ sessionId: worktree.sessionId, force: false });
    expect(extractNodeText(mounted.tree)).toContain('放弃改动并清理副本？');
    expect(extractNodeText(mounted.tree)).toContain('没提交的改动');

    // 「保留副本」不发 force。
    click(mounted, '保留副本');
    await flush(mounted);
    expect(onCleanup).toHaveBeenCalledTimes(1);
    expect(extractNodeText(mounted.tree)).not.toContain('放弃改动并清理副本？');

    // 再次发起仍停在确认；只有点下危险键才发 force=true。
    await openBadgeMenu(mounted);
    click(mounted, '清理独立副本');
    await flush(mounted);
    expect(extractNodeText(mounted.tree)).toContain('放弃改动并清理副本？');
    click(mounted, '放弃改动并清理');
    await flush(mounted);
    expect(onCleanup.mock.calls.map((call) => call[0].force)).toEqual([false, false, true]);
  });

  it('清理失败就地说明原因并保留入口，可重试', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const worktree = makeWorktree();
    const onCleanup = vi.fn<() => Promise<WorktreeCleanupOutcome>>()
      .mockResolvedValueOnce({ status: 'failed', message: '副本目录被其他程序占用，请先关闭后再试。' })
      .mockResolvedValueOnce({ status: 'cleaned', worktree: { ...worktree, cleanedAt: stamp } });
    const mounted = mountReactTree(<WorktreeBadge worktree={worktree} onCleanup={onCleanup} />);
    activeUnmounts.push(mounted.unmount);

    click(mounted, `独立副本分支 ${worktree.branch}`);
    click(mounted, '清理独立副本');
    await flush(mounted);
    expect(extractNodeText(mounted.tree)).toContain('副本目录被其他程序占用');
    expect(extractNodeText(mounted.tree)).toContain('清理独立副本');

    click(mounted, '清理独立副本');
    await flush(mounted);
    expect(onCleanup).toHaveBeenCalledTimes(2);
    expect(extractNodeText(mounted.tree)).not.toContain('副本目录被其他程序占用');
  });

  it('副本已清理时只显示状态，不再提供清理入口', () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const worktree = makeWorktree({ cleanedAt: stamp });
    const onCleanup = vi.fn<() => Promise<WorktreeCleanupOutcome>>();
    const mounted = mountReactTree(<WorktreeBadge worktree={worktree} onCleanup={onCleanup} />);
    activeUnmounts.push(mounted.unmount);

    const trigger = buttons(mounted.tree, '独立副本已清理')[0];
    expect(trigger).toBeDefined();
    expect(extractNodeText(mounted.tree)).toContain('副本已清理');
    click(mounted, '独立副本已清理');
    expect(buttons(mounted.tree, '清理独立副本')).toHaveLength(0);
    expect(onCleanup).not.toHaveBeenCalled();
  });

  it('清理请求连点只发一次：第二次点击在途期间被忽略', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const worktree = makeWorktree();
    const pending = defer<WorktreeCleanupOutcome>();
    // 第一次立即被拒（确认弹窗因此出现），第二次（force=true）挂起在途。
    const onCleanup = vi.fn<(input: { sessionId: string; force: boolean }) => Promise<WorktreeCleanupOutcome>>()
      .mockResolvedValueOnce({ status: 'dirty', message: '这个副本里还有没提交的改动，清理后无法恢复。' })
      .mockReturnValueOnce(pending.promise);
    const mounted = mountReactTree(<WorktreeBadge worktree={worktree} onCleanup={onCleanup} />);
    activeUnmounts.push(mounted.unmount);

    click(mounted, `独立副本分支 ${worktree.branch}`);
    click(mounted, '清理独立副本');
    await flush(mounted);
    // 菜单按真 radix 语义收起；宿主拒绝后停在确认弹窗。
    expect(extractNodeText(mounted.tree)).not.toContain('清理独立副本');
    expect(extractNodeText(mounted.tree)).toContain('放弃改动并清理副本？');

    // 点下危险键：force=true 挂起在途，按钮进入忙碌态并被禁用。
    click(mounted, '放弃改动并清理');
    await flush(mounted);
    const danger = buttons(mounted.tree, '放弃改动并清理')[0];
    expect(danger, '确认弹窗的危险键').toBeDefined();
    expect(danger.props['aria-busy']).toBe(true);
    expect(danger.props.disabled).toBe(true);
    // 绕过 disabled 直接打 onClick：busy 闸门必须自己挡住，不能只靠按钮禁用。
    (danger.props.onClick as () => void)();
    await flush(mounted);
    expect(onCleanup.mock.calls.map((call) => call[0].force)).toEqual([false, true]);
    expect(onCleanup).toHaveBeenCalledTimes(2);

    pending.resolve({ status: 'cleaned', worktree: { ...worktree, cleanedAt: stamp } });
    await flush(mounted);
    expect(onCleanup).toHaveBeenCalledTimes(2);
  });
});

describe('B3-2 分支名与宿主拒绝判定（纯函数边界）', () => {
  it('校验覆盖 git 引用名硬规则，斜杠形态保留', () => {
    expect(validateWorktreeBranchName('feat/foo')).toBeNull();
    expect(validateWorktreeBranchName('  feat/foo  ')).toBeNull();
    expect(validateWorktreeBranchName('')).toBe('请填写分支名');
    expect(validateWorktreeBranchName('feat/含 空格')).toContain('空格');
    expect(validateWorktreeBranchName('feat..bar')).toContain('..');
    expect(validateWorktreeBranchName('-feat')).toContain('不能以 - 或 / 开头');
    expect(validateWorktreeBranchName('feat/')).toContain('不能以 / 或 . 结尾');
    expect(validateWorktreeBranchName('feat.lock')).toContain('.lock');
    expect(validateWorktreeBranchName('a'.repeat(101))).toContain('太长');
  });

  it('自动生成的分支名可直接通过校验', () => {
    for (let index = 0; index < 20; index += 1) {
      expect(validateWorktreeBranchName(generateWorktreeBranchName())).toBeNull();
    }
  });

  it('只有「未提交改动」类拒绝才走二次确认，其他失败直接报错', () => {
    expect(isWorktreeDirtyError({ code: 'WORKTREE_DIRTY' })).toBe(true);
    expect(isWorktreeDirtyError(new Error('副本里有未提交改动'))).toBe(true);
    expect(isWorktreeDirtyError(new Error('路径超长'))).toBe(false);
    expect(isWorktreeDirtyError(null)).toBe(false);
  });
});
