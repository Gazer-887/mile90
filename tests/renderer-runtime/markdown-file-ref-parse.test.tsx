import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  blockFingerprint,
  computeBlockKeys,
  createStreamingMarkdownParser,
  parseFileRefCandidate,
  parseFileUrlRef,
  parseMarkdownBlocks,
  safeHref,
  type InlineToken,
} from '../../src/renderer/src/components/common/markdown-parse';
import { SafeTextRenderer } from '../../src/renderer/src/components/common/SafeTextRenderer';
import { browserFixture, FakeBrowserEnv, findElements, mountReactTree } from './plan18-stage2-ui-harness';

function paragraph(raw: string): InlineToken[] {
  const blocks = parseMarkdownBlocks(raw);
  expect(blocks).toHaveLength(1);
  const block = blocks[0]!;
  if (block.kind !== 'paragraph') throw new Error(`预期段落，实际为 ${block.kind}`);
  return block.tokens;
}

function html(text: string) {
  return renderToString(<SafeTextRenderer text={text} onOpenWorkspaceFile={vi.fn()} />);
}

function expectInert(text: string) {
  const rendered = html(text);
  expect(rendered).not.toMatch(/<button\b/);
  expect(rendered).not.toMatch(/<a\b/);
}

const tick = String.fromCharCode(96);
const code = (raw: string) => tick + raw + tick;

const barePaths = [
  'src/app.ts',
  './src/index.tsx',
  '../docs/README.md',
  '../../src/a/b/foo.ts',
  '指南/说明文档.md',
  'F:/proj/a.ts',
  'C:\\proj\\b.md',
  '目录\\子目录\\文件.md',
  'src/worker.a123456789',
  'src/worker.bar',
  'README.md',
  'pyproject.toml',
  'composer.json',
  'package.json',
  'styles.CSS',
  './example.com/a.ts',
  '../example.com/a.ts',
  'example.com\\a.ts',
  'C:/example.com/a.ts',
  '/tmp/example.ts',
  'v1.0/src/index.ts',
  '1.2/docs/guide.md',
  'v1.helper.ts',
  'foo.config.ts',
  './foo.test/a.ts',
  './my.app/src/index.ts',
];

const names = [
  'Dockerfile', 'Makefile', 'LICENSE', 'NOTICE', 'README', 'CHANGELOG',
  '.gitignore', '.gitattributes', '.npmrc', '.env.example',
];

describe('正文文件引用', () => {
  it.each([...barePaths, ...names, ...names.map(name => 'docs/' + name)])('%s 保留原文和路径', raw => {
    const ref = { filePath: raw, sourceKind: 'bare' };
    expect(parseFileRefCandidate(raw)).toStrictEqual(ref);
    expect(paragraph(raw)).toStrictEqual([{ kind: 'fileRef', text: raw, ...ref }]);
  });

  it.each((
    'ts tsx js jsx mjs cjs json md mdx txt yml yaml toml css scss less html htm xml svg py go rs java kt ' +
    'cs c cc cpp h hpp sh ps1 bat cmd sql ini cfg conf env vue svelte prisma graphql lock csv pdf png jpg jpeg webp gif nsh'
  ).split(' '))('单段白名单 .%s', ext => {
    const name = 'file.' + ext;
    expect(paragraph(name)).toStrictEqual([
      { kind: 'fileRef', text: name, filePath: name, sourceKind: 'bare' },
    ]);
  });

  it.each([
    ['src/a.ts', ':1', { line: 1 }],
    ['./目录/示例.ts', ':42:3', { line: 42, column: 3 }],
    ['../docs/readme.md', '#L12', { line: 12 }],
    ['F:/proj/文件.ts', '#L12-L20', { line: 12, endLine: 20 }],
    ['C:\\项目\\a.ts', '#L12C4', { line: 12, column: 4 }],
    ['app.ts', '#L2-L2', { line: 2, endLine: 2 }],
    ['Dockerfile', ':5', { line: 5 }],
    ['file.xyzx', ':5', { line: 5 }],
  ] as const)('%s%s 位置完整', (filePath, suffix, location) => {
    const text = filePath + suffix;
    expect(paragraph(text)).toStrictEqual([
      { kind: 'fileRef', text, filePath, sourceKind: 'bare', ...location },
    ]);
  });

  it('中英文标点与可见文本保留', () => {
    expect(paragraph('查看（src/a.ts:2），再看 [README.md].')).toStrictEqual([
      { kind: 'text', text: '查看（' },
      { kind: 'fileRef', text: 'src/a.ts:2', filePath: 'src/a.ts', line: 2, sourceKind: 'bare' },
      { kind: 'text', text: '），再看 [' },
      { kind: 'fileRef', text: 'README.md', filePath: 'README.md', sourceKind: 'bare' },
      { kind: 'text', text: '].' },
    ]);
  });
});

const hosts = [
  'api.example.com:8080',
  'localhost:3000',
  'sub.domain.org:443',
  'cdn.example.io:80',
  'foo.com:8080',
  'example.com/a.ts:10',
  'localhost/src/app.ts',
  '127.0.0.1/src/app.ts',
  'https://github.com/a/b/src/foo.ts:10',
  'http://127.0.0.1:8080/a.ts:1',
  'ftp://server/path/a.ts',
  'custom+proto://host/src/foo.ts',
  '//server/share/a.ts',
  'api.example.museum:8080',
  'sub.example.zip:8443',
  'foo.test/a.ts',
  'my.app/src/index.ts',
  'a.co',
  'x.ai',
  'a.co:8080',
  ...'com org net io dev app cn edu gov co ai gg xyz me tv uk de jp info biz cloud site online top pro test local'
    .split(' ').map(tld => `example.${tld}/src/app.ts`),
];

const invalidPositions = [
  ':0', ':10:0', ':0:1', ':-1', ':2:-1', '#L0', '#L0C1', '#L5C0',
  '#L10-L0', '#L10-L9', ':', ':12:', '#L', '#L12-', '#L12-L', '#L12C',
  ':12:3:4', ':2#L4', '#L1:3', ':9007199254740992',
];

const falsePositives = [
  ...hosts,
  'v1.0.0',
  'v1.0.beta:2',
  'v2.3.4-rc.1:10',
  '1.2.3',
  '0.73.7',
  'v1.2.ts',
  'user@example.com',
  'foo.bar@baz.ts',
  'e.g.',
  'a.b',
  'foo.bar',
  'obj.prop',
  'src/',
  'src\\',
  'src/file.ts/',
  'src/filename',
  'src/a.1x',
  'src/a.abcdefghijk',
  ...invalidPositions.map(suffix => 'src/a.ts' + suffix),
];

describe('假阳性整词拒绝', () => {
  it.each(falsePositives)('%s 不截取合法前缀或尾段', raw => {
    expect(parseFileRefCandidate(raw)).toBeNull();
    expect(paragraph(raw)).toStrictEqual([{ kind: 'text', text: raw }]);
    expect(paragraph(code(raw))).toStrictEqual([{ kind: 'code', text: raw }]);
    expectInert(raw);
    expectInert(code(raw));
  });

  it('围栏内不拆文件', () => {
    const fence = tick.repeat(3);
    const body = 'src/a.ts:5\nfile:///F:/a.ts\n' + code('README.md');
    expect(parseMarkdownBlocks(fence + 'ts\n' + body + '\n' + fence)).toStrictEqual([
      { kind: 'code', lang: 'ts', code: body },
    ]);
  });
});

describe('行内代码按整段解析', () => {
  it.each([
    ['bar.ts:10', { filePath: 'bar.ts', line: 10 }],
    ['docs/my guide.md', { filePath: 'docs/my guide.md' }],
    ['src/foo bar/app.ts:12:4', { filePath: 'src/foo bar/app.ts', line: 12, column: 4 }],
    ['C:\\My Folder\\说明 文档.md#L5', { filePath: 'C:\\My Folder\\说明 文档.md', line: 5 }],
  ] as const)('%s 仍为 code', (raw, expected) => {
    expect(paragraph(code(raw))).toStrictEqual([
      { kind: 'code', text: raw, fileRef: { ...expected, sourceKind: 'code' } },
    ]);
    if (raw.includes(' ')) expect(parseFileRefCandidate(raw)).toBeNull();
  });

  it.each([
    'npm run test', 'git status --short', 'foo.bar()', 'a[0]', 'x = 1', 'a=b.ts', 'foo(a).ts',
    'cat src/a.ts', '打开 src/a.ts', 'src/a.ts 后面的文字', 'src/a.ts\nREADME.md',
    ' src/a.ts', 'src/a.ts ', 'x = src/a.ts', 'a.ts b.ts', 'src/a.ts and docs/b.ts', 'src/a.ts 以及 b.ts',
  ])('%s 无附加引用', raw => {
    expect(parseFileRefCandidate(raw, 'code')).toBeNull();
    expect(paragraph(code(raw))).toStrictEqual([{ kind: 'code', text: raw }]);
    expectInert(code(raw));
  });
});

describe('本地文件 URL', () => {
  it.each([
    ['file:///F:/proj/my%20file.md#L10', { filePath: 'F:/proj/my file.md', line: 10 }],
    ['file:///F:/dir/my%20file.md#L10-L20', { filePath: 'F:/dir/my file.md', line: 10, endLine: 20 }],
    ['file://localhost/C:/proj/a.ts#L10C3', { filePath: 'C:/proj/a.ts', line: 10, column: 3 }],
    ['file:///C:/a.ts:12:3', { filePath: 'C:/a.ts', line: 12, column: 3 }],
    ['file:///tmp/%E4%B8%AD.md', { filePath: '/tmp/中.md' }],
    ['file:///tmp/a%23L2.md', { filePath: '/tmp/a#L2.md' }],
    ['file:///tmp/%2520.md', { filePath: '/tmp/%20.md' }],
  ] as const)('%s 在三种入口只解码一次', (raw, expected) => {
    const ref = { sourceKind: 'file_url', ...expected };
    expect(safeHref(raw)).toBeNull();
    expect(parseFileUrlRef(raw)).toStrictEqual(ref);
    expect(parseFileRefCandidate(raw)).toStrictEqual(ref);
    expect(paragraph(raw)).toStrictEqual([{ kind: 'fileRef', text: raw, ...ref }]);
    expect(paragraph(code(raw))).toStrictEqual([{ kind: 'code', text: raw, fileRef: ref }]);
    const link = '[本地文档](' + raw + ')';
    expect(paragraph(link)).toStrictEqual([{ kind: 'fileRef', text: '本地文档', ...ref }]);
    expect(html(link)).toMatch(/<button[^>]*><svg\b[^>]*aria-hidden="true"[^>]*>.*?<\/svg><span[^>]*>本地文档<\/span><\/button>/);
    expect(html(link)).not.toMatch(/<a\b/);
  });

  it.each([
    'file://', 'file:///', 'file://localhost/', 'file:///F:/', 'file://evil.com/share/a.txt',
    'file://server/share/a.txt', 'file://localhost.evil.com/a.ts',
    'file://user@localhost/share/a.txt', 'file://localhost:80/a.txt', 'file:////server/share/a.txt',
    'file:///%2Fserver/share/a.txt', 'file:///%5Cserver/a.txt', 'file:///a%00.ts',
    'file:///a%1F.ts', 'file:///a%7F.ts', 'file:///a%0A.ts', 'file:///a\0.ts',
    'file:///a%.ts', 'file:///a%ZZ.ts', 'file:///a%E4.ts', 'file:///a.ts?query',
    'file:///a%3Fb.ts', 'file:///a%3Cb.ts', 'file:///a%3Eb.ts', 'file:///a%7Cb.ts',
    'file:///a%2Ab.ts', 'file:///a%22b.ts', 'file:///a.ts#L1?x=1', 'file:///a.ts#L1C2-L3',
    'file:///a%E2%80%AE.ts', 'file:///a\u202E.ts', 'file:///a%E2%80%8B.ts',
    ...invalidPositions.map(suffix => 'file:///F:/a.ts' + suffix),
  ])('%s 非法地址在各入口均不可点击', raw => {
    expect(parseFileUrlRef(raw)).toBeNull();
    expect(parseFileRefCandidate(raw)).toBeNull();
    expect(paragraph(raw)).toStrictEqual([{ kind: 'text', text: raw }]);
    expect(paragraph(code(raw))).toStrictEqual([{ kind: 'code', text: raw }]);
    const link = '[README.md](' + raw + ')';
    expect(paragraph(link)).toEqual([{ kind: 'text', text: expect.stringContaining(raw) }]);
    expectInert(link);
    expectInert(raw);
    expectInert(code(raw));
  });

  it('普通外链仍按外链处理', () => {
    const url = 'https://example.com/src/app.ts';
    expect(safeHref(url)).toBe(url);
    expect(paragraph('[网页](' + url + ')')).toStrictEqual([{ kind: 'link', text: '网页', href: url }]);
  });
});

describe('渲染和嵌套', () => {
  it('有工作区回调才把行内代码渲染为等宽按钮', () => {
    const text = code('src/foo bar/app.ts:12:4');
    const fallback = renderToString(<SafeTextRenderer text={text} />);
    expect(fallback).toMatch(/<code[^>]*>src\/foo bar\/app.ts:12:4<\/code>/);
    expect(fallback).toContain('break-words');
    expect(fallback).not.toContain('break-all');
    expect(fallback).not.toMatch(/<button\b|<a\b/);
    const clickable = html(text);
    expect(clickable).toMatch(/<button[^>]*><svg\b[^>]*aria-hidden="true"[^>]*>.*?<\/svg><span[^>]*>src\/foo bar\/app.ts:12:4<\/span><\/button>/);
    expect(clickable).toContain('break-words');
    expect(clickable).toContain('font-mono');
    expect(clickable).not.toMatch(/<a\b/);
  });

  it('嵌套样式保留原文、指纹和点击目标', () => {
    const open = vi.fn();
    const text = '**目录/示例.ts:42:3** *' + code('src/a b.ts#L2C4') + '* ~~[文档](file:///F:/x%20y.md#L5-L7)~~';
    const block = parseMarkdownBlocks(text)[0]!;
    const summary = '目录/示例.ts:42:3 ' + code('src/a b.ts#L2C4') + ' [文档](file:///F:/x%20y.md#L5-L7)';
    expect(blockFingerprint(block)).toBe('p|' + summary.slice(0, 40));
    expect(html(text)).toMatch(/<button[^>]*><svg\b[^>]*aria-hidden="true"[^>]*>.*?<\/svg><span[^>]*>目录\/示例\.ts:42:3<\/span><\/button>/);
    const mounted = mountReactTree(<SafeTextRenderer text={text} onOpenWorkspaceFile={open} />);
    try {
      const buttons = findElements(mounted.tree, el => el.type === 'button');
      expect(buttons).toHaveLength(3);
      for (const button of buttons) (button.props.onClick as () => void)();
      expect(open.mock.calls).toStrictEqual([
        ['目录/示例.ts', 42, 3],
        ['src/a b.ts', 2, 4],
        ['F:/x y.md', 5, undefined],
      ]);
    } finally {
      mounted.unmount();
    }
  });

  it('表格复制使用文件显示文本', async () => {
    const copyText = vi.fn().mockResolvedValue(undefined);
    const previous = browserFixture.activeEnv;
    browserFixture.activeEnv = new FakeBrowserEnv({ copyText });
    const text = '文件 | 说明\n--- | ---\n**src/a.ts** | ' + code('docs/a b.md') + '\nREADME.md | [标签](file:///a.ts)';
    const mounted = mountReactTree(<SafeTextRenderer text={text} />);
    try {
      const [button] = findElements(mounted.tree, el => el.type === 'button' && Boolean(el.props.title));
      expect(button).toBeDefined();
      (button!.props.onClick as () => void)();
      await Promise.resolve();
      expect(copyText).toHaveBeenCalledWith('文件\t说明\nsrc/a.ts\tdocs/a b.md\nREADME.md\t标签');
    } finally {
      mounted.unmount();
      browserFixture.activeEnv = previous;
    }
  });
});

describe('流式输入', () => {
  it.each([
    tick + 'src/a.ts',
    tick + '参考 src/a.ts',
    '[label](file:///a.ts',
    '[查看 README.md 详情](file:///a.ts',
    '[README.md](file:///F:/a.ts#L12',
  ])(
    '%s 未闭合时维持纯文本',
    raw => {
      expect(paragraph(raw)).toStrictEqual([{ kind: 'text', text: raw }]);
      expectInert(raw);
    },
  );

  it.each([1, 3, 11, 23])('每次追加 %i 个字符与完整重算一致', step => {
    const parser = createStreamingMarkdownParser();
    const raw = [
      'src/a.ts:12:3 与 ' + code('docs/my guide.md'),
      '[文档](file:///F:/dir/my%20file.md#L12-L20)',
      '**src/a.ts#L12C4** 和 file:///F:/a.ts#L5',
      'src/a.ts:0 example.com/a.ts:4',
      tick.repeat(3) + 'ts\nsrc/file.ts\n' + tick.repeat(3),
      'src/a.ts#L12-',
    ].join('\n\n');
    for (let size = 1; size < raw.length + step; size += step) {
      const input = raw.slice(0, size);
      const actual = parser.parse(input);
      const expected = parseMarkdownBlocks(input);
      expect(actual.blocks, input).toStrictEqual(expected);
      expect(actual.keys, input).toStrictEqual(computeBlockKeys(expected));
    }
  });
});

describe('混排边界与恢复', () => {
  it('无效位置前后的独立文件均可用', () => {
    const text = 'src/left.ts src/broken.ts:0 docs/right.md';
    expect(paragraph(text)).toStrictEqual([
      { kind: 'fileRef', text: 'src/left.ts', filePath: 'src/left.ts', sourceKind: 'bare' },
      { kind: 'text', text: ' src/broken.ts:0 ' },
      { kind: 'fileRef', text: 'docs/right.md', filePath: 'docs/right.md', sourceKind: 'bare' },
    ]);
    expect(html(text).match(/<button\b/g)).toHaveLength(2);
  });

  it('未提供工作区回调时本地链接保留标签', () => {
    const text = '[文档](file:///F:/docs/a.md) 或 src/b.ts';
    const rendered = renderToString(<SafeTextRenderer text={text} />);
    expect(rendered).toContain('文档');
    expect(rendered).toContain('src/b.ts');
    expect(rendered).not.toMatch(/<button\b|<a\b/);
  });

  it('流式修正输入后能重新解析，原块不残留', () => {
    const parser = createStreamingMarkdownParser();
    const sequence = [
      'src/a.ts:3\n\n参考 ' + tick + 'src/a.ts',
      'src/a.ts:3\n\n参考 ' + code('src/a.ts'),
      'src/a.ts:0\n\n[文档](file:///a.ts',
      'src/a.ts:0\n\n[文档](file:///a.ts#L2)',
      '',
    ];
    for (const input of sequence) {
      const expected = parseMarkdownBlocks(input);
      const result = parser.parse(input);
      expect(result.blocks).toStrictEqual(expected);
      expect(result.keys).toStrictEqual(computeBlockKeys(expected));
    }
  });

  it('行内本地 URL 点击传递已解码路径与列号', () => {
    const open = vi.fn();
    const text = code('file:///C:/My%20Folder/a.ts#L12C3');
    const mounted = mountReactTree(<SafeTextRenderer text={text} onOpenWorkspaceFile={open} />);
    try {
      const buttons = findElements(mounted.tree, el => el.type === 'button');
      expect(buttons).toHaveLength(1);
      (buttons[0]!.props.onClick as () => void)();
      expect(open.mock.calls).toStrictEqual([['C:/My Folder/a.ts', 12, 3]]);
    } finally {
      mounted.unmount();
    }
  });
});

describe('审修补充：消歧、安全与流式边界', () => {
  it('反引号裸相对路径首段空格按命令歧义拒配，./ 前缀或中间/末段空格放行', () => {
    for (const raw of ['my folder/readme.md', '中文 目录/说明.md:10', 'cat foo/bar.ts']) {
      expect(parseFileRefCandidate(raw, 'code')).toBeNull();
      expect(paragraph(code(raw))).toStrictEqual([{ kind: 'code', text: raw }]);
      expectInert(code(raw));
    }
    const allowed = [
      ['./my folder/readme.md', './my folder/readme.md', undefined],
      ['./中文 目录/说明.md:10', './中文 目录/说明.md', 10],
      ['docs/my folder/readme.md', 'docs/my folder/readme.md', undefined],
      ['docs/my.dir name/a.ts', 'docs/my.dir name/a.ts', undefined],
      ['C:\\my.dir name\\a.ts', 'C:\\my.dir name\\a.ts', undefined],
    ] as const;
    for (const [raw, filePath, line] of allowed) {
      expect(paragraph(code(raw))).toStrictEqual([
        { kind: 'code', text: raw, fileRef: { filePath, ...(line !== undefined ? { line } : {}), sourceKind: 'code' } },
      ]);
    }
    const open = vi.fn();
    const mounted = mountReactTree(<SafeTextRenderer text={code('./中文 目录/说明.md:10')} onOpenWorkspaceFile={open} />);
    try {
      const buttons = findElements(mounted.tree, el => el.type === 'button');
      expect(buttons).toHaveLength(1);
      (buttons[0]!.props.onClick as () => void)();
      expect(open.mock.calls).toStrictEqual([['./中文 目录/说明.md', 10, undefined]]);
    } finally {
      mounted.unmount();
    }
  });

  it('末段多词并列与跨段拼接拒配，含点目录名单独放行', () => {
    for (const raw of ['docs/a.foo b.bar', 'docs/a.ts b.ts', 'src/a.ts 后面的文字', 'src/a.ts and docs/b.ts']) {
      expect(parseFileRefCandidate(raw, 'code')).toBeNull();
      expect(paragraph(code(raw))).toStrictEqual([{ kind: 'code', text: raw }]);
      expectInert(code(raw));
    }
    expect(parseFileRefCandidate('docs/my.dir name/a.ts', 'code')).toStrictEqual({
      filePath: 'docs/my.dir name/a.ts', sourceKind: 'code',
    });
  });

  it('多级域名非白名单端口即使带行号也拒配，但单点文件与版本结构各归其位', () => {
    expect(parseFileRefCandidate('api.example.museum:8080')).toBeNull();
    expect(parseFileRefCandidate('v1.0.beta:2')).toBeNull();
    expect(parseFileRefCandidate('dir/archive.2024.notes:5')).toStrictEqual({
      filePath: 'dir/archive.2024.notes', line: 5, sourceKind: 'bare',
    });
  });

  it('文件 URL 的链接 href 首尾空白被容忍，且 file:// 绝不进入 safeHref', () => {
    const raw = '[本地文档]( file:///F:/dir/a%20b.ts#L7 )';
    expect(safeHref('file:///F:/dir/a%20b.ts#L7')).toBeNull();
    expect(paragraph(raw)).toStrictEqual([
      { kind: 'fileRef', text: '本地文档', filePath: 'F:/dir/a b.ts', line: 7, sourceKind: 'file_url' },
    ]);
    const open = vi.fn();
    const mounted = mountReactTree(<SafeTextRenderer text={raw} onOpenWorkspaceFile={open} />);
    try {
      const buttons = findElements(mounted.tree, el => el.type === 'button');
      expect(buttons).toHaveLength(1);
      (buttons[0]!.props.onClick as () => void)();
      expect(open.mock.calls).toStrictEqual([['F:/dir/a b.ts', 7, undefined]]);
      expect(findElements(mounted.tree, el => el.type === 'a')).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
    expect(renderToString(<SafeTextRenderer text={raw} onOpenWorkspaceFile={open} />)).not.toMatch(/<a\b/);
  });

  it('普通路径与 file:// 均拒绝零宽/方向格式字符（Cf）', () => {
    expect(parseFileRefCandidate('src/a\u200B.ts')).toBeNull();
    expect(parseFileRefCandidate('src/a\u202E.ts', 'code')).toBeNull();
    expect(parseFileUrlRef('file:///tmp/a\u200B.ts')).toBeNull();
    expectInert(code('src/a\u200B.ts'));
  });

  it('code 可点按钮为 inline 排版、原生可聚焦且带非空 title，内含装饰图标与文字', () => {
    const text = code('src/foo.ts:12');
    const html = renderToString(<SafeTextRenderer text={text} onOpenWorkspaceFile={vi.fn()} />);
    expect(html).toMatch(/<button[^>]*type="button"[^>]*title="[^"]+"[^>]*><svg\b[^>]*aria-hidden="true"[^>]*>.*?<\/svg><span[^>]*>src\/foo\.ts:12<\/span><\/button>/);
    expect(html).toMatch(/<svg\b[^>]*aria-hidden="true"/);
    const mounted = mountReactTree(<SafeTextRenderer text={text} onOpenWorkspaceFile={vi.fn()} />);
    try {
      const buttons = findElements(mounted.tree, el => el.type === 'button');
      expect(buttons).toHaveLength(1);
      const props = buttons[0]!.props as Record<string, unknown>;
      expect(props.type).toBe('button');
      expect(typeof props.title).toBe('string');
      expect(String(props.title)).toContain('src/foo.ts:12');
      expect(props.tabIndex).toBeUndefined();
      expect(props.disabled).toBeUndefined();
      const classes = String(props.className).split(/\s+/);
      expect(classes).toContain('inline-flex');
      expect(classes).toContain('break-words');
      expect(classes).not.toContain('break-all');
    } finally {
      mounted.unmount();
    }
  });

  it('同一渲染器随 onOpenWorkspaceFile 有无在按钮与纯文本/原生 code 间切换', () => {
    const open = vi.fn();
    const text = code('file:///F:/dir/my%20file.md#L10') + ' 与 src/plain.ts';
    const mounted = mountReactTree(<SafeTextRenderer text={text} />);
    try {
      expect(findElements(mounted.tree, el => el.type === 'button')).toHaveLength(0);
      expect(findElements(mounted.tree, el => el.type === 'code')).toHaveLength(1);
      expect(findElements(mounted.tree, el => el.type === 'a')).toHaveLength(0);

      mounted.update(<SafeTextRenderer text={text} onOpenWorkspaceFile={open} />);
      const buttons = findElements(mounted.tree, el => el.type === 'button');
      expect(buttons).toHaveLength(2);
      expect(findElements(mounted.tree, el => el.type === 'a')).toHaveLength(0);
      for (const button of buttons) (button.props.onClick as () => void)();
      expect(open.mock.calls).toStrictEqual([
        ['F:/dir/my file.md', 10, undefined],
        ['src/plain.ts', undefined, undefined],
      ]);

      mounted.update(<SafeTextRenderer text={text} />);
      expect(findElements(mounted.tree, el => el.type === 'button')).toHaveLength(0);
      expect(findElements(mounted.tree, el => el.type === 'code')).toHaveLength(1);
      // 显示文本保持原文（不解码 %20），只有点击参数用解码后的路径
      expect(JSON.stringify(mounted.tree)).toContain('file:///F:/dir/my%20file.md#L10');
    } finally {
      mounted.unmount();
    }
  });

  it('未闭合反引号/链接与正文前缀合并为单个 text token', () => {
    const cases = [
      '参考 ' + tick + 'src/a.ts',
      '前文 [label](file:///a.ts',
      '[查看 README.md 详情](file:///a.ts',
      '前文 [label](file:///a.ts 和 **粗**',
    ];
    for (const raw of cases) {
      expect(paragraph(raw)).toStrictEqual([{ kind: 'text', text: raw }]);
      expectInert(raw);
    }
    expect(paragraph('见 src/a.ts#L12-')).toStrictEqual([{ kind: 'text', text: '见 src/a.ts#L12-' }]);
    expect(paragraph('见 src/a.ts:12:')).toStrictEqual([{ kind: 'text', text: '见 src/a.ts:12:' }]);
  });

  it('全角冒号与书名号连写可正确分词，但绝不截出非法位置/URL/主机端口的合法前缀', () => {
    const positive = '路径：src/a.ts:12 与《README.md》';
    expect(paragraph(positive)).toStrictEqual([
      { kind: 'text', text: '路径：' },
      { kind: 'fileRef', text: 'src/a.ts:12', filePath: 'src/a.ts', line: 12, sourceKind: 'bare' },
      { kind: 'text', text: ' 与《' },
      { kind: 'fileRef', text: 'README.md', filePath: 'README.md', sourceKind: 'bare' },
      { kind: 'text', text: '》' },
    ]);
    for (const raw of [
      '路径：src/a.ts:0',
      '文件：http://example.com/a.ts',
      '主机：api.example.com:8080',
      '《src/a.ts#L0》',
      '《foo.bar@baz.ts》',
    ]) {
      expect(paragraph(raw)).toStrictEqual([{ kind: 'text', text: raw }]);
      expectInert(raw);
    }
    expect(paragraph('文件：src/a.ts:0 与 src/b.ts')).toStrictEqual([
      { kind: 'text', text: '文件：src/a.ts:0 与 ' },
      { kind: 'fileRef', text: 'src/b.ts', filePath: 'src/b.ts', sourceKind: 'bare' },
    ]);
  });

  it('含未闭合跨行反引号、百分号编码半截与全角冒号时逐块追加与整算一致', () => {
    const raw = [
      '路径：src/a.ts:12 与《README.md》',
      '参考 ' + tick + 'src/a.ts\n下一行 src/b.ts:3 仍在同段',
      '编码 file:///tmp/%E4%B8%AD.md#L1 到 file:///tmp/%E4%B8%AD.md#L12-L20',
      '版本 v1.0.0 与目录 v1.0/src/index.ts',
      '[链接]( file:///F:/dir/a%20b.ts#L3C2 ) 和 ' + code('docs/my.dir name/a.ts'),
    ].join('\n\n');
    for (const step of [1, 2, 5, 7, 17]) {
      const parser = createStreamingMarkdownParser();
      const sizes = Array.from(new Set([...Array.from({ length: Math.ceil(raw.length / step) }, (_, i) => (i + 1) * step), raw.length]))
        .filter(size => size <= raw.length)
        .sort((a, b) => a - b);
      for (const size of sizes) {
        const input = raw.slice(0, size);
        const expected = parseMarkdownBlocks(input);
        const actual = parser.parse(input);
        expect(actual.blocks, input).toStrictEqual(expected);
        expect(actual.keys, input).toStrictEqual(computeBlockKeys(expected));
      }
    }
  });
});
