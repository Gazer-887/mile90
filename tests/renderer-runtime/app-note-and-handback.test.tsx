import type * as ReactModule from 'react';
import { expect, it, vi } from 'vitest';
import type { BtwHandbackProposal, ScratchpadNote } from '@shared/contracts';
import { decodeComposerDraft, encodeComposerDraft, parseQuoteSegments } from '@shared/composer-chips';
import { createEmptyWorkbenchLayout, type WorkbenchMainPatch } from '@shared/workbench-window';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { createHookRuntime, findElementNode, getActiveHookRuntime, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

it('主输入台句中的 /btw 只向支线发问，并打开刚创建的支线', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const main = makeSession('inline_btw_main');
    const side = { ...makeSession('inline_btw_side'), kind: 'side', parentSessionId: main.id };
    const layout = createEmptyWorkbenchLayout();
    layout.main = { ...layout.main, sessionId: main.id, open: true };
    const send = vi.fn(async () => ({ replayed: false }));
    const createSideSession = vi.fn(async () => side);
    const workbenchLayoutAddTab = vi.fn(async () => layout);
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [main],
      getSession: async () => makeEmptyDetail(main),
      commandListOverview: async () => ({ commands: [{
        id: 'builtin:btw', command: 'btw', title: '侧边对话', description: '', argumentHint: null,
        source: 'builtin', executionKind: 'action', actionId: 'open_btw', enabled: true, shadowedBy: null,
      }] }),
      workbenchLayoutGet: async () => layout, workbenchLayoutAddTab, createSideSession, send,
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(main.id);
    await app.drain();
    const composer = app.getActiveComposerProps()!;
    expect(composer.sessionId).toBe(main.id);
    await (composer.onSend as (text: string) => Promise<void>)('请 /btw 检查失败原因');
    await app.drain();
    expect(createSideSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ parentSessionId: main.id }));
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: side.id }));
    expect(workbenchLayoutAddTab).toHaveBeenCalledWith(expect.objectContaining({ kind: 'side-chat' }));
    const pane = findElementNode(app.tree(), node => typeof node.props.renderSideChat === 'function')!;
    const rendered = (pane.props.renderSideChat as () => ReactModule.ReactElement<Record<string, unknown>>)();
    expect(rendered.props.request).toEqual({ parentSessionId: main.id, sessionId: side.id });
    app.unmount();
  });
});

it('速记点击导入后切会话，保存回执只把便签写进原会话草稿', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const { ChatHeader } = await import('@renderer/components/chat/ChatHeader');
    const { QuickNotePopover } = await import('@renderer/components/scratchpad/QuickNotePopover');
    const first = { ...makeSession('note_origin'), draftText: '原会话草稿' };
    const second = { ...makeSession('note_other'), draftText: '另一会话草稿' };
    const receipt = createDeferred<ScratchpadNote>();
    const saveScratchpadNote = vi.fn(() => receipt.promise);
    const saveDraft = vi.fn(async () => null);
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [first, second],
      getSession: async (id: string) => makeEmptyDetail(id === first.id ? first : second),
      listScratchpadNotes: async () => [],
      saveScratchpadNote,
      saveDraft,
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const header = findElementNode(app.tree(), (node) => node.type === ChatHeader)!;
    expect(header.props.session).toMatchObject({ id: first.id });
    const previous = getActiveHookRuntime();
    const headerRuntime = createHookRuntime();
    const noteRuntime = createHookRuntime();
    try {
      setActiveHookRuntime(headerRuntime.runtime);
      headerRuntime.beginRender();
      const headerTree = ChatHeader(header.props as unknown as Parameters<typeof ChatHeader>[0]);
      const quickNote = findElementNode(headerTree, (node) => node.type === QuickNotePopover)!;
      const renderNote = () => {
        setActiveHookRuntime(noteRuntime.runtime);
        noteRuntime.beginRender();
        return QuickNotePopover({
          ...quickNote.props as unknown as Parameters<typeof QuickNotePopover>[0], controlledOpen: true,
        });
      };
      const textarea = findElementNode(renderNote(), (node) => node.type === 'textarea')!;
      (textarea.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '来自速记的原文' } });
      const button = findElementNode(renderNote(), (node) => node.props.children === '作为附件导入' && typeof node.props.onClick === 'function')!;
      expect(button.props.disabled).toBe(false);
      (button.props.onClick as () => void)();
    } finally {
      setActiveHookRuntime(previous);
    }
    expect(saveScratchpadNote).toHaveBeenCalledExactlyOnceWith({ content: '来自速记的原文' });

    app.triggerSelectSessionFromSidebar(second.id);
    await app.drain();
    expect(app.getActiveComposerProps()).toMatchObject({ sessionId: second.id, draft: second.draftText });
    receipt.resolve({
      id: 'saved_note', content: '来自速记的原文', color: 'mint', pinned: false, sortOrder: 0,
      archivedAt: null, projectId: null, sessionId: null, createdAt: first.updatedAt, updatedAt: first.updatedAt,
    });
    await app.drain();
    expect(app.getActiveComposerProps()).toMatchObject({ sessionId: second.id, draft: second.draftText });

    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const draft = decodeComposerDraft(app.getActiveComposerProps()?.draft as string);
    expect(draft.text).toBe(first.draftText);
    expect(draft.topLongTexts).toMatchObject([{ label: '来自速记的原文', fullText: '来自速记的原文', noteColor: 'mint' }]);
    app.unmount();
    expect(saveDraft).toHaveBeenCalledWith(expect.objectContaining({ sessionId: first.id, text: expect.stringContaining('"nc":"mint"') }));
    expect(saveDraft).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: second.id }));
  });
});

it('/btw 在尝试退出全屏前写入原草稿，退出失败后引用仍在', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const { getLiveSessionDraftSnapshot } = await import('@renderer/services/initial-send-recovery');
    const session = { ...makeSession('btw_return'), draftText: '原来的草稿' };
    const layout = createEmptyWorkbenchLayout();
    layout.main = { ...layout.main, sessionId: session.id, open: true, fullscreen: true };
    let draftAtExit: string | undefined;
    const failExit = new Error('退出全屏失败');
    const patch = vi.fn(async (change: WorkbenchMainPatch) => {
      if (change.fullscreen === false) {
        draftAtExit = getLiveSessionDraftSnapshot(session.id);
        throw failExit;
      }
      return layout;
    });
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [session],
      getSession: async () => makeEmptyDetail(session),
      workbenchLayoutGet: async () => layout,
      onWorkbenchLayout: () => () => undefined,
      workbenchLayoutPatchMain: patch,
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    const pane = findElementNode(app.tree(), (node) => typeof node.props.renderSideChat === 'function')!;
    expect(pane.props.isFullscreen).toBe(true);
    const side = (pane.props.renderSideChat as () => ReactModule.ReactElement<Record<string, unknown>>)();
    const insert = side.props.onHandbackInserted as (proposal: BtwHandbackProposal) => Promise<void>;
    const proposal = { id: 'return_1', parentSessionId: session.id, title: '结论', summary: '已经复现', nextStep: '修正输入' };
    patch.mockClear();
    await expect(insert(proposal)).resolves.toBeUndefined();
    expect(patch).toHaveBeenCalledExactlyOnceWith({ fullscreen: false });
    expect(draftAtExit).toBeDefined();
    const draft = decodeComposerDraft(draftAtExit!);
    expect(parseQuoteSegments(draft.text)).toMatchObject([
      { type: 'text', text: '原来的草稿 ' },
      { type: 'quote', quote: { label: '结论', excerpt: '结论\n\n已经复现\n\n修正输入' } },
    ]);
    expect(getLiveSessionDraftSnapshot(session.id)).toBe(draftAtExit);
  });
});

it('当前会话被再次点选时，即使布局被别处改到另一会话也恢复主进程身份', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const session = makeSession('session_layout_reselect');
    const other = makeSession('session_layout_other');
    let current = session.id;
    const patch = vi.fn(async (change: WorkbenchMainPatch) => {
      if (typeof change.sessionId === 'string') current = change.sessionId;
      return { ...createEmptyWorkbenchLayout(), main: { ...createEmptyWorkbenchLayout().main, sessionId: current } };
    });
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [session, other],
      getSession: async () => makeEmptyDetail(session),
      workbenchLayoutGet: async () => ({ ...createEmptyWorkbenchLayout(), main: { ...createEmptyWorkbenchLayout().main, sessionId: current } }),
      onWorkbenchLayout: () => () => undefined,
      workbenchLayoutPatchMain: patch,
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    patch.mockClear();
    app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    expect(patch).toHaveBeenCalledExactlyOnceWith({ sessionId: session.id });
    current = other.id;
    app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    expect(patch).toHaveBeenCalledWith(expect.objectContaining({ sessionId: session.id }));
    expect(current).toBe(session.id);
    app.unmount();
  });
});

it('工作台展开压缩画布时，已打开的分栏保留真实会话与输入台', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const first = makeSession('split_main');
    const second = makeSession('split_other');
    let width = 1020;
    let layout = createEmptyWorkbenchLayout();
    layout.main = { ...layout.main, sessionId: first.id, open: false };
    let notify = () => {};
    const patch = vi.fn(async (change: WorkbenchMainPatch) => {
      layout = { ...layout, main: { ...layout.main, ...change } };
      if (change.open === true) width = 580;
      notify();
      return layout;
    });
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [first, second],
      getSession: async (id: string) => makeEmptyDetail(id === first.id ? first : second),
      workbenchLayoutGet: async () => layout,
      onWorkbenchLayout: (listener: (next: typeof layout) => void) => { notify = () => listener(layout); return () => {}; },
      workbenchLayoutPatchMain: patch,
      workbenchLayoutAddTab: async (input: { kind: 'team'; sessionId?: string }) => {
        const tab = { ...createEmptyWorkbenchLayout().main.tabs[0], id: 'tab_team', kind: input.kind, title: '团队', sessionId: input.sessionId ?? null };
        layout = { ...layout, main: { ...layout.main, tabs: [tab], activePrimaryTabId: tab.id, open: true } };
        width = 580;
        notify();
        return layout;
      },
    });
    await app.drain();
    await app.drain();
    const canvas = findElementNode(app.tree(), (node) => node.props['data-session-drop-canvas'] !== undefined);
    if (canvas?.props.ref && typeof canvas.props.ref === 'object') (canvas.props.ref as { current: unknown }).current = { getBoundingClientRect: () => ({ width }) };
    app.renderOnce();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const sidebar = app.getLeftSidebarProps();
    expect(sidebar?.onSessionCanvasDrop).toBeTypeOf('function');
    await (sidebar?.onSessionCanvasDrop as (id: string, drop: 'left' | 'right') => Promise<void>)(second.id, 'right');
    await app.drain();
    expect(findElementNode(app.tree(), (node) => node.props.mainConversation === true && (node.props.parentSession as { id?: string } | undefined)?.id === second.id)?.props.parentSession).toMatchObject({ id: second.id });
    await patch({ open: true });
    await app.drain();
    const side = findElementNode(app.tree(), (node) => node.props.mainConversation === true && (node.props.parentSession as { id?: string } | undefined)?.id === second.id);
    expect(side?.props.parentSession).toMatchObject({ id: second.id });
    expect(side?.props.mainConversation).toBe(true);
    expect(findElementNode(app.tree(), (node) => node.props.id === 'session-pane-secondary')).toBeTruthy();
    app.unmount();
  });
});
it('关闭主会话前把最新正文与附件一次性保存到原会话，成功后才让出主栏', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const { IconButton } = await import('@renderer/components/ui/IconButton');
    const first = { ...makeSession('close_origin', '关闭源会话'), draftText: '未落盘的正文' };
    const second = makeSession('close_other', '关闭另一会话');
    const saveDraft = vi.fn(async (input: { sessionId: string; text: string }) => input);
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [first, second],
      getSession: async (id: string) => makeEmptyDetail(id === first.id ? first : second),
      saveDraft,
    });
    await app.drain();
    // 先建立第二个主会话页签，关闭按钮才会真实出现。
    app.triggerSelectSessionFromSidebar(second.id);
    await app.drain();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    await app.drain();
    const handle = app.getActiveComposerHandle();
    expect(handle).toBeTruthy();
    await handle!.addAttachmentPaths(['/ws/fixture.txt']);
    app.renderOnce();
    expect(app.getActiveAttachmentPaths()).toContain('/ws/fixture.txt');
    const closeOf = (title: string) => findElementNode(app.tree(), node => node.type === IconButton
      && typeof node.props.label === 'string'
      && node.props.label.includes('关闭会话标签') && node.props.label.includes(title));
    const initialClose = closeOf('关闭源会话');
    expect(initialClose).toBeTruthy();
    (initialClose!.props.onClick as () => void)();
    await app.drain();
    expect(saveDraft).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: first.id,
      text: first.draftText,
      attachments: [expect.objectContaining({ path: '/ws/fixture.txt' })],
    }));
    expect(saveDraft).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: second.id }));
    expect(app.getActiveComposerProps()?.sessionId).toBe(second.id);
    expect(closeOf('关闭源会话')).toBeNull();
    app.unmount();
  });
});

it('关闭主会话保存失败时保留原页签，成功后才切换', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const { IconButton } = await import('@renderer/components/ui/IconButton');
    const first = { ...makeSession('close_fail_origin', '保存失败源会话'), draftText: '需要保留的正文' };
    const second = makeSession('close_fail_other', '保存失败另一会话');
    const saveDraft = vi.fn(async (input: { sessionId: string; text: string }) => input);
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [first, second],
      getSession: async (id: string) => makeEmptyDetail(id === first.id ? first : second),
      saveDraft,
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    app.triggerSelectSessionFromSidebar(second.id);
    await app.drain();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const close = () => findElementNode(app.tree(), node => node.type === IconButton && typeof node.props.label === 'string' && node.props.label.includes('关闭会话标签') && node.props.label.includes('保存失败源会话'));
    saveDraft.mockRejectedValueOnce(new Error('临时保存失败'));
    (close()!.props.onClick as () => void)();
    await app.drain();
    expect(app.getActiveComposerProps()?.sessionId).toBe(first.id);
    expect(close()).toBeTruthy();
    saveDraft.mockResolvedValueOnce({ sessionId: first.id, text: first.draftText });
    (close()!.props.onClick as () => void)();
    await app.drain();
    expect(app.getActiveComposerProps()?.sessionId).toBe(second.id);
    expect(saveDraft).toHaveBeenCalledWith(expect.objectContaining({ sessionId: first.id, text: first.draftText }));
    app.unmount();
  });
});

it('关闭主会话保存期间继续输入时不关闭，原页签与续写都保留', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const { IconButton } = await import('@renderer/components/ui/IconButton');
    const first = { ...makeSession('close_typing_origin', '续写源会话'), draftText: '原始正文' };
    const second = makeSession('close_typing_other', '续写另一会话');
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    const saveDraft = vi.fn(async (input: { sessionId: string; text: string }) => {
      if (input.sessionId === first.id) {
        started.resolve();
        await release.promise;
      }
      return input;
    });
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [first, second],
      getSession: async (id: string) => makeEmptyDetail(id === first.id ? first : second),
      saveDraft,
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(second.id);
    await app.drain();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const close = () => findElementNode(app.tree(), node => node.type === IconButton && typeof node.props.label === 'string' && node.props.label.includes('关闭会话标签') && node.props.label.includes('续写源会话'));
    expect(close()).toBeTruthy();
    (close()!.props.onClick as () => void)();
    await started.promise;
    const composer = app.getActiveComposerProps()!;
    (composer.onDraftChange as (text: string) => void)('保存期间续写');
    await app.drain();
    release.resolve();
    await app.drain();
    expect(app.getActiveComposerProps()?.sessionId).toBe(first.id);
    expect(app.getActiveComposerProps()?.draft).toBe('保存期间续写');
    expect(close()).toBeTruthy();
    app.unmount();
  });
});

it('关闭分栏页签后不在主栏复活，分栏与主栏归属唯一', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const { IconButton } = await import('@renderer/components/ui/IconButton');
    const first = makeSession('split_close_main', '分栏主会话');
    const second = makeSession('split_close_side', '分栏侧会话');
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [first, second],
      getSession: async (id: string) => makeEmptyDetail(id === first.id ? first : second),
      saveDraft: async (input: { sessionId: string; text: string }) => input,
    });
    await app.drain();
    const canvas = findElementNode(app.tree(), (node) => node.props['data-session-drop-canvas'] !== undefined);
    if (canvas?.props.ref && typeof canvas.props.ref === 'object') {
      (canvas.props.ref as { current: unknown }).current = { getBoundingClientRect: () => ({ width: 1020 }) };
    }
    app.renderOnce();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const sidebar = app.getLeftSidebarProps();
    await (sidebar?.onSessionCanvasDrop as (id: string, drop: 'left' | 'right') => Promise<void>)(second.id, 'right');
    await app.drain();
    expect(findElementNode(app.tree(), (node) => node.props.id === 'session-pane-secondary')).toBeTruthy();
    const closeSide = findElementNode(app.tree(), node => node.type === IconButton && typeof node.props.label === 'string' && node.props.label.includes('关闭会话标签') && node.props.label.includes('分栏侧会话'));
    expect(closeSide).toBeTruthy();
    (closeSide!.props.onClick as () => void)();
    await app.drain();
    expect(findElementNode(app.tree(), (node) => node.props.id === 'session-pane-secondary')).toBeNull();
    expect(findElementNode(app.tree(), node => node.type === IconButton && typeof node.props.label === 'string' && node.props.label.includes('关闭会话标签') && node.props.label.includes('分栏侧会话'))).toBeNull();
    expect(findElementNode(app.tree(), (node) => node.props.mainConversation === true && (node.props.parentSession as { id?: string } | undefined)?.id === second.id)).toBeFalsy();
    expect(app.getActiveComposerProps()?.sessionId).toBe(first.id);
    app.unmount();
  });
});

it('分栏会话拆成独立窗后主栏不再保留它，也不重复显示', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const { IconButton } = await import('@renderer/components/ui/IconButton');
    const first = makeSession('detach_main', '拆窗主会话');
    const second = makeSession('detach_side', '拆窗侧会话');
    let layout = createEmptyWorkbenchLayout();
    layout.main = { ...layout.main, sessionId: first.id };
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [first, second],
      getSession: async (id: string) => makeEmptyDetail(id === first.id ? first : second),
      saveDraft: async (input: { sessionId: string; text: string }) => input,
      workbenchLayoutGet: async () => layout,
      onWorkbenchLayout: () => () => undefined,
      workbenchDetachConversation: async () => {
        layout = { ...layout, conversationWindows: { [second.id]: 'win_detach_side' } };
        return layout;
      },
    });
    await app.drain();
    const canvas = findElementNode(app.tree(), (node) => node.props['data-session-drop-canvas'] !== undefined);
    if (canvas?.props.ref && typeof canvas.props.ref === 'object') {
      (canvas.props.ref as { current: unknown }).current = { getBoundingClientRect: () => ({ width: 1020 }) };
    }
    app.renderOnce();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const sidebar = app.getLeftSidebarProps();
    await (sidebar?.onSessionCanvasDrop as (id: string, drop: 'left' | 'right') => Promise<void>)(second.id, 'right');
    await app.drain();
    await (sidebar?.onSessionCanvasDrop as (id: string, drop: 'left' | 'right' | 'window') => Promise<void>)(second.id, 'window');
    await app.drain();
    expect(findElementNode(app.tree(), (node) => node.props.id === 'session-pane-secondary')).toBeNull();
    expect(findElementNode(app.tree(), node => node.type === IconButton && typeof node.props.label === 'string' && node.props.label.includes('关闭会话标签') && node.props.label.includes('拆窗侧会话'))).toBeNull();
    expect(findElementNode(app.tree(), (node) => node.props.mainConversation === true && (node.props.parentSession as { id?: string } | undefined)?.id === second.id)).toBeFalsy();
    expect(app.getActiveComposerProps()?.sessionId).toBe(first.id);
    app.unmount();
  });
});

it('草稿协调器把防抖写入与关闭前保存排进同一条串行队列', async () => {
  const { createSessionDraftFlushCoordinator } = await import('@renderer/services/initial-send-recovery');
  const coordinator = createSessionDraftFlushCoordinator(5);
  const order: string[] = [];
  const gate: { release?: () => void } = {};
  const save = vi.fn(async (input: { sessionId: string; text: string }) => {
    order.push(`start:${input.text}`);
    if (input.text === '旧文本') {
      await new Promise<void>((resolve) => { gate.release = resolve; });
    }
    order.push(`end:${input.text}`);
    return input;
  });
  coordinator.scheduleSave('sess_serial', '旧文本', () => save, () => '旧文本');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const flushing = coordinator.flushCurrentSession('sess_serial', save, '新文本');
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(order).toEqual(['start:旧文本']);
  gate.release?.();
  await flushing;
  expect(order).toEqual(['start:旧文本', 'end:旧文本', 'start:新文本', 'end:新文本']);
});

it('关闭主会话前保存的草稿保留批注与顶部长文本，不被剥成纯正文', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const { IconButton } = await import('@renderer/components/ui/IconButton');
    const structured = encodeComposerDraft({
      text: '带批注的正文',
      annotations: [{ id: 'ann_1', index: 1, messageId: 'msg_1', excerpt: '摘录内容', comment: '这条要改' }],
      topLongTexts: [{ id: 'long_1', label: '长文本', fullText: '很长的原始内容', charCount: 7 }],
    });
    const first = { ...makeSession('close_structured', '结构化源会话'), draftText: structured };
    const second = makeSession('close_structured_other', '结构化另一会话');
    const saveDraft = vi.fn(async (input: { sessionId: string; text: string }) => input);
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [first, second],
      getSession: async (id: string) => makeEmptyDetail(id === first.id ? first : second),
      saveDraft,
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(second.id);
    await app.drain();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const close = findElementNode(app.tree(), node => node.type === IconButton && typeof node.props.label === 'string' && node.props.label.includes('关闭会话标签') && node.props.label.includes('结构化源会话'));
    expect(close).toBeTruthy();
    (close!.props.onClick as () => void)();
    await app.drain();
    const saved = saveDraft.mock.calls.map(call => call[0]).find(input => input.sessionId === first.id);
    expect(saved).toBeTruthy();
    const decoded = decodeComposerDraft(saved!.text);
    expect(decoded.text).toBe('带批注的正文');
    expect(decoded.annotations).toMatchObject([{ comment: '这条要改', excerpt: '摘录内容' }]);
    expect(decoded.topLongTexts).toMatchObject([{ fullText: '很长的原始内容' }]);
    app.unmount();
  });
});

it('主栏 A + 分栏 B 关闭 A 时 B 保存失败：旧页签与主栏身份都保留，成功后不复活', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const { IconButton } = await import('@renderer/components/ui/IconButton');
    const first = makeSession('swap_main', '交换主会话');
    const second = makeSession('swap_side', '交换分栏会话');
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [first, second],
      getSession: async (id: string) => makeEmptyDetail(id === first.id ? first : second),
      saveDraft: async (input: { sessionId: string; text: string }) => input,
    });
    await app.drain();
    const canvas = findElementNode(app.tree(), (node) => node.props['data-session-drop-canvas'] !== undefined);
    if (canvas?.props.ref && typeof canvas.props.ref === 'object') {
      (canvas.props.ref as { current: unknown }).current = { getBoundingClientRect: () => ({ width: 1020 }) };
    }
    app.renderOnce();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const sidebar = app.getLeftSidebarProps();
    await (sidebar?.onSessionCanvasDrop as (id: string, drop: 'left' | 'right') => Promise<void>)(second.id, 'right');
    await app.drain();
    const sidePanel = findElementNode(app.tree(), (node) => node.props.mainConversation === true
      && (node.props.parentSession as { id?: string } | undefined)?.id === second.id);
    expect(sidePanel).toBeTruthy();
    const sideRef = sidePanel!.props.ref as { current: unknown };
    const closeOf = (title: string) => findElementNode(app.tree(), node => node.type === IconButton && typeof node.props.label === 'string' && node.props.label.includes('关闭会话标签') && node.props.label.includes(title));

    sideRef.current = { flushDraft: async () => false };
    (closeOf('交换主会话')!.props.onClick as () => void)();
    await app.drain();
    expect(closeOf('交换主会话'), '分栏保存失败时旧页签必须保留').toBeTruthy();
    expect(app.getActiveComposerProps()?.sessionId).toBe(first.id);
    expect(findElementNode(app.tree(), (node) => node.props.id === 'session-pane-secondary')).toBeTruthy();

    sideRef.current = { flushDraft: async () => true };
    (closeOf('交换主会话')!.props.onClick as () => void)();
    await app.drain();
    expect(closeOf('交换主会话'), '成功关闭后旧页签不得复活').toBeNull();
    expect(app.getActiveComposerProps()?.sessionId).toBe(second.id);
    expect(findElementNode(app.tree(), (node) => node.props.id === 'session-pane-secondary')).toBeNull();
    app.unmount();
  });
});

it('/btw 回传时原会话已切走，保存回执不会覆盖切回后的续写', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const first = { ...makeSession('btw_origin'), draftText: '原会话已有草稿' };
    const second = { ...makeSession('btw_other'), draftText: '另一会话已有草稿' };
    const layout = createEmptyWorkbenchLayout();
    layout.main = { ...layout.main, sessionId: first.id, open: true };
    const receipt = createDeferred<void>();
    const writeStarted = createDeferred<void>();
        const saveDraft = vi.fn(async ({ sessionId, text }: { sessionId: string; text: string }) => {
      if (sessionId === first.id && text.includes('JSL_QUOTE_V1:') && !text.includes('保存期间续写')) {
        writeStarted.resolve();
        await receipt.promise;
      }
    });
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [first, second],
      getSession: async (id: string) => makeEmptyDetail(id === first.id ? first : second),
      workbenchLayoutGet: async () => layout,
      onWorkbenchLayout: () => () => undefined,
      workbenchLayoutPatchMain: async () => layout,
      saveDraft,
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const pane = findElementNode(app.tree(), (node) => typeof node.props.renderSideChat === 'function')!;
    const side = (pane.props.renderSideChat as () => ReactModule.ReactElement<Record<string, unknown>>)();
    const insert = side.props.onHandbackInserted as (proposal: BtwHandbackProposal) => Promise<void>;
    app.triggerSelectSessionFromSidebar(second.id);
    await app.drain();

    const handback = insert({ id: 'return_2', parentSessionId: first.id, title: '结论', summary: '检查日志', nextStep: null });
    await writeStarted.promise;
    try {
      expect(app.getActiveComposerProps()).toMatchObject({ sessionId: second.id, draft: second.draftText });
      app.triggerSelectSessionFromSidebar(first.id);
      await app.drain();
      const composer = app.getActiveComposerProps()!;
      const beforeTyping = decodeComposerDraft(composer.draft as string);
      expect(parseQuoteSegments(beforeTyping.text)).toMatchObject([
        { type: 'text', text: '原会话已有草稿 ' }, { type: 'quote', quote: { excerpt: '结论\n\n检查日志' } },
      ]);
      (composer.onDraftChange as (text: string) => void)(`${composer.draft}\n保存期间续写`);
      await app.drain();
    } finally {
      receipt.resolve();
      await handback;
    }
    await app.drain();
    expect(app.getActiveComposerProps()?.draft).toContain('保存期间续写');
    expect(app.getActiveComposerProps()?.draft).toContain('JSL_QUOTE_V1:');
    app.unmount();
    expect(saveDraft).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: second.id }));
  });
});

it('主栏收到异步 session.goal_changed 后立即退回 Chat 且不被旧 turn.completed 详情覆盖，同模式出队目标实时显示', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const activeSession = { ...makeSession('sess_goal_sync', '目标同步主会话'), workMode: 'goal' as const };
    const activeGoal = {
      objective: '主栏异步目标',
      status: 'active' as const,
      continuation: true,
      rounds: 1,
      maxRounds: 10,
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T00:00:00Z',
    };
    let resolveStale!: () => void;
    const stalePromise = new Promise<void>((resolve) => { resolveStale = resolve; });
    let getSessionCount = 0;
    let listener: ((event: Record<string, unknown>) => void) | null = null;
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [activeSession],
      getSession: async () => {
        getSessionCount += 1;
        if (getSessionCount === 1) return { ...makeEmptyDetail(activeSession), goal: activeGoal };
        await stalePromise;
        return { ...makeEmptyDetail(activeSession), goal: activeGoal };
      },
      subscribe: (_id: string, cb: (event: Record<string, unknown>) => void) => {
        listener = cb;
        return () => { listener = null; };
      },
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(activeSession.id);
    await app.drain();
    expect(app.getActiveComposerProps()).toMatchObject({
      workMode: 'goal',
      goal: expect.objectContaining({ objective: '主栏异步目标', status: 'active' }),
    });
    expect(listener).toBeTypeOf('function');

    // 先触发 turn.completed 挂起慢刷新，再推送异步验证完成后的 session.goal_changed。
    listener!({
      id: 'evt_main_turn_done', seq: 1, sessionId: activeSession.id, turnId: 'turn_m1', callId: null,
      owner: { kind: 'main', id: null, label: null }, createdAt: '2026-12-08T00:00:01Z',
      type: 'turn.completed',
      payload: { turn: { id: 'turn_m1', sessionId: activeSession.id, seq: 1, status: 'completed', providerId: 'p', modelId: 'm', createdAt: '', startedAt: '', endedAt: '' } },
    });
    listener!({
      id: 'evt_main_goal_done', seq: 2, sessionId: activeSession.id, turnId: null, callId: null,
      owner: { kind: 'main', id: null, label: null }, createdAt: '2026-12-08T00:00:02Z',
      type: 'session.goal_changed',
      payload: { goal: { ...activeGoal, status: 'done' }, workMode: 'chat' },
    });
    app.renderOnce();
    expect(app.getActiveComposerProps()).toMatchObject({
      workMode: 'chat',
      goal: expect.objectContaining({ status: 'done' }),
    });

    // 放行旧 getSession 快照，确认不会被回卷为 active + goal。
    resolveStale();
    await app.drain();
    expect(app.getActiveComposerProps()).toMatchObject({
      workMode: 'chat',
      goal: expect.objectContaining({ status: 'done' }),
    });

    // 同模式下（plan -> plan + 新目标）轮次运行中推送 session.goal_changed 立即生效。
    listener!({
      id: 'evt_main_plan_only', seq: 3, sessionId: activeSession.id, turnId: null, callId: null,
      owner: { kind: 'main', id: null, label: null }, createdAt: '2026-12-08T00:00:03Z',
      type: 'session.goal_changed',
      payload: { goal: null, workMode: 'plan' },
    });
    listener!({
      id: 'evt_main_plan_goal', seq: 4, sessionId: activeSession.id, turnId: 'turn_m2', callId: null,
      owner: { kind: 'main', id: null, label: null }, createdAt: '2026-12-08T00:00:04Z',
      type: 'session.goal_changed',
      payload: { goal: { ...activeGoal, objective: '批准后转目标主栏同步' }, workMode: 'plan' },
    });
    app.renderOnce();
    expect(app.getActiveComposerProps()).toMatchObject({
      workMode: 'plan',
      goal: expect.objectContaining({ objective: '批准后转目标主栏同步', status: 'active', continuation: true }),
    });
    app.unmount();
  });
});
