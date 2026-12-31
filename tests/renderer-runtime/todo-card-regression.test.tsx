import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  extractLatestTurnTodos,
  TimelineList,
  TurnTodoCard,
} from '../../src/renderer/src/components/chat/TimelineList';
import timelineListSource from '../../src/renderer/src/components/chat/TimelineList.tsx?raw';
import type { Message, Turn } from '../../src/shared/contracts';

const nowIso = '2026-11-23T09:00:00.000Z';

function makeToolMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-tool-1',
    sessionId: 'sess-todo-1',
    turnId: 'turn-todo-1',
    seq: 2,
    role: 'tool',
    content: '',
    reasoning: null,
    reasoningVisible: false,
    toolName: 'todo_write',
    toolCallId: 'call-todo-1',
    status: 'completed',
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: 'turn-todo-1',
    sessionId: 'sess-todo-1',
    seq: 1,
    status: 'completed',
    providerId: null,
    modelId: null,
    startedAt: nowIso,
    endedAt: nowIso,
    error: null,
    ...overrides,
  };
}

describe('M6-1 消息流待办卡片回归测试', () => {
  it('解析运行态 { phase: result, output } 信封、直接结果与 JSON 字符串，并过滤非法项', () => {
    const startMsg = makeToolMessage({
      id: 'm-start',
      seq: 1,
      content: JSON.stringify({
        toolName: 'todo_write',
        phase: 'start',
        input: { todos: [{ id: 'x', content: '不应采用 start', status: 'pending' }] },
      }),
    });
    const envelopeMsg = makeToolMessage({
      id: 'm-env',
      seq: 2,
      content: JSON.stringify({
        toolName: 'todo_write',
        phase: 'result',
        output: JSON.stringify({
          ok: true,
          todos: [
            { id: 't1', content: '梳理数据结构', status: 'completed' },
            { id: '', content: '空 id 应过滤', status: 'pending' },
            { id: 't2', content: '实现卡片组件', status: 'in_progress' },
            { id: 't3', content: '非法状态应过滤', status: 'unknown' },
          ],
        }),
      }),
    });

    const parsed = extractLatestTurnTodos([startMsg, envelopeMsg]);
    expect(parsed).toEqual([
      { id: 't1', content: '梳理数据结构', status: 'completed' },
      { id: 't2', content: '实现卡片组件', status: 'in_progress' },
    ]);

    const directMsg = makeToolMessage({
      id: 'm-direct',
      seq: 3,
      content: JSON.stringify({
        ok: true,
        todos: [{ id: 't4', content: '直接结果格式', status: 'pending' }],
      }),
    });
    expect(extractLatestTurnTodos([directMsg])).toEqual([
      { id: 't4', content: '直接结果格式', status: 'pending' },
    ]);

    const failedMsg = makeToolMessage({
      id: 'm-fail',
      seq: 4,
      content: JSON.stringify({
        phase: 'result',
        output: { ok: false, message: '写入失败' },
      }),
    });
    expect(extractLatestTurnTodos([failedMsg])).toBeNull();
  });

  it('同轮多次更新 todo_write 时只保留最后一次成功快照且只渲染 1 张卡片', () => {
    const firstWrite = makeToolMessage({
      id: 'm-1',
      seq: 2,
      content: JSON.stringify({
        phase: 'result',
        output: {
          ok: true,
          todos: [{ id: '1', content: '旧快照独有任务', status: 'in_progress' }],
        },
      }),
    });
    const secondWrite = makeToolMessage({
      id: 'm-2',
      seq: 3,
      content: JSON.stringify({
        phase: 'result',
        output: {
          ok: true,
          todos: [
            { id: '1', content: '最新快照任务一', status: 'completed' },
            { id: '2', content: '最新快照任务二', status: 'in_progress' },
          ],
        },
      }),
    });

    const html = renderToString(
      <TimelineList
        sessionId="sess-todo-1"
        turns={[makeTurn()]}
        messages={[
          makeToolMessage({
            id: 'm-user',
            seq: 1,
            role: 'user',
            toolName: null,
            toolCallId: null,
            content: '请帮我规划步骤',
          }),
          firstWrite,
          secondWrite,
        ]}
        fileChanges={[]}
        approvalAudits={[]}
        onOpenFileDiff={() => {}}
      />,
    );

    const cards = html.match(/<section\b[^>]* data-testid="turn-todo-card"[^>]*>.*?<\/section>/gs) ?? [];
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain('最新快照任务一');
    expect(cards[0]).toContain('最新快照任务二');
    expect(html).not.toContain('旧快照独有任务');
  });

  it('正确渲染已完成/进行中/待处理三态视觉差异与计数，且折叠按钮防残留蓝框', () => {
    const html = renderToString(
      <TurnTodoCard
        todos={[
          { id: 'a', content: '已完成步骤', status: 'completed' },
          { id: 'b', content: '进行中步骤', status: 'in_progress' },
          { id: 'c', content: '待处理步骤', status: 'pending' },
        ]}
      />,
    );

    expect(html).toContain('待办事项');
    expect(html).toContain('1/3');
    expect(html).toContain('data-todo-status="completed"');
    expect(html).toContain('line-through');
    expect(html).toContain('text-[var(--status-success)]');
    expect(html).toContain('data-todo-status="in_progress"');
    expect(html).toContain('animate-spin');
    expect(html).toContain('font-medium');
    expect(html).toContain('data-todo-status="pending"');
    expect(html).toContain('text-[var(--text-secondary)]');
    // 源码静态检查：TurnTodoCard 内折叠按钮必须带 onMouseDown preventDefault 防蓝框
    expect(timelineListSource).toMatch(/TurnTodoCard[\s\S]*onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/);
  });

  it('showTodoCardInTimeline={false} 时完全隐藏待办卡片', () => {
    const todoMsg = makeToolMessage({
      id: 'm-1',
      seq: 2,
      content: JSON.stringify({
        phase: 'result',
        output: {
          ok: true,
          todos: [{ id: '1', content: '隐藏状态不应出现', status: 'in_progress' }],
        },
      }),
    });

    const html = renderToString(
      <TimelineList
        sessionId="sess-todo-1"
        turns={[makeTurn()]}
        messages={[
          makeToolMessage({
            id: 'm-user',
            seq: 1,
            role: 'user',
            toolName: null,
            toolCallId: null,
            content: '开始',
          }),
          todoMsg,
        ]}
        fileChanges={[]}
        approvalAudits={[]}
        onOpenFileDiff={() => {}}
        showTodoCardInTimeline={false}
      />,
    );

    expect(html).not.toContain('data-testid="turn-todo-card"');
    expect(html).not.toContain('隐藏状态不应出现');
  });
});
