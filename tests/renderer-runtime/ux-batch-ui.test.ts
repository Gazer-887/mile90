import { appendFilePathToDraft } from '../../src/renderer/src/components/chat/composer-model.js';
import { describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { history, undo, redo } from 'prosemirror-history';
import {
  LONG_PASTE_CHAR_THRESHOLD,
  LONG_TEXT_EXPAND_MAX_LINES,
  buildLongTextChipLabel,
  canExpandLongTextInline,
  deriveCleanSessionTitle,
  encodeLongTextChip,
  hasLongTextChips,
  parseLongTextChipSegments,
  shouldFoldLongPaste,
  unwrapLongTextChips,
} from '../../src/shared/long-text-chip.js';
import {
  buildExpandLongTextChipTr,
  buildInlineEditorSchema,
  buildReplaceWithParsedTextTr,
  inlineMarkdownSerializer,
  parseInlineMarkdownDoc,
} from '../../src/renderer/src/components/chat/inline-markdown-editor.js';

it('连续插入降级路径并重载编辑器，Windows 分隔符、空格和文件名原样保留', () => {
  const schema = buildInlineEditorSchema();
  const reload = (s: string) => inlineMarkdownSerializer.serialize(parseInlineMarkdownDoc(s, schema));
  const first = 'F:\\work\\_scratch\\[a]\\big.txt';
  const second = '\\\\server\\my dir\\.hidden\\large.txt';
  const one = reload(appendFilePathToDraft('**说明**', first));
  expect(one).toContain(first);
  const two = reload(reload(appendFilePathToDraft(one, second)));
  expect(two.split(first)).toHaveLength(2);
  expect(two).toContain('"' + second + '"');
  expect(two).toContain('**说明**');
  expect(reload('**正常** 和 *斜体*')).toBe('**正常** 和 *斜体*');
});

describe('UX Polish Batch 编辑器与长文本胶囊回归（UX-03 / UX-04 / UX-11 / UX-13）', () => {
  it('UX-11：折叠阈值严格为 >3000 字，不按 20 行误杀短文本；展开上限为 1000 行', () => {
    expect(LONG_PASTE_CHAR_THRESHOLD).toBe(3000);
    expect(LONG_TEXT_EXPAND_MAX_LINES).toBe(1000);
    expect(shouldFoldLongPaste('a'.repeat(3000))).toBe(false);
    expect(shouldFoldLongPaste('a'.repeat(3001))).toBe(true);
    // 25 行短结构化提示词绝不应被折叠
    const structured25Lines = Array.from({ length: 25 }, (_, i) => `- 第 ${i + 1} 条`).join('\n');
    expect(structured25Lines.length).toBeLessThan(3000);
    expect(shouldFoldLongPaste(structured25Lines)).toBe(false);

    expect(canExpandLongTextInline(Array.from({ length: 1000 }, () => 'line').join('\n'))).toBe(true);
    expect(canExpandLongTextInline(Array.from({ length: 1001 }, () => 'line').join('\n'))).toBe(false);
  });

  it('UX-11：胶囊编解码无损往返（含 Markdown、反斜杠、引号、特殊定界字符与多胶囊）', () => {
    const body = '# 标题\n- **加粗** 与 `code` 与 \\ 转义\n含特殊符：\uE000 \uE001 "引号"';
    const encoded = encodeLongTextChip({ fullText: body });
    const combined = `前缀\n${encoded}\n后缀 ${encoded}`;
    expect(hasLongTextChips(combined)).toBe(true);

    const segments = parseLongTextChipSegments(combined);
    const chips = segments.filter((s) => s.type === 'chip');
    expect(chips).toHaveLength(2);
    expect(chips[0]?.type === 'chip' && chips[0].chip.fullText).toBe(body);
    expect(chips[0]?.type === 'chip' && chips[0].chip.label).toBe('标题');
    expect(unwrapLongTextChips(combined)).toBe(`前缀\n${body}\n后缀 ${body}`);
  });

  it('UX-03 + UX-04 + UX-11：ProseMirror 粘贴 Markdown 不双份插入、长文本胶囊展开再按 Ctrl+Z 原子退回胶囊', () => {
    const schema = buildInlineEditorSchema();
    let state = EditorState.create({
      doc: parseInlineMarkdownDoc('', schema),
      plugins: [history()],
    });
    const dispatch = (tr: typeof state.tr) => {
      state = state.apply(tr);
    };

    // 1. 粘贴 Markdown：单条事务插入结构化节点，无原始副本残留（UX-03）
    const mdSample = '# 今天试一下九十里路\n- 第一条\n- 第二条';
    dispatch(
      buildReplaceWithParsedTextTr(state, state.selection.from, state.selection.to, mdSample, schema),
    );
    expect(state.doc.firstChild?.type.name).toBe('heading');
    expect(state.doc.child(1).type.name).toBe('bullet_list');
    const serialized = inlineMarkdownSerializer.serialize(state.doc);
    expect(serialized.match(/今天试一下九十里路/g)?.length).toBe(1);

    // 2. Ctrl+Z 撤销粘贴回到空文档（UX-04）
    expect(undo(state, dispatch)).toBe(true);
    expect(inlineMarkdownSerializer.serialize(state.doc).trim()).toBe('');

    // 3. 插入长文本胶囊（> 3000 字，含 Markdown 结构）
    const longMd = `# 阶段复盘\n- 要点一\n- 要点二\n\n${'详细说明正文。'.repeat(500)}`;
    expect(longMd.length).toBeGreaterThan(3000);
    const chipNode = schema.nodes.long_text_chip!.create({
      label: buildLongTextChipLabel(longMd),
      fullText: longMd,
      charCount: longMd.length,
    });
    dispatch(state.tr.replaceSelectionWith(chipNode));
    const chipSerialized = inlineMarkdownSerializer.serialize(state.doc);
    expect(hasLongTextChips(chipSerialized)).toBe(true);
    expect(unwrapLongTextChips(chipSerialized)).toBe(longMd);

    // 4. 找到胶囊位置并单条事务点击展开（Markdown 就地渲染）
    let chipPos = -1;
    state.doc.descendants((node, pos) => {
      if (node.type === schema.nodes.long_text_chip && chipPos === -1) {
        chipPos = pos;
      }
    });
    expect(chipPos).toBeGreaterThanOrEqual(0);
    const expandTr = buildExpandLongTextChipTr(state, chipPos, schema);
    expect(expandTr).not.toBeNull();
    dispatch(expandTr!);
    expect(state.doc.firstChild?.type.name).toBe('heading');
    expect(hasLongTextChips(inlineMarkdownSerializer.serialize(state.doc))).toBe(false);

    // 5. 按 Ctrl+Z 一步原子退回原长文本胶囊（UX-11 核心交互！）
    expect(undo(state, dispatch)).toBe(true);
    const afterUndo = inlineMarkdownSerializer.serialize(state.doc);
    expect(hasLongTextChips(afterUndo)).toBe(true);
    expect(unwrapLongTextChips(afterUndo)).toBe(longMd);

    // 6. Ctrl+Y 重做再次展开
    expect(redo(state, dispatch)).toBe(true);
    expect(state.doc.firstChild?.type.name).toBe('heading');
  });

  it('UX-13：deriveCleanSessionTitle 剥离转义符、Markdown 标记与胶囊标记', () => {
    expect(
      deriveCleanSessionTitle('\\# 今天随便试一下九十里路\n\\- 看看输入的时候会不会闪烁'),
    ).toBe('今天随便试一下九十里路 看看输入的时候会不会闪烁');
    expect(deriveCleanSessionTitle('## 1. > - **重点任务**')).toBe('重点任务');
    const chip = encodeLongTextChip({ fullText: '# 长文档标题\n正文内容', label: '长文档标题' });
    expect(deriveCleanSessionTitle(chip)).toBe('长文档标题 正文内容');
  });

  it('UX-11 复核补漏：选中文本包含 long_text_chip 节点时，textBetween / leafText 完整保留胶囊原文而不静默丢弃', () => {
    const schema = buildInlineEditorSchema();
    const longContent = `胶囊内部完整正文：${'测试长段落。'.repeat(550)}`;
    const encoded = encodeLongTextChip({ fullText: longContent, label: '胶囊内部完整正文' });
    const doc = parseInlineMarkdownDoc(`前导说明 ${encoded} 尾部总结`, schema);
    const extracted = doc.textBetween(0, doc.content.size, '\n');
    expect(extracted).toContain('前导说明');
    expect(extracted).toContain(longContent);
    expect(extracted).toContain('尾部总结');
  });
});

import { encodeQuoteChip as encodeQuoteChipR03, parseQuoteSegments as parseQuoteSegmentsR03 } from '../../src/shared/composer-chips.js';

describe('R03 降级 Windows 路径跨编辑器重载边界回归', () => {
  const schema = buildInlineEditorSchema();
  const reload = (s: string) => inlineMarkdownSerializer.serialize(parseInlineMarkdownDoc(s, schema));
  const reloadN = (s: string, n = 3) => {
    let value = s;
    for (let i = 0; i < n; i++) value = reload(value);
    return value;
  };
  const strongTexts = (md: string): string[] => {
    const doc = parseInlineMarkdownDoc(md, schema);
    const out: string[] = [];
    const walk = (node: { isText: boolean; text?: string; marks: readonly { type: { name: string } }[]; childCount: number; child: (i: number) => never }) => {
      if (node.isText && node.marks.some(m => m.type.name === 'strong')) out.push(node.text ?? '');
      for (let i = 0; i < node.childCount; i++) walk(node.child(i) as never);
    };
    walk(doc as never);
    return out;
  };

  it('引号路径紧邻中英文逗号、中文冒号/括号前缀及相邻加粗标记时路径与格式均不丢失', () => {
    const quoted = 'C:\\my dir\\_a[1].txt';
    expect(reloadN('"' + quoted + '"，', 3)).toContain('"' + quoted + '"');
    expect(reloadN('"' + quoted + '", next', 3)).toContain('"' + quoted + '"');

    const plain = 'C:\\dir\\_a.txt';
    expect(reloadN('见：' + plain, 3)).toContain(plain);
    expect(reloadN('（' + plain + '）', 3)).toContain(plain);

    const hyphenPath = 'C:\\dir\\-sub\\a-b.txt';
    expect(reloadN('说明 ' + hyphenPath, 3)).toContain(hyphenPath);

    const boldOut = reloadN('**' + plain + '**', 3);
    expect(boldOut).toContain(plain);
    expect(strongTexts(boldOut)).toContain(plain);

    const adjacentBold = reloadN(plain + '**加粗**', 3);
    expect(adjacentBold).toContain(plain);
    expect(strongTexts(adjacentBold)).toContain('加粗');
  });

  it('真实 appendFilePathToDraft 连续插入与多次重载保留原始路径格式、原正文与数量', () => {
    const p1 = 'C:\\work\\_scratch\\[a]\\file (1)#2.txt';
    const one = reloadN(appendFilePathToDraft('**说明** 原正文', p1), 3);
    expect(one).toContain(p1);
    expect(one.split(p1)).toHaveLength(2);
    expect(one).toContain('**说明** 原正文');

    const p2 = '\\\\server\\share\\_x dir\\big [1].txt';
    const two = reloadN(appendFilePathToDraft(one, p2), 3);
    expect(two).toContain(p1);
    expect(two).toContain('"' + p2 + '"');

    const p3 = "D:\\a+b\\~cache%\\x_1!&='[2];~.log";
    const p4 = '\\\\?\\C:\\ext-long\\_p\\deep.txt';
    const three = reloadN(appendFilePathToDraft(appendFilePathToDraft(two, p3), p4), 3);
    expect(three).toContain(p3);
    expect(three).toContain(p4);

    expect(reloadN('**正常** 和 *斜体*', 3)).toBe('**正常** 和 *斜体*');
  });

  it('降级路径与长文本胶囊、引用胶囊混排及无空格紧邻时双方均完整恢复', () => {
    const lc1 = encodeLongTextChip({ fullText: '这是一段很长的背景资料 full_text_content', label: '背景长文' });
    const p1 = 'C:\\work\\_scratch\\attach_big.txt';
    const out1 = reloadN('前缀 ' + lc1 + '\n' + p1, 3);
    const chips1 = parseLongTextChipSegments(out1).filter(s => s.type === 'chip').map(s => s.chip.fullText);
    expect(chips1).toContain('这是一段很长的背景资料 full_text_content');
    expect(out1).toContain(p1);

    const lc2 = encodeLongTextChip({ fullText: '紧邻路径的长文本胶囊正文内容', label: '紧邻长文' });
    const p2 = 'C:\\work\\_dir\\file_2.txt';
    const out2 = reloadN(p2 + lc2, 3);
    const chips2 = parseLongTextChipSegments(out2).filter(s => s.type === 'chip').map(s => s.chip.fullText);
    expect(chips2).toContain('紧邻路径的长文本胶囊正文内容');
    expect(out2).toContain(p2);

    const p3 = 'D:\\after_chip\\_x.txt';
    const out3 = reloadN(lc2 + p3, 3);
    expect(out3).toContain(p3);
    expect(parseLongTextChipSegments(out3).some(s => s.type === 'chip' && s.chip.fullText === '紧邻路径的长文本胶囊正文内容')).toBe(true);

    const qc = encodeQuoteChipR03({ id: 'q-r03', sourceMessageId: 'm-src', excerpt: '引用片段 abc_123', label: '引用' });
    const p4 = 'C:\\q\\_path\\a_1.txt';
    const out4 = reloadN(qc + p4 + qc, 3);
    const quotes = parseQuoteSegmentsR03(out4).filter(s => s.type === 'quote');
    expect(quotes).toHaveLength(2);
    expect(out4).toContain(p4);
  });

  it('路径含占位符前缀样式字样与代码块、普通 Markdown 正对照互不串扰', () => {
    const p1 = 'C:\\JSLCHIPSLOT0END\\_real.txt';
    expect(reloadN(appendFilePathToDraft('前缀', p1), 3)).toContain(p1);
    const p2 = 'C:\\foo0END\\bar1END_2.txt';
    expect(reloadN(appendFilePathToDraft('前缀', p2), 3)).toContain(p2);

    const codePath = 'C:\\code\\_a\\[b].txt';
    expect(reloadN('```text\n' + codePath + '\n```', 3)).toContain(codePath);
    expect(reloadN('看 `' + 'C:\\inline\\_a.txt' + '` 即可', 3)).toContain('`' + 'C:\\inline\\_a.txt' + '`');
    expect(reloadN('# 标题\n\n**加粗** 和 *斜体* 和 `code_a`', 3)).toBe('# 标题\n\n**加粗** 和 *斜体* 和 `code_a`');
  });
});

describe('R03 路径保护不污染链接目标与 Markdown 属性', () => {
  it('普通链接 href 不含占位符且路径文本各自保留，正文不出现占位符字面残留', () => {
    const schema = buildInlineEditorSchema();
    const md = '见 [文档](https://example.com/a_b.txt) 与路径 C:\\dir\\_x[1].txt';
    const out = inlineMarkdownSerializer.serialize(parseInlineMarkdownDoc(md, schema));
    expect(out).toContain('](https://example.com/a_b.txt)');
    expect(out).toContain('C:\\dir\\_x[1].txt');
    expect(out).not.toContain('JSLCHIPSLOT');
    const out2 = inlineMarkdownSerializer.serialize(parseInlineMarkdownDoc(out, schema));
    expect(out2).toContain('](https://example.com/a_b.txt)');
    expect(out2).toContain('C:\\dir\\_x[1].txt');
  });
});

describe('路径与 Markdown 节点往返', () => {
  const schema = buildInlineEditorSchema();
  const url = 'https://example.com';
  const path = 'C:\\work\\_dir\\file.txt';
  const reload = (input: string) => {
    let doc = parseInlineMarkdownDoc(input, schema);
    for (let i = 0; i < 3; i++) {
      const value = inlineMarkdownSerializer.serialize(doc);
      expect(value).not.toContain('JSLCHIPSLOT');
      doc = parseInlineMarkdownDoc(value, schema);
    }
    return doc;
  };

  it('连续降级保留反引号目录及其后分隔符', () => {
    const file = 'C:\\work\\_one\\a`b\\_two.txt';
    const unc = '\\\\server\\share\\[x] space\\_file.txt';
    const draft = [file, path, unc].reduce(appendFilePathToDraft, '正文');
    const doc = reload(draft);
    expect(doc.textContent).toContain(unc);
    expect(doc.textContent.split(file)).toHaveLength(2);
    expect(doc.textContent).toContain(path);
  });

  it('路径作链接文字及紧邻链接时保留真实链接标记', () => {
    for (const [input, label] of [
      ['[' + path + '](' + url + ')', path],
      ['说明：' + path + '，参照[文档](' + url + ')', '文档'],
    ] as const) {
      const doc = reload(input);
      expect(doc.textContent).toContain(path);
      const link = doc.firstChild?.lastChild;
      expect(link?.textContent).toBe(label);
      expect(link?.marks.find(m => m.type.name === 'link')?.attrs.href).toBe(url);
    }
  });

  it('图片说明保留路径和图片节点', () => {
    for (const alt of ['图 ' + path + ' 示例', path]) {
      const image = reload(path + '，![' + alt + '](' + url + ')').firstChild?.lastChild;
      expect(image?.type.name).toBe('image');
      expect(image?.attrs.src).toBe(url);
      expect(image?.attrs.alt).toBe(alt);
    }
  });

  it('引用式目标沿用 Markdown 的地址规范化', () => {
    const doc = reload('[资料]: C:\\docs\\readme.txt\n\n[资料]');
    expect(doc.firstChild?.firstChild?.marks[0]?.attrs.href).toBe('C:%5Cdocs%5Creadme.txt');
  });
});


describe('R04 路径内合法括号与方括号组合的节点级往返回归', () => {
  const schema = buildInlineEditorSchema();
  const collectLinks = (doc: ReturnType<typeof parseInlineMarkdownDoc>) => {
    const links: Array<{ text: string; href: unknown }> = [];
    doc.descendants((node) => {
      for (const mark of node.marks) {
        if (mark.type.name === 'link') links.push({ text: node.text ?? '', href: mark.attrs.href });
      }
    });
    return links;
  };
  const roundTrip = (input: string, rounds = 4) => {
    let md = input;
    let doc = parseInlineMarkdownDoc(md, schema);
    const outs: string[] = [];
    for (let i = 0; i < rounds; i++) {
      md = inlineMarkdownSerializer.serialize(doc);
      outs.push(md);
      doc = parseInlineMarkdownDoc(md, schema);
    }
    return { doc, outs, md };
  };

  it('含 [b](c) 文件名组合的路径不生成链接节点且 textContent 原样保留', () => {
    const paths = [
      'C:\\dir\\a[b](c)_d.txt',
      'C:\\dir\\[b](c).txt',
      'C:\\my dir\\a[b](c)_d.txt',
      '\\\\server\\share\\a[b](c)_d.txt',
    ];
    for (const p of paths) {
      const formatted = p.includes(' ') ? '"' + p + '"' : p;
      const { doc, outs, md } = roundTrip(appendFilePathToDraft('正文 **保留粗体**', p));
      expect(doc.textContent, 'textContent 应保留完整路径 ' + p).toContain(p);
      expect(collectLinks(doc), '路径内部不应产生链接标记 ' + p).toEqual([]);
      expect(md).toContain(formatted);
      expect(outs.every(o => !o.includes('JSLCHIPSLOT'))).toBe(true);
      expect(md, '连续重载序列化应达到不动点 ' + p).toBe(outs[2]);
      const strongTexts: string[] = [];
      doc.descendants((node) => {
        if (node.isText && node.marks.some(m => m.type.name === 'strong')) strongTexts.push(node.text ?? '');
      });
      expect(strongTexts).toContain('保留粗体');
    }
  });

  it('孤立右方括号、未闭合左方括号及非链接括号后的下划线分隔符不丢失', () => {
    const cases: Array<{ path: string; formatted: string }> = [
      { path: 'C:\\dir\\foo]bar\\_x.txt', formatted: 'C:\\dir\\foo]bar\\_x.txt' },
      { path: 'C:\\dir\\foo[bar\\_x.txt', formatted: 'C:\\dir\\foo[bar\\_x.txt' },
      { path: 'C:\\dir\\foo]bar\\[1]\\_x.txt', formatted: 'C:\\dir\\foo]bar\\[1]\\_x.txt' },
      { path: 'C:\\dir\\a[b](c)\\sub\\_leaf.txt', formatted: 'C:\\dir\\a[b](c)\\sub\\_leaf.txt' },
      { path: 'C:\\my dir\\foo]bar[a]\\_x.txt', formatted: '"C:\\my dir\\foo]bar[a]\\_x.txt"' },
    ];
    for (const { path, formatted } of cases) {
      const { doc, outs, md } = roundTrip(appendFilePathToDraft('前缀', path), 3);
      expect(doc.textContent, 'textContent 应保留分隔符与原始文件名 ' + path).toContain(path);
      expect(collectLinks(doc), '普通路径文本不应产生链接节点 ' + path).toEqual([]);
      expect(md).toContain(formatted);
      expect(outs.every(o => !o.includes('JSLCHIPSLOT'))).toBe(true);
      expect(md).toBe(outs[1]);
    }
  });

  it('附件降级在插入时标明路径边界，连续重载不会把文件名当链接或图片', () => {
    const paths = [
      'C:\\docs\\报告[初稿](修改)第二版.md',
      'C:\\docs\\图![说明](v2).png',
      'C:\\docs\\报告[旧](新)版\\_稿.md',
      'C:\\docs\\a[b](c)-final.txt',
      'C:\\docs\\[a](b)1.txt',
      'C:\\docs\\[a](b).中文',
      'C:\\docs\\a[b](c)结论.txt',
      '\\\\server\\share\\a[b][c].txt',
    ];
    let draft = '见[文档](https://example.com) ![原图](./a.png)';
    for (const path of paths) {
      const quoted = '"' + path + '"';
      expect(appendFilePathToDraft('', quoted)).toBe(quoted);
      draft = roundTrip(appendFilePathToDraft(draft, path)).md;
    }
    const { doc, outs } = roundTrip(draft);
    for (const path of paths) {
      const quoted = '"' + path + '"';
      expect(doc.textContent, path).toContain(quoted);
      for (const value of outs) expect(value.split(quoted), path).toHaveLength(2);
    }
    expect(collectLinks(doc)).toEqual([{ text: '文档', href: 'https://example.com' }]);
    const images: string[] = [];
    doc.descendants(node => { if (node.type.name === 'image') images.push(node.attrs.src); });
    expect(images).toEqual(['./a.png']);
  });

  it('正向对照：紧邻路径的真实链接、图片与含方括号路径链接标签保持节点结构', () => {
    const adjacent = roundTrip('见 C:\\dir\\_x.txt[文档](https://example.com/a_b) 尾').doc;
    expect(collectLinks(adjacent)).toEqual([{ text: '文档', href: 'https://example.com/a_b' }]);
    expect(adjacent.textContent).toContain('C:\\dir\\_x.txt');

    const punctuated = roundTrip('路径C:\\dir\\_x.txt，参考[说明](https://example.com)。').doc;
    expect(collectLinks(punctuated)).toEqual([{ text: '说明', href: 'https://example.com' }]);
    expect(punctuated.textContent).toContain('C:\\dir\\_x.txt');

    const quotedAdjacent = roundTrip('"C:\\dir\\my file[a].txt"[文档](https://example.com)').doc;
    expect(collectLinks(quotedAdjacent)).toEqual([{ text: '文档', href: 'https://example.com' }]);
    expect(quotedAdjacent.textContent).toContain('"C:\\dir\\my file[a].txt"');

    const withImage = roundTrip('C:\\dir\\_x.txt![图](https://example.com/i.png)').doc;
    const images: Array<{ src: unknown }> = [];
    withImage.descendants((node) => { if (node.type.name === 'image') images.push({ src: node.attrs.src }); });
    expect(images).toEqual([{ src: 'https://example.com/i.png' }]);
    expect(withImage.textContent).toContain('C:\\dir\\_x.txt');

    const labelPath = 'C:\\dir\\_x[1].txt';
    const asLink = roundTrip('[' + labelPath + '](https://example.com)').doc;
    expect(collectLinks(asLink)).toEqual([{ text: labelPath, href: 'https://example.com' }]);
    expect(asLink.textContent).toBe(labelPath);

    const labelBalanced = 'C:\\dir\\a[b]\\_x.txt';
    const balancedLink = roundTrip('[' + labelBalanced + '](https://example.com)').doc;
    expect(balancedLink.textContent).toBe(labelBalanced);
    expect(collectLinks(balancedLink)).toEqual([{ text: labelBalanced, href: 'https://example.com' }]);
  });
});
