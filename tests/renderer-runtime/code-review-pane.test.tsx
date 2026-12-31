import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import editorPaneSource from '../../src/renderer/src/components/workbench/EditorPane.tsx?raw';
import { EditorPane } from '../../src/renderer/src/components/workbench/EditorPane.js';
import type { CodeReviewReport, ReviewGitContext, ReviewProgressEvent } from '../../src/shared/contracts/review.js';
import {
  FakeBrowserEnv,
  activeUnmounts,
  browserFixture,
  extractNodeText,
  findElements,
  monacoTracker,
  mountReactTree,
} from './plan18-stage2-ui-harness';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import {
  reviewCancel,
  reviewGetGitContext,
  reviewGetReports,
  reviewStart,
  reviewSubscribe,
  reviewUpdateFindingStatus,
} from '../../src/renderer/src/services/review-bridge.js';
import { CodeReviewPane, reviewWorkspaceSignal } from '../../src/renderer/src/components/workbench/CodeReviewPane.js';
import { WORKBENCH_TAB_KINDS, type WorkbenchTabState } from '../../src/shared/workbench-window.js';
import { STARTER_TAB_KINDS, TAB_KIND_META } from '../../src/renderer/src/components/workbench/tab-meta.js';
import {
  DETACHABLE_TAB_KINDS,
  TAB_KIND_ICONS,
} from '../../src/renderer/src/components/workbench/DetachedTabControls.js';
import { WorkbenchTabContent } from '../../src/renderer/src/components/workbench/WorkbenchTabContent.js';
import { useWorkbenchActions } from '../../src/renderer/src/hooks/useWorkbenchActions.js';
import { appendReviewPromptToDraft } from '../../src/renderer/src/services/review-draft.js';
import { decodeComposerDraft, encodeComposerDraft } from '../../src/shared/composer-chips.js';
import {
  addTab as layoutAddTab,
  patchMain as layoutPatchMain,
  selectTab as layoutSelectTab,
} from '../../src/renderer/src/services/workbench-layout-client.js';
import workbenchActionsSource from '../../src/renderer/src/hooks/useWorkbenchActions.ts?raw';
import appSource from '../../src/renderer/src/App.tsx?raw';
import desktopCommandsSource from '../../src/renderer/src/hooks/useDesktopCommands.ts?raw';
import composerCommandsSource from '../../src/renderer/src/hooks/useComposerCommands.ts?raw';
import commandHostSource from '../../src/renderer/src/services/command-host.ts?raw';
import rightWorkbenchSource from '../../src/renderer/src/components/workbench/RightWorkbench.tsx?raw';
import changesPaneSource from '../../src/renderer/src/components/workbench/ChangesPane.tsx?raw';
import {
  clearPendingEditorReveal,
  consumePendingEditorReveal,
  peekPendingEditorReveal,
  setPendingEditorReveal,
  subscribePendingEditorReveal,
} from '../../src/renderer/src/components/workbench/editor-reveal-store.js';

vi.mock('../../src/renderer/src/services/review-bridge.js', () => ({
  reviewStart: vi.fn(),
  reviewCancel: vi.fn(),
  reviewGetReports: vi.fn(),
  reviewUpdateFindingStatus: vi.fn(),
  reviewGetGitContext: vi.fn(),
  reviewSubscribe: vi.fn(() => () => undefined),
}));

vi.mock('../../src/renderer/src/services/workbench-layout-client.js', () => ({
  addTab: vi.fn(async () => undefined),
  closeTab: vi.fn(async () => undefined),
  patchMain: vi.fn(async () => undefined),
  selectTab: vi.fn(async () => undefined),
  setTabFile: vi.fn(async () => undefined),
  getWindowInfo: vi.fn(async () => null),
  subscribeWorkbenchFileRenames: vi.fn(() => () => undefined),
}));

afterEach(() => {
  clearPendingEditorReveal();
  setActiveLocale('zh-CN');
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('代码审查工作台页签注册', () => {
  it('review 是工作台单例入口，支持独立窗口', () => {
    expect(WORKBENCH_TAB_KINDS).toContain('review');
    expect(STARTER_TAB_KINDS).toContain('review');
    expect(TAB_KIND_META.review).toMatchObject({ description: 'workbench.tabDescriptionReview' });
    expect(TAB_KIND_META.review.icon).toBeTruthy();
    expect(TAB_KIND_ICONS.review).toBeTruthy();
    expect(DETACHABLE_TAB_KINDS.has('review')).toBe(true);
  });

  it('审查修复提示追加到草稿且保留结构化批注', () => {
    const current = encodeComposerDraft({
      text: '用户还没发送的内容',
      annotations: [{ id: 'a1', index: 1, messageId: 'm1', excerpt: '原文', comment: '批注' }],
      topLongTexts: [],
    });
    const next = appendReviewPromptToDraft(current, '请修复认证问题');
    const decoded = decodeComposerDraft(next);
    expect(decoded.text).toContain('用户还没发送的内容');
    expect(decoded.text).toContain('请修复认证问题');
    expect(decoded.annotations).toHaveLength(1);
  });

  it('独立窗口中的 review 页签显示主窗专用提示', () => {
    const tab: WorkbenchTabState = {
      id: 'tab_review',
      kind: 'review',
      title: '代码审查',
      pane: 'primary',
      selectedFilePath: null,
      selectedTurnId: null,
      sessionId: 'sess_review',
      ptyId: null,
      dirty: false,
      detachedWindowId: null,
    };
    const html = renderToString(
      <WorkbenchTabContent
        tab={tab}
        sessionId="sess_review"
        workspaceRoot="F:/repo"
        sessionFileChanges={[]}
        themeMode="light"
        active
      />,
    );
    expect(html).toContain('代码审查在主窗口的工作台里使用');
  });

  it('工作台打开入口、命令面板和 App 均接到同一审查动作', () => {
    expect(workbenchActionsSource).toContain("kind === 'side-chat' || kind === 'team' || kind === 'review'");
    expect(workbenchActionsSource).toContain('handleOpenCodeReview');
    expect(workbenchActionsSource).toContain('reviewRequest');
    expect(workbenchActionsSource).toContain('endLine');
    expect(desktopCommandsSource).toContain("id: 'action:code-review'");
    expect(desktopCommandsSource).toContain('handleOpenCodeReview');
    expect(composerCommandsSource).toContain("case 'open_review'");
    expect(composerCommandsSource).toContain('handleOpenCodeReview(trimmedArgs || null)');
    expect(commandHostSource).toContain('workbench.reviewArgumentHint');
    expect(rightWorkbenchSource).toContain('renderCodeReview');
    expect(rightWorkbenchSource).toContain('onOpenReview={onOpenReview}');
    expect(changesPaneSource).toContain('onOpenReview');
    expect(appSource).toContain('renderCodeReview=');
    expect(appSource).toContain('onOpenReview={handleOpenCodeReview}');
    expect(appSource).toContain('onInsertToDraft=');
    expect(appSource).toContain('onSendDirectly=');
    expect(appSource).toContain('isLocalEndpoint(provider.baseUrl)');
    expect(appSource).toContain('reviewWorkspaceSignal(');
  });

  it('打开审查页签时复用已有页签并展开工作台，携带自定义指令', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const existing: WorkbenchTabState = {
      id: 'tab_review_existing', kind: 'review', title: '代码审查', pane: 'secondary',
      selectedFilePath: null, selectedTurnId: null, sessionId: 'sess_review', ptyId: null,
      dirty: false, detachedWindowId: null,
    };
    let actions: ReturnType<typeof useWorkbenchActions> | null = null;
    const Probe: React.FC = () => {
      actions = useWorkbenchActions({
        workbenchTabs: [existing],
        workbenchOpen: false,
        workbenchSplit: false,
        workbenchTabsRef: { current: [existing] },
        activeSessionIdRef: { current: 'sess_review' },
        activeDetailRef: { current: null },
        activeWorkspaceRoot: 'F:/repo',
        setHostError: vi.fn(),
        toast: null,
      });
      return null;
    };
    const mounted = mountReactTree(<Probe />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    (actions as unknown as { handleOpenCodeReview: (instructions?: string | null) => void }).handleOpenCodeReview('检查认证');
    await mounted.settle(env);
    expect(layoutPatchMain).toHaveBeenCalledWith({ open: true });
    expect(layoutSelectTab).toHaveBeenCalledWith('tab_review_existing', 'secondary');
    expect(layoutAddTab).not.toHaveBeenCalled();
    expect((actions as unknown as { reviewRequest: unknown }).reviewRequest).toEqual({ sessionId: 'sess_review', nonce: 1, instructions: '检查认证' });
    expect(appSource).toContain('workbench.reviewRequest?.sessionId === activeSession?.id');
  });

  it('已有分栏页签收到命令时不抢展开，显式打开才恢复工作台', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const existing: WorkbenchTabState = {
      id: 'tab_split_existing', kind: 'side-chat', title: '分栏', pane: 'primary',
      selectedFilePath: null, selectedTurnId: null, sessionId: 'sess_split', ptyId: null,
      dirty: false, detachedWindowId: null,
    };
    let actions: ReturnType<typeof useWorkbenchActions> | null = null;
    const Probe: React.FC = () => {
      actions = useWorkbenchActions({
        workbenchTabs: [existing], workbenchOpen: false, workbenchSplit: false,
        workbenchTabsRef: { current: [existing] }, activeSessionIdRef: { current: 'sess_split' },
        activeDetailRef: { current: null }, activeWorkspaceRoot: 'F:/repo', setHostError: vi.fn(), toast: null,
      });
      return null;
    };
    const mounted = mountReactTree(<Probe />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    actions!.openBtw('sess_split', 'new_split', true);
    await mounted.settle(env);
    expect(layoutPatchMain).not.toHaveBeenCalledWith({ open: true });
    expect(layoutSelectTab).not.toHaveBeenCalled();
    actions!.openBtw('sess_split', 'new_split');
    await mounted.settle(env);
    expect(layoutPatchMain).toHaveBeenCalledWith({ open: true });
    expect(layoutSelectTab).toHaveBeenCalledWith('tab_split_existing', 'primary');
  });
});

describe('CodeReviewPane 交互契约', () => {
  const availableModels = [{ providerId: 'openai', modelId: 'gpt-5', label: 'GPT-5' }];

  function report(overrides: Partial<CodeReviewReport> = {}): CodeReviewReport {
    return {
      id: 'report_1',
      sessionId: 'sess_review',
      workspaceRoot: 'F:/repo',
      target: { kind: 'uncommitted' },
      model: { providerId: 'openai', modelId: 'gpt-5' },
      overallVerdict: 'request_changes',
      overallExplanation: '需要处理认证边界。',
      overallConfidence: 0.92,
      findings: [
        {
          id: 'finding_p2',
          title: '次要建议',
          body: '可以补充日志。',
          priority: 'P2',
          confidence: 0.9,
          codeLocation: { filePath: 'src/log.ts', startLine: 4, endLine: 6 },
          status: 'open',
        },
        {
          id: 'finding_p0',
          title: '认证可绕过',
          body: '请修复 token 校验。',
          priority: 'P0',
          confidence: 0.95,
          codeLocation: { filePath: 'src/auth.ts', startLine: 42, endLine: 55 },
          status: 'open',
        },
        {
          id: 'finding_low',
          title: '低置信猜测',
          body: '可能是竞态。',
          priority: 'P1',
          confidence: 0.4,
          codeLocation: null,
          status: 'open',
        },
      ],
      createdAt: '2026-12-05T08:00:00.000Z',
      ...overrides,
    };
  }

  function gitContext(overrides: Partial<ReviewGitContext> = {}): ReviewGitContext {
    return {
      isGitRepo: true,
      branch: 'feat/review',
      defaultBaseBranch: 'main',
      branches: ['main', 'feat/review'],
      recentCommits: [
        { sha: 'abcdef1234567890', shortSha: 'abcdef1', subject: '修复登录', authoredAt: '2026-12-05T07:00:00.000Z' },
      ],
      hasUncommitted: true,
      ...overrides,
    };
  }

  function props(overrides: Partial<React.ComponentProps<typeof CodeReviewPane>> = {}) {
    return {
      sessionId: 'sess_review',
      workspaceRoot: 'F:/repo',
      availableModels,
      defaultModel: { providerId: 'openai', modelId: 'gpt-5' },
      canSendDirectly: true,
      onJumpToLocation: vi.fn(),
      onInsertToDraft: vi.fn(),
      onSendDirectly: vi.fn(),
      ...overrides,
    };
  }

  it('展示四种审查范围；非 Git 工作区禁用 Git 范围但保留自定义审查', () => {
    vi.mocked(reviewGetGitContext).mockResolvedValue({ ok: true, data: gitContext(), message: null });
    vi.mocked(reviewGetReports).mockResolvedValue({ ok: true, data: [], message: null });
    const html = renderToString(<CodeReviewPane {...props()} />);
    for (const label of ['未提交改动', '对比基准分支', '指定提交', '自定义审查']) {
      expect(html).toContain(label);
    }
    expect(html).not.toContain('工作区不是 Git 仓库');
  });

  it('非 Git 工作区禁用三种 Git 范围，自定义范围仍可选择并启动', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    vi.mocked(reviewGetGitContext).mockResolvedValue({
      ok: true,
      data: gitContext({ isGitRepo: false, branches: [], defaultBaseBranch: null, recentCommits: [], hasUncommitted: false }),
      message: null,
    });
    vi.mocked(reviewGetReports).mockResolvedValue({ ok: true, data: [], message: null });
    vi.mocked(reviewStart).mockResolvedValue({ ok: true, data: report(), message: null });
    const mounted = mountReactTree(<CodeReviewPane {...props({ initialCustomInstructions: '检查认证边界' })} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);

    expect(extractNodeText(mounted.tree)).toContain('此工作区不是 Git 仓库');
    const radio = (label: string) => findElements(mounted.tree, (element) => element.type === 'button' && element.props.role === 'radio' && extractNodeText(element) === label)[0];
    expect(radio('未提交改动')?.props.disabled).toBe(true);
    expect(radio('对比基准分支')?.props.disabled).toBe(true);
    expect(radio('指定提交')?.props.disabled).toBe(true);
    expect(radio('自定义审查')?.props['aria-checked']).toBe(true);
    const start = findElements(mounted.tree, (element) => element.type === 'button' && extractNodeText(element) === '开始审查')[0];
    expect(start?.props.disabled).toBeFalsy();
    (start!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(reviewStart).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess_review',
      target: { kind: 'custom', instructions: '检查认证边界', includeUncommittedDiff: true },
      model: { providerId: 'openai', modelId: 'gpt-5' },
    }));
  });

  it('启动审查提交所选范围与模型，订阅进度并筛选当前会话', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const started = report();
    vi.mocked(reviewGetGitContext).mockResolvedValue({ ok: true, data: gitContext(), message: null });
    vi.mocked(reviewGetReports).mockResolvedValue({ ok: true, data: [], message: null });
    let finish!: (result: Awaited<ReturnType<typeof reviewStart>>) => void;
    vi.mocked(reviewStart).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    let progressListener: ((event: ReviewProgressEvent) => void) | undefined;
    vi.mocked(reviewSubscribe).mockImplementation((listener) => {
      progressListener = listener;
      return () => undefined;
    });
    const mounted = mountReactTree(<CodeReviewPane {...props()} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('开始审查');
    expect(reviewSubscribe).toHaveBeenCalledTimes(1);
    progressListener?.({ reviewId: 'r1', sessionId: 'another', phase: 'inspecting', stepCount: 4 });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).not.toContain('4 步');
    const start = findElements(mounted.tree, (element) => element.type === 'button' && extractNodeText(element) === '开始审查')[0];
    (start!.props.onClick as () => void)();
    progressListener?.({ reviewId: 'r2', sessionId: 'sess_review', phase: 'inspecting', stepCount: 2 });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('正在巡检代码');
    expect(extractNodeText(mounted.tree)).toContain('2 步');
    finish({ ok: true, data: started, message: null });
    await mounted.settle(env);
    expect(reviewStart).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess_review',
      target: { kind: 'uncommitted' },
      model: { providerId: 'openai', modelId: 'gpt-5' },
    }));
    expect(extractNodeText(mounted.tree)).toContain('认证可绕过');
  });

  it('已取消的审查在启动请求返回中止后仍显示取消', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    vi.mocked(reviewGetGitContext).mockResolvedValue({ ok: true, data: gitContext(), message: null });
    vi.mocked(reviewGetReports).mockResolvedValue({ ok: true, data: [], message: null });
    let finish!: (result: Awaited<ReturnType<typeof reviewStart>>) => void;
    vi.mocked(reviewStart).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const mounted = mountReactTree(<CodeReviewPane {...props()} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    const click = (label: string) => {
      const button = findElements(mounted.tree, el => el.type === 'button' && extractNodeText(el) === label)[0]!;
      (button.props.onClick as () => void)();
    };
    click('开始审查');
    await mounted.settle(env);
    const emit = vi.mocked(reviewSubscribe).mock.calls.at(-1)![0];
    vi.mocked(reviewCancel).mockImplementation(async () => {
      emit({ reviewId: 'run', sessionId: 'sess_review', phase: 'cancelled' });
      return { ok: true, data: { cancelled: true }, message: null };
    });
    click('取消审查');
    await mounted.settle(env);
    finish({ ok: false, data: null, message: 'provider aborted' });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('已取消');
    expect(extractNodeText(mounted.tree)).not.toContain('provider aborted');
  });

  it('报告按 P0..P3 排序，低置信度默认隐藏；定位按钮转发完整行范围', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    vi.mocked(reviewGetGitContext).mockResolvedValue({ ok: true, data: gitContext(), message: null });
    vi.mocked(reviewGetReports).mockResolvedValue({ ok: true, data: [report()], message: null });
    const onJumpToLocation = vi.fn();
    const mounted = mountReactTree(<CodeReviewPane {...props({ onJumpToLocation })} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    const text = extractNodeText(mounted.tree);
    expect(text.indexOf('认证可绕过')).toBeLessThan(text.indexOf('可以补充日志'));
    expect(text).not.toContain('低置信猜测');
    expect(text).toContain('显示低置信度');
    expect(text).toContain('显示已忽略');

    const location = findElements(mounted.tree, (element) => element.type === 'button' && extractNodeText(element) === 'src/auth.ts:42-55')[0];
    (location!.props.onClick as () => void)();
    expect(onJumpToLocation).toHaveBeenCalledWith('src/auth.ts', 42, 55);

    const toggleLow = findElements(mounted.tree, (element) => element.type === 'input' && element.props.type === 'checkbox')[0];
    (toggleLow!.props.onChange as (event: { target: { checked: boolean } }) => void)({ target: { checked: true } });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('低置信猜测');
  });

  it('重新审查沿用当前报告的范围与模型，而不是误用表单状态', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const saved = report({
      model: { providerId: 'anthropic', modelId: 'claude-sonnet' },
    });
    vi.mocked(reviewGetGitContext).mockResolvedValue({ ok: true, data: gitContext({ branches: ['main', 'release', 'feat/review'] }), message: null });
    vi.mocked(reviewGetReports).mockResolvedValue({ ok: true, data: [saved], message: null });
    const mounted = mountReactTree(<CodeReviewPane {...props({
      availableModels: [...availableModels, { providerId: 'anthropic', modelId: 'claude-sonnet', label: 'Claude Sonnet' }],
    })} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    const rereviewsBeforeChange = findElements(mounted.tree, (element) => element.type === 'button' && extractNodeText(element) === '重新审查');
    expect(rereviewsBeforeChange).toHaveLength(1);
    expect(extractNodeText(mounted.tree)).not.toContain('工作区在审查后已变动');

    mounted.update(<CodeReviewPane {...props({
      availableModels: [...availableModels, { providerId: 'anthropic', modelId: 'claude-sonnet', label: 'Claude Sonnet' }],
      workspaceChangeSignal: 'changed-after-review',
      sessionFileChanges: [{
        id: 'change-new', sessionId: 'sess_review', turnId: 'turn-new', callId: null,
        path: 'src/auth.ts', previousPath: null, operation: 'modify', addedLines: 1, removedLines: 1,
        patch: 'new', beforeHash: 'before', afterHash: 'after', isBinary: false,
        createdAt: '2026-12-05T09:00:00.000Z',
      }],
    })} />);
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('工作区在审查后已变动');
    const rereviews = findElements(mounted.tree, (element) => element.type === 'button' && extractNodeText(element) === '重新审查');
    expect(rereviews).toHaveLength(1);
    (rereviews[0]!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(reviewStart).toHaveBeenCalledWith(expect.objectContaining({
      target: saved.target,
      model: saved.model,
    }));
  });

  it('历史未提交报告缺少当时快照时不误报陈旧，但仍核对 HEAD 与时间', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const saved = report({ headSha: 'old-head', dirtyDigest: 'dirty-old' });
    vi.mocked(reviewGetGitContext).mockResolvedValue({ ok: true, data: gitContext(), message: null });
    vi.mocked(reviewGetReports).mockResolvedValue({ ok: true, data: [saved], message: null });
    const mounted = mountReactTree(<CodeReviewPane {...props()} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('工作区在审查后已变动');
  });

  it('Git 仍是脏状态时，刷新能发现审查后的外部编辑', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    vi.mocked(reviewGetGitContext)
      .mockResolvedValueOnce({ ok: true, data: gitContext({ dirtyDigest: 'v2:before' }), message: null })
      .mockResolvedValueOnce({ ok: true, data: gitContext({ dirtyDigest: 'v2:after' }), message: null });
    vi.mocked(reviewGetReports).mockResolvedValue({ ok: true, data: [report({ dirtyDigest: 'v2:before' })], message: null });
    const mounted = mountReactTree(<CodeReviewPane {...props()} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).not.toContain('工作区在审查后已变动');
    const refresh = findElements(mounted.tree, el => el.type === 'button' && el.props['aria-label'] === '刷新审查状态')[0]!;
    (refresh.props.onClick as () => void)();
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('工作区在审查后已变动');
  });

  it('工作区变化信号包含改动内容而不只包含条数', () => {
    const first = {
      id: 'change-1', sessionId: 'sess_review', turnId: 'turn-1', callId: null, path: 'src/auth.ts',
      previousPath: null, operation: 'modify' as const, addedLines: 1, removedLines: 1,
      patch: 'before', beforeHash: 'before', afterHash: 'after', isBinary: false, createdAt: '2026-12-05T08:00:00.000Z',
    };
    const edited = { ...first, id: 'change-2', afterHash: 'after-2' };
    expect(reviewWorkspaceSignal([edited])).not.toBe(reviewWorkspaceSignal([first]));
    expect(reviewWorkspaceSignal([{ ...edited }])).toBe(reviewWorkspaceSignal([edited]));
    expect(reviewWorkspaceSignal([edited, first])).not.toBe(reviewWorkspaceSignal([first]));
  });

  it('发送和填草稿均失败时不更新审查发现，保留重试入口', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    vi.mocked(reviewGetGitContext).mockResolvedValue({ ok: true, data: gitContext(), message: null });
    vi.mocked(reviewGetReports).mockResolvedValue({ ok: true, data: [report()], message: null });
    const onSendDirectly = vi.fn(async () => { throw new Error('send rejected'); });
    const onInsertToDraft = vi.fn(async () => { throw new Error('draft rejected'); });
    const mounted = mountReactTree(<CodeReviewPane {...props({ onSendDirectly, onInsertToDraft })} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    for (const [label, message] of [['直接发送', 'send rejected'], ['填入修复', 'draft rejected']]) {
      const button = findElements(mounted.tree, el => el.type === 'button' && extractNodeText(el) === label)[0]!;
      (button.props.onClick as () => void)();
      await mounted.settle(env);
      expect(extractNodeText(mounted.tree)).toContain(message);
    }
    expect(onSendDirectly).toHaveBeenCalledOnce();
    expect(onInsertToDraft).toHaveBeenCalledOnce();
    expect(reviewUpdateFindingStatus).not.toHaveBeenCalled();
  });

  it('填入修复、直接发送与忽略均更新状态，禁止直发时保留禁用原因', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    vi.mocked(reviewGetGitContext).mockResolvedValue({ ok: true, data: gitContext(), message: null });
    vi.mocked(reviewGetReports).mockResolvedValue({ ok: true, data: [report()], message: null });
    vi.mocked(reviewUpdateFindingStatus).mockResolvedValue({ ok: true, data: { updated: true }, message: null });
    const onInsertToDraft = vi.fn();
    const onSendDirectly = vi.fn();
    const mounted = mountReactTree(<CodeReviewPane {...props({
      onInsertToDraft,
      onSendDirectly,
      canSendDirectly: false,
      cannotSendReason: '主会话正在运行',
    })} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    const button = (label: string) => findElements(mounted.tree, (element) => element.type === 'button' && extractNodeText(element) === label)[0];
    const send = button('直接发送');
    expect(send?.props.disabled).toBe(true);
    expect(send?.props.title).toBe('主会话正在运行');

    (button('填入修复')!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(onInsertToDraft).toHaveBeenCalledTimes(1);
    expect(onInsertToDraft.mock.calls[0]?.[0]).toContain('src/auth.ts:42-55');
    expect(onInsertToDraft.mock.calls[0]?.[0]).toContain('认证可绕过');
    expect(reviewUpdateFindingStatus).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess_review', reportId: 'report_1', findingId: 'finding_p0', status: 'sent_to_fix',
    }));
    expect(onSendDirectly).not.toHaveBeenCalled();

    (button('忽略')!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(reviewUpdateFindingStatus).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess_review', reportId: 'report_1', findingId: 'finding_p0', status: 'dismissed',
    }));
  });
});

describe('编辑器审查定位范围', () => {
  beforeEach(() => {
    const eventListeners = new Set<(event: Event) => void>();
    vi.stubGlobal('CustomEvent', class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    });
    vi.stubGlobal('window', {
      addEventListener: (_type: string, listener: (event: Event) => void) => eventListeners.add(listener),
      removeEventListener: (_type: string, listener: (event: Event) => void) => eventListeners.delete(listener),
      dispatchEvent: (event: Event) => {
        for (const listener of [...eventListeners]) listener(event);
        return true;
      },
    });
  });

  it('保留 endLine、将早于起始行的结束行夹紧，并在事件与消费结果中一致转发', () => {
    const observed: number[] = [];
    const unsubscribe = subscribePendingEditorReveal((entry) => {
      observed.push(entry.line, entry.endLine ?? -1);
    });
    const entry = setPendingEditorReveal({
      sessionId: 'sess_review',
      path: 'src/auth.ts',
      line: 42,
      column: 3,
      endLine: 55,
    });
    unsubscribe();

    expect(entry.endLine).toBe(55);
    expect(observed).toEqual([42, 55]);
    expect(peekPendingEditorReveal('sess_review', 'F:/repo/src/auth.ts')?.endLine).toBe(55);
    expect(consumePendingEditorReveal('sess_review', 'F:/repo/src/auth.ts')).toMatchObject({
      line: 42,
      column: 3,
      endLine: 55,
    });
    expect(consumePendingEditorReveal('sess_review', 'F:/repo/src/auth.ts')).toBeNull();
  });

  it('endLine 缺省或小于 line 时回落到起始行', () => {
    expect(setPendingEditorReveal({ path: 'a.ts', line: 8, endLine: 2 }).endLine).toBe(8);
    clearPendingEditorReveal();
    expect(setPendingEditorReveal({ path: 'a.ts', line: 9 }).endLine).toBe(9);
  });
});

describe('编辑器审查定位高亮', () => {
  it('编辑器高亮使用审查装饰类，装饰清理由定位生命周期负责', () => {
    expect(editorPaneSource).toContain("className: 'jsll-editor-reveal-highlight'");
    expect(editorPaneSource).toContain('setTimeout(clearRevealHighlight, 2500)');
    expect(editorPaneSource).toContain('clearRevealHighlight();');
  });

  it.each([
    { filePath: 'README.md', modeButton: '源码' },
    { filePath: 'preview.html', modeButton: '源码' },
    { filePath: 'data.csv', modeButton: '源码' },
  ])('$filePath 从预览自动切源码，装饰覆盖 endLine 并在 2.5 秒后清除', async ({ filePath, modeButton }) => {
    const readFile = vi.fn(async () => ({
      path: filePath,
      content: '# title\nline two\nline three\nline four\nline five\n',
      encoding: 'utf-8' as const,
      sha256: 'sha1',
      sizeBytes: 60,
      truncated: false,
    }));
    const readMedia = vi.fn(async () => ({
      path: filePath,
      kind: 'text' as const,
      mimeType: 'text/plain',
      sizeBytes: 60,
      dataUrl: null,
    }));
    const readTree = vi.fn(async () => []);
    const env = new FakeBrowserEnv({
      workbenchReadFileRaw: readFile,
      workbenchReadMediaPreview: readMedia,
      workbenchReadTree: readTree,
    });
    browserFixture.activeEnv = env;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    setPendingEditorReveal({ sessionId: 'sess_review', path: filePath, line: 2, column: 2, endLine: 4 });
    const mounted = mountReactTree(<EditorPane sessionId="sess_review" filePath={filePath} themeMode="light" active />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2500);
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    const sourceButton = findElements(mounted.tree, (element) => element.type === 'button' && extractNodeText(element) === modeButton)[0];
    expect(sourceButton?.props['aria-pressed']).toBe(true);

    const editor = monacoTracker.editors[0]!;
    expect(editor.revealLineInCenter).toHaveBeenCalledWith(2);
    expect(editor.setPosition).toHaveBeenCalledWith({ lineNumber: 2, column: 2 });
    expect(editor.createDecorationsCollection).toHaveBeenCalledTimes(1);
    const collection = editor.createDecorationsCollection.mock.results[0]?.value as {
      set: ReturnType<typeof vi.fn>;
    };
    expect(collection.set).toHaveBeenCalledTimes(1);
    const appliedDecoration = collection.set.mock.calls[0]?.[0]?.[0] as {
      range: { startLineNumber: number; endLineNumber: number; endColumn: number };
      options: { isWholeLine: boolean; className: string };
    };
    expect(appliedDecoration.range).toMatchObject({ startLineNumber: 2, endLineNumber: 4 });
    expect(appliedDecoration.range.endColumn).toBeGreaterThan(1);
    expect(appliedDecoration.options).toMatchObject({ isWholeLine: true, className: 'jsll-editor-reveal-highlight' });

    setPendingEditorReveal({ sessionId: 'sess_review', path: filePath, line: 100, endLine: 120 });
    const lastLine = editor.getModel()!.getLineCount();
    expect(editor.revealLineInCenter).toHaveBeenLastCalledWith(100);
    const latestDecoration = editor.createDecorationsCollection.mock.results.at(-1)?.value as { set: ReturnType<typeof vi.fn> };
    expect(latestDecoration.set).toHaveBeenCalledWith([expect.objectContaining({
      range: expect.objectContaining({ startLineNumber: lastLine, endLineNumber: lastLine }),
    })]);

    const clearDecoration = latestDecoration as unknown as { clear: ReturnType<typeof vi.fn> };
    const clearCallsAtReveal = clearDecoration.clear.mock.calls.length;
    mounted.unmount();
    expect(clearDecoration.clear.mock.calls.length).toBeGreaterThan(clearCallsAtReveal);
  });

  it('切换会话立即清除旧审查高亮与待消费定位', async () => {
    const filePath = 'README.md';
    const env = new FakeBrowserEnv({
      workbenchReadFileRaw: vi.fn(async () => ({
        path: filePath,
        content: '# title\nline two\nline three\n',
        encoding: 'utf-8' as const,
        sha256: 'sha1',
        sizeBytes: 30,
        truncated: false,
      })),
      workbenchReadMediaPreview: vi.fn(async () => ({
        path: filePath,
        kind: 'text' as const,
        mimeType: 'text/plain',
        sizeBytes: 30,
        dataUrl: null,
      })),
      workbenchReadTree: vi.fn(async () => []),
    });
    browserFixture.activeEnv = env;
    setPendingEditorReveal({ sessionId: 'sess_review', path: filePath, line: 2, column: 1, endLine: 3 });
    const mounted = mountReactTree(<EditorPane sessionId="sess_review" filePath={filePath} themeMode="light" active />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    const editor = monacoTracker.editors[0]!;
    const collection = editor.createDecorationsCollection.mock.results[0]?.value as { clear: ReturnType<typeof vi.fn> };
    const clearCallsBeforeSwitch = collection.clear.mock.calls.length;
    mounted.update(<EditorPane sessionId="sess_other" filePath={filePath} themeMode="light" active />);
    expect(collection.clear.mock.calls.length).toBeGreaterThan(clearCallsBeforeSwitch);
    expect(peekPendingEditorReveal('sess_other', filePath)).toBeNull();
  });
});
