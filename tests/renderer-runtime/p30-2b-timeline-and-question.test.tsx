import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, UserQuestionRequest } from '@shared/contracts';
import { ApprovalPager } from '@renderer/components/chat/ApprovalBanner';
import { QuestionCard } from '@renderer/components/chat/QuestionCard';
import { WorkingStatusTicker } from '@renderer/components/chat/WorkingStatusTicker';
import { deriveWorkingPhase, resolveLastActivityAt, TimelineJumpButton } from '@renderer/components/chat/TimelineList';
import timelineSource from '../../src/renderer/src/components/chat/TimelineList.tsx?raw';
import tickerSource from '../../src/renderer/src/components/chat/WorkingStatusTicker.tsx?raw';
import appSource from '../../src/renderer/src/App.tsx?raw';
import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements,
  makeMessage, makeTurn, mountReactTree,
} from './plan18-stage2-ui-harness';

const timestamp = '2026-12-09T00:00:00.000Z';

function makeRequest(overrides: Partial<UserQuestionRequest> = {}): UserQuestionRequest {
  return {
    id: 'q-p30-2b',
    sessionId: 'sess',
    turnId: 'turn',
    callId: 'call',
    createdAt: timestamp,
    expiresAt: timestamp,
    questions: [
      { question: '第一题', options: [{ label: 'A1' }, { label: 'A2' }], choiceOnly: false },
      { question: '第二题', options: [{ label: 'B1' }], multiSelect: true, choiceOnly: false },
      { question: '第三题', options: [{ label: 'C1' }], choiceOnly: false },
    ],
    ...overrides,
  };
}

function buttonByText(tree: React.ReactNode, label: string) {
  return findElements(tree, (element) => element.type === 'button' &&
    extractNodeText(element.props.children as React.ReactNode).trim() === label)[0];
}

function optionButton(tree: React.ReactNode, label: string) {
  return findElements(tree, (element) => element.type === 'button' &&
    element.props['aria-pressed'] !== undefined &&
    extractNodeText(element.props.children as React.ReactNode).trim() === label)[0];
}

function keyEvent(key: string, tag = 'DIV') {
  return {
    key,
    target: { tagName: tag },
    preventDefault: () => undefined,
  } as unknown as React.KeyboardEvent<HTMLDivElement>;
}

function mountCard(request = makeRequest()) {
  const onRespond = vi.fn(async () => undefined);
  const mounted = mountReactTree(<QuestionCard request={request} onRespond={onRespond} />);
  activeUnmounts.push(mounted.unmount);
  return { mounted, onRespond };
}

describe('P30-2B · 对话流去嵌套滚动（3.0-R2-1）', () => {
  it('三处嵌套滚动全部拆掉，只留单条展开载荷与思考块两处限高', () => {
    expect(timelineSource).not.toContain('"fold-scroll mt-1 ml-5');
    expect(timelineSource).not.toContain('"fold-scroll mt-1 pl-3');
    expect(timelineSource).not.toContain('className="fold-scroll m-0 p-0');
    expect(timelineSource).toContain('fold-tool-payload');
    expect(timelineSource).toContain('fold-scroll fold-scroll--thinking');
  });

  it('沙箱拦截标签不折行，宽屏列宽放宽，回到底部按 160px 阈值出现', () => {
    const badges = timelineSource.match(/shrink-0 whitespace-nowrap text-\[var\(--status-warning\)\]/g) ?? [];
    expect(badges.length).toBeGreaterThanOrEqual(2);
    expect(timelineSource).toContain('max-w-[920px]');
    expect(timelineSource).not.toContain('max-w-[760px]');
    expect(timelineSource).toContain('JUMP_BUTTON_GAP_PX = 160');
    expect(timelineSource).toContain('bottomGap > JUMP_BUTTON_GAP_PX');
  });

  it('主舞台快跳使用共享 TimelineJumpButton 轻量圆形按钮，不渲染蓝色实底钢印或裸按钮', () => {
    const start = appSource.indexOf('renderJumpButton=');
    const end = appSource.indexOf('liveExternalCliTasks', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const jumpBlock = appSource.slice(start, end);
    expect(jumpBlock).toContain('<TimelineJumpButton');
    expect(jumpBlock).toContain('onJump={onJump}');
    expect(jumpBlock).toContain('shellJumpToBottom');
    expect(jumpBlock).toContain('direction=');
    expect(jumpBlock).toContain('{visible ? (');
    expect(jumpBlock).not.toContain('variant="info"');
    expect(jumpBlock).not.toContain('<Button');
    expect(jumpBlock).not.toContain('<button');

    const onJump = vi.fn();
    const html = renderToString(<TimelineJumpButton direction="down" label="回到底部" onJump={onJump} />);
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="回到底部"');
    expect(html).toContain('rounded-full');
    expect(html).toContain('h-8 w-8');
    expect(html).toContain('bg-[var(--bg-elevated)]');
    expect(html).not.toContain('control-info');
    expect(html).not.toContain('--status-info');

    const mounted = mountReactTree(<TimelineJumpButton direction="down" label="回到底部" onJump={onJump} />);
    activeUnmounts.push(mounted.unmount);
    const buttons = findElements(mounted.tree, el => el.type === 'button');
    expect(buttons).toHaveLength(1);
    (buttons[0]!.props.onClick as () => void)();
    expect(onJump).toHaveBeenCalledTimes(1);
  });

  it('ResizeObserver 只在「流式进行中且原本贴底」时跟底', () => {
    expect(timelineSource).toContain('runningRef.current && wasAtBottomRef.current');
    expect(timelineSource).toContain('wasAtBottomRef.current = atBottom;');
  });
});

describe('P30-2B · 活跃前沿心跳与花信轻动效（3.0-R1-2 / R1-3）', () => {
  const lineOf = (tree: React.ReactNode) =>
    findElements(tree, (el) => el.props['data-testid'] === 'working-status-line');

  it('阶段推导按最近一条仍在跑的工具或正文分池', () => {
    const running = (toolName: string) => makeMessage({
      id: 't-' + toolName, sessionId: 's', turnId: 'turn', role: 'tool',
      toolName, status: 'running', content: '{}',
    });
    expect(deriveWorkingPhase([running('run_command')], [])).toBe('command');
    expect(deriveWorkingPhase([running('ask_user_question')], [])).toBe('reply');
    expect(deriveWorkingPhase([running('browser_navigate')], [])).toBe('web');
    expect(deriveWorkingPhase([running('read_file')], [])).toBe('files');
    const streaming = makeMessage({
      id: 'a', sessionId: 's', turnId: 'turn', role: 'assistant',
      status: 'running', content: '半截正文',
    });
    expect(deriveWorkingPhase([], [streaming])).toBe('reply');
    expect(deriveWorkingPhase([], [])).toBe('thinking');
  });

  it('最近增量时间取消息最新 updatedAt，缺省回落到轮次开始时间', () => {
    const turn = makeTurn('t1', 's');
    expect(resolveLastActivityAt(turn, [])).toBe(Date.parse(turn.startedAt));
    const newer = makeMessage({
      id: 'm', sessionId: 's', turnId: 't1', role: 'assistant',
      createdAt: '2026-12-09T01:00:00.000Z', updatedAt: '2026-12-09T01:00:00.000Z',
    });
    expect(resolveLastActivityAt(turn, [newer])).toBe(Date.parse('2026-12-09T01:00:00.000Z'));
  });

  it('高速吐字期绝不切 DOM 抢视线：activitySignature 推进会重置空闲与 8s 静默提示', () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    let fakeNow = 1_796_750_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const mounted = mountReactTree(
        <WorkingStatusTicker
          phase="reply"
          lastActivityAt={fakeNow}
          activitySignature="0:0:0:1:5:0"
          active
          style="lively"
        />,
      );
      activeUnmounts.push(mounted.unmount);

      // 每 600ms 持续收到流式增量（updatedAt 不变，仅 activitySignature 推进），跨越 3s 仍不出俏皮话
      for (let i = 1; i <= 5; i += 1) {
        fakeNow += 600;
        mounted.update(
          <WorkingStatusTicker
            phase="reply"
            lastActivityAt={1_796_750_000_000}
            activitySignature={`0:0:0:1:${5 + i * 10}:0`}
            active
            style="lively"
          />,
        );
        env.flushTimers(500);
        mounted.flush();
        expect(lineOf(mounted.tree)).toHaveLength(0);
      }

      // 停止吐字超过 9s：出现空闲俏皮话与「已等待 9s」上游提示
      fakeNow += 9_200;
      env.flushTimers(500);
      mounted.flush();
      expect(lineOf(mounted.tree)).toHaveLength(1);
      expect(extractNodeText(mounted.tree)).toContain('已等待 9s');

      // 新增量一到立刻退出空闲/静默态
      mounted.update(
        <WorkingStatusTicker
          phase="reply"
          lastActivityAt={1_796_750_000_000}
          activitySignature="0:0:0:1:99:0"
          active
          style="lively"
        />,
      );
      mounted.flush();
      expect(lineOf(mounted.tree)).toHaveLength(0);
      expect(extractNodeText(mounted.tree)).not.toContain('已等待');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('空闲超过 1.2s 才出现轻俏皮话，并按 4–6 秒淡出换句', () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(
      <WorkingStatusTicker phase="thinking" lastActivityAt={Date.now() - 5000} active style="lively" />,
    );
    activeUnmounts.push(mounted.unmount);

    expect(lineOf(mounted.tree)).toHaveLength(0);

    env.flushTimers(10_000);
    mounted.flush();
    expect(lineOf(mounted.tree)).toHaveLength(1);
    const firstLine = extractNodeText(mounted.tree);

    env.flushTimers(10_000);
    mounted.flush();
    env.flushTimers(10_000);
    mounted.flush();
    expect(extractNodeText(mounted.tree)).not.toBe(firstLine);
    expect(lineOf(mounted.tree)).toHaveLength(1);
  });

  it('minimal / 减弱动效一律静止：不出流动线、不轮换文案', () => {
    const minimalHtml = renderToString(
      <WorkingStatusTicker phase="files" lastActivityAt={Date.now()} active style="minimal" />,
    );
    expect(minimalHtml).toContain('data-working-style="minimal"');
    expect(minimalHtml).not.toContain('working-status-flow');
    expect(minimalHtml).not.toContain('working-status-line');

    const stillHtml = renderToString(
      <WorkingStatusTicker phase="files" lastActivityAt={Date.now()} active style="lively" reducedMotion />,
    );
    expect(stillHtml).toContain('data-working-style="minimal"');
    expect(stillHtml).not.toContain('working-status-flow');
  });

  it('轮换 0 次触发父重渲染：叶组件没有任何回调 prop，也不订阅外部 store', () => {
    expect(tickerSource).not.toMatch(/on[A-Z][A-Za-z]*\??:/);
    expect(tickerSource).not.toContain('subscribe');
    expect(timelineSource).toContain('<WorkingStatusTicker');
    expect(timelineSource).not.toContain('setWorkingLine');
  });

});

describe('P30-2B · QuestionCard 分页单题 + 常驻直输（3.0-R9-1）', () => {
  it('每次只展示当前 1 题，顶栏带页码与可点题号圆点', () => {
    const html = renderToString(<QuestionCard request={makeRequest()} onRespond={async () => undefined} />);
    expect(html).toContain('1 / 3');
    expect(html).toContain('第一题');
    expect(html).not.toContain('第二题');
    expect(html).not.toContain('第三题');
    expect(html).toContain('跳到第 2 题');
  });

  it('单选题点选后约 180ms 自动翻页；多选题不自动翻页', () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const { mounted } = mountCard();

    (optionButton(mounted.tree, 'A1').props.onClick as () => void)();
    mounted.flush();
    expect(optionButton(mounted.tree, 'A1').props['aria-pressed']).toBe(true);
    expect(extractNodeText(mounted.tree)).toContain('第一题');

    env.flushTimers(500);
    mounted.flush();
    expect(extractNodeText(mounted.tree)).toContain('第二题');
    expect(extractNodeText(mounted.tree)).not.toContain('第一题');

    (optionButton(mounted.tree, 'B1').props.onClick as () => void)();
    mounted.flush();
    env.flushTimers(500);
    mounted.flush();
    expect(extractNodeText(mounted.tree)).toContain('第二题');
  });

  it('末题才出现提交主键，未答题如实留空', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const { mounted, onRespond } = mountCard();

    expect(buttonByText(mounted.tree, '下一题')).toBeDefined();
    expect(buttonByText(mounted.tree, '提交回答')).toBeUndefined();

    (buttonByText(mounted.tree, '下一题').props.onClick as () => void)();
    mounted.flush();
    expect(buttonByText(mounted.tree, '上一题').props.className).not.toContain('control-stamp');
    expect(buttonByText(mounted.tree, '下一题').props.className).toContain('control-primary');
    (buttonByText(mounted.tree, '下一题').props.onClick as () => void)();
    mounted.flush();
    expect(buttonByText(mounted.tree, '下一题')).toBeUndefined();
    expect(buttonByText(mounted.tree, '不回答，继续')).toBeDefined();

    (buttonByText(mounted.tree, '不回答，继续').props.onClick as () => void)();
    await mounted.settle(env);
    expect(onRespond).toHaveBeenCalledExactlyOnceWith('q-p30-2b', {}, false);
  });

  it('常驻同级直输自定义行：输入即勾选，不再是隐藏小字链接', async () => {
    const html = renderToString(<QuestionCard request={makeRequest()} onRespond={async () => undefined} />);
    expect(html).toContain('其他（自定义）');
    expect(html).toContain('填写你的选择');
    expect(html).toMatch(/<input[^>]*type="text"/);

    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const { mounted, onRespond } = mountCard();
    const input = findElements(mounted.tree, (el) => el.type === 'input')[0]!;
    (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '我自己写' } });
    mounted.flush();
    const customLabel = findElements(mounted.tree, (el) => el.type === 'label')[0]!;
    expect(String(customLabel.props.className)).toContain('ring-1');

    (buttonByText(mounted.tree, '下一题').props.onClick as () => void)();
    mounted.flush();
    (buttonByText(mounted.tree, '下一题').props.onClick as () => void)();
    mounted.flush();
    // 已作答 → 主键如实显示「提交回答」
    (buttonByText(mounted.tree, '提交回答').props.onClick as () => void)();
    await mounted.settle(env);
    expect(onRespond).toHaveBeenCalledExactlyOnceWith('q-p30-2b', { 第一题: '我自己写' }, false);
  });

  it('键盘 1–9 速选、←/→ 切页、Enter 下一步/提交；输入框里不抢键', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const { mounted, onRespond } = mountCard();
    const press = (key: string, tag = 'DIV') => {
      const root = findElements(mounted.tree, (el) => el.props.role === 'region')[0]!;
      (root.props.onKeyDown as (event: React.KeyboardEvent<HTMLDivElement>) => void)(keyEvent(key, tag));
      mounted.flush();
    };

    press('2');
    expect(optionButton(mounted.tree, 'A2').props['aria-pressed']).toBe(true);
    env.flushTimers(500);
    mounted.flush();
    expect(extractNodeText(mounted.tree)).toContain('第二题');

    press('ArrowRight');
    expect(extractNodeText(mounted.tree)).toContain('第三题');
    press('ArrowLeft');
    expect(extractNodeText(mounted.tree)).toContain('第二题');
    press('ArrowRight');
    expect(extractNodeText(mounted.tree)).toContain('第三题');

    press('1', 'INPUT');
    expect(optionButton(mounted.tree, 'C1').props['aria-pressed']).toBe(false);

    press('Enter');
    await mounted.settle(env);
    expect(onRespond).toHaveBeenCalledExactlyOnceWith('q-p30-2b', { 第一题: 'A2' }, false);
  });

  it('跳过本次提问如实传 cancelled', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    const { mounted, onRespond } = mountCard();
    (buttonByText(mounted.tree, '跳过').props.onClick as () => void)();
    await mounted.settle(env);
    expect(onRespond).toHaveBeenCalledExactlyOnceWith('q-p30-2b', {}, true);
  });

  it('零破门禁：保留原类名，壁纸下局部覆写实色', () => {
    const html = renderToString(<QuestionCard request={makeRequest()} onRespond={async () => undefined} />);
    expect(html).toContain('bg-[var(--bg-island)]');
    expect(html).toContain('border-[var(--border-strong)]');
    expect(html).toContain('composer-surface');
  });
});

describe('P30-2B · 全屏工作台补问答与多审批计数（3.0-SWM-3）', () => {
  it('全屏浮层保留问答并把全部待审批交给同一个分页器', () => {
    const fullscreen = appSource.slice(
      appSource.indexOf('workbenchOpen && workbenchFullscreen && activeSession'),
    );
    expect(fullscreen).toContain('<QuestionCard voiceEnabled={questionVoiceEnabled(plugins)} request={req} onRespond={handleRespondQuestion} />');
    expect(fullscreen).toContain("aria-label={t('workbench.shellFullscreenQuestions')}");
    expect(fullscreen).toContain('<ApprovalPager requests={activeApprovals} onRespond={handleRespondApproval}');
    expect(fullscreen).not.toContain('request={activeApprovals[0]}');
  });

  it('审批分页展示总数，列表缩短后夹紧并保留当前请求', () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    const requests = ['first', 'second', 'third'].map(id => ({
      id, sessionId: 'sess', turnId: 'turn', callId: id, action: {},
      summary: id, consequence: '', requestedAt: timestamp, expiresAt: timestamp,
    }) as ApprovalRequest);
    const onRespond = vi.fn(async () => undefined);
    const mounted = mountReactTree(<ApprovalPager requests={requests} onRespond={onRespond} />);
    activeUnmounts.push(mounted.unmount);
    const indicator = () => {
      const element = findElements(mounted.tree, node => node.props['data-testid'] === 'approval-page-indicator')[0];
      return extractNodeText(element?.props.children as React.ReactNode);
    };
    const next = () => (buttonByText(mounted.tree, '›').props.onClick as () => void)();
    expect(indicator()).toBe('1 / 3');
    next();
    next();
    expect(indicator()).toBe('3 / 3');
    mounted.update(<ApprovalPager requests={requests.slice(0, 2)} onRespond={onRespond} />);
    expect(indicator()).toBe('2 / 2');
    mounted.update(<ApprovalPager requests={requests} onRespond={onRespond} />);
    expect(indicator()).toBe('2 / 3');
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('时间线拿到运行态文案风格设置', () => {
    expect(appSource).toContain('workingStatusStyle={settings.workingStatusStyle}');
  });
});
