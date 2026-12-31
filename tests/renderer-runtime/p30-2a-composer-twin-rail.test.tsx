import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ApprovalAuditRecord, FileChange, Message, SessionGoal, TodoItem } from '../../src/shared/contracts';
import { ComposerTwinRail } from '../../src/renderer/src/components/chat/ComposerTwinRail';
import {
  buildTwinRailModel,
  shouldEnableQueueSend,
  summarizeTwinRailCounts,
  visibleTwinRailRightKeys,
  COMPOSER_GOAL_FALLBACK_MAX_ROUNDS,
  dedupeAuditsByTool,
} from '../../src/renderer/src/components/chat/composer-twin-rail';
import { ComposerQueueTray } from '../../src/renderer/src/components/chat/ComposerQueueTray';
import { ComposerModeDashboard } from '../../src/renderer/src/components/chat/ComposerWorkBar';
import { Composer, type ComposerProps } from '../../src/renderer/src/components/chat/Composer';
import composerSource from '../../src/renderer/src/components/chat/Composer.tsx?raw';
import twinRailSource from '../../src/renderer/src/components/chat/ComposerTwinRail.tsx?raw';
import voiceSource from '../../src/renderer/src/components/chat/ComposerVoiceButton.tsx?raw';
import twinPopoverSource from '../../src/renderer/src/components/chat/TwinRailPopover.tsx?raw';
import hardwareSource from '../../src/renderer/src/components/chat/HardwareStatusChip.tsx?raw';
import { StatusCapsuleSections } from '../../src/renderer/src/components/chat/StatusCapsuleSections';
import { ComposerVoiceButton } from '../../src/renderer/src/components/chat/ComposerVoiceButton';
import { UsageBar } from '../../src/renderer/src/components/chat/UsageBar';
import { useTwinRailPopoverController } from '../../src/renderer/src/components/chat/TwinRailPopover';
import twinRailModelSource from '../../src/renderer/src/components/chat/composer-twin-rail.ts?raw';
import usageBarSource from '../../src/renderer/src/components/chat/UsageBar.tsx?raw';
import {
  activeUnmounts,
  browserFixture,
  FakeBrowserEnv,
  extractNodeText,
  findElements,
  mountReactTree,
  inlineEditorRecords,
} from './plan18-stage2-ui-harness';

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
const textOf = (html: string) => html.replace(/<!-- -->/g, '');

const todo: TodoItem = { id: 'todo-1', content: '核对材料', status: 'in_progress' };
const otherTodo: TodoItem = { id: 'todo-2', content: '写结论', status: 'pending' };

const goal: SessionGoal = {
  objective: '把输入台总成一次做对',
  status: 'active',
  continuation: true,
  rounds: 4,
  maxRounds: 20,
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
};

const change = (path: string): FileChange => ({
  id: `change-${path}`,
  sessionId: 'sess-1',
  path,
  addedLines: 88,
  removedLines: 4,
  createdAt: '2026-12-09T00:00:00.000Z',
  turnId: 'turn-1',
  callId: null,
  previousPath: null,
  operation: 'modify',
  patch: null,
  beforeHash: null,
  afterHash: null,
  isBinary: false,
});

const attachmentMessage: Message = {
  id: 'msg-1',
  sessionId: 'sess-1',
  turnId: 'turn-1',
  role: 'user',
  content: '',
  createdAt: '2026-12-09T00:00:00.000Z',
  attachments: [
    { id: 'a1', path: 'docs/需求.md', kind: 'text', name: '需求.md', sha256: 'sha-a' },
    { id: 'a2', path: 'docs/需求.md', kind: 'text', name: '需求.md', sha256: 'sha-a' },
  ],
} as unknown as Message;

const closedController = {
  isOpen: () => false,
  onOpenChange: () => () => undefined,
};

describe('P30-2A 输入台双轨总成', () => {
  it('纯轻聊全空严格 0px：不渲染任何轨道项，也不抢高度', () => {
    const html = textOf(renderToString(<ComposerTwinRail controller={closedController} />));
    expect(html).toContain('data-empty="1"');
    expect(html).not.toContain('data-twin-rail-item');
    expect(html).not.toContain('composer-twin-rail-right');
  });

  it('三种模式待办一律固定在右轨首位，且不出现双分数裸拼', () => {
    const render = (input: {
      workMode?: 'chat' | 'plan' | 'goal';
      goal?: SessionGoal | null;
      goalContinuationEnabled?: boolean;
      isRunning?: boolean;
    }) => textOf(renderToString(
      <ComposerTwinRail
        todos={[todo, otherTodo]}
        controller={closedController}
        {...input}
      />,
    ));

    const chatHtml = render({ workMode: 'chat' });
    expect(chatHtml).toContain('data-twin-rail-item="todos"');
    expect(chatHtml).toContain('待办 0/2');

    const planHtml = render({ workMode: 'plan', goal: { ...goal, status: 'done' } });
    expect(planHtml).toContain('data-twin-rail-item="todos"');
    expect(planHtml).toContain('待办 0/2');

    const goalHtml = render({ workMode: 'goal', goal, goalContinuationEnabled: true });
    expect(goalHtml).toContain('data-twin-rail-item="todos"');
    expect(goalHtml).toContain('待办 0/2');
    expect(goalHtml).toContain('第 4/20 轮');
    // 旧缺陷：目标轮次与待办分数拼成「0/10 6/9」。这里两边都必须带明确中文标签。
    expect(goalHtml).not.toMatch(/>\s*0\/20\s+0\/2\s*</);

  });

  it('文件变更状态只显示「变更」，不拼出「变更 第 15 轮」', () => {
    const html = textOf(renderToString(
      <ComposerTwinRail
        fileChanges={[change('src/a.ts')]}
        turnCount={15}
        sessionStatus="completed"
        controller={closedController}
      />,
    ));
    expect(html).toContain('变更');
    expect(html).not.toContain('第 15 轮');
  });

  it('计划显示会话轮次，已完成的普通会话状态不显示轮次', () => {
    const plan = textOf(renderToString(<ComposerTwinRail workMode="plan" turnCount={15} controller={closedController} />));
    expect(plan).toContain('计划');
    expect(plan).toContain('第 15 轮');
    const completed = textOf(renderToString(<ComposerTwinRail sessionStatus="completed" turnCount={15}
      messages={[attachmentMessage]} controller={closedController} />));
    expect(completed).toContain('资料');
    expect(completed).not.toContain('第 15 轮');
  });

  it('小目标轮次兜底为 20（与核心 DEFAULT_GOAL_MAX_ROUNDS 同值）', () => {
    expect(COMPOSER_GOAL_FALLBACK_MAX_ROUNDS).toBe(20);
    const html = textOf(renderToString(
      <ComposerTwinRail goal={{ ...goal, maxRounds: undefined }} goalContinuationEnabled controller={closedController} />,
    ));
    expect(html).toContain('第 4/20 轮');
    expect(textOf(renderToString(<ComposerModeDashboard workMode="goal" goal={{ ...goal, maxRounds: undefined }} />)))
      .toContain('第 4/20 轮');
  });

  it('七个实色三段式浮层齐备且共用同一壳体规格（332–348 / 48vh / 不透明实色）', () => {
    // 上栏 4 个（目标状态 / 待办 / 变更与资料 / 团队与子代理）
    const railHtml = textOf(renderToString(
      <ComposerTwinRail
        goal={goal}
        goalContinuationEnabled
        todos={[todo]}
        fileChanges={[change('src/a.ts')]}
        messages={[attachmentMessage]}
        usedSkills={['review']}
        approvalAudits={[]}
        teamMembers={2}
        pendingApprovals={1}
        controller={closedController}
      />,
    ));
    // 浮层内容经 Radix Portal 渲染，SSR 只出触发按钮；按触发项与源码契约双向断言。
    for (const key of ['todos', 'assets', 'team']) {
      expect(railHtml, `缺少上栏浮层触发项 ${key}`).toContain(`data-twin-rail-item="${key}"`);
    }
    expect(railHtml).toContain('data-twin-rail-left="true"');
    for (const id of ['left', 'todos', 'assets', 'team']) {
      expect(twinRailSource, `缺少上栏浮层 ${id}`).toContain(`testId="twin-rail-popover-${id}"`);
    }
    // 下栏 3 个（速率与用量 / 上下文 / 硬件）由 UsageBar 三段 + 硬件段承载。
    expect(twinRailSource).toContain("controller.isOpen('assets')");
    expect(twinPopoverSource).toContain('max-h-[min(48vh,340px)]');
    expect(twinPopoverSource).toContain('!max-w-[calc(100vw-20px)]');
    expect(twinPopoverSource).toContain('twin-rail-popover');
  });

  it('第 3 浮层点条目先关浮层再开预览（防 z-index 遮挡）', () => {
    const order: string[] = [];
    browserFixture.activeEnv = new FakeBrowserEnv();
    const mounted = mountReactTree(
      <StatusCapsuleSections
        fileChanges={[change('src/a.ts'), change('docs/a.html')]}
        messages={[attachmentMessage]} usedSkills={[]}
        onBeforeOpenItem={() => order.push('close')}
        onOpenFileDiff={(item) => order.push(item.path)}
        onOpenAttachment={(path) => order.push(path)}
      />,
    );
    activeUnmounts.push(() => mounted.unmount());
    for (const [label, path] of [['a.ts', 'src/a.ts'], ['a.html', 'docs/a.html'], ['需求.md', 'docs/需求.md']]) {
      const buttons = findElements(mounted.tree, (el) => el.type === 'button' && extractNodeText(el).includes(label));
      expect(buttons.length).toBeGreaterThan(0);
      for (const button of buttons) {
        (button.props.onClick as () => void)();
        expect(order.splice(0)).toEqual(['close', path]);
      }
    }
  });

  it('外置排队条：真在输入台壳之外，且每条都有 ↑ / 取回 / 移除三键', () => {
    expect(composerSource).toContain('<ComposerQueueTray');
    const shellIndex = composerSource.indexOf('className="composer-surface');
    const trayIndex = composerSource.indexOf('<ComposerQueueTray');
    expect(shellIndex).toBeGreaterThan(-1);
    expect(trayIndex).toBeGreaterThan(-1);
    // 托盘写在输入台壳体之前（物理在外部上方），不参与壳内正文布局。
    expect(trayIndex).toBeLessThan(shellIndex);

    const trayHtml = textOf(renderToString(
      <ComposerQueueTray
        queuedMessages={[{
          id: 'q1', sessionId: 's1', seq: 1, text: '把结论写进方案', attachments: null,
          createdAt: '2026-12-09T00:00:00.000Z', mode: 'inject', attachmentCount: 1,
        }]}
        onSendQueuedNow={noop}
        onReclaimQueuedMessage={noop}
        onRemoveQueuedMessage={noop}
      />,
    ));
    expect(trayHtml).toContain('data-composer-queue-tray="true"');
    expect(trayHtml).toContain('data-queued-send-now="q1"');
    expect(trayHtml).toContain('data-queued-reclaim="q1"');
    expect(trayHtml).toContain('撤销排队第 1 条');
    // 黑话已废弃：「待引导」不得再出现在队列文案里。
    expect(trayHtml).not.toContain('待引导');
    expect(trayHtml).toContain('等待当前步骤完成后插话');
  });

  it('运行中仅输入未闭合 / 且斜杠菜单打开时不点亮排队发送键', () => {
    expect(shouldEnableQueueSend({ text: '/', isRunning: true, slashMenuOpen: true })).toBe(false);
    expect(shouldEnableQueueSend({ text: '/skills', isRunning: true, slashMenuOpen: true })).toBe(false);
    expect(shouldEnableQueueSend({ text: '/go', isRunning: true, slashMenuOpen: true })).toBe(false);
    // 真实追问照常可发。
    expect(shouldEnableQueueSend({ text: '先检查测试结果', isRunning: true, slashMenuOpen: false })).toBe(true);
    // 菜单已关（用户敲了空格/选中命令）时不算「未闭合 /」。
    expect(shouldEnableQueueSend({ text: '/goal 做完 X', isRunning: true, slashMenuOpen: false })).toBe(true);
    // 非运行态不点亮排队键（此时是常规发送键）。
    expect(shouldEnableQueueSend({ text: '任意内容', isRunning: false, slashMenuOpen: false })).toBe(false);
  });

  it('语音钮在同格三态原位变身：没有第三行，也没有 60fps 计时器', () => {
    expect(composerSource).toContain('<ComposerVoiceButton');
    expect(composerSource).not.toContain('VoiceInlineRecorder');
    // 输入台壳体里不得再出现整行录音条。
    expect(composerSource).not.toContain('voiceInlineOpen');
    expect(voiceSource).toContain('data-composer-voice-button="true"');
    expect(voiceSource).toContain('h-9 w-9');
    expect(voiceSource).toContain('scaleY(');
    // 采样节流到 ~20fps（50ms），时长 500ms 一刷；不再有 rAF 60fps 循环。
    expect(voiceSource).toContain('METER_SAMPLE_MS = 50');
    expect(voiceSource).toContain('ELAPSED_TICK_MS = 500');
    expect(voiceSource).not.toContain('requestAnimationFrame');
    // 保留未安装向导与卸载撤销麦克风。
    expect(composerSource).toContain('<VoicePanel');
    expect(voiceSource).toContain('revokeMicrophone');
  });

  it('底栏三等分 + 硬件段可退化两段，矿物色进度条只用 scaleX', () => {
    const renderMetrics = (hardwareSlot?: React.ReactNode) => renderToString(<UsageBar usage={null} hardwareSlot={hardwareSlot} />);
    expect(renderMetrics().match(/data-metrics-seg=/g)).toHaveLength(2);
    expect(renderMetrics(<span />).match(/data-metrics-seg=/g)).toHaveLength(3);
    expect(usageBarSource).toContain('data-metrics-seg="hardware"');
    expect(usageBarSource).toContain('composer-metrics-seg');
    expect(hardwareSource).toContain('mineral-cpu');
    expect(hardwareSource).toContain('mineral-vram');
    expect(hardwareSource).toContain('transform: `scaleX(');
    expect(hardwareSource).not.toMatch(/style=\{\{ width: `\$\{level/);
    expect(hardwareSource).toContain('@min-[560px]/bottom-metrics');
  });

  it('上下栏真实打开动作共用一份浮层状态', () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    function Assembly() {
      const controller = useTwinRailPopoverController();
      return <>
        <ComposerTwinRail controller={controller} todos={[todo]} />
        <UsageBar usage={null} railController={controller} />
      </>;
    }
    const mounted = mountReactTree(<Assembly />);
    activeUnmounts.push(() => mounted.unmount());
    const click = (predicate: Parameters<typeof findElements>[1]) => {
      const [button] = findElements(mounted.tree, predicate);
      expect(button?.props.onClick).toBeTypeOf('function');
      (button.props.onClick as () => void)();
      mounted.flush();
    };
    const panels = () => findElements(mounted.tree, (el) => el.props['data-twin-rail-popover'] === 'true');
    click((el) => el.props['data-twin-rail-item'] === 'todos');
    expect(panels().map((el) => el.props['data-testid'])).toEqual(['twin-rail-popover-todos']);
    expect(findElements(mounted.tree, (el) => el.props.role === 'progressbar')[0]?.props['aria-valuemax']).toBe(1);
    click((el) => el.type === 'button' && String(el.props.className).includes('composer-metrics-rate'));
    expect(panels()).toHaveLength(1);
    expect(panels()[0].props['data-testid']).toBeUndefined();
  });

  it('取消时释放已授权权限，迟到的音频轨也会关闭', async () => {
    const media = Promise.withResolvers<MediaStream>();
    const getUserMedia = vi.fn(() => media.promise);
    const revoke = vi.fn(async () => ({ revoked: true }));
    const stopTrack = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const env = new FakeBrowserEnv({ grantMicrophone: async () => ({ granted: true }), revokeMicrophone: revoke });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(<ComposerVoiceButton onRequestInstall={noop} onSegments={noop} />);
    activeUnmounts.push(() => mounted.unmount());
    try {
      const [button] = findElements(mounted.tree, (el) => el.props['data-composer-voice-button'] === 'true');
      (button.props.onClick as () => void)();
      await mounted.settle();
      expect(getUserMedia).toHaveBeenCalledOnce();
      const esc = new Event('keydown', { cancelable: true });
      Object.defineProperty(esc, 'key', { value: 'Escape' });
      env.docListeners.get('keydown')?.forEach((listener) => listener(esc));
      await mounted.settle();
      expect(revoke).toHaveBeenCalledOnce();
      media.resolve({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream);
      await mounted.settle();
      expect(stopTrack).toHaveBeenCalledOnce();
      expect(revoke).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('系统提前结束录音时释放权限、音轨和分析上下文', async () => {
    const stopTrack = vi.fn();
    const closeContext = vi.fn(async () => undefined);
    const revoke = vi.fn(async () => ({ revoked: true }));
    let recorder: FakeMediaRecorder | undefined;
    const captureRecorder = (instance: FakeMediaRecorder) => {
      recorder = instance;
    };
    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      onstop: (() => void) | null = null;
      mimeType = 'audio/webm';
      start() { captureRecorder(this); }
      stop() {}
    }
    class FakeAudioContext {
      createMediaStreamSource() { return { connect: noop }; }
      createAnalyser() { return { fftSize: 1024 }; }
      close = closeContext;
    }
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    vi.stubGlobal('navigator', { mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [{ stop: stopTrack }] }),
    } });
    browserFixture.activeEnv = new FakeBrowserEnv({
      grantMicrophone: async () => ({ granted: true }), revokeMicrophone: revoke,
    });
    Reflect.set(window, 'AudioContext', FakeAudioContext);
    const mounted = mountReactTree(<ComposerVoiceButton onRequestInstall={noop} onSegments={noop} />);
    activeUnmounts.push(() => mounted.unmount());
    try {
      const [button] = findElements(mounted.tree, (el) => el.props['data-composer-voice-button'] === 'true');
      (button.props.onClick as () => void)();
      await mounted.settle();
      expect(findElements(mounted.tree, (el) => el.props['data-voice-state'] === 'recording')).toHaveLength(1);
      expect(recorder?.onstop).toBeTypeOf('function');
      recorder?.onstop?.();
      await mounted.settle();
      expect(findElements(mounted.tree, (el) => el.props['data-voice-state'] === 'idle')).toHaveLength(1);
      expect(stopTrack).toHaveBeenCalledOnce();
      expect(closeContext).toHaveBeenCalledOnce();
      expect(revoke).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('语音安装探测晚于卸载返回时不会申请麦克风', async () => {
    const pending = Promise.withResolvers<boolean>();
    const grant = vi.fn();
    browserFixture.activeEnv = new FakeBrowserEnv({ grantMicrophone: grant });
    const mounted = mountReactTree(<ComposerVoiceButton checkInstalled={() => pending.promise} onRequestInstall={noop} onSegments={noop} />);
    const [button] = findElements(mounted.tree, (el) => el.props['data-composer-voice-button'] === 'true');
    (button.props.onClick as () => void)();
    mounted.unmount();
    pending.resolve(true);
    await pending.promise;
    await Promise.resolve();
    expect(grant).not.toHaveBeenCalled();
  });

  it('右轨指标组只在相邻可见项之间画竖线，0 文件变更时改称「资料 N」', () => {
    const counts = summarizeTwinRailCounts({
      todos: [todo],
      fileChanges: [],
      messages: [attachmentMessage],
      usedSkills: ['review'],
      teamMembers: 0,
      subagentRuns: 0,
      pendingApprovals: 0,
    });
    const model = buildTwinRailModel({ counts, fileChangeCount: 0 });
    expect(model.visible).toBe(true);
    expect(visibleTwinRailRightKeys(model)).toEqual(['todos', 'assets']);
    expect(model.right.assets).toBe(true);
    expect(model.right.assetsAreFiles).toBe(false);
    // 空文件变更 + 无资产 + 无团队 = 只有待办一项，且首项不带左线。
    const onlyTodos = buildTwinRailModel({
      counts: { ...counts, artifactCount: 0, attachmentCount: 0, skillCount: 0, assetCount: 0 },
      fileChangeCount: 0,
    });
    expect(visibleTwinRailRightKeys(onlyTodos)).toEqual(['todos']);

    const fileModel = buildTwinRailModel({
      counts: { ...counts, changeFiles: 1, changeAdded: 88, changeRemoved: 4, assetCount: 0 },
      fileChangeCount: 1,
    });
    expect(visibleTwinRailRightKeys(fileModel)).toEqual(['todos', 'assets']);
    expect(fileModel.right.assetsAreFiles).toBe(true);
  });

  it('授权记录按工具名去重且默认最多 4 条', () => {
    const audits: ApprovalAuditRecord[] = Array.from({ length: 8 }, (_, index) => ({
      id: `audit-${index}`,
      approvalId: `approval-${index}`,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      callId: `call-${index}`,
      actionDigest: `digest-${index}`,
      toolName: index < 2 ? 'write_file' : `tool_${index}`,
      actionType: 'write',
      normalizedPath: null,
      summary: `动作 ${index}`,
      decision: 'approved' as const,
      decidedByProcessId: null,
      reason: null,
      auditOnly: true as const,
      requestedAt: '2026-12-09T00:00:00.000Z',
      decidedAt: '2026-12-09T00:00:01.000Z',
    }));
    const deduped = dedupeAuditsByTool(audits);
    expect(deduped).toHaveLength(4);
    expect(deduped.filter((item) => item.toolName === 'write_file')).toHaveLength(1);
    // 无重复前缀：列表里不出现同一行两次。
    expect(new Set(deduped.map((item) => item.toolName)).size).toBe(4);
  });

  it('输入台壳外排队、壳内斜杠菜单及运行态发送按钮使用真实接线', async () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    const sendQueuedNow = vi.fn();
    const props: ComposerProps = {
      draft: '',
      isRunning: true,
      onStop: noop,
      slashCommands: [{
        id: 'builtin:plan', command: 'plan', title: '规划', description: '',
        argumentHint: null, source: 'builtin', sourceLabel: '内置', executionKind: 'action',
        actionId: 'toggle_plan', skillSlug: null, filePath: null, enabled: true, readonly: true,
        overridesSource: null, shadowedBy: null,
      }],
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
      todos: [todo],
      queuedMessages: [{
        id: 'q1', sessionId: 's1', seq: 1, text: '先检查测试结果', attachments: null,
        createdAt: '2026-12-09T00:00:00.000Z', mode: 'inject',
      }],
      onSendQueuedNow: sendQueuedNow,
      onReclaimQueuedMessage: noop,
      onRemoveQueuedMessage: noop,
    };
    const mounted = mountReactTree(<Composer {...props} />);
    activeUnmounts.push(() => mounted.unmount());
    const tray = findElements(mounted.tree, (el) => el.props['data-composer-queue-tray'] === 'true');
    expect(tray).toHaveLength(1);
    const rail = findElements(mounted.tree, (el) => el.props['data-twin-rail'] === 'true');
    expect(rail).toHaveLength(1);
    const sendNow = findElements(mounted.tree, (el) => typeof el.props['data-queued-send-now'] === 'string');
    expect(sendNow).toHaveLength(1);
    (sendNow[0]!.props.onClick as () => void)();
    expect(sendQueuedNow).toHaveBeenCalledExactlyOnceWith('q1');
    await mounted.settle();
    const editor = inlineEditorRecords.at(-1);
    expect(editor?.onSlashCommandChange).toBeTypeOf('function');
    const queueButtons = () => findElements(mounted.tree, (el) => String(el.props['aria-label']).startsWith('发送引导'));
    editor?.onChange('/');
    mounted.update(<Composer {...props} draft="/" />);
    editor?.onSlashCommandChange?.({ query: '', from: 0, to: 1 });
    mounted.flush();
    expect(findElements(mounted.tree, (el) => el.props.role === 'listbox')).not.toHaveLength(0);
    expect(queueButtons()).toHaveLength(0);
    expect(findElements(mounted.tree, (el) => String(el.props['aria-label']).includes('停止'))).not.toHaveLength(0);
    editor?.onChange('请检查结论');
    mounted.update(<Composer {...props} draft="请检查结论" />);
    editor?.onSlashCommandChange?.(null);
    mounted.flush();
    expect(queueButtons()).toHaveLength(1);
    expect(queueButtons()[0].props.className).toContain('control-secondary');
    expect(queueButtons()[0].props.className).not.toContain('control-stamp');
    // 兜底轮次常量确实来自模型层，而不是各处自说 10 轮。
    expect(twinRailModelSource).toContain('COMPOSER_GOAL_FALLBACK_MAX_ROUNDS = 20');
    expect(composerSource).not.toContain('?? 10');
  });
});
