import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  computeBlockKeys,
  createStreamingMarkdownParser,
  parseMarkdownBlocks,
} from '../../src/renderer/src/components/common/markdown-parse';
import { SafeTextRenderer } from '../../src/renderer/src/components/common/SafeTextRenderer';
import { CollapsibleSection } from '../../src/renderer/src/components/ui/CollapsibleSection';
import { TurnProcessSummary } from '../../src/renderer/src/components/chat/TimelineList';
import { extractNodeText, findElements, makeMessage, makeTurn, mountReactTree } from './plan18-stage2-ui-harness';
import { applyRunEventsToDetail } from '../../src/renderer/src/utils/events';
import { markComposerSendErrorSurfaced, getComposerSendErrorSurfaced } from '../../src/renderer/src/components/chat/Composer';
import type { Message, RunEvent, SessionDetail } from '../../src/shared/contracts';
import hostSessionSource from '../../src/host/ipc/session-execution.ts?raw';
import preloadSource from '../../src/preload/index.ts?raw';
import controllerSource from '../../src/renderer/src/hooks/useSessionController.ts?raw';
import pipelineSource from '../../src/renderer/src/hooks/useComposerPipeline.ts?raw';
import composerSource from '../../src/renderer/src/components/chat/Composer.tsx?raw';
import appSource from '../../src/renderer/src/App.tsx?raw';
import collapsibleSource from '../../src/renderer/src/components/ui/CollapsibleSection.tsx?raw';
import safeTextSource from '../../src/renderer/src/components/common/SafeTextRenderer.tsx?raw';
import zhChat from '../../src/shared/i18n/locales/zh-CN/chat';
import enChat from '../../src/shared/i18n/locales/en-US/chat';

const FENCE = '```';
const tokenizeCode = vi.hoisted(() => vi.fn((code: string, _language: string) => code.split('\n').map(() => [
  { offset: 0, type: 'keyword.ts' }, { offset: 5, type: 'identifier.ts' },
])));

describe('3.0-DIV-3 流式已闭合前序块冻结', () => {
  it('表格中的围栏行不改变切分状态，真正的围栏闭合后立即冻结', () => {
    const parser = createStreamingMarkdownParser();
    const prefix = '| 列 |\n| --- |\n``` | 单元格 |\n```ts\n甲\n\n乙\n';
    const open = parser.parse(prefix);
    expect(open.blocks).toEqual(parseMarkdownBlocks(prefix));
    expect(open.blocks.at(-1)).toMatchObject({ kind: 'code', code: '甲\n\n乙\n' });
    const closedText = `${prefix}\`\`\`\n`;
    const closed = parser.parse(closedText);
    const next = parser.parse(`${closedText}尾部`);
    expect(closed.blocks).toEqual(parseMarkdownBlocks(closedText));
    expect(next.blocks[1]).toBe(closed.blocks[1]);
    expect(next.keys[1]).toBe(closed.keys[1]);
  });

  it('matches the full parser and its keys at every character boundary', () => {
    const samples = [
      '# title\n> quote\n> continuation\n\n- list\n  - nested\n\nlast',
      '| column |\n| --- |\n~~~ | cell |\n~~~ts\ncode\n\nmore\n~~~\nnext',
      '$$\nx + y\n\nz\n$$\n\ntext',
      'lead\r\n\r\n```dsh-ui\r\n{}\r\n```\r\nnext',
      'paragraph\ncolumn | name\n------|---x\nlast',
    ];
    for (const sample of samples) {
      const parser = createStreamingMarkdownParser();
      for (let end = 1; end <= sample.length; end += 1) {
        const frame = sample.slice(0, end);
        const expected = parseMarkdownBlocks(frame);
        expect(parser.parse(frame)).toMatchObject({ blocks: expected, keys: computeBlockKeys(expected) });
      }
    }
  });

  it('reuses both closed blocks over 20 tail updates and invalidates a replacement', () => {
    const parser = createStreamingMarkdownParser();
    const largeCode = 'const a = 1;\n'.repeat(1500);
    const prefix = `${FENCE}ts\n${largeCode}${FENCE}\n~~~ts\n${largeCode}~~~\n`;
    const first = parser.parse(prefix);
    for (let i = 0; i < 20; i += 1) {
      const result = parser.parse(prefix + 'tail'.repeat(i + 1));
      expect(result.blocks[0]).toBe(first.blocks[0]);
      expect(result.blocks[1]).toBe(first.blocks[1]);
      expect(result.keys.slice(0, 2)).toEqual(first.keys);
      expect(result.blocks[2]).toMatchObject({ kind: 'paragraph' });
    }
    expect(parser.parse('replacement').blocks).toEqual(parseMarkdownBlocks('replacement'));
  });

  it('聊天渲染入口对两块已闭合代码各分词一次，尾块 20 次更新即时可见', async () => {
    tokenizeCode.mockClear();
    vi.doMock('monaco-editor', () => ({
      languages: { getLanguages: () => [{ id: 'typescript', aliases: ['ts'] }] },
      editor: { colorize: async () => '', tokenize: tokenizeCode },
    }));
    const first = 'const first = 1;\n'.repeat(800).trimEnd();
    const second = 'const second = 2;\n'.repeat(800).trimEnd();
    const prefix = `${FENCE}ts\n${first}\n${FENCE}\n~~~ts\n${second}\n~~~\n`;
    const element = (text: string) => <SafeTextRenderer text={text} genui={{ messageId: 'stream', settled: false, onAction: () => {} }} />;
    const mounted = mountReactTree(element(`${FENCE}ts\nconst open`));
    try {
      expect(extractNodeText(mounted.tree)).toContain('const open');
      expect(tokenizeCode).not.toHaveBeenCalled();
      mounted.update(element(`${prefix}尾块`));
      await mounted.settle();
      expect(tokenizeCode).toHaveBeenCalledTimes(2);
      expect(tokenizeCode.mock.calls.map(([code, language]) => [code.slice(0, 18), code.length, language])).toEqual([
        [first.slice(0, 18), first.length, 'typescript'], [second.slice(0, 18), second.length, 'typescript'],
      ]);
      expect(findElements(mounted.tree, (el) => (el.props.style as React.CSSProperties | undefined)?.color === 'var(--ink-indigo)')).toHaveLength(1600);
      for (let i = 1; i <= 20; i += 1) {
        mounted.update(element(`${prefix}尾块 ${i}`));
        expect(extractNodeText(mounted.tree)).toContain(`尾块 ${i}`);
      }
      expect(tokenizeCode).toHaveBeenCalledTimes(2);
    } finally {
      mounted.unmount();
      vi.doUnmock('monaco-editor');
    }
  });

  it('源码门禁：冻结壳存在，且不引入任何人为吐字延迟', () => {
    expect(safeTextSource).toContain('const FrozenMarkdownBlock = React.memo(');
    expect(safeTextSource).toContain('createStreamingMarkdownParser');
    // 严禁打字机节流：不得出现按字符/按时间逐字吐出的缓冲。
    expect(safeTextSource).not.toMatch(/typewriter|charsPerSecond|revealDelay/);
  });

  it('SSR 输出与整段解析一致（冻结壳不改变渲染结果）', () => {
    const text = `前文\n\n${FENCE}ts\nconst a = 1;\n${FENCE}\n\n尾部`;
    const html = renderToString(<SafeTextRenderer text={text} />);
    expect(html).toContain('<code>const a = 1;</code>');
  });
});

describe('3.0-R5-2 展开折叠 0ms 零延迟', () => {
  it('过程区与工具组在点击提交时同步挂载和卸载，折叠时没有工具行', () => {
    const turn = makeTurn('turn-collapsed', 'sess-1');
    const message = makeMessage({
      id: 'tool-row', sessionId: 'sess-1', turnId: turn.id, role: 'tool', toolName: 'read_file',
      content: JSON.stringify({ input: { path: 'fixture.txt' }, output: { content: '正文'.repeat(4000) } }),
    });
    const mounted = mountReactTree(<TurnProcessSummary turn={turn} toolMessages={[message]}
      fileChanges={[]} approvalAudits={[]} onOpenFileDiff={() => {}} />);
    const toggles = () => findElements(mounted.tree, (el) => el.type === 'button' && typeof el.props['aria-controls'] === 'string');
    const click = (index: number) => (toggles()[index]!.props.onClick as () => void)();
    try {
      expect(toggles()).toHaveLength(1);
      click(0);
      expect(toggles()).toHaveLength(2);
      expect(toggles()[0]!.props['aria-expanded']).toBe(true);
      click(1);
      expect(toggles()).toHaveLength(3);
      expect(toggles()[1]!.props['aria-expanded']).toBe(true);
      click(1);
      expect(toggles()).toHaveLength(2);
      click(0);
      expect(toggles()).toHaveLength(1);
      expect(toggles()[0]!.props['aria-expanded']).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it('折叠区不再跑布局动画：行内 transition: none 覆盖样式表里的高度过渡', () => {
    const html = renderToString(
      <CollapsibleSection open={false}><span>内容</span></CollapsibleSection>,
    );
    expect(html).toContain('transition:none');
    expect(collapsibleSource).toContain("transition: 'none'");
  });

  it('默认不启用 lazyUnmount：既有调用方零影响（折叠态仍挂载子 DOM）', () => {
    const html = renderToString(
      <CollapsibleSection open={false}><span>重内容</span></CollapsibleSection>,
    );
    expect(html).toContain('重内容');
    expect(html).toContain('data-expanded="false"');
  });

  it('lazyUnmount：折叠态不挂载子 DOM，展开态完整挂载', () => {
    const closed = renderToString(
      <CollapsibleSection open={false} lazyUnmount><span>重内容</span></CollapsibleSection>,
    );
    expect(closed).not.toContain('重内容');
    expect(closed).toContain('data-expanded="false"');

    const open = renderToString(
      <CollapsibleSection open lazyUnmount><span>重内容</span></CollapsibleSection>,
    );
    expect(open).toContain('重内容');
    expect(open).toContain('data-expanded="true"');
  });
});

describe('3.0-SWM-2 批量事件通道', () => {
  it('按到达序折叠整批事件：正文完整、无丢字、无乱序', () => {
    const detail = {
      session: { id: 'sess-1', status: 'running', activeTurnId: 'turn-1' },
      messages: [] as Message[],
      turns: [],
      events: [],
      fileChanges: [],
      approvalAudits: [],
    } as unknown as SessionDetail;

    const pieces = Array.from({ length: 20 }, (_, index) => `片段${index}；`);
    const events = pieces.map((piece, index) => ({
      id: `d-${index}`,
      seq: index,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      type: 'message.delta',
      createdAt: '2026-12-08T00:00:00.000Z',
      payload: { messageId: 'msg-1', role: 'assistant', contentDelta: piece },
    })) as unknown as RunEvent[];

    const afterDeltas = applyRunEventsToDetail(detail, events);
    expect(afterDeltas.messages).toHaveLength(1);
    expect(afterDeltas.messages[0]!.content).toBe(pieces.join(''));
  });

  it('源码门禁：宿主合批、preload 批量分发、渲染端优先走批量通道', () => {
    expect(hostSessionSource).toContain('SESSION_EVENT_FLUSH_MS');
    expect(hostSessionSource).toContain('wc.send(IPC_CHANNELS.SESSION_EVENT, { sessionId, events })');
    expect(hostSessionSource).toContain("event.type !== 'message.delta'");

    expect(preloadSource).toContain('onEventBatch');
    expect(preloadSource).toContain('sessionBatchListeners');
    expect(preloadSource).toContain('contextBridge.exposeInMainWorld(\'jiushililu\', desktopBridgeWithBatch)');

    expect(controllerSource).toContain('batchBridge.onEventBatch');
    // 桥未升级时必须退回逐条订阅，不能断流。
    expect(controllerSource).toContain('bridge.subscribe?.(targetSessionId,');
  });
});

describe('3.0-SWM-4 热路径竞态止血', () => {
  it('同一条错误只呈一处：外层已呈现时输入台不再重复渲染同文红条', () => {
    const err = new Error('团队尚未就绪');
    expect(getComposerSendErrorSurfaced(err)).toBe(false);
    markComposerSendErrorSurfaced(err);
    expect(getComposerSendErrorSurfaced(err)).toBe(true);
    // 非对象错误不抛异常。
    expect(getComposerSendErrorSurfaced('字符串')).toBe(false);

    expect(pipelineSource).toContain('markComposerSendErrorSurfaced(err)');
    expect(pipelineSource).toContain('markComposerSendErrorSurfaced(preflight)');
    expect(composerSource).toContain('if (!getComposerSendErrorSurfaced(err))');
  });

  it('在途详情重读不得回滚已推进的轮次列表', () => {
    expect(controllerSource).toContain('const runStatusAtStart = runStatusRevision;');
    expect(controllerSource).toContain('runStatusRevision === runStatusAtStart');
  });
});

describe('3.0-R8-1 /team 面板空白态', () => {
  it('页签体兜底：无活动会话时不再渲染成完全空白的面板', () => {
    expect(appSource).toContain('const renderTeamBoardOrHint = React.useCallback(');
    expect(appSource).toContain('renderTeamBoard={renderTeamBoardOrHint}');
    expect(appSource).toContain('data-team-board-empty="no-session"');
  });

  it('中英文案齐全', () => {
    expect((zhChat as Record<string, string>).teamBoardNeedsSession).toBeTruthy();
    expect((enChat as Record<string, string>).teamBoardNeedsSession).toBeTruthy();
  });
});
