import React from 'react';
import { renderToString } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { getLocale, setActiveLocale, translate } from '@shared/i18n';
import { Composer, ComposerMentionMenu } from '@renderer/components/chat/Composer';
import {
  buildComposerMentionOptions, detectAtMention, flattenFileTreeForMention, handleMentionKey,
} from '@renderer/components/chat/composer-mention';
import type { InlineMarkdownInputProps } from '@renderer/components/chat/InlineMarkdownInput';

let keyDown: InlineMarkdownInputProps['onKeyDown'];
vi.mock('@renderer/components/chat/InlineMarkdownInput', () => ({
  InlineMarkdownInput: (props: InlineMarkdownInputProps) => {
    keyDown = props.onKeyDown;
    return null;
  },
}));

const files = flattenFileTreeForMention([{
  path: 'F:/ws/文 档', name: '文 档', kind: 'directory', childrenLoaded: true,
  children: [{ path: 'F:/ws/文 档/Test.md', name: 'Test.md', kind: 'file', children: [], childrenLoaded: false }],
}, { path: 'F:/ws/.git', name: '.git', kind: 'directory', childrenLoaded: false, children: [] }], 'F:\\ws');
const resources = [{ serverName: 'demo', uri: 'doc:Read Me', name: '指南', description: '参考资料', mimeType: null }];
const options = buildComposerMentionOptions([], '', { files, resources });

test('文件、资源、子智能体顺序与无资源隐藏，支持中文和路径筛选', () => {
  const render = (items: typeof options) => renderToString(
    <ComposerMentionMenu options={items} activeIndex={0} onHighlight={vi.fn()} onSelect={vi.fn()} />,
  );
  expect(render(options)).toMatch(/文件与文件夹.*MCP 资源.*子智能体/s);
  expect(render(buildComposerMentionOptions([], '', { files }))).not.toContain('MCP 资源');
  expect(options.map((v) => v.kind)).toEqual(['folder', 'file', 'mcp_resource', 'ephemeral', 'create']);
  for (const query of ['指南', '参考', 'DOC:read']) {
    expect(buildComposerMentionOptions([], query, { files, resources })[0]?.kind).toBe('mcp_resource');
  }
  expect(buildComposerMentionOptions([], '档/test', { files })[0]?.kind).toBe('file');
});

function event(key: string) {
  return { key, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
}

test('上下键定位，Enter 与 Tab 插入带引号的引用，Esc 关闭', () => {
  const close = vi.fn();
  let index = 0;
  const insertions: string[] = [];
  for (const key of ['Enter', 'ArrowDown', 'Tab', 'ArrowDown', 'Enter', 'ArrowUp', 'Escape']) {
    expect(handleMentionKey(event(key), options, index, (next) => { index = next; }, (item) => {
      if (item.kind !== 'create') insertions.push(item.insertText);
    }, close)).toBe(true);
  }
  expect(detectAtMention('@file:src/test.ts')).toBeNull();
  expect(index).toBe(1);
  expect(insertions).toEqual(['@dir:"文 档" ', '@file:"文 档/Test.md" ', '@mcp:demo:"doc:Read Me" ']);
  expect(close).toHaveBeenCalledOnce();
});

test('输入台收到建轮前拒绝后恢复原草稿', async () => {
  const draft = '读 @file:missing.txt';
  const change = vi.fn();
  const send = vi.fn().mockRejectedValue(new Error('引用路径不存在'));
  renderToString(
    <Composer draft={draft} onDraftChange={change} onSend={send} permissionMode="ask"
      onPermissionModeChange={vi.fn()} providers={[]} modelMetadata={[]} selectedProviderId={null}
      selectedModelId={null} onSelectModel={vi.fn()} reasoningEffort={null} onReasoningEffortChange={vi.fn()}
      reasoningSliderEffect="aurora" reducedMotion={false} onOpenProviderSettings={vi.fn()} />,
  );
  vi.stubGlobal('window', { requestAnimationFrame: vi.fn(), dispatchEvent: vi.fn(), clearTimeout, setTimeout });
  try {
    expect(keyDown(event('Enter'))).toBe(true);
    await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith(draft));
    expect(send).toHaveBeenCalledWith(draft);
    expect(change).toHaveBeenCalledWith('');
  } finally {
    vi.unstubAllGlobals();
  }
});

test('@子智能体、@临时子代理、@创建子代理 在有同名文件命中时仍能匹配对应子智能体项', () => {
  const keywordFiles = [{ relPath: 'docs/临时子代理创建子代理说明.md', name: '临时子代理创建子代理说明.md', kind: 'file' as const }];
  const temp = buildComposerMentionOptions([], '临时子代理', { files: keywordFiles });
  expect(temp.map((o) => o.kind)).toContain('file');
  expect(temp.find((o) => o.kind === 'ephemeral')).toMatchObject({ insertText: '@临时子代理 ' });

  const create = buildComposerMentionOptions([], '创建子代理', { files: keywordFiles });
  expect(create.map((o) => o.kind)).toContain('file');
  expect(create.map((o) => o.kind)).toContain('create');

  const generic = buildComposerMentionOptions([], '子智能体', { files: keywordFiles });
  expect(generic.map((o) => o.kind)).toContain('ephemeral');
  expect(generic.map((o) => o.kind)).toContain('create');

  const profiles = [{
    slug: 'reviewer', name: '审查子智能体', description: '审查代码', scope: 'project' as const,
    assetId: null, tags: [], body: '', createdAt: '', updatedAt: '',
  }];
  const withProfile = buildComposerMentionOptions(profiles as never, '子智能体', { files: keywordFiles });
  expect(withProfile.map((o) => o.kind)).toEqual(['profile', 'ephemeral', 'create']);
});

test('composerMentionMenu 与 collaborationChooseAgent 职责分离且中英弹层文案正确', () => {
  expect(translate('zh-CN', 'chat.composerMentionMenu')).toBe('选择引用或子智能体');
  expect(translate('zh-CN', 'chat.collaborationChooseAgent')).toBe('选择子智能体');
  expect(translate('en-US', 'chat.composerMentionMenu')).toBe('Choose a reference or subagent');
  expect(translate('en-US', 'chat.collaborationChooseAgent')).toBe('Choose a subagent');
  const previous = getLocale();
  try {
    setActiveLocale('en-US');
    const enHtml = renderToString(
      <ComposerMentionMenu options={options} activeIndex={0} onHighlight={vi.fn()} onSelect={vi.fn()} />,
    );
    expect(enHtml).toContain('aria-label="Choose a reference or subagent"');
    expect(enHtml).toMatch(/Files and folders.*MCP resources.*Subagents/s);
    const enNoMcp = renderToString(
      <ComposerMentionMenu options={buildComposerMentionOptions([], '', { files })} activeIndex={0} onHighlight={vi.fn()} onSelect={vi.fn()} />,
    );
    expect(enNoMcp).not.toContain('MCP resources');
    expect(enNoMcp).not.toContain('MCP</span>');
  } finally {
    setActiveLocale(previous);
  }
});

test('仅文件命中时不渲染 MCP 或子智能体空分组标题，渲染结果零 hex 与 dark: 类', () => {
  const onlyFiles = buildComposerMentionOptions([], 'Test.md', { files });
  expect(onlyFiles.every((o) => o.kind === 'file' || o.kind === 'folder')).toBe(true);
  const html = renderToString(<ComposerMentionMenu options={onlyFiles} activeIndex={0} onHighlight={vi.fn()} onSelect={vi.fn()} />);
  expect(html).toContain('>文件与文件夹</div>');
  expect(html).not.toContain('>MCP 资源</div>');
  expect(html).not.toContain('>子智能体</div>');
  expect(html).toContain('var(--bg-elevated)');
  expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}(?![\w-])/);
  expect(html).not.toContain('dark:');
});

test('Tab 与 Enter 无修饰键才确认，Ctrl/Shift/Alt/Meta 组合键放行给宿主且不插入', () => {
  for (const key of ['Tab', 'Enter']) {
    for (const mod of ['ctrlKey', 'shiftKey', 'metaKey', 'altKey']) {
      const select = vi.fn();
      const ev = { key, [mod]: true, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
      expect(handleMentionKey(ev, options, 0, vi.fn(), select, vi.fn())).toBe(false);
      expect(select).not.toHaveBeenCalled();
      expect(ev.preventDefault).not.toHaveBeenCalled();
    }
  }
  const select = vi.fn();
  const tab = event('Tab');
  expect(handleMentionKey(tab, options, 0, vi.fn(), select, vi.fn())).toBe(true);
  expect(select).toHaveBeenCalledWith(options[0]);
  expect(tab.preventDefault).toHaveBeenCalled();
  const esc = event('Escape');
  expect(handleMentionKey(esc, options, 0, vi.fn(), select, vi.fn())).toBe(true);
  expect(esc.stopPropagation).toHaveBeenCalled();
});
