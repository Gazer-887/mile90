import { attachmentReplyStatus, attachToConversation, deliverToConversation, registerAttachmentTarget } from '@renderer/services/conversation-attachments';
import { COMPOSER_ATTACHMENT_MAX } from '@renderer/components/chat/composer-model';
import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, inlineEditorRecords, mountReactTree,
} from './plan18-stage2-ui-harness';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '@shared/i18n/index.js';
import { Composer, type ComposerHandle, type ComposerProps } from '@renderer/components/chat/Composer';
import type * as ComposerHostModule from '@renderer/services/composer-host';

const hostControl = vi.hoisted(() => ({
  inspect: null as null | ((input: { path: string }) => Promise<unknown>),
}));

vi.mock('@renderer/services/composer-host', async original => {
  const actual = await original<typeof ComposerHostModule>();
  return {
    ...actual,
    inspectAttachment: (input: Parameters<typeof actual.inspectAttachment>[0]) =>
      hostControl.inspect ? hostControl.inspect(input) : actual.inspectAttachment(input),
  };
});

vi.mock('@renderer/components/ui/Popover', () => ({
  Popover: ({ open, onOpenChange, trigger, children }: {
    open?: boolean; onOpenChange?: (next: boolean) => void; trigger: React.ReactElement<{ onClick?: () => void }>; children: React.ReactNode;
  }) => (
    <>{React.cloneElement(trigger, { onClick: () => onOpenChange?.(!open) })}{open ? children : null}</>
  ),
}));

afterEach(() => { hostControl.inspect = null; });

const baseProps: ComposerProps = {
  draft: '', onDraftChange: () => undefined, onSend: () => undefined, permissionMode: 'ask', onPermissionModeChange: () => undefined,
  providers: [], modelMetadata: [], selectedProviderId: null, selectedModelId: null, onSelectModel: () => undefined,
  reasoningEffort: null, onReasoningEffortChange: () => undefined, reasoningSliderEffect: 'stars', reducedMotion: true,
  onOpenProviderSettings: () => undefined,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(res => { resolve = res; }), resolve };
}

async function flushMicrotasks(rounds = 16) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

const okInspect = (path: string) => ({
  state: 'ok' as const, message: null,
  attachment: { path, name: path.replace(/\\/g, '/').split('/').at(-1) ?? path, kind: 'text' as const, sizeBytes: 5 },
});
const fallbackInspect = (fallbackPath: string) => ({
  state: 'rejected' as const, fallbackReason: 'too_large' as const, fallbackPath, message: '过大', attachment: null,
});
const file = (name: string, type?: string) =>
  new File(['x'], name, { type: type ?? (name.endsWith('.png') ? 'image/png' : 'text/plain') });

type InspectFn = (path: string) => Promise<unknown>;
type NoticeDismissKey = 'chat.composerDismissAttachmentNotice' | 'chat.composerDismissNotice';
const ERROR_DISMISS = 'chat.composerDismissAttachmentNotice';
const WARN_DISMISS = 'chat.composerDismissNotice';

async function setup(options: {
  draft?: string; workspaceRoot?: string; sessionId?: string | null;
  getPathForFile?: (item: File) => string; inspect?: InspectFn;
  savePastedImage?: (input: { suggestedName?: string }) => Promise<{ path?: string | null; error?: string | null }>;
} = {}) {
  const runInspect: InspectFn = options.inspect ?? (async path => okInspect(path));
  const inspect = vi.fn(async (input: { path: string }) => runInspect(input.path));
  hostControl.inspect = inspect;
  const env = new FakeBrowserEnv({
    getPathForFile: options.getPathForFile ?? ((item: File) => '/ws/' + item.name),
    savePastedImage: options.savePastedImage ?? (async ({ suggestedName }: { suggestedName?: string }) => ({ path: '/ws/' + suggestedName + '.png' })),
    inspectAttachment: inspect,
  });
  browserFixture.activeEnv = env;
  const change = vi.fn(), paths = vi.fn(), countChange = vi.fn();
  const ref = React.createRef<ComposerHandle>();
  const makeEl = (draft: string, workspaceRoot: string | undefined, sessionId: string | null | undefined) => (
    <Composer {...baseProps} ref={ref} draft={draft} workspaceRoot={workspaceRoot} sessionId={sessionId}
      onDraftChange={change} onAttachmentPathsChange={paths} onAttachmentsCountChange={countChange} />
  );
  const mounted = mountReactTree(makeEl(options.draft ?? '原稿', options.workspaceRoot ?? '/ws', options.sessionId));
  activeUnmounts.push(mounted.unmount);
  await mounted.settle(env);
  const paste = (files: File[]) => inlineEditorRecords.at(-1)!.onPasteFiles!(files);
  const notice = (dismissKey: NoticeDismissKey) => findElements(mounted.tree, el =>
    el.props.role === 'status'
    && findElements(el.props.children as React.ReactNode, b => b.props['aria-label'] === t(dismissKey)).length > 0,
  )[0] as React.ReactElement<Record<string, unknown>> | undefined;
  const noticeText = (dismissKey: NoticeDismissKey) => {
    const wrapper = notice(dismissKey);
    return wrapper ? extractNodeText(wrapper) : '';
  };
  return { env, mounted, paste, change, paths, countChange, ref, makeEl, inspect, notice, noticeText };
}

describe('B2-C 附件混批名额、去重与竞态回归', () => {
  it('拆窗回执区分插入路径和保存附件，忽略其他会话与页签', () => {
    const target = { sessionId: 's1', tabId: 't1' };
    for (const status of ['saved', 'rejected', 'path-inserted', 'unavailable']) {
      const reply = { ...target, status };
      expect(attachmentReplyStatus(reply, 's1', 't1')).toBe(status);
      expect(attachmentReplyStatus(reply, 's2', 't1')).toBeUndefined();
      expect(attachmentReplyStatus(reply, 's1', 't2')).toBeUndefined();
    }
    expect(attachmentReplyStatus(target, 's1', 't1')).toBe('unavailable');
  });

  it('等待保存时换会话，已排队的两笔只落原目标，新会话不继承附件', async () => {
    const ctx = await setup({ sessionId: 'a' });
    const gate = deferred<boolean>();
    const first = vi.fn(async (_rows: unknown) => gate.promise);
    const next = vi.fn(async (_rows: unknown) => true);
    const show = async (id: string, save: typeof first) => {
      ctx.mounted.update(<Composer {...baseProps} ref={ctx.ref} sessionId={id} workspaceRoot="/ws"
        onDraftAttachmentsChange={save} />);
      await ctx.mounted.settle(ctx.env);
    };
    await show('a', first);
    const one = attachToConversation('a', '/ws/one.txt');
    await flushMicrotasks();
    expect(first).toHaveBeenCalledTimes(1);
    const two = attachToConversation('a', '/ws/two.txt');
    await flushMicrotasks();
    expect(first).toHaveBeenCalledTimes(1);
    await show('b', next);
    gate.resolve(true);
    expect(await Promise.all([one, two])).toEqual([true, true]);
    expect(first.mock.calls[1]?.[0]).toMatchObject([{ path: '/ws/one.txt' }, { path: '/ws/two.txt' }]);
    expect(next).not.toHaveBeenCalled();
    expect(ctx.ref.current?.getAttachmentPaths?.()).toEqual([]);
    expect(await attachToConversation('a', '/ws/late.txt')).toBe(false);
    expect(await attachToConversation('b', '/ws/b.txt')).toBe(true);
    expect(next.mock.calls[0]?.[0]).toMatchObject([{ path: '/ws/b.txt' }]);
  });

  it('同会话重复挂载拒绝投递，保存失败不报成功且重试不重复', async () => {
    const ctx = await setup({ sessionId: 'a' });
    const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    ctx.mounted.update(<Composer {...baseProps} ref={ctx.ref} sessionId="a" onDraftAttachmentsChange={save} />);
    await ctx.mounted.settle(ctx.env);
    const other = mountReactTree(<Composer {...baseProps} sessionId="a" onDraftAttachmentsChange={save} />);
    await other.settle(ctx.env);
    const attempt = () => attachToConversation('a', '/ws/file.txt');
    try {
      expect(await attempt()).toBe(false);
      expect(save).not.toHaveBeenCalled();
    } finally { other.unmount(); }
    expect(await attempt()).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(await attempt()).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(ctx.ref.current?.getAttachmentPaths?.()).toEqual(['/ws/file.txt']);
    // 已成功落库后重复添加同一文件：幂等成功，不再写库也不增加份数
    expect(await attempt()).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('资源树只投给唯一匹配的会话，未指定目标不得写任何草稿', async () => {
    const ctx = await setup({ sessionId: 'main' });
    const side = React.createRef<ComposerHandle>();
    const save = vi.fn(async () => true);
    const panel = mountReactTree(<Composer {...baseProps} ref={side} sessionId="side" workspaceRoot="/ws"
      onDraftAttachmentsChange={save} />);
    activeUnmounts.push(panel.unmount);
    await panel.settle(ctx.env);
    window.dispatchEvent(new CustomEvent('jsll:attach-file-to-chat', { detail: { path: '/ws/no-target.txt' } }));
    await flushMicrotasks();
    expect(ctx.inspect).not.toHaveBeenCalled();
    expect(await attachToConversation('gone', '/ws/a.txt')).toBe(false);
    expect(await attachToConversation('side', '/ws/a.txt')).toBe(true);
    await flushMicrotasks();
    expect(side.current?.getAttachmentPaths?.()).toEqual(['/ws/a.txt']);
    expect(ctx.ref.current?.getAttachmentPaths?.()).toEqual([]);
    expect(save).toHaveBeenCalledTimes(1);
  });
  it('拒绝与降级不占名额，后续合法项正常入列，真正超出的项按名报上限且多行可选', async () => {
    const ctx = await setup({ inspect: async path => {
      if (path.endsWith('/dir')) return { state: 'rejected', message: '目录不可用', attachment: null };
      if (path.endsWith('big.bin')) return fallbackInspect(path);
      return okInspect(path);
    } });
    ctx.paste(Array.from({ length: 6 }, (_, i) => file(`${i}.ts`)));
    await ctx.mounted.settle(ctx.env);
    expect(ctx.countChange).toHaveBeenLastCalledWith(6);
    ctx.paste(['dir', 'big.bin', 'okA.ts', 'okB.ts', 'extraC.ts'].map(name => file(name)));
    await ctx.mounted.settle(ctx.env);
    expect(ctx.countChange).toHaveBeenLastCalledWith(8);
    expect(ctx.paths).toHaveBeenLastCalledWith([
      ...Array.from({ length: 6 }, (_, i) => `/ws/${i}.ts`), '/ws/okA.ts', '/ws/okB.ts',
    ]);
    const errorText = ctx.noticeText(ERROR_DISMISS);
    expect(errorText).toContain('dir（目录不可用）');
    expect(errorText).toContain('extraC.ts（超过附件数量上限）');
    expect(errorText).not.toContain('okA.ts');
    expect(errorText).not.toContain('okB.ts');
    expect(ctx.noticeText(WARN_DISMISS)).toContain('big.bin');
    expect(ctx.change).toHaveBeenLastCalledWith(expect.stringMatching(/原稿[\s\S]*\/ws\/big\.bin/));
    const errWrapper = ctx.notice(ERROR_DISMISS)!;
    const errSpan = findElements(errWrapper.props.children as React.ReactNode, el => el.type === 'span')[0]!;
    expect(String(errSpan.props.className)).toContain('whitespace-pre-line');
    expect(String(errSpan.props.className)).toContain('select-text');
    const closeBtn = findElements(errWrapper.props.children as React.ReactNode, el => el.type === 'button')[0]!;
    expect(String(closeBtn.props.className)).toContain('select-none');
  });

  it('后一批全成功且空汇总时不清掉前一批错误与降级警告，手动关闭可清除', async () => {
    const ctx = await setup({ inspect: async path => {
      if (path.endsWith('/dir')) return { state: 'rejected', message: '目录不可用', attachment: null };
      if (path.endsWith('big.bin')) return fallbackInspect(path);
      return okInspect(path);
    } });
    ctx.paste([file('dir')]);
    await ctx.mounted.settle(ctx.env);
    expect(ctx.noticeText(ERROR_DISMISS)).toContain('dir（目录不可用）');
    ctx.paste([file('big.bin')]);
    await ctx.mounted.settle(ctx.env);
    expect(ctx.noticeText(WARN_DISMISS)).toContain('big.bin');
    ctx.paste([file('good.ts')]);
    await ctx.mounted.settle(ctx.env);
    expect(ctx.paths).toHaveBeenLastCalledWith(['/ws/good.ts']);
    expect(ctx.countChange).toHaveBeenLastCalledWith(1);
    expect(ctx.noticeText(ERROR_DISMISS)).toContain('dir（目录不可用）');
    expect(ctx.noticeText(WARN_DISMISS)).toContain('big.bin');
    const errClose = findElements(ctx.notice(ERROR_DISMISS)!.props.children as React.ReactNode, el => el.type === 'button')[0]!;
    (errClose.props.onClick as () => void)();
    ctx.mounted.flush();
    expect(ctx.notice(ERROR_DISMISS)).toBeUndefined();
  });

  it('同批大小写与解析后 canonical 路径去重不占位、不误报失败', async () => {
    const ctx = await setup({
      getPathForFile: item => '/ws/' + item.name,
      inspect: async path => okInspect(path.includes('alias') || path === '/ws/Link.md' ? '/ws/real.md' : path),
    });
    ctx.paste([file('Link.md'), file('LINK.md'), file('link-alias.md')]);
    await ctx.mounted.settle(ctx.env);
    expect(ctx.inspect.mock.calls.map(call => (call[0] as { path: string }).path)).toEqual(['/ws/Link.md', '/ws/link-alias.md']);
    expect(ctx.paths).toHaveBeenLastCalledWith(['/ws/real.md']);
    expect(ctx.countChange).toHaveBeenLastCalledWith(1);
    expect(ctx.notice(ERROR_DISMISS)).toBeUndefined();
    ctx.paste([file('next-ok.ts')]);
    await ctx.mounted.settle(ctx.env);
    expect(ctx.paths).toHaveBeenLastCalledWith(['/ws/real.md', '/ws/next-ok.ts']);
    expect(ctx.countChange).toHaveBeenLastCalledWith(2);
    expect(ctx.notice(ERROR_DISMISS)).toBeUndefined();
  });

  it('batch 内存图片落盘后校验失败清占位并入失败汇总，无路径非图走 unresolved', async () => {
    const ctx = await setup({
      getPathForFile: () => '',
      savePastedImage: async ({ suggestedName }) => ({ path: '/ws/saved/' + suggestedName + '.png' }),
      inspect: async path => path.includes('inspect-fail')
        ? { state: 'rejected', message: '图片内容损坏', attachment: null } : okInspect(path),
    });
    ctx.paste([file('inspect-fail.png', 'image/png'), file('no-path.bin', 'application/octet-stream'), file('good.png', 'image/png')]);
    await ctx.mounted.settle(ctx.env);
    const inspectedPaths = ctx.inspect.mock.calls.map(call => (call[0] as { path: string }).path);
    expect(inspectedPaths).toContain('/ws/saved/inspect-fail.png');
    expect(inspectedPaths).toContain('/ws/saved/good.png');
    expect(inspectedPaths).not.toContain('no-path.bin');
    expect(ctx.countChange).toHaveBeenLastCalledWith(1);
    expect(ctx.paths).toHaveBeenLastCalledWith(['/ws/saved/good.png']);
    const errorText = ctx.noticeText(ERROR_DISMISS);
    expect(errorText).toContain('inspect-fail.png（图片内容损坏）');
    expect(errorText).toContain('no-path.bin（无法获取本地路径）');
  });

  it('inspectAttachment 意外 reject 时清理 checking 占位、记入单项失败并继续后续项', async () => {
    const ctx = await setup({
      inspect: async path => { if (path.endsWith('boom.ts')) throw new Error('预检通道崩溃'); return okInspect(path); },
    });
    ctx.paste([file('boom.ts'), file('after.ts')]);
    await ctx.mounted.settle(ctx.env);
    expect(ctx.countChange).toHaveBeenLastCalledWith(1);
    expect(ctx.paths).toHaveBeenLastCalledWith(['/ws/after.ts']);
    expect(ctx.noticeText(ERROR_DISMISS)).toContain('boom.ts（预检通道崩溃）');
  });

  it.each(['ok', 'fallback'] as const)('切换 workspaceRoot/sessionId（不重挂载）作废旧批 %s 结果与草稿污染', async mode => {
    const gate = deferred<unknown>();
    const ctx = await setup({
      draft: '草稿A', workspaceRoot: '/ws-a', sessionId: 's-a',
      inspect: async path => path.endsWith('slow.bin') ? gate.promise : okInspect(path),
    });
    ctx.paste([file('slow.bin')]);
    await flushMicrotasks();
    expect(ctx.inspect).toHaveBeenCalledTimes(1);
    ctx.mounted.update(ctx.makeEl('草稿B', '/ws-b', 's-b'));
    expect(ctx.change).not.toHaveBeenCalledWith(expect.stringContaining('slow.bin'));
    ctx.change.mockClear(); ctx.paths.mockClear(); ctx.countChange.mockClear();
    gate.resolve(mode === 'ok' ? okInspect('/ws-a/slow.bin') : fallbackInspect('/ws-a/slow.bin'));
    await ctx.mounted.settle(ctx.env);
    expect(ctx.change).not.toHaveBeenCalled();
    for (const call of ctx.paths.mock.calls) expect(call[0]).toEqual([]);
    for (const call of ctx.countChange.mock.calls) expect(call[0]).toBe(0);
    expect(ctx.notice(ERROR_DISMISS)).toBeUndefined();
    expect(ctx.notice(WARN_DISMISS)).toBeUndefined();
  });

  it('「清空输入」递增 epoch，在途预检完成后不得把附件或降级路径写回已清空草稿', async () => {
    const gate = deferred<unknown>();
    const ctx = await setup({ draft: '待清草稿', inspect: async path => path.endsWith('slow.ts') ? gate.promise : okInspect(path) });
    ctx.paste([file('slow.ts')]);
    await flushMicrotasks();
    expect(ctx.inspect).toHaveBeenCalledTimes(1);
    const addBtn = findElements(ctx.mounted.tree, el => el.props['data-composer-add-capabilities'] === true)[0]!;
    (addBtn.props.onClick as () => void)();
    ctx.mounted.flush();
    const clearItem = findElements(ctx.mounted.tree, el =>
      el.type === 'button' && el.props.role === 'menuitem' && extractNodeText(el).startsWith(t('chat.composerClearInput')),
    )[0]!;
    (clearItem.props.onClick as () => void)();
    ctx.mounted.flush();
    expect(ctx.countChange).toHaveBeenLastCalledWith(0);
    ctx.change.mockClear(); ctx.paths.mockClear(); ctx.countChange.mockClear();
    gate.resolve(okInspect('/ws/slow.ts'));
    await ctx.mounted.settle(ctx.env);
    expect(ctx.change).not.toHaveBeenCalled();
    expect(ctx.paths).not.toHaveBeenCalled();
    expect(ctx.countChange).not.toHaveBeenCalled();
  });

  it('粘贴入队未启动与取回排队草稿（restoreDraft）同 tick 竞争时，旧批被作废且恢复草稿保留', async () => {
    const ctx = await setup({ draft: '', inspect: async path => okInspect(path) });
    ctx.paste([file('slow.ts')]);
    const restored = await ctx.ref.current!.restoreDraft!('恢复的正文', [], async () => true);
    expect(restored).toBe(true);
    ctx.mounted.flush();
    ctx.change.mockClear(); ctx.paths.mockClear(); ctx.countChange.mockClear();
    await ctx.mounted.settle(ctx.env);
    expect(ctx.inspect).not.toHaveBeenCalled();
    expect(ctx.change).not.toHaveBeenCalled();
    expect(ctx.paths).not.toHaveBeenCalled();
    expect(ctx.countChange).not.toHaveBeenCalled();
    expect(inlineEditorRecords.at(-1)?.markdown).toBe('恢复的正文');
  });

  it('非批 addPaths 一次调用中多个降级文件全部保留在草稿', async () => {
    const ctx = await setup({ inspect: async path => fallbackInspect(path) });
    const ok = await ctx.ref.current!.addAttachmentPaths(['/ws/big1.bin', '/ws/big2.bin']);
    await ctx.mounted.settle(ctx.env);
    expect(ok).toBe(true);
    const lastDraft = String(ctx.change.mock.lastCall?.[0] ?? '');
    expect(lastDraft).toContain('/ws/big1.bin');
    expect(lastDraft).toContain('/ws/big2.bin');
    expect(ctx.notice(WARN_DISMISS)).toBeDefined();
  });

  it('同批 fallbackPaths 按规范化路径去重，合并时保留等待期间用户新输入且警告多行展示', async () => {
    const gate = deferred<unknown>();
    const ctx = await setup({ inspect: async path => path.endsWith('in1.bin') ? gate.promise : fallbackInspect('/ws/shared-target.bin') });
    ctx.paste([file('in1.bin'), file('in2.bin')]);
    await flushMicrotasks();
    expect(ctx.inspect).toHaveBeenCalledWith(expect.objectContaining({ path: '/ws/in1.bin' }));
    const editor = inlineEditorRecords.at(-1)!;
    editor.markdown = '中途新输入';
    editor.onChange('中途新输入');
    gate.resolve(fallbackInspect('/ws/shared-target.bin'));
    await ctx.mounted.settle(ctx.env);
    const lastDraft = String(ctx.change.mock.lastCall?.[0] ?? '');
    expect(lastDraft).toContain('中途新输入');
    expect(lastDraft.split('/ws/shared-target.bin').length - 1).toBe(1);
    const warnWrapper = ctx.notice(WARN_DISMISS)!;
    expect(extractNodeText(warnWrapper)).toContain('\n');
    const warnSpan = findElements(warnWrapper.props.children as React.ReactNode, el => el.type === 'span')[0]!;
    expect(String(warnSpan.props.className)).toContain('whitespace-pre-line');
    expect(String(warnSpan.props.className)).toContain('select-text');
  });

  it('Explorer 投递保留失效草稿附件，降级为路径写正文并给警告，拒绝项给具体原因', async () => {
    const ctx = await setup({ inspect: async path => {
      if (path.endsWith('/bad.txt')) return { state: 'rejected', message: '文件已损坏', attachment: null };
      if (path.endsWith('/reject.txt')) return { state: 'rejected', message: '目录不可用', attachment: null };
      if (path.endsWith('big.bin')) return fallbackInspect(path);
      return okInspect(path);
    } });
    const save = vi.fn(async (_rows: unknown) => true);
    const change = vi.fn();
    ctx.mounted.update(<Composer {...baseProps} ref={ctx.ref} sessionId="s1" workspaceRoot="/ws" draft="原稿"
      onDraftChange={change} onDraftAttachmentsChange={save}
      draftAttachments={[{ path: '/ws/bad.txt', kind: 'text' as const, name: 'bad.txt' }]} />);
    await ctx.mounted.settle(ctx.env);
    await flushMicrotasks();
    await ctx.mounted.settle(ctx.env);
    expect(ctx.ref.current?.getAttachmentPaths?.()).toContain('/ws/bad.txt');

    expect.soft(await deliverToConversation('s1', '/ws/bad.txt')).toBe('rejected');
    expect(save).not.toHaveBeenCalled();
    expect(await deliverToConversation('s1', '/ws/good.txt')).toBe('saved');
    const savedPaths = (save.mock.lastCall?.[0] as Array<{ path: string }>).map(r => r.path);
    expect(savedPaths).toEqual(expect.arrayContaining(['/ws/bad.txt', '/ws/good.txt']));

    expect(await deliverToConversation('s1', '/ws/big.bin')).toBe('path-inserted');
    expect(save).toHaveBeenCalledTimes(1);
    await ctx.mounted.settle(ctx.env);
    const draftCalls = change.mock.calls.map(c => String(c[0] ?? ''));
    expect(draftCalls.some(s => s.includes('原稿') && s.includes('/ws/big.bin'))).toBe(true);
    expect(ctx.noticeText(WARN_DISMISS)).toContain('已作为文件路径插入输入台');

    const savesBeforeReject = save.mock.calls.length;
    expect(await deliverToConversation('s1', '/ws/reject.txt')).toBe('rejected');
    await ctx.mounted.settle(ctx.env);
    expect(save.mock.calls.length).toBe(savesBeforeReject);
    expect(ctx.noticeText(ERROR_DISMISS)).toContain('目录不可用');
    expect(ctx.ref.current?.getAttachmentPaths?.()).toContain('/ws/bad.txt');

    expect(await deliverToConversation('', '/ws/good.txt')).toBe('unavailable');
    expect(await attachToConversation('s1', '   ')).toBe(false);
  });

  it('附件数量达上限时 Explorer 投递拒绝且不落超限草稿', async () => {
    const ctx = await setup({ inspect: async path => okInspect(path) });
    const save = vi.fn(async (_rows: unknown) => true);
    const existing = Array.from({ length: COMPOSER_ATTACHMENT_MAX }, (_, i) => ({
      path: `/ws/existing-${i}.txt`, kind: 'text' as const, name: `existing-${i}.txt`,
    }));
    ctx.mounted.update(<Composer {...baseProps} ref={ctx.ref} sessionId="cap" workspaceRoot="/ws"
      onDraftAttachmentsChange={save} draftAttachments={existing} />);
    await ctx.mounted.settle(ctx.env);
    await flushMicrotasks();
    await ctx.mounted.settle(ctx.env);
    expect(ctx.ref.current?.getAttachmentPaths?.()).toHaveLength(COMPOSER_ATTACHMENT_MAX);

    expect(await deliverToConversation('cap', '/ws/extra.txt')).toBe('rejected');
    await ctx.mounted.settle(ctx.env);
    expect(ctx.ref.current?.getAttachmentPaths?.()).toHaveLength(COMPOSER_ATTACHMENT_MAX);
    expect(save.mock.calls.some(c => Array.isArray(c[0]) && c[0].length > COMPOSER_ATTACHMENT_MAX)).toBe(false);
    expect(ctx.noticeText(ERROR_DISMISS)).toContain(String(COMPOSER_ATTACHMENT_MAX));
  });

  it('第一笔附件仍在检查时切换会话，迟到检查不得写入新旧草稿且新会话可正常投递', async () => {
    const gate = deferred<ReturnType<typeof okInspect>>();
    const ctx = await setup({ sessionId: 'sA', inspect: async path => path.endsWith('slow.txt') ? gate.promise : okInspect(path) });
    const saveA = vi.fn(async (_rows: unknown) => true);
    const saveB = vi.fn(async (_rows: unknown) => true);
    ctx.mounted.update(<Composer {...baseProps} ref={ctx.ref} sessionId="sA" workspaceRoot="/ws" onDraftAttachmentsChange={saveA} />);
    await ctx.mounted.settle(ctx.env);
    const pending = attachToConversation('sA', '/ws/slow.txt');
    await flushMicrotasks();
    expect(ctx.inspect).toHaveBeenCalledWith(expect.objectContaining({ path: '/ws/slow.txt' }));

    ctx.mounted.update(<Composer {...baseProps} ref={ctx.ref} sessionId="sB" workspaceRoot="/ws" onDraftAttachmentsChange={saveB} />);
    await ctx.mounted.settle(ctx.env);
    gate.resolve(okInspect('/ws/slow.txt'));
    expect(await pending).toBe(false);
    expect(saveA).not.toHaveBeenCalled();
    expect(saveB).not.toHaveBeenCalled();

    expect(await deliverToConversation('sB', '/ws/okB.txt')).toBe('saved');
    expect(saveB).toHaveBeenCalledTimes(1);
    expect((saveB.mock.calls[0]![0] as Array<{ path: string }>).map(x => x.path)).toEqual(['/ws/okB.txt']);
  });
});

describe('R02 同会话同路径并发投递合并与回执一致性', () => {
  it('同名附件只合并当前唯一接收目标的请求，切换挂载后不得沿用旧结果', async () => {
    let finish!: (status: 'saved') => void;
    const slow = new Promise<'saved'>(resolve => { finish = resolve; });
    const first = vi.fn(() => slow);
    const second = vi.fn(async () => 'rejected' as const);
    const removeFirst = registerAttachmentTarget('swapping', first);
    const send = () => deliverToConversation('swapping', '/ws/file.txt');
    const pending = send();
    const removeSecond = registerAttachmentTarget('swapping', second);
    try {
      const ambiguous = send();
      removeFirst();
      const fresh = send();
      removeSecond();
      const closed = send();
      finish('saved');
      expect(await Promise.all([pending, ambiguous, fresh, closed]))
        .toEqual(['saved', 'unavailable', 'rejected', 'unavailable']);
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledExactlyOnceWith('/ws/file.txt');
    } finally {
      finish('saved');
      removeFirst();
      removeSecond();
    }
  });

  it('大文件降级路径并发投递只处理一次、只插一次路径且两者均返回 path-inserted，不误报校验失败', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const ctx = await setup({ draft: '保留原正文', inspect: async path => {
      if (path.endsWith('slow-big.bin')) await gate;
      return fallbackInspect(path);
    } });
    const save = vi.fn(async (_rows: unknown) => true);
    ctx.mounted.update(<Composer {...baseProps} ref={ctx.ref} sessionId="s1" workspaceRoot="/ws" draft="保留原正文"
      onDraftChange={ctx.change} onDraftAttachmentsChange={save} />);
    await ctx.mounted.settle(ctx.env);

    const p1 = deliverToConversation('s1', '/ws/slow-big.bin');
    const p2 = deliverToConversation('s1', '/ws/slow-big.bin');
    await flushMicrotasks(4);
    expect(ctx.inspect).toHaveBeenCalledTimes(1);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    await ctx.mounted.settle(ctx.env);

    expect(r1).toBe('path-inserted');
    expect(r2).toBe('path-inserted');
    const drafts = ctx.change.mock.calls.map(c => String(c[0] ?? ''));
    const withPath = drafts.filter(d => d.includes('/ws/slow-big.bin'));
    expect(withPath.length).toBeGreaterThan(0);
    expect(withPath.at(-1)!.split('/ws/slow-big.bin').length - 1).toBe(1);
    expect(withPath.at(-1)!).toContain('保留原正文');
    expect(ctx.noticeText(ERROR_DISMISS)).toBe('');
    expect(ctx.noticeText(WARN_DISMISS)).toContain('已作为文件路径插入输入台');

    // 飞行结束后映射清理：后续再次调用重新走真实处理而非永久复用旧 Promise。
    ctx.inspect.mockClear();
    expect(await deliverToConversation('s1', '/ws/slow-big.bin')).toBe('path-inserted');
    expect(ctx.inspect).toHaveBeenCalledTimes(1);
  });

  it('正常附件并发投递只执行一次且仅落一份草稿，两个调用方均收到 saved', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const ctx = await setup({ sessionId: 's2', inspect: async path => {
      if (path.endsWith('slow.txt')) await gate;
      return okInspect(path);
    } });
    const save = vi.fn(async (_rows: unknown) => true);
    ctx.mounted.update(<Composer {...baseProps} ref={ctx.ref} sessionId="s2" workspaceRoot="/ws"
      onDraftAttachmentsChange={save} />);
    await ctx.mounted.settle(ctx.env);

    const p1 = deliverToConversation('s2', '/ws/slow.txt');
    const p2 = deliverToConversation('s2', '/ws/slow.txt');
    await flushMicrotasks(4);
    expect(ctx.inspect).toHaveBeenCalledTimes(1);
    release();
    expect(await Promise.all([p1, p2])).toEqual(['saved', 'saved']);
    expect(save).toHaveBeenCalledTimes(1);
    const rows = save.mock.calls[0]![0] as Array<{ path: string }>;
    expect(rows.filter(r => r.path === '/ws/slow.txt')).toHaveLength(1);
  });
});

describe('R03 附件接收方换代与同路径并发边界', () => {
  it('旧接收方在途慢请求未结束时直接换代，新请求立即走新目标不借用旧结果', async () => {
    let finishFirst!: (s: 'saved') => void;
    const slowFirst = new Promise<'saved'>(r => { finishFirst = r; });
    const first = vi.fn(() => slowFirst);
    const second = vi.fn(async () => 'rejected' as const);
    const removeFirst = registerAttachmentTarget('gen-swap', first);
    const pendingOld = deliverToConversation('gen-swap', '/ws/file.txt');
    try {
      removeFirst();
      const removeSecond = registerAttachmentTarget('gen-swap', second);
      try {
        // 不 resolve first，验证新请求独立完成自己的真实结果，而不是挂在旧 Promise 上。
        expect(await deliverToConversation('gen-swap', '/ws/file.txt')).toBe('rejected');
        finishFirst('saved');
        expect(await pendingOld).toBe('saved');
        expect(await deliverToConversation('gen-swap', '/ws/file.txt')).toBe('rejected');
        expect(first).toHaveBeenCalledTimes(1);
        expect(second).toHaveBeenCalledTimes(2);
      } finally {
        finishFirst('saved');
        removeSecond();
      }
    } finally {
      finishFirst('saved');
      removeFirst();
    }
  });

  it('同一 receive 引用重复挂载也视为非唯一目标拒绝投递，摘除其一后恢复唯一投递', async () => {
    const shared = vi.fn(async () => 'saved' as const);
    const removeA = registerAttachmentTarget('dup-ref', shared);
    const removeB = registerAttachmentTarget('dup-ref', shared);
    try {
      expect(await deliverToConversation('dup-ref', '/ws/a.txt')).toBe('unavailable');
      expect(shared).not.toHaveBeenCalled();
      removeA();
      expect(await deliverToConversation('dup-ref', '/ws/a.txt')).toBe('saved');
      expect(shared).toHaveBeenCalledTimes(1);
    } finally {
      removeA();
      removeB();
    }
  });

  it('同一接收方内大小写异形同路径并发合并、异路径并行，异常 Promise 清理后可正常重试', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let failBoom = true;
    const receive = vi.fn(async (p: string) => {
      if (p.endsWith('boom.txt')) {
        if (failBoom) throw new Error('boom-io');
        return 'saved' as const;
      }
      if (p.toLowerCase().endsWith('case.txt')) await gate;
      return 'saved' as const;
    });
    const remove = registerAttachmentTarget('conc-gen', receive);
    try {
      const slowA = deliverToConversation('conc-gen', '/ws/Case.txt');
      const otherB = deliverToConversation('conc-gen', '/ws/other.txt');
      const slowA2 = deliverToConversation('conc-gen', '/ws/CASE.txt');
      await flushMicrotasks(4);
      // slowA 与 slowA2 合并；otherB 不同路径不合并，已独立完成。
      expect(await otherB).toBe('saved');
      release();
      expect(await Promise.all([slowA, slowA2])).toEqual(['saved', 'saved']);
      const caseCalls = receive.mock.calls.filter(c => String(c[0]).toLowerCase().endsWith('case.txt')).length;
      expect(caseCalls).toBe(1);

      const r1 = deliverToConversation('conc-gen', '/ws/boom.txt');
      const r2 = deliverToConversation('conc-gen', '/ws/boom.txt');
      const settled = await Promise.allSettled([r1, r2]);
      expect(settled.map(s => s.status)).toEqual(['rejected', 'rejected']);
      failBoom = false;
      expect(await deliverToConversation('conc-gen', '/ws/boom.txt')).toBe('saved');
    } finally {
      release();
      remove();
    }
  });
});
