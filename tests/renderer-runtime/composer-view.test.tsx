import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, inlineEditorRecords, mountReactTree,
} from './plan18-stage2-ui-harness';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SafeTextRenderer } from '../../src/renderer/src/components/common/SafeTextRenderer';
import { Composer, ComposerSlashMenu, type ComposerHandle, type ComposerProps } from '../../src/renderer/src/components/chat/Composer';
import { buildSlashCommandMenu } from '../../src/renderer/src/components/chat/composer-slash';
import { ComposerAttachments } from '../../src/renderer/src/components/chat/ComposerAttachments';
import { ComposerModeDashboard, ComposerWorkBar } from '../../src/renderer/src/components/chat/ComposerWorkBar';
import {
  markRewrittenReclaimedAttachments,
  renderComposerFeedback,
  type ComposerAttachment,
} from '../../src/renderer/src/components/chat/composer-model';
import { extractUserMessageMeta, unwrapAllComposerChips } from '@shared/composer-chips';
import { ReasoningEffortSlider } from '../../src/renderer/src/components/chat/ReasoningEffortSlider';
import { GoalCountdownBar } from '../../src/renderer/src/components/chat/GoalRecoveryBar';
import { useWorkspaceExtensions } from '../../src/renderer/src/hooks/useWorkspaceExtensions';
import type { GoalCountdown, RunEvent, SlashCommandEntry, SessionGoal, SubagentProfile, TodoItem } from '../../src/shared/contracts';
import type { PluginSummary } from '../../src/shared/plugin';
import { getLocale, setActiveLocale, t } from '../../src/shared/i18n/index.js';

vi.mock('@renderer/components/ui/Popover', () => ({
  Popover: ({ open, onOpenChange, trigger, children }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    trigger: React.ReactElement<{ onClick?: () => void }>;
    children: React.ReactNode;
  }) => (
    <>
      {React.cloneElement(trigger, { onClick: () => onOpenChange?.(!open) })}
      {open ? children : null}
    </>
  ),
}));

const noop = () => undefined;
const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

const composerProps: ComposerProps = {
  draft: '',
  onDraftChange: noop,
  onSend: noop,
  permissionMode: 'ask',
  onPermissionModeChange: noop,
  providers: [],
  modelMetadata: [],
  selectedProviderId: null,
  selectedModelId: null,
  onSelectModel: noop,
  reasoningEffort: null,
  onReasoningEffortChange: noop,
  reasoningSliderEffect: 'stars',
  reducedMotion: false,
  onOpenProviderSettings: noop,
};

describe('Composer 底栏', () => {
  it('斜杠菜单选项支持读屏发出的 click，长指令名使用单行截断', () => {
    const entry = {
      id: 'long-command', command: 'project-command-with-a-very-long-name', title: '项目指令',
      source: 'project', enabled: true, shadowedBy: null, executionKind: 'prompt',
    } as SlashCommandEntry;
    const menu = buildSlashCommandMenu([entry], '');
    const onSelect = vi.fn();
    const mounted = mountReactTree(<ComposerSlashMenu {...menu} activeIndex={0} onSelect={onSelect}
      onHighlight={noop} onOpenCommandsSettings={noop} />);
    activeUnmounts.push(mounted.unmount);
    const [option] = findElements(mounted.tree, element => element.props.role === 'option');
    expect(option?.props['aria-selected']).toBe(true);
    expect(typeof option?.props.onClick).toBe('function');
    (option!.props.onClick as () => void)();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(entry, 'click');
    expect(findElements(mounted.tree, element => String(element.props.className).includes('truncate') &&
      extractNodeText(element) === `/${entry.command}`)).toHaveLength(1);
  });
  it('运行中保留停止键，填入草稿后还可独立发送引导', async () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    const onStop = vi.fn();
    const onSendAttachments = vi.fn();
    const onDraftChange = vi.fn();
    const renderComposer = (draft: string) => (
      <Composer {...composerProps} draft={draft} isRunning onStop={onStop}
        onDraftChange={onDraftChange} onSendAttachments={onSendAttachments} />
    );
    const mounted = mountReactTree(renderComposer(''));
    activeUnmounts.push(() => mounted.unmount());

    const findStop = () => findElements(mounted.tree, (el) => el.props['aria-label'] === '停止生成');
    const findGuidance = () => findElements(mounted.tree, (el) =>
      String(el.props['aria-label']).startsWith('发送引导'));
    expect(findStop()).toHaveLength(1);
    expect(findGuidance()).toHaveLength(0);

    mounted.update(renderComposer('先检查测试结果'));
    expect(findStop(), '有草稿时仍保留停止键').toHaveLength(1);
    expect(findGuidance()).toHaveLength(1);
    (findStop()[0]!.props.onClick as () => void)();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onDraftChange).not.toHaveBeenCalled();
    expect(onSendAttachments).not.toHaveBeenCalled();
    (findGuidance()[0]!.props.onClick as () => void)();
    expect(onSendAttachments).toHaveBeenCalledWith('先检查测试结果', [], 'inject');
    expect(onDraftChange).toHaveBeenCalledWith('');
    await mounted.settle(browserFixture.activeEnv);
  });

  it('输入框持续态显示右上角仪表盘与边框联动，编排器激活时隐藏计划退出键', () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    const onWorkModeChange = vi.fn();
    const renderComposer = (active: boolean) => (
      <Composer {...composerProps} workMode="plan" goalContinuationEnabled
        planExitDisabled={active}
        onWorkModeChange={onWorkModeChange}
        orchestratorPicker={{
          active, phase: 'plan', planner: '规划模型', executor: '执行模型',
          onSelect: noop, onSwitchPhase: noop, onOpenSettings: noop,
        }} />
    );
    const mounted = mountReactTree(renderComposer(false));
    activeUnmounts.push(() => mounted.unmount());
    const findDashboard = () => findElements(mounted.tree, (el) => el.props['data-testid'] === 'composer-mode-dashboard');
    const findExitPlan = () => findElements(mounted.tree, (el) => el.props['data-testid'] === 'composer-mode-dashboard-exit');
    expect(findDashboard()).toHaveLength(1);
    expect(findDashboard()[0]!.props['data-mode']).toBe('plan');
    expect(findElements(mounted.tree, (el) => el.props['data-composer-mode'] === 'plan')).toHaveLength(1);
    (findDashboard()[0].props.onClick as () => void)();
    mounted.flush();
    expect(findExitPlan()).toHaveLength(1);
    expect(findElements(mounted.tree, (el) => el.props['aria-label'] === '关闭持续推进')).toHaveLength(0);
    (findExitPlan()[0]!.props.onClick as () => void)();
    expect(onWorkModeChange).toHaveBeenCalledExactlyOnceWith('chat');

    mounted.update(renderComposer(true));
    expect(findExitPlan()).toHaveLength(0);
    expect(findElements(mounted.tree, (el) =>
      String(el.props['aria-label']).includes('编排器 · 规划'))).toHaveLength(1);
  });

  it('ComposerModeDashboard 覆盖 Plan 审批/预挂目标、Goal 轮次与暂停恢复、以及完成后隐藏', () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    const onExitPlan = vi.fn();
    const onToggleGoalActive = vi.fn();
    const onClearGoal = vi.fn();

    const chatHtml = renderToString(<ComposerModeDashboard workMode="chat" goal={null} />);
    expect(chatHtml).toContain('data-empty="1"');
    expect(chatHtml).not.toContain('data-twin-rail-left');

    const doneGoal: SessionGoal = {
      objective: '已完成目标',
      status: 'done',
      continuation: true,
      rounds: 2,
      maxRounds: 10,
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T00:00:00Z',
    };
    expect(renderToString(<ComposerModeDashboard workMode="goal" goal={doneGoal} />)).toContain('data-empty="1"');

    const queuedGoal: SessionGoal = { ...doneGoal, status: 'active' };
    const planHtml = textOf(renderToString(
      <ComposerModeDashboard
        workMode="plan"
        goal={queuedGoal}
        hasPendingPlanApproval
        onExitPlan={onExitPlan}
        popoverController={{ isOpen: (key) => key === 'left', onOpenChange: () => noop }}
      />,
    ));
    expect(planHtml).toContain('data-mode="plan"');
    expect(planHtml).toContain('计划待审批');
    expect(planHtml).toContain('批准后转目标');

    const pausedGoal: SessionGoal = {
      ...doneGoal,
      status: 'paused',
      blockedReason: '达到自动续跑轮次上限',
    };
    const mountedGoal = mountReactTree(
      <ComposerModeDashboard
        workMode="goal"
        goal={pausedGoal}
        onToggleGoalActive={onToggleGoalActive}
        onClearGoal={onClearGoal}
      />,
    );
    activeUnmounts.push(() => mountedGoal.unmount());
    const [goalTrigger] = findElements(mountedGoal.tree, (el) => el.props['data-twin-rail-left'] === 'true');
    expect(goalTrigger.props['data-goal-status']).toBe('paused');
    (goalTrigger.props.onClick as () => void)();
    mountedGoal.flush();
    expect(extractNodeText(mountedGoal.tree)).toContain('第 2/10 轮');
    expect(extractNodeText(mountedGoal.tree)).toContain('达到自动续跑轮次上限');
    const [resume] = findElements(mountedGoal.tree, (el) => el.type === 'button' && extractNodeText(el) === '继续推进');
    (resume.props.onClick as () => void)();
    expect(onToggleGoalActive).toHaveBeenCalledExactlyOnceWith(true);
    const [closeBtn] = findElements(mountedGoal.tree, (el) => el.type === 'button' && extractNodeText(el) === '结束目标');
    expect(closeBtn).toBeDefined();
    (closeBtn!.props.onClick as () => void)();
    expect(onClearGoal).toHaveBeenCalledTimes(1);
  });

  it('协作胶囊显示专员名，润色只随正文出现，加号菜单保留清空输入', () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    const profile: SubagentProfile = {
      assetId: 'assistant_asset', slug: 'quality-review', name: '质量复核专员',
      description: '', systemPrompt: '', scope: 'global', filePath: '/agents/quality-review.md',
      modelId: null, enableWrite: false, enableMcp: false, workspaceMode: 'inherit',
      autoMatch: false, relationMode: 'inherit', updatedAt: '2026-12-03T00:00:00.000Z',
    };
    const onSelect = vi.fn();
    const renderComposer = (draft: string) => (
      <Composer {...composerProps} draft={draft} subagentProfiles={[profile]}
        collaboration={{ projectId: null, selection: { kind: 'subagent', profileId: profile.assetId }, onSelect }} />
    );
    const mounted = mountReactTree(renderComposer(''));
    activeUnmounts.push(() => mounted.unmount());
    const findLabel = (label: string) => findElements(mounted.tree, (el) => el.props['aria-label'] === label);
    expect(extractNodeText(mounted.tree), '选中专员需显示具体名字').toContain(profile.name);
    expect(findLabel('润色输入内容'), '空正文不应显示润色').toHaveLength(0);
    (findLabel('取消协作选择')[0]!.props.onClick as () => void)();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(null);

    mounted.update(renderComposer('需要润色的正文'));
    expect(findLabel('润色输入内容')).toHaveLength(1);
    expect(findLabel('添加内容或切换能力')).toHaveLength(1);
    (findLabel('添加内容或切换能力')[0]!.props.onClick as () => void)();
    mounted.flush();
    const menuText = findElements(mounted.tree, (el) => el.props.role === 'menuitem').map(extractNodeText);
    expect(menuText.some((text) => text.startsWith('清空输入'))).toBe(true);
    expect(menuText.some((text) => text.startsWith('清空待办')), '加号菜单不应再有清空待办').toBe(false);
  });

  it('语音授权被拒时工具栏原位反馈，停止与插话按钮仍可使用', async () => {
    const getVoiceEngineStatus = vi.fn(async () => ({ installed: true }));
    const grantMicrophone = vi.fn(async () => ({ granted: false }));
    const revokeMicrophone = vi.fn(async () => undefined);
    const env = new FakeBrowserEnv({ getVoiceEngineStatus, grantMicrophone, revokeMicrophone });
    browserFixture.activeEnv = env;
    const voicePlugin: PluginSummary = {
      manifest: { id: 'voice-input', name: '语音输入', version: '1.0.0', description: '', kind: 'capability' },
      dir: '/plugins/voice-input', enabled: true, loadError: null,
    };
    const mounted = mountReactTree(
      <Composer {...composerProps} draft="待发送的草稿" isRunning onStop={noop} plugins={[voicePlugin]} />,
    );
    activeUnmounts.push(() => mounted.unmount());
    const findLabel = (label: string) => findElements(mounted.tree, (el) => el.props['aria-label'] === label);
    expect(findLabel('语音输入')).toHaveLength(1);
    expect(findLabel('语音录制控制条')).toHaveLength(0);
    (findLabel('语音输入')[0]!.props.onClick as () => void)();
    await mounted.settle(env);

    expect(getVoiceEngineStatus).toHaveBeenCalledTimes(1);
    expect(grantMicrophone).toHaveBeenCalledTimes(1);
    const [surface] = findElements(mounted.tree, (el) => String(el.props.className ?? '').includes('composer-surface'));
    const rows = React.Children.toArray(surface!.props.children as React.ReactNode);
    expect(findLabel('语音录制控制条')).toHaveLength(0);
    const [toolbar] = rows.filter((row) => findElements(row, (el) => el.props['aria-label'] === '停止生成').length > 0);
    expect(toolbar).toBeDefined();
    expect(findElements(toolbar, (el) => String(el.props['aria-label']).startsWith('发送引导'))).toHaveLength(1);
    expect(findElements(toolbar, (el) => el.props['data-composer-voice-button'] === 'true')).toHaveLength(1);
    expect(extractNodeText(toolbar)).toContain('麦克风未获授权');

    const previousLocale = getLocale();
    setActiveLocale('en-US');
    try {
      mounted.flush();
      expect(extractNodeText(mounted.tree)).toContain('Microphone access was denied.');
      expect(grantMicrophone).toHaveBeenCalledTimes(1);
    } finally {
      setActiveLocale(previousLocale);
      mounted.flush();
    }
    expect(revokeMicrophone).not.toHaveBeenCalled();
    expect(findLabel('语音录制控制条')).toHaveLength(0);
    expect(findLabel('语音输入')).toHaveLength(1);
  });
});

describe('输入台发送与编辑回归', () => {
  it('在发送元数据中保留双模式和表情语义，正文保持用户原句', async () => {
    const filePath = '/ws/sticker.png';
    const env = new FakeBrowserEnv({
      inspectAttachment: vi.fn(async () => ({
        state: 'ok', message: null, attachment: {
          id: 'sticker1', path: filePath, name: 'sticker.png', kind: 'image', sizeBytes: 64, sha256: 'a'.repeat(64),
        },
      })),
    });
    browserFixture.activeEnv = env;
    const ref = React.createRef<ComposerHandle>();
    const send = vi.fn();
    const mounted = mountReactTree(<Composer {...composerProps} ref={ref} workspaceRoot="/ws"
      workMode="plan" goalContinuationEnabled draft="收到" onSendAttachments={send} />);
    activeUnmounts.push(() => mounted.unmount());
    ref.current?.insertFromPlugin?.({ mode: 'attach', filePath, label: '点头', tags: ['同意'] });
    await mounted.settle(env);

    const button = findElements(mounted.tree, el => el.props['aria-label'] === '发送消息')[0];
    expect(button?.props.disabled).toBe(false);
    (button!.props.onClick as () => void)();
    expect(send).toHaveBeenCalledWith(expect.any(String), [expect.objectContaining({ path: filePath })]);
    const [packed] = send.mock.calls[0] as [string];
    expect(extractUserMessageMeta(packed)).toEqual({
      body: '收到',
      meta: { badges: ['plan', 'goal'], stickers: [{ name: 'sticker.png', label: '点头', tags: ['同意'] }] },
    });
    expect(unwrapAllComposerChips(packed)).toContain('点头');
  });

  it('润色回执在修改草稿后到达，接受时保留新内容', async () => {
    let finish!: (result: { ok: boolean; text: string }) => void;
    const polishText = vi.fn(() => new Promise<{ ok: boolean; text: string }>(resolve => { finish = resolve; }));
    const env = new FakeBrowserEnv({ polishText });
    browserFixture.activeEnv = env;
    const onDraftChange = vi.fn();
    const mounted = mountReactTree(<Composer {...composerProps} draft="原稿" onDraftChange={onDraftChange} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    const click = (predicate: Parameters<typeof findElements>[1]) => {
      const button = findElements(mounted.tree, el => typeof el.props.onClick === 'function' && predicate(el))[0];
      expect(button).toBeDefined();
      (button!.props.onClick as () => void)();
      mounted.flush();
    };
    click(el => el.props['aria-label'] === '润色输入内容');
    click(el => el.props.role === 'menuitem' && extractNodeText(el).startsWith('修错'));
    expect(polishText).toHaveBeenCalledWith(expect.objectContaining({ text: '原稿' }));
    const editor = inlineEditorRecords.at(-1)!;
    editor.markdown = '我接着改的草稿';
    editor.onChange(editor.markdown);
    finish({ ok: true, text: '旧稿润色结果' });
    await mounted.settle(env);
    click(el => el.type === 'button' && extractNodeText(el) === '接受');
    expect(onDraftChange).toHaveBeenLastCalledWith('我接着改的草稿');
    expect(extractNodeText(mounted.tree)).toContain('等待润色期间草稿已有改动');
  });

  it('推理滑条拖动途中只预览，松手提交一次，取消不提交', () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    const onChange = vi.fn();
    const mounted = mountReactTree(<ReasoningEffortSlider levels={['low', 'medium', 'high']} value="low"
      onChange={onChange} effect="minimal" reducedMotion={false} />);
    activeUnmounts.push(() => mounted.unmount());
    const slider = () => findElements(mounted.tree, el => el.props.role === 'slider')[0]!;
    const currentTarget = { setPointerCapture: vi.fn(), getBoundingClientRect: () => ({ left: 0, width: 160 }) };
    const gesture = (handler: string, clientX: number, type: string) => {
      (slider().props[handler] as (event: unknown) => void)({ pointerId: 1, button: 0, type, clientX, currentTarget });
      mounted.flush();
    };
    gesture('onPointerDown', 15, 'pointerdown');
    gesture('onPointerMove', 1000, 'pointermove');
    expect(onChange).not.toHaveBeenCalled();
    expect(findElements(slider(), el => (el.props.style as { transition?: string })?.transition === 'none').length)
      .toBeGreaterThan(0);
    gesture('onPointerUp', 1000, 'pointerup');
    expect(onChange).toHaveBeenCalledExactlyOnceWith('high');
    gesture('onPointerDown', 150, 'pointerdown');
    gesture('onPointerCancel', 150, 'pointercancel');
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe('目标续行让位', () => {
  it('消费宿主倒计时事件，打字暂停，停敲恢复，用户可立即继续', async () => {
    let listener!: (event: RunEvent) => void;
    const control = vi.fn(async () => true);
    const unsubscribe = vi.fn();
    const env = new FakeBrowserEnv({
      subscribe: (_id: string, next: (event: RunEvent) => void) => { listener = next; return unsubscribe; },
      controlGoalCountdown: control,
    });
    browserFixture.activeEnv = env;
    const sessionId = 'main-goal';
    const view = (typing: boolean) => <GoalCountdownBar sessionId={sessionId} typing={typing} />;
    const mounted = mountReactTree(view(false));
    activeUnmounts.push(() => mounted.unmount());
    const emit = (status: GoalCountdown['status'], deadlineAt: string | null = null) => {
      listener({ type: 'goal.countdown', payload: { id: 'goal1', status, deadlineAt } } as RunEvent);
      mounted.flush();
    };

    emit('counting', new Date(Date.now() + 3000).toISOString());
    expect(extractNodeText(mounted.tree)).toContain('3 秒后继续');
    mounted.update(view(true));
    expect(control).toHaveBeenLastCalledWith({ sessionId, countdownId: 'goal1', action: 'set_typing', typing: true });
    emit('typing');
    expect(extractNodeText(mounted.tree)).toContain('目标续行已让位');
    mounted.update(view(false));
    expect(control).toHaveBeenLastCalledWith({ sessionId, countdownId: 'goal1', action: 'set_typing', typing: false });

    emit('counting', new Date(Date.now() + 3000).toISOString());
    const next = findElements(mounted.tree, el => el.type === 'button' && extractNodeText(el) === '立即继续')[0]!;
    (next.props.onClick as () => void)();
    expect(control).toHaveBeenLastCalledWith({ sessionId, countdownId: 'goal1', action: 'continue_now' });
    emit('closed');
    await mounted.settle(env);
    expect(mounted.tree).toBeNull();
  });
});

it('切换工作区即刻清除旧命令，并忽略上一工作区晚到的命令回执', async () => {
  const command = (name: string) => ({ id: name, command: name }) as SlashCommandEntry;
  type Overview = { commands: SlashCommandEntry[] };
  let lateResponse: ((result: Overview) => void) | undefined;
  let readsInA = 0;
  const commandListOverview = vi.fn((root: string) => {
    if (root === '/a' && ++readsInA === 1) {
      return Promise.resolve({ commands: [command('old')] });
    }
    if (root === '/a') return new Promise<Overview>(resolve => { lateResponse = resolve; });
    return Promise.resolve({ commands: [command('current')] });
  });
  const env = new FakeBrowserEnv({ commandListOverview });
  browserFixture.activeEnv = env;
  const View = ({ root }: { root: string }) => {
    const { slashCommands } = useWorkspaceExtensions(
      { settingsOpen: true } as Parameters<typeof useWorkspaceExtensions>[0],
      { activeWorkspaceRoot: root } as Parameters<typeof useWorkspaceExtensions>[1],
    );
    return <div>{slashCommands.map(entry => entry.command).join(' ')}</div>;
  };
  const mounted = mountReactTree(<View root="/a" />);
  activeUnmounts.push(() => mounted.unmount());
  await mounted.settle(env);
  expect(extractNodeText(mounted.tree)).toBe('old');
  window.dispatchEvent(new Event('jsll:commands-changed'));
  expect(lateResponse).toBeTypeOf('function');
  mounted.update(<View root="/b" />);
  expect(extractNodeText(mounted.tree)).toBe('');
  await mounted.settle(env);
  expect(extractNodeText(mounted.tree)).toBe('current');
  lateResponse?.({ commands: [command('old-late')] });
  await mounted.settle(env);
  expect(extractNodeText(mounted.tree)).toBe('current');
});

describe('SafeTextRenderer（SSR 字符串断言）', () => {
  it('渲染标题、列表、表格、代码块与链接，且链接 href 经过安全过滤', () => {
    const html = textOf(
      renderToString(
        <SafeTextRenderer
          text={[
            '# 一级标题',
            '',
            '- 第一项',
            '- 第二项',
            '',
            '| 列A | 列B |',
            '| --- | --- |',
            '| 1 | 2 |',
            '',
            '```ts',
            'const a = 1;',
            '```',
            '',
            '见 [文档](https://example.com/x)',
          ].join('\n')}
        />,
      ),
    );
    expect(html).toContain('一级标题');
    expect(html).toContain('<ul');
    expect(html).toContain('<table');
    expect(html).toContain('const a = 1;');
    expect(html).toContain('href="https://example.com/x"');
    expect(html).toContain('rel="noreferrer noopener"');
  });

  it('不安全协议不出现在 href 中，只作为纯文本保留', () => {
    const html = textOf(
      renderToString(<SafeTextRenderer text="[点我](javascript:alert(1))" />),
    );
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('javascript:alert(1)');
  });

  it('plainPreWrap 保持原样换行（reasoning 用），不解析 Markdown', () => {
    const html = textOf(
      renderToString(<SafeTextRenderer text={'# 不是标题\n- 不是列表'} plainPreWrap />),
    );
    expect(html).toContain('# 不是标题');
    expect(html).not.toContain('<ul');
  });
});

describe('ComposerAttachments / ComposerWorkBar（SSR 字符串断言）', () => {
  const imageAttachment: ComposerAttachment = {
    localId: 'l1',
    path: '/w/shot.png',
    name: 'shot.png',
    kind: 'image',
    state: 'ok',
    attachment: {
      id: 'att_1',
      kind: 'image',
      path: '/w/shot.png',
      name: 'shot.png',
      sha256: 'a'.repeat(64),
      sizeBytes: 2048,
      mimeType: 'image/png',
      createdAt: '2026-11-17T00:00:00.000Z',
    },
    previewDataUrl: 'data:image/png;base64,AAAA',
    message: null,
  };

  it('附件 chip 带可访问的移除按钮与大小', () => {
    const html = textOf(
      renderToString(
        <ComposerAttachments items={[imageAttachment]} onRemove={noop} />,
      ),
    );
    expect(html).toContain('aria-label="移除附件 shot.png"');
    expect(html).toContain('2.0 KB');
    expect(html).toContain('shot.png');
  });

  it('失效附件显示原因与「重新选择」，不静默消失', () => {
    const html = textOf(
      renderToString(
        <ComposerAttachments
          items={[
            {
              ...imageAttachment,
              state: 'missing',
              attachment: null,
              message: '附件原文件已不存在',
            },
          ]}
          onRemove={noop}
          onReplace={noop}
        />,
      ),
    );
    expect(html).toContain('文件已不存在');
    expect(html).toContain('重新选择');
    expect(html).toContain('附件原文件已不存在');
  });

  it('目标与待办栏：折叠时一行摘要，展开时列出状态', () => {
    const goal: SessionGoal = {
      objective: '把输入台附件做完',
      status: 'active',
      createdAt: '2026-11-17T00:00:00.000Z',
      updatedAt: '2026-11-17T00:00:00.000Z',
    };
    const todos: TodoItem[] = [
      { id: 't1', content: '读需求', status: 'completed' },
      { id: 't2', content: '写实现', status: 'in_progress' },
    ];

    const collapsed = textOf(
      renderToString(
        <ComposerWorkBar
          goal={goal}
          todos={todos}
          expanded={false}
          onToggleExpanded={noop}
        />,
      ),
    );
    expect(collapsed).toContain('目标：把输入台附件做完');
    expect(collapsed).toContain('待办 1/2');
    expect(collapsed).toContain('当前：写实现');
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).not.toContain('读需求');

    const expanded = textOf(
      renderToString(
        <ComposerWorkBar goal={goal} todos={todos} expanded onToggleExpanded={noop} />,
      ),
    );
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain('读需求');
    expect(expanded).toContain('写实现');
    expect(expanded).toContain('进行中');
  });

  it('既无目标也无待办时整块不渲染', () => {
    const html = renderToString(
      <ComposerWorkBar goal={null} todos={[]} expanded={false} onToggleExpanded={noop} />,
    );
    expect(html).toBe('');
  });
});

describe('取回排队消息的附件原哈希核对', () => {
  const ok = (path: string, sha: string, originalPath: string, originalSha?: string): ComposerAttachment => ({
    localId: path, path, name: 'a.png', kind: 'image', state: 'ok',
    attachment: {
      id: path, path, name: 'a.png', kind: 'image', sha256: sha,
      sizeBytes: 1, mimeType: 'image/png', createdAt: '2026-11-28T00:00:00.000Z',
    },
    previewDataUrl: null, message: null,
    draftReference: { path: originalPath, kind: 'image', sha256: originalSha },
  });

  it('按预检来源逐项核对；相对同名路径解析后仍能识别两份改写', () => {
    const [first, second, intact, legacy] = markRewrittenReclaimedAttachments([
      ok('F:/ws/one/a.png', 'h2', './one/old/../a.png', 'h1'),
      ok('F:/ws/two/a.png', 'h4', 'two/./a.png', 'h3'),
      ok('F:/ws/three/a.png', 'h5', '../ws/three/a.png', 'H5'),
      ok('F:/ws/four/a.png', 'h5', 'four/a.png'),
    ]);
    expect(first?.state).toBe('changed');
    expect(first?.message && renderComposerFeedback(first.message)).toContain('文件内容已被改写');
    expect(second?.state).toBe('changed');
    expect(intact?.state).toBe('ok');
    expect(legacy?.state).toBe('ok');
  });

  it('保持已经失效的附件及理由', () => {
    const missing: ComposerAttachment = { ...ok('/w/a.png', 'h2', 'a.png', 'h1'), state: 'missing' };
    expect(markRewrittenReclaimedAttachments([missing])[0]).toBe(missing);
  });
});

describe('队列快照事件判定（行为断言，两端共用真源）', () => {
  it('四类队列事件触发重读；无关事件不触发（成对断言）', async () => {
    const { isQueueSnapshotEvent } = await import('../../src/renderer/src/utils/events');
    const mk = (type: string) => ({ type }) as unknown as Parameters<typeof isQueueSnapshotEvent>[0];
    // 失败重入队会换新 id，只更新报错会让「取回」点空，故四类都要重读宿主快照。
    for (const t of ['queue.changed', 'queue.failed', 'queue.paused', 'queue.resumed']) {
      expect(isQueueSnapshotEvent(mk(t)), `${t} 必须触发重读`).toBe(true);
    }
    // 无关事件不得触发，否则每条消息都多打一次宿主。
    for (const t of ['message.delta', 'turn.completed', 'approval.requested', 'usage.recorded']) {
      expect(isQueueSnapshotEvent(mk(t)), `${t} 不应触发重读`).toBe(false);
    }
  });
});

describe('粘贴与拖放的附件回执', () => {
  const file = (name: string) => new File(['x'], name, { type: name.endsWith('.png') ? 'image/png' : 'text/plain' });
  async function setup(workspaceRoot = '/ws') {
    const inspectAttachment = vi.fn(async ({ path }: { path: string }) => {
      if (path.endsWith('/dir')) return { state: 'rejected', message: '目录不可用', attachment: null };
      if (path.endsWith('.bin')) return {
        state: 'rejected', fallbackReason: 'unsupported_binary', fallbackPath: path, attachment: null,
      };
      return { state: 'ok', message: null, attachment: {
        path, name: path.split('/').at(-1), kind: path.endsWith('.png') ? 'image' : 'text', sizeBytes: 5,
      } };
    });
    const env = new FakeBrowserEnv({
      getPathForFile: (item: File) => item.name.startsWith('lost') || item.type === 'image/png' ? '' : '/ws/' + item.name,
      savePastedImage: async ({ suggestedName }: { suggestedName: string }) =>
        suggestedName === 'bad' ? { error: '写入失败' } : { path: '/ws/' + suggestedName + '.png' },
      inspectAttachment,
    });
    browserFixture.activeEnv = env;
    const change = vi.fn();
    const paths = vi.fn();
    const mounted = mountReactTree(<Composer {...composerProps} draft="原稿" workspaceRoot={workspaceRoot}
      onDraftChange={change} onAttachmentPathsChange={paths} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);
    const paste = inlineEditorRecords.at(-1)!.onPasteFiles!;
    const drop = (files: File[]) => {
      const area = findElements(mounted.tree, el => typeof el.props.onDrop === 'function')[0]!;
      (area.props.onDrop as (event: unknown) => void)({ preventDefault: vi.fn(), dataTransfer: { files, types: ['Files'] } });
    };
    return { mounted, paste, drop, env, change, paths, inspectAttachment };
  }

  it('缺少工作区时不校验、不改草稿', async () => {
    const { mounted, paste, env, change, inspectAttachment } = await setup('');
    paste([file('test.ts')]);
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain(t('chat.composerWorkspaceRequired'));
    expect(inspectAttachment).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
    expect(inlineEditorRecords.at(-1)?.markdown).toBe('原稿');
  });

  it('校验过程中继续输入，降级路径追加到新正文', async () => {
    const { paste, env, mounted, change } = await setup();
    paste([file('large.bin')]);
    await Promise.resolve();
    const editor = inlineEditorRecords.at(-1)!;
    editor.markdown = '新正文';
    editor.onChange(editor.markdown);
    await mounted.settle(env);
    expect(change).toHaveBeenLastCalledWith(expect.stringMatching(/新正文[\s\S]*large\.bin/));
  });

  it.each(['paste', 'drop'] as const)('%s 保留成功项与正文，拒绝和降级分别反馈', async (method) => {
    const context = await setup();
    const { mounted, env, paths, change } = context;
    context[method](['ok.ts', 'lost.md', 'dir', 'bad.png', 'file.bin'].map(file));
    await mounted.settle(env);
    expect(paths).toHaveBeenLastCalledWith(['/ws/ok.ts']);
    expect(change).toHaveBeenLastCalledWith(expect.stringMatching(/原稿[\s\S]*file\.bin/));
    const text = extractNodeText(mounted.tree);
    for (const part of ['lost.md（无法获取本地路径）', 'dir（目录不可用）', 'bad.png（写入失败）', 'file.bin']) {
      expect(text).toContain(part);
    }
    for (const part of ['lost.md', 'file.bin']) {
      expect(findElements(mounted.tree, el => el.type === 'span' && String(el.props.className).includes('select-text')
        && extractNodeText(el).includes(part))).toHaveLength(1);
    }
    expect(findElements(mounted.tree, el => el.type === 'button' && String(el.props.className).includes('select-none')
      && String(el.props.className).includes('shrink-0')).length).toBeGreaterThanOrEqual(2);
  });

  it('已有六项时按顺序收下图片和路径，重复项不占位，超限列前三项', async () => {
    const { mounted, paste, drop, env, paths, change } = await setup();
    const first = Array.from({ length: 6 }, (_, i) => i + '.md');
    paste(first.map(file));
    drop(['0.md', 'pic.png', 'last.ts', 'extra.pdf', 'extra.png', 'more.ts', 'end.md'].map(file));
    await mounted.settle(env);
    expect(paths).toHaveBeenLastCalledWith([...first, 'pic.png', 'last.ts'].map(name => '/ws/' + name));
    const text = extractNodeText(mounted.tree);
    for (const name of ['extra.pdf', 'extra.png', 'more.ts']) expect(text).toContain(name + '（超过附件数量上限）');
    expect(text).toContain('另有 1 项');
    expect(text).not.toContain('end.md');
    expect(change).not.toHaveBeenCalled();
    expect(inlineEditorRecords.at(-1)?.markdown).toBe('原稿');
  });
});
