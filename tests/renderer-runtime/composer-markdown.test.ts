import { describe, expect, it } from 'vitest';
import {
  isLongPaste,
  looksLikeMarkdown,
  parseMarkdownBlocks,
  safeHref,
} from '../../src/renderer/src/components/common/markdown-parse.js';
import {
  applyPolishResult,
  canSendComposer,
  decidePaste,
  dedupeByPath,
  describeBlockingAttachments,
  guessAttachmentKind,
  isSupportedImageFile,
  resolveComposerEnterText,
  sendableAttachments,
  toAttachmentInputs,
  type ComposerAttachment,
} from '../../src/renderer/src/components/chat/composer-model.js';

function okAttachment(overrides: Partial<ComposerAttachment> = {}): ComposerAttachment {
  return {
    localId: 'l1',
    path: '/w/a.png',
    name: 'a.png',
    kind: 'image',
    state: 'ok',
    attachment: {
      id: 'att_1',
      kind: 'image',
      path: '/w/a.png',
      name: 'a.png',
      sha256: 'a'.repeat(64),
      sizeBytes: 12,
      mimeType: 'image/png',
      createdAt: '2026-11-17T00:00:00.000Z',
    },
    previewDataUrl: null,
    message: null,
    ...overrides,
  };
}

describe('Markdown 解析（不生成 HTML）', () => {
  it('标题、列表、引用、分隔线、围栏代码分块', () => {
    const blocks = parseMarkdownBlocks(
      ['# 标题', '', '- 一', '- 二', '', '> 引用', '', '---', '', '```ts', 'const a = 1;', '```'].join(
        '\n',
      ),
    );
    expect(blocks.map((b) => b.kind)).toEqual([
      'heading',
      'list',
      'quote',
      'rule',
      'code',
    ]);
    const code = blocks[4]!;
    expect(code.kind).toBe('code');
    if (code.kind === 'code') {
      expect(code.lang).toBe('ts');
      expect(code.code).toBe('const a = 1;');
    }
  });

  it('有序列表保留起始序号，嵌套深度按缩进', () => {
    const blocks = parseMarkdownBlocks(['3. 三', '4. 四', '   1. 子项'].join('\n'));
    const list = blocks[0]!;
    expect(list.kind).toBe('list');
    if (list.kind === 'list') {
      expect(list.ordered).toBe(true);
      expect(list.start).toBe(3);
      expect(list.items.length).toBe(3);
      // 缩进按 2 空格一级折算：3 空格仍属第 1 级（渲染时缩进 12px）
      expect(list.items[2]!.depth).toBe(1);
    }
  });

  it('GFM 表格解析表头与数据行', () => {
    const blocks = parseMarkdownBlocks(['| a | b |', '| --- | --- |', '| 1 | 2 |'].join('\n'));
    const table = blocks[0]!;
    expect(table.kind).toBe('table');
    if (table.kind === 'table') {
      expect(table.header.length).toBe(2);
      expect(table.rows.length).toBe(1);
    }
  });

  it('行内：粗体、斜体、删除线、行内代码', () => {
    const blocks = parseMarkdownBlocks('**粗** *斜* ~~删~~ `code`');
    const para = blocks[0]!;
    expect(para.kind).toBe('paragraph');
    if (para.kind === 'paragraph') {
      expect(para.tokens.map((t) => t.kind)).toEqual([
        'strong',
        'text',
        'em',
        'text',
        'strike',
        'text',
        'code',
      ]);
    }
  });

  it('链接只放行 http/https/mailto，javascript: 降级为纯文本', () => {
    expect(safeHref('https://example.com')).toBe('https://example.com');
    expect(safeHref('http://example.com')).toBe('http://example.com');
    expect(safeHref('mailto:a@b.c')).toBe('mailto:a@b.c');
    expect(safeHref('javascript:alert(1)')).toBe(null);
    expect(safeHref('data:text/html,x')).toBe(null);
    expect(safeHref('/relative/path')).toBe(null);

    const blocks = parseMarkdownBlocks('[点我](javascript:alert(1)) 和 [好](https://x.y)');
    const para = blocks[0]!;
    if (para.kind === 'paragraph') {
      const links = para.tokens.filter((t) => t.kind === 'link');
      expect(links.length).toBe(1);
      expect(links[0]).toMatchObject({ href: 'https://x.y' });
      const text = para.tokens
        .filter((t) => t.kind === 'text')
        .map((t) => (t as { text: string }).text)
        .join('');
      expect(text).toContain('javascript:alert(1)');
    }
  });

  it('looksLikeMarkdown：结构化语法才自动预览，单行粗体不算', () => {
    expect(looksLikeMarkdown('# 标题\n正文')).toBe(true);
    expect(looksLikeMarkdown('- a\n- b')).toBe(true);
    expect(looksLikeMarkdown('| a | b |\n| --- | --- |')).toBe(true);
    expect(looksLikeMarkdown('```ts\nx\n```')).toBe(true);
    expect(looksLikeMarkdown('**只有粗体**')).toBe(false);
    expect(looksLikeMarkdown('普通一句话')).toBe(false);
  });

  it('isLongPaste 阈值：仅超过 3000 字折成行内胶囊，不按行数误杀短文本（UX-11）', () => {
    expect(isLongPaste('短')).toBe(false);
    expect(isLongPaste('a'.repeat(3000))).toBe(false);
    expect(isLongPaste('a'.repeat(3001))).toBe(true);
    expect(isLongPaste(Array.from({ length: 25 }, () => 'x').join('\n'))).toBe(false);
  });
});

describe('输入台纯逻辑', () => {
  it('guessAttachmentKind 按扩展名初判，isSupportedImageFile 只认四种位图', () => {
    expect(guessAttachmentKind('a.PNG')).toBe('image');
    expect(guessAttachmentKind('a.ts')).toBe('text');
    expect(isSupportedImageFile({ type: 'image/png' })).toBe(true);
    expect(isSupportedImageFile({ type: 'image/svg+xml' })).toBe(false);
    expect(isSupportedImageFile({ name: 'x.webp' })).toBe(true);
    expect(isSupportedImageFile({ name: 'x.mp4' })).toBe(false);
  });

  it('dedupeByPath 忽略大小写重复路径', () => {
    const out = dedupeByPath([
      { path: 'C:/A/b.txt' },
      { path: 'c:/a/B.txt' },
      { path: 'C:/A/c.txt' },
    ]);
    expect(out.length).toBe(2);
  });

  it('canSendComposer：有正文或有可用附件即可发送；校验中/失效则拦截', () => {
    expect(
      canSendComposer({ text: '', attachments: [], isRunning: false, disabled: false, sending: false }),
    ).toBe(false);
    expect(
      canSendComposer({
        text: 'hi',
        attachments: [],
        isRunning: false,
        disabled: false,
        sending: false,
      }),
    ).toBe(true);
    expect(
      canSendComposer({
        text: '',
        attachments: [okAttachment()],
        isRunning: false,
        disabled: false,
        sending: false,
      }),
    ).toBe(true);
    expect(
      canSendComposer({
        text: 'hi',
        attachments: [okAttachment({ state: 'checking', attachment: null })],
        isRunning: false,
        disabled: false,
        sending: false,
      }),
    ).toBe(false);
    expect(
      canSendComposer({
        text: 'hi',
        attachments: [okAttachment({ state: 'missing', attachment: null })],
        isRunning: false,
        disabled: false,
        sending: false,
      }),
    ).toBe(false);
  });

  it('describeBlockingAttachments 给出可读原因', () => {
    expect(describeBlockingAttachments([okAttachment()])).toBe(null);
    expect(describeBlockingAttachments([okAttachment({ state: 'checking' })])).toContain('校验');
    expect(describeBlockingAttachments([okAttachment({ state: 'changed' })])).toContain('失效');
  });

  it('toAttachmentInputs 只带 ok 条目，并保留哈希', () => {
    const items = [okAttachment(), okAttachment({ localId: 'l2', state: 'missing', attachment: null })];
    expect(sendableAttachments(items).length).toBe(1);
    const inputs = toAttachmentInputs(items);
    expect(inputs.length).toBe(1);
    expect(inputs[0]!.sha256).toBe('a'.repeat(64));
  });

  it('decidePaste：超 3000 字折胶囊、Markdown 就地预览（UX-11）', () => {
    expect(decidePaste('')).toEqual({ kind: 'ignore' });
    expect(decidePaste('a'.repeat(1300))).toEqual({ kind: 'ignore' });
    expect(decidePaste('a'.repeat(3001))).toEqual({ kind: 'inline-long-text' });
    expect(decidePaste('# 标题\n正文')).toEqual({ kind: 'auto-preview' });
    expect(decidePaste('普通一句话')).toEqual({ kind: 'ignore' });
  });

  it('applyPolishResult：有选区只替换选区，无选区替换全文', () => {
    const withSelection = applyPolishResult('前缀 原文 后缀', { start: 3, end: 5 }, '改后');
    expect(withSelection.text).toBe('前缀 改后 后缀');
    expect(withSelection.selectionEnd).toBe(5);

    const whole = applyPolishResult('整段原文', null, '整段改后');
    expect(whole.text).toBe('整段改后');
  });
});


describe('T-23 块级呈现', () => {
  it('有序列表起始序号被渲染（<ol start>）', () => {
    const blocks = parseMarkdownBlocks(['3. 三', '4. 四'].join('\n'));
    const list = blocks[0]!;
    expect(list.kind).toBe('list');
    if (list.kind === 'list') expect(list.start).toBe(3);
  });
});

describe('D1 Enter 发送：文本选择与接管条件', () => {
  it('编辑器实时文本为空串时回退到 draft（?? 只兜 null/undefined，兜不住空串）', () => {
    expect(resolveComposerEnterText('', '草稿内容')).toBe('草稿内容');
    expect(resolveComposerEnterText('   ', '草稿内容')).toBe('草稿内容');
    expect(resolveComposerEnterText(null, '草稿内容')).toBe('草稿内容');
    expect(resolveComposerEnterText(undefined, '草稿内容')).toBe('草稿内容');
    expect(resolveComposerEnterText('实时文本', '旧草稿')).toBe('实时文本');
  });

  it('实时文本与草稿都为空、或繁忙时不可发（此时 Enter 必须交还给换行）', () => {
    const base = { attachments: [], isRunning: false, disabled: false, sending: false };
    expect(canSendComposer({ ...base, text: resolveComposerEnterText('', '') })).toBe(false);
    expect(canSendComposer({ ...base, text: resolveComposerEnterText('  ', '' ) })).toBe(false);
    // 有内容但运行中：也不接管 Enter（不静默吞键，走默认换行）
    expect(
      canSendComposer({ ...base, text: '有内容', isRunning: true }),
    ).toBe(false);
    // 空闲 + 有内容：可以发
    expect(canSendComposer({ ...base, text: '有内容' })).toBe(true);
  });
});
