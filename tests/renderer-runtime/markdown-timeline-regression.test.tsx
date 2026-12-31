import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { browserFixture, FakeBrowserEnv, findElements, mountReactTree } from './plan18-stage2-ui-harness';
import { getLocale, setActiveLocale } from '@shared/i18n';
import { encodeQuoteChip, encodeUserMessageMeta, packMessageForSend } from '@shared/composer-chips';
import { parseMarkdownBlocks } from '../../src/renderer/src/components/common/markdown-parse';
import { SafeTextRenderer } from '../../src/renderer/src/components/common/SafeTextRenderer';
import {
  SubagentToolResultCard,
  TimelineList,
  ToolGroupSection,
  TurnTodoCard,
  TurnProcessSummary,
} from '../../src/renderer/src/components/chat/TimelineList';
import {
  buildInlineEditorSchema,
  inlineMarkdownSerializer,
  parseInlineMarkdownDoc,
} from '../../src/renderer/src/components/chat/inline-markdown-editor';
import popoverSource from '../../src/renderer/src/components/ui/Popover.tsx?raw';
import timelineListSource from '../../src/renderer/src/components/chat/TimelineList.tsx?raw';
import { LongTextTooltip } from '../../src/renderer/src/components/ui/LongTextTooltip';
import type { ApprovalAuditRecord, Message, Turn } from '../../src/shared/contracts';

const nowIso = '2026-11-23T08:00:00.000Z';

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    seq: 1,
    role: 'tool',
    content: '',
    reasoning: null,
    reasoningVisible: false,
    toolName: 'run_command',
    toolCallId: 'call-1',
    status: 'completed',
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: 'turn-1',
    sessionId: 'sess-1',
    seq: 1,
    status: 'failed',
    providerId: null,
    modelId: null,
    startedAt: nowIso,
    endedAt: nowIso,
    error: null,
    ...overrides,
  };
}

it('切模记录显示在对应轮次顶部，续写并入原助手回复', () => {
  const turn = makeTurn({ status: 'completed' });
  const html = renderToString(<TimelineList
    sessionId={turn.sessionId}
    turns={[turn]}
    messages={[makeMessage({ role: 'assistant', content: '合并后的答复' })]}
    events={[{
      id: 'switch-1', seq: 2, sessionId: turn.sessionId, turnId: turn.id, callId: 'next',
      owner: { kind: 'main', id: 'first', label: null }, type: 'turn.model_switched', createdAt: nowIso,
      payload: { from: { providerId: 'p1', modelId: '甲' }, to: { providerId: 'p2', modelId: '乙' }, reason: '模型流已中断', mode: 'resume' },
    }]}
    fileChanges={[]} approvalAudits={[]} onOpenFileDiff={vi.fn()}
  />);
  expect(html).toContain('续写 · 甲 → 乙 · 模型流已中断');
  expect(html.match(/data-model-switch="resume"/g)).toHaveLength(1);
  expect(html.indexOf('data-model-switch')).toBeLessThan(html.indexOf('合并后的答复'));
});

it('英文时间线翻译已保存的 HTTP 拒绝文案，保留供应商诊断和原始记录', () => {
  const previousLocale = getLocale();
  const error = {
    code: 'PROVIDER_ERROR', detail: 'http_400', recoverable: false,
    message: 'local-model 请求被拒绝（HTTP 400）：HTTP 400',
  } as const;
  const turn = makeTurn({ error });
  try {
    setActiveLocale('en-US');
    const html = renderToString(<TimelineList
      sessionId={turn.sessionId} turns={[turn]} messages={[]} events={[]}
      fileChanges={[]} approvalAudits={[]} onOpenFileDiff={vi.fn()}
    />);
    expect(html).toContain('local-model rejected the request (HTTP 400): HTTP 400');
    expect(error.message).toContain('请求被拒绝');
  } finally {
    setActiveLocale(previousLocale);
  }
});

describe('Batch A 渲染解析、时间线与输入台焦点/编辑回归（F5 / F6 / F9 / F12）', () => {
  it('F5：strong/em/strike 递归解析行内代码与格式，且 snake_case 下划线不误判斜体', () => {
    const nestedSample = '**关键判据是第 3 次。连 `echo` 都失败**';
    const blocks = parseMarkdownBlocks(nestedSample);
    expect(blocks[0]?.kind).toBe('paragraph');
    if (blocks[0]?.kind === 'paragraph') {
      const strong = blocks[0].tokens[0];
      expect(strong?.kind).toBe('strong');
      if (strong?.kind === 'strong') {
        expect(strong.children?.some((t) => t.kind === 'code' && t.text === 'echo')).toBe(true);
      }
    }

    const html = renderToString(<SafeTextRenderer text={nestedSample} />);
    expect(html).toContain('<strong');
    expect(html).toContain('<code');
    expect(html).toContain('>echo</code>');
    expect(html).not.toContain('`echo`');

    // 下划线词边界：标识符原样保持，不变成 <em>；真实两侧非词字符的 _斜体_ 仍正常渲染
    const identText =
      '检查 node_modules、list_dir、run_command、_should_block、foo_bar_baz 以及 _真实斜体_。';
    const identHtml = renderToString(<SafeTextRenderer text={identText} />);
    expect(identHtml).toContain('node_modules');
    expect(identHtml).toContain('list_dir');
    expect(identHtml).toContain('run_command');
    expect(identHtml).toContain('_should_block');
    expect(identHtml).toContain('foo_bar_baz');
    expect(identHtml).toContain('<em class="italic">真实斜体</em>');
    expect(identHtml).not.toContain('<em class="italic">dir');
    expect(identHtml).not.toContain('<em class="italic">bar');

    // 行内 code 使用 break-words 而非 break-all
    const codeHtml = renderToString(
      <SafeTextRenderer text="查看 `pyproject.toml` 与 `composer.json`" />,
    );
    expect(codeHtml).toContain('break-words');
    expect(codeHtml).not.toContain('break-all');
  });

  it('F6：SubagentToolResultCard 折叠态剥离 Markdown 标记，展开态用 SafeTextRenderer 且无 max-h-60 限制', () => {
    const mdOutput = [
      '## 阶段诊断',
      '---',
      '- **关键发现**：`run_command` 返回非零退出码',
      '更多细节请看下一行说明。',
    ].join('\n');
    const msg = makeMessage({
      toolName: 'subagent',
      content: JSON.stringify({
        runId: 'run-f6',
        childSessionId: 'child-f6',
        agentName: '诊断助手',
        tier: 'ephemeral',
        status: 'done',
        output: mdOutput,
      }),
    });

    const collapsedHtml = renderToString(<SubagentToolResultCard message={msg} />);
    expect(collapsedHtml).toContain('阶段诊断');
    expect(collapsedHtml).toContain('关键发现');
    expect(collapsedHtml).not.toContain('## ');
    expect(collapsedHtml).not.toContain('---');
    expect(collapsedHtml).not.toContain('**');
    expect(collapsedHtml).not.toContain('`run_command`');

    // 源码门禁：展开态使用 SafeTextRenderer，且不再使用 max-h-60 overflow-y-auto 限制高度
    const subagentBlockStart = timelineListSource.indexOf('export const SubagentToolResultCard');
    const subagentBlockEnd = timelineListSource.indexOf('function usePersistedOpen');
    const subagentBlock = timelineListSource.slice(subagentBlockStart, subagentBlockEnd);
    expect(subagentBlock).toContain('<SafeTextRenderer text={outputText} />');
    expect(subagentBlock).not.toContain('max-h-60 overflow-y-auto');
  });

  it('F9：ToolGroupSection 显示失败计数语义色；TurnProcessSummary 将 auditOnly 下移且静音标注自动放行', () => {
    const failedMsgs = [
      makeMessage({ id: 'm1', toolName: 'run_command', status: 'failed', content: 'exit 1' }),
      makeMessage({
        id: 'm2',
        toolName: 'run_command',
        status: 'error' as unknown as Message['status'],
        content: 'exit 2',
      }),
    ];

    const groupHtml = renderToString(
      <ToolGroupSection
        group={{ key: 'run:m1', kind: 'run', items: failedMsgs }}
        fileChanges={[]}
        open={false}
        onToggle={() => {}}
        contentId="grp-1"
      />,
    );
    expect(groupHtml).toContain('执行 2 命令');
    expect(groupHtml).toContain('2 失败');
    expect(groupHtml).toContain('text-[var(--status-danger)]');

    const audits: ApprovalAuditRecord[] = [
      {
        id: 'audit-manual',
        approvalId: 'app-1',
        sessionId: 'sess-1',
        turnId: 'turn-1',
        callId: 'c1',
        actionDigest: 'd1',
        toolName: 'write_file',
        actionType: 'write',
        normalizedPath: null,
        summary: '写入关键配置',
        decision: 'approved',
        decidedByProcessId: null,
        reason: null,
        auditOnly: true,
        origin: 'manual',
        requestedAt: nowIso,
        decidedAt: nowIso,
      },
      {
        id: 'audit-auto',
        approvalId: 'app-2',
        sessionId: 'sess-1',
        turnId: 'turn-1',
        callId: 'c2',
        actionDigest: 'd2',
        toolName: 'read_file',
        actionType: 'read',
        normalizedPath: null,
        summary: '读取只读文件',
        decision: 'approved',
        decidedByProcessId: null,
        reason: null,
        auditOnly: true,
        origin: 'auto',
        requestedAt: nowIso,
        decidedAt: nowIso,
      },
    ];

    const summary = mountReactTree(
      <TurnProcessSummary
        turn={makeTurn({ status: 'failed' })}
        toolMessages={failedMsgs}
        fileChanges={[]}
        approvalAudits={audits}
        onOpenFileDiff={() => {}}
      />,
    );
    let summaryHtml: string;
    try {
      expect(renderToString(<>{summary.tree}</>)).not.toContain('写入关键配置');
      const [toggle] = findElements(summary.tree, (el) => el.type === 'button' && el.props['aria-expanded'] === false);
      expect(toggle).toBeDefined();
      (toggle!.props.onClick as () => void)();
      summaryHtml = renderToString(<>{summary.tree}</>);
    } finally {
      summary.unmount();
    }

    expect(summaryHtml).toContain('已批准');
    expect(summaryHtml).toContain('自动放行');
    expect(summaryHtml).toContain('2 失败');

    const manualPos = summaryHtml.indexOf('写入关键配置');
    const groupPos = summaryHtml.lastIndexOf('执行 2 命令');
    const autoPos = summaryHtml.indexOf('读取只读文件');
    expect(manualPos).toBeGreaterThan(-1);
    expect(groupPos).toBeGreaterThan(manualPos);
    expect(autoPos).toBeGreaterThan(groupPos);

    // auditOnly 条目不再渲染亮绿盾牌（text-[var(--status-success)]）
    const autoSlice = summaryHtml.slice(autoPos - 80, autoPos + 160);
    expect(autoSlice).not.toContain('status-success');
  });

  it('F12：Popover 保留默认焦点、Timeline 折叠按钮抑制鼠标焦点框、编辑器序列化不转义反引号与下划线', () => {
    expect(popoverSource).toContain('onOpenAutoFocus={onOpenAutoFocus &&');

    // 2. TimelineList 折叠按钮 onMouseDown preventDefault
    const preventMatches = timelineListSource.match(/onMouseDown=\{\(event\) => event\.preventDefault\(\)\}/g);
    expect(preventMatches?.length ?? 0).toBeGreaterThanOrEqual(5);

    // 3. inline-markdown-editor text 序列化不给 ` 和 _ 加反斜杠转义
    const schema = buildInlineEditorSchema();
    const doc = parseInlineMarkdownDoc('运行 `git status` 检查 node_modules 目录', schema);
    const serialized = inlineMarkdownSerializer.serialize(doc);
    expect(serialized).toContain('`git status`');
    expect(serialized).toContain('node_modules');
    expect(serialized).not.toContain('\\`');
    expect(serialized).not.toContain('\\_');
  });
});

describe('批注与引用统一使用花信语义标注令牌', () => {
  it('代码块中的重叠批注保留划线范围和各自的编号', () => {
    const html = renderToString(
      <SafeTextRenderer
        text={'```text\n甲乙丙丁戊\n```'}
        annotations={[
          { id: 'first', index: 1, messageId: 'm1', excerpt: '乙丙', comment: '先核对', startOffset: 1, endOffset: 3 },
          { id: 'second', index: 2, messageId: 'm1', excerpt: '丙丁', comment: '再确认', startOffset: 2, endOffset: 4 },
        ]}
      />,
    );
    const code = html.match(/<code>(.*?)<\/code>/s)?.[1] ?? '';
    const overlap = code.match(/<mark\b[^>]*data-annotation-ids="first,second"[^>]*>丙<\/mark>/)?.[0];
    expect(overlap).toContain('bg-[var(--annotation-soft)]');
    expect(overlap).toMatch(/\bunderline\s/);
    expect(overlap).toContain('decoration-dotted');
    expect(overlap).toContain('decoration-[var(--annotation)]');
    expect(code.match(/data-annotation-badge="[12]"/g)).toEqual([
      'data-annotation-badge="1"', 'data-annotation-badge="2"',
    ]);
    expect(html).not.toContain('sky-500');
    expect(html).not.toContain('sky-400');
    expect(html).not.toContain('dark:bg-');
  });

  it('编号徽标使用实底标注色与前景色，而非写死白字天蓝', () => {
    const html = renderToString(
      <SafeTextRenderer
        text="检查这一段文字的批注编号"
        annotations={[{ id: 'a', index: 3, messageId: 'm', excerpt: '一段文字', comment: '', startOffset: 3, endOffset: 7 }]}
      />,
    );
    const badge = html.match(/<button\b[^>]*data-annotation-badge="3"[^>]*>/)?.[0];
    expect(badge).toContain('bg-[var(--annotation)]');
    expect(badge).toContain('text-[var(--annotation-fg)]');
    expect(badge).toContain('hover:bg-[var(--annotation-hover)]');
    expect(badge).not.toContain('text-white');
    expect(badge).not.toContain('hover:bg-sky-600');
  });

  it('时间线已发送批注的编号使用标注底色和前景色', () => {
    const content = packMessageForSend({
      text: '请核对',
      annotations: [{ id: 'ann-7', index: 7, messageId: 'm1', excerpt: '选中正文', comment: '核对选区' }],
      topLongTexts: [],
    });
    const html = renderToString(
      <TimelineList
        sessionId="sess-1"
        turns={[makeTurn({ status: 'completed' })]}
        messages={[makeMessage({ role: 'user', content, status: 'completed', toolCallId: null, toolName: null })]}
        fileChanges={[]}
        approvalAudits={[]}
        onOpenFileDiff={vi.fn()}
      />,
    );
    const badge = html.match(/<span class="([^"]+)">7<\/span>\s*<span[^>]*>核对选区<\/span>/)?.[1];
    expect(badge).toContain('bg-[var(--annotation)]');
    expect(badge).toContain('text-[var(--annotation-fg)]');
  });

  it('时间线批注编辑弹窗的选中原文使用标注底色', () => {
    const excerpt = timelineListSource.match(/<div\s+className="([^"]+)"\s*>\s*\{editingAnnotation\?\.excerpt \?\? ''\}/)?.[1];
    expect(excerpt).toContain('bg-[var(--annotation-soft)]');
  });
});

describe('文本胶囊统一使用可滚动自定义悬停浮卡', () => {
  it('键盘可达的胶囊关联同一浮卡，原样保留换行并转义文本', () => {
    const html = renderToString(
      <LongTextTooltip text={'  第一行\n<示例> & 第二行  '} label="引用原文">
        <span>短摘要</span>
      </LongTextTooltip>,
    );
    const trigger = html.match(/<span([^>]*)>短摘要<\/span>/)?.[1];
    expect(trigger).toContain('tabindex="0"');
    const tooltipId = trigger?.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(tooltipId).toBeTruthy();
    expect(html).toContain(`id="${tooltipId}" role="tooltip" popover="manual"`);
    expect(html).toContain('  第一行\n&lt;示例&gt; &amp; 第二行  ');
    expect(html).not.toContain('<示例>');
  });

  it('只有非空文本创建可访问的浮卡，按钮沿用自身的 Tab 顺序', () => {
    const empty = renderToString(<LongTextTooltip text="   "><span>胶囊</span></LongTextTooltip>);
    expect(empty).toBe('<span>胶囊</span>');
    const filled = renderToString(
      <LongTextTooltip text="全文"><button type="button">展开</button></LongTextTooltip>,
    );
    expect(filled.match(/<button[^>]*>展开<\/button>/)?.[0]).toContain('aria-describedby=');
    expect(filled).toContain('role="tooltip"');
    expect(filled).not.toContain('tabindex=');
  });

  it('时间线引用与批注各有浮卡，批注可查看完整正文和原文', () => {
    const excerpt = '选中的完整原文';
    const comment = '批注的完整正文';
    const quote = '单独引用的原文';
    const content = packMessageForSend({
      text: encodeQuoteChip({ excerpt: quote }),
      annotations: [{ id: 'ann', index: 1, messageId: 'source', excerpt, comment }],
      topLongTexts: [{ id: 'long', fullText: '单击查看长文', label: '附件长文', charCount: 6 }],
    });
    const html = renderToString(
      <TimelineList
        sessionId="sess-1"
        turns={[makeTurn({ status: 'completed' })]}
        messages={[makeMessage({ role: 'user', content, toolCallId: null, toolName: null })]}
        fileChanges={[]}
        approvalAudits={[]}
        onOpenFileDiff={vi.fn()}
      />,
    );
    const triggers = [...html.matchAll(/<span[^>]*aria-describedby="([^"]+)"[^>]*>/g)];
    expect(triggers).toHaveLength(2);
    expect(new Set(triggers.map((trigger) => trigger[1])).size).toBe(2);
    for (const trigger of triggers) {
      expect(trigger[0]).not.toContain(' title=');
      expect(html).toContain(`id="${trigger[1]}" role="tooltip"`);
    }
    expect(html).toContain(`${comment}\n\n原文：${excerpt}`);
    expect(html).toContain(`>${quote}</span>`);
    expect(html.match(/<button[^>]*title="点击查看全文[^"]*"[^>]*>/)?.[0]).toBeTruthy();
  });
});


describe('主会话信息层级', () => {
  const renderTimeline = (messages: Message[], turn = makeTurn({ status: 'completed' })) => renderToString(
    <TimelineList sessionId="sess-1" turns={[turn]} messages={messages}
      approvalAudits={[]} fileChanges={[]} onOpenFileDiff={() => undefined} />
  );

  it('运行轮次持续展示最新助手正文，只折叠前面的旁白', () => {
    const turn = makeTurn({ status: 'running' });
    const aside = makeMessage({ id: 'aside', role: 'assistant', seq: 1, content: '先查看日志' });
    const reply = makeMessage({ id: 'stream', role: 'assistant', seq: 2, status: 'running', content: '正在分析' });
    for (const content of ['正在分析', '正在分析日志']) {
      const html = renderTimeline([aside, { ...reply, content }], turn);
      expect(html).toContain('data-message-id="stream"');
      expect(html).toContain(content);
      expect(html).toContain('先查看日志');
      expect(html).toMatch(/data-expanded="false"[^>]*inert[^>]*><div class="collapsible-section-content "><\/div>/);
      expect(html).not.toContain('data-message-id="aside"');
    }
  });

  it('纯表情附件保留大图入口和双徽标，隐藏元数据、旧语义行和空气泡', () => {
    const content = encodeUserMessageMeta({
      badges: ['plan', 'goal'], command: 'review', stickers: [{ name: 'smile.gif', label: '微笑', tags: ['心情好'] }],
    }) + '\n[\u8868\u60c5\u9644\u4ef6\u8bed\u4e49\uff1asmile.gif（旧标签）]';
    const html = renderTimeline([makeMessage({
      role: 'user', toolName: null, content,
      attachments: [{
        id: 'att-smile', kind: 'image', path: 'C:/demo/smile.gif', name: 'smile.gif', sha256: '',
        sizeBytes: 4, mimeType: 'image/gif', previewDataUrl: 'data:image/gif;base64,R0lG', createdAt: nowIso,
      }],
    })]);
    expect(html).toContain('data-user-attachments');
    expect(html).toContain('size-[144px]');
    expect(html).toContain('微笑 · 心情好 · 旧标签');
    expect(html).toContain('/review');
    expect(html).toContain('>计划<');
    expect(html).toContain('>目标<');
    expect(html).not.toContain('data-user-bubble');
    expect(html).not.toContain('[表情附件语义');
  });

  it('历史 Goal 输入显示发丝线并从刻度预览移除', () => {
    const html = renderTimeline([makeMessage({ role: 'user', content: '[goal-continuation] hidden-goal-data' })]);
    expect(html).toContain('data-internal-input="goal"');
    expect(html).not.toContain('hidden-goal-data');
    expect(html).not.toContain('data-first-user-message');
    expect(html).not.toContain('data-user-bubble');
  });

  it('归并跨段的命令，收起过程旁白并保留最后一条正式回复', () => {
    const html = renderTimeline([
      makeMessage({ id: 'user', role: 'user', seq: 1, content: 'question' }),
      makeMessage({ id: 'first', role: 'assistant', seq: 2, content: 'intermediate step' }),
      makeMessage({ id: 'cmd1', seq: 3, content: '{"input":{"command":"echo first"}}' }),
      makeMessage({ id: 'read', seq: 4, toolName: 'read_file', content: '{"input":{"path":"src/a.ts"}}' }),
      makeMessage({ id: 'cmd2', seq: 5, content: '{"input":{"command":"echo second"}}' }),
      makeMessage({ id: 'last', role: 'assistant', seq: 6, content: 'official reply', reasoning: 'zero duration' }),
    ]);
    const toolbar = html.match(/data-ink="indigo"[^>]*>[^<]+/g);
    expect(toolbar).toHaveLength(1);
    expect(toolbar?.[0]).toContain('2');
    expect(html).toContain('data-expanded="false"');
    expect(html).not.toContain('data-message-id="first"');
    expect(html).toContain('data-message-id="last"');
    expect(html).not.toContain('zero duration');
  });

  it('长待办默认只显示当前项附近，并给出真实完成进度', () => {
    const html = renderToString(<TurnTodoCard todos={Array.from({ length: 7 }, (_, index) => ({
      id: String(index), content: 'task-' + index,
      status: index < 3 ? 'completed' : index === 3 ? 'in_progress' : 'pending',
    }))} />);
    expect(html).toContain('<progress');
    expect(html).toContain('value="3"');
    expect(html).toContain('task-2');
    expect(html).toContain('task-3');
    expect(html).toContain('task-4');
    expect(html).not.toContain('task-0');
    expect(html).not.toContain('task-6');
  });

  it('不能渲染的 dsh-ui 不展示源码，中文路径的行列号仍可点击', () => {
    const fence = String.fromCharCode(96).repeat(3);
    const html = renderToString(<SafeTextRenderer
      text={fence + 'dsh-ui\n{"payload_marker":\n' + fence + '\n\n目录/示例.ts:42:3'}
      genui={{ settled: true, messageId: 'msg', onAction: () => undefined }}
      onOpenWorkspaceFile={() => undefined}
    />);
    expect(html).not.toContain('payload_marker');
    expect(html).toContain('这个交互内容暂时无法显示');
    expect(html).toMatch(/<button[^>]*><svg\b[^>]*aria-hidden="true"[^>]*>.*?<\/svg><span[^>]*>目录\/示例\.ts:42:3<\/span><\/button>/);
  });
});

it('复制 Markdown 表格保留转义竖线与含制表符的单元格，并报告写入失败', async () => {
  const copyText = vi.fn<(text: string) => Promise<void>>().mockRejectedValueOnce(new Error('clipboard unavailable'));
  const previousLocale = getLocale();
  setActiveLocale('zh-CN');
  browserFixture.activeEnv = new FakeBrowserEnv({ copyText });
  const text = '表头 | 第二列\n--- | ---\n**一**\\|二 | `a\tb`\n结尾 | 尾\\|';
  const mounted = mountReactTree(<SafeTextRenderer text={text} />);
  const clickCopy = async () => {
    const button = findElements(mounted.tree, el => el.type === 'button' && Boolean(el.props.title))[0];
    expect(button?.props.className).toContain('focus-visible:opacity-100');
    (button!.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    mounted.flush();
  };
  try {
    await clickCopy();
    expect(copyText).toHaveBeenCalledWith('表头\t第二列\n一|二\t"a\tb"\n结尾\t尾|');
    expect(findElements(mounted.tree, el => el.props.role === 'status')[0]?.props.children).toBe('复制表格失败');
    copyText.mockResolvedValueOnce(undefined);
    await clickCopy();
    expect(findElements(mounted.tree, el => el.props.role === 'status')[0]?.props.children).toBe('已复制表格');
  } finally {
    mounted.unmount();
    setActiveLocale(previousLocale);
  }
});
