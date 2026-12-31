import { describe, expect, it } from 'vitest';
import { Schema } from 'prosemirror-model';
import { getEffectiveShortcuts } from '../../src/shared/shortcuts';
import type { FileChange, Message, Turn } from '../../src/shared/contracts';
import { collectTimelinePreviews, interruptedTurnId } from '../../src/renderer/src/components/chat/TimelineList';
import { approvalShortcut } from '../../src/renderer/src/components/chat/ApprovalBanner';
import { markdownOutline } from '../../src/renderer/src/components/workbench/MilkdownMarkdownEditor';

describe('工作台键盘流增强', () => {
  it('语音快捷键使用 Alt+V，支持用户关闭', () => {
    expect(getEffectiveShortcuts({})['session.toggleVoice']).toBe('Alt+V');
    expect(getEffectiveShortcuts({ 'session.toggleVoice': null })['session.toggleVoice']).toBeNull();
  });

  it('只批准已展示的请求，其他数字先翻到对应页', () => {
    expect(approvalShortcut('2', 0, 3)).toEqual({ page: 1 });
    expect(approvalShortcut('2', 1, 3)).toEqual({ decision: 'approved' });
    expect(approvalShortcut('Escape', 1, 3)).toEqual({ decision: 'denied' });
    expect(approvalShortcut('ArrowRight', 2, 3)).toBeNull();
  });
});

describe('Markdown 大纲', () => {
  it('同名标题保留各自的文档位置，只选取非空 H1–H3', () => {
    const schema = new Schema({
      nodes: {
        doc: { content: 'heading+' },
        text: {},
        heading: { content: 'text*', attrs: { level: { default: 1 } } },
      },
    });
    const first = schema.node('heading', { level: 1 }, schema.text('同名'));
    const second = schema.node('heading', { level: 3 }, schema.text('同名'));
    const deeper = schema.node('heading', { level: 4 }, schema.text('四级'));
    const blank = schema.node('heading', { level: 2 });
    expect(markdownOutline(schema.node('doc', null, [first, second, deeper, blank]))).toEqual([
      { title: '同名', level: 1, position: 0 },
      { title: '同名', level: 3, position: first.nodeSize },
    ]);
  });
});

describe('对话时间线增强', () => {
  it('只续接回到空闲态的最后一条中断轮次，并要求有可接手的成果', () => {
    const stopped = { id: 'stopped', status: 'stopped' } as Turn;
    const manual = { id: 'manual_session', status: 'completed' } as Turn;
    const later = { id: 'later', status: 'completed' } as Turn;
    const partial = { turnId: stopped.id, role: 'assistant', status: 'stopped', content: '已完成第一步' } as Message;
    expect(interruptedTurnId('idle', [stopped, manual], [partial])).toBe(stopped.id);
    expect(interruptedTurnId('running', [stopped], [partial])).toBeNull();
    expect(interruptedTurnId('waitingApproval', [stopped], [partial])).toBeNull();
    expect(interruptedTurnId('idle', [stopped, later], [partial])).toBeNull();
    expect(interruptedTurnId('idle', [stopped], [])).toBeNull();
  });

  it('只为成功预览和仍存在的 HTML 改动生成唯一展开入口', () => {
    const tool = (toolName: string, output: object) => ({
      toolName, status: 'completed', content: JSON.stringify(output),
    }) as Message;
    expect(collectTimelinePreviews([
      tool('workbench_show', { ok: true, action: 'preview_html', path: 'result.html' }),
      tool('workbench_show', { ok: true, action: 'preview_html', path: 'static.html', mode: 'static' }),
      tool('workbench_show', { ok: false, action: 'preview_html', path: 'failed.html' }),
      tool('browser_navigate', { url: 'https://example.test/page' }),
      tool('browser_navigate', { url: 'file:///example.html' }),
    ], [
      { operation: 'create', path: 'result.html' } as FileChange,
      { operation: 'delete', path: 'removed.html' } as FileChange,
    ])).toEqual([
      { kind: 'html', target: 'result.html' },
      { kind: 'html', target: 'static.html', staticHtml: true },
      { kind: 'web', target: 'https://example.test/page' },
    ]);
  });
});
