import type * as ReactModule from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { ResolveSlashCommandInput, ResolveSlashCommandResult, SendMessageInput } from '../../src/shared/contracts';
import { BUILTIN_COMMANDS } from '../../src/core/commands/builtin-commands';
import { encodeComposerDraft, extractUserMessageMeta } from '../../src/shared/composer-chips';
import { getEffectiveShortcuts } from '../../src/shared/shortcuts';
import { searchPalette, type PaletteEntry } from '../../src/renderer/src/services/command-palette-index';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

function resolveCommand({ text }: ResolveSlashCommandInput): ResolveSlashCommandResult {
  const [, command, args = ''] = /^\/(help|guide|skills)(?:\s+([\s\S]*))?$/.exec(text.trim()) ?? [];
  const builtin = BUILTIN_COMMANDS.find(entry => entry.command === command);
  if (!builtin) return { matched: false };
  return { matched: true, kind: 'action', command, args, title: builtin.title, actionId: builtin.actionId };
}

it('速查和向导复用内置目录及有效快捷键，英文界面完整本地化', async () => {
  const { ProductHelpDrawer } = await import('../../src/renderer/src/components/common/ProductHelpDrawer');
  const { getLocale, setActiveLocale } = await import('../../src/shared/i18n');
  const previousLocale = getLocale();
  const h = createHookRuntime();
  setActiveHookRuntime(h.runtime);
  setActiveLocale('en-US');
  try {
    const onModeChange = vi.fn();
    const onSelectGuideTopic = vi.fn();
    const onOpenSettings = vi.fn();
    const shortcuts = getEffectiveShortcuts({ 'app.commandPalette': 'Ctrl+Alt+K' });
    const render = (mode: 'help' | 'guide') => {
      h.beginRender();
      return ProductHelpDrawer({ mode, shortcuts, onModeChange, onSelectGuideTopic, onOpenSettings });
    };
    const help = render('help')!;
    const markup = (dialog: NonNullable<typeof help>) =>
      renderToStaticMarkup(<>{dialog.props.children}{dialog.props.footer}</>);
    const helpHtml = markup(help);
    expect(help.props).toMatchObject({ title: 'Command reference', variant: 'light' });
    for (const { command } of BUILTIN_COMMANDS) expect(helpHtml).toContain(`/${command}</code>`);
    expect(helpHtml).toContain('Ctrl+Alt+K');
    expect(helpHtml).toContain('Ctrl+/');
    expect(helpHtml).not.toMatch(/\p{Script=Han}/u);
    const tryGuide = findElementNode(help.props.footer, el => el.props.children === 'Try /guide <question>');
    (tryGuide!.props.onClick as () => void)();
    expect(onModeChange).toHaveBeenLastCalledWith('guide');
    (help.props.onOpenChange as (open: boolean) => void)(false);
    expect(onModeChange).toHaveBeenLastCalledWith(null);

    const guide = render('guide')!;
    const guideHtml = markup(guide);
    expect(guide.props.title).toBe('Product guide');
    expect(guideHtml).not.toMatch(/\p{Script=Han}/u);
    for (const group of ['Chat & modes', 'Code review & workbench', 'Tools, skills, MCP & hooks', 'Models, compaction & routing', 'Data & diagnostics']) {
      expect(guideHtml).toContain(group.replace('&', '&amp;'));
    }
    const topics = [
      'Configure models & routing',
      'How to use Code Review',
      'Context compaction & cache',
      'Check local MCP & plugin health',
    ];
    for (const topic of topics) {
      const button = findElementNode(guide.props.children, el => el.props.children === topic);
      (button!.props.onClick as () => void)();
      expect(onModeChange).toHaveBeenLastCalledWith(null);
      expect(onSelectGuideTopic).toHaveBeenLastCalledWith(topic);
    }
    expect(onSelectGuideTopic).toHaveBeenCalledTimes(4);
    for (const [label, section] of [['Ecosystem Doctor', 'ecosystem-doctor'], ['Open Settings', 'general']]) {
      const button = findElementNode(guide.props.footer, el => el.props.children === label);
      (button!.props.onClick as () => void)();
      expect(onOpenSettings).toHaveBeenLastCalledWith(section);
    }
    setActiveLocale('zh-CN');
    expect(render('help')?.props.title).toBe('命令速查');
    expect(render('guide')?.props.title).toBe('产品向导');
  } finally {
    setActiveHookRuntime(null);
    setActiveLocale(previousLocale);
  }
});

it.each(['new', 'active'] as const)('%s 输入台只有带问题的 /guide 才发给模型', async (entry) => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const session = makeSession('guide-send');
    const commandResolve = vi.fn(resolveCommand);
    const send = vi.fn(async (_input: SendMessageInput) => ({ replayed: false }));
    const createSession = vi.fn(async () => session);
    const app = mountHeadlessApp(modules, {
      commandResolve,
      createSession,
      send,
      listSessions: async () => [session],
      getSession: async () => makeEmptyDetail(session),
    });
    await app.drain();
    if (entry === 'active') app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    const input = entry === 'new' ? app.findNewSessionInlineInput : app.findActiveInlineInput;
    const button = entry === 'new' ? app.findNewSessionSendButton : app.findActiveSendButton;
    const submit = async (text: string) => {
      (input()!.props.onChange as (value: string) => void)(text);
      await app.drain();
      expect(button()?.props.disabled).toBe(false);
      (button()!.props.onClick as () => void)();
      await app.drain(10);
    };
    const drawer = () => findElementNode(app.tree(), el => typeof el.props.onSelectGuideTopic === 'function');
    for (const [command, mode] of [['/help extra words', 'help'], ['/guide   ', 'guide']]) {
      await submit(command);
      expect(commandResolve).toHaveBeenLastCalledWith(expect.objectContaining({ text: command.trim() }));
      expect(drawer()?.props.mode).toBe(mode);
      expect(createSession).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      (drawer()!.props.onModeChange as (mode: null) => void)(null);
      await app.drain();
    }
    for (const [mode, query] of [['help', 'command reference'], ['guide', '产品向导']]) {
      const sidebar = findElementNode(app.tree(), el => el.type === modules.LeftSidebar);
      (sidebar!.props.onOpenCommandPalette as (trigger: HTMLElement) => void)({} as HTMLElement);
      await app.drain();
      const palette = findElementNode(app.tree(), el => el.props.open === true && Array.isArray(el.props.entries));
      const entries = palette!.props.entries as PaletteEntry[];
      const action = searchPalette(entries, query, 'all', []).flatMap(group => group.entries)
        .find(item => item.id === `slash:${mode}`);
      expect(action?.detail).toBe(`/${mode}`);
      (palette!.props.onClose as () => void)();
      await action!.run();
      await app.drain();
      expect(drawer()?.props.mode).toBe(mode);
      expect(send).not.toHaveBeenCalled();
      (drawer()!.props.onModeChange as (mode: null) => void)(null);
      await app.drain();
    }
    await submit('/guide   How does routing work?  ');
    expect(send).toHaveBeenCalledTimes(1);
    const callArg = send.mock.calls[0]![0];
    expect(callArg.sessionId).toBe(session.id);
    expect(callArg.forcedSkillSlugs).toEqual(['guide']);
    const unpacked = extractUserMessageMeta(callArg.text);
    expect(unpacked.body).toBe('How does routing work?');
    expect(unpacked.meta?.command).toBe('/guide');
    expect(createSession).toHaveBeenCalledTimes(entry === 'new' ? 1 : 0);
  });
});

it.each(['new', 'active'] as const)('%s 输入台的本地命令带附件时拒绝并保留正文与附件', async (entry) => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const session = makeSession('help-attachment');
    const send = vi.fn(async (_input: SendMessageInput) => ({ replayed: false }));
    const app = mountHeadlessApp(modules, {
      commandResolve: resolveCommand,
      send,
      listSessions: async () => [session],
      getSession: async () => makeEmptyDetail(session),
    });
    await app.drain();
    if (entry === 'active') app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    const handle = entry === 'new' ? app.getNewSessionHandle() : app.getActiveComposerHandle();
    const input = entry === 'new' ? app.findNewSessionInlineInput : app.findActiveInlineInput;
    const button = entry === 'new' ? app.findNewSessionSendButton : app.findActiveSendButton;
    const paths = entry === 'new' ? app.getNewSessionAttachmentPaths : app.getActiveAttachmentPaths;
    const errorBanner = entry === 'new' ? app.findNewSessionErrorBanner : app.findActiveErrorBanner;
    await handle!.addAttachmentPaths(['/ws/help-note.txt']);
    await app.drain();
    expect(paths()).toEqual(['/ws/help-note.txt']);
    for (const command of ['/help', '/guide   ', '/skills']) {
      (input()!.props.onChange as (value: string) => void)(command);
      await app.drain();
      (button()!.props.onClick as () => void)();
      await app.drain(10);
      expect(send).not.toHaveBeenCalled();
      expect(findElementNode(app.tree(), el => typeof el.props.onSelectGuideTopic === 'function')?.props.mode).toBeNull();
      expect(input()?.props.value).toBe(command);
      expect(paths()).toEqual(['/ws/help-note.txt']);
      expect((errorBanner()?.props.error as Error | undefined)?.message).toMatch(/附件|attachment/i);
    }
  });
});

it.each(['idle', 'running', 'plan'] as const)('向导话题保留已有会话草稿且不生成失效命令（%s）', async (state) => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const session = makeSession('guide-topic');
    if (state === 'running') session.status = 'running';
    if (state === 'plan') session.workMode = 'plan';
    const send = vi.fn(async (_input: SendMessageInput) => ({ replayed: false }));
    const app = mountHeadlessApp(modules, {
      commandResolve: resolveCommand,
      send,
      listSessions: async () => [session],
      getSession: async () => makeEmptyDetail(session),
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    const composer = () => app.getActiveComposerProps()!;
    const execute = composer().onExecuteSlashAction as (id: string, args: string) => Promise<boolean>;
    expect(await execute('open_guide', '')).toBe(true);
    const draft = {
      text: 'Keep my draft',
      topLongTexts: [{ id: 'draft-chip', fullText: 'Long text', label: 'Note', charCount: 9 }],
      annotations: [],
    };
    (composer().onDraftChange as (text: string) => void)(encodeComposerDraft(draft));
    await app.drain();
    const drawer = findElementNode(app.tree(), el => el.props.mode === 'guide' && typeof el.props.onSelectGuideTopic === 'function');
    const topic = 'How does routing work?';
    await (drawer!.props.onSelectGuideTopic as (topic: string) => Promise<void>)(topic);
    await app.drain();
    if (state === 'idle') {
      expect(send).toHaveBeenCalledTimes(1);
      const callArg = send.mock.calls[0]![0];
      expect(callArg.sessionId).toBe(session.id);
      expect(callArg.forcedSkillSlugs).toEqual(['guide']);
      expect(callArg.clearDraft).toBe(false);
      const unpacked = extractUserMessageMeta(callArg.text);
      expect(unpacked.body).toBe(topic);
      expect(unpacked.meta?.command).toBe('/guide');
      expect(composer().draft).toBe(encodeComposerDraft(draft));
    } else {
      expect(send).not.toHaveBeenCalled();
      expect(composer().draft).toBe(encodeComposerDraft(draft));
      expect((app.findActiveErrorBanner()?.props.error as Error | undefined)?.message).toMatch(/草稿|draft/i);
    }
  });
});

it.each(['running', 'plan'] as const)('空草稿在 %s 状态预填可独立激活的向导命令', async (state) => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const session = makeSession('guide-empty-draft');
    if (state === 'running') session.status = 'running';
    if (state === 'plan') session.workMode = 'plan';
    const send = vi.fn(async (_input: SendMessageInput) => ({ replayed: false }));
    const app = mountHeadlessApp(modules, {
      commandResolve: resolveCommand,
      send,
      listSessions: async () => [session],
      getSession: async () => makeEmptyDetail(session),
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    const composer = () => app.getActiveComposerProps()!;
    const execute = composer().onExecuteSlashAction as (id: string, args: string) => Promise<boolean>;
    expect(await execute('open_guide', '')).toBe(true);
    await app.drain();
    const topic = 'How does routing work?';
    const drawer = findElementNode(app.tree(), el => el.props.mode === 'guide' && typeof el.props.onSelectGuideTopic === 'function');
    await (drawer!.props.onSelectGuideTopic as (topic: string) => Promise<void>)(topic);
    await app.drain();
    expect(send).not.toHaveBeenCalled();
    expect(app.findActiveInlineInput()?.props.value).toBe(`/guide ${topic}`);
    const button = state === 'running' ? app.findActiveQueueButton : app.findActiveSendButton;
    expect(button()).not.toBeNull();
    (button()!.props.onClick as () => void)();
    await app.drain(10);
    expect(send).toHaveBeenCalledTimes(1);
    const callArg = send.mock.calls[0]![0];
    expect(callArg.sessionId).toBe(session.id);
    expect(callArg.forcedSkillSlugs).toEqual(['guide']);
    const unpacked = extractUserMessageMeta(callArg.text);
    expect(unpacked.body).toBe(topic);
    expect(unpacked.meta?.command).toBe('/guide');
    if (state === 'plan') expect(unpacked.meta?.badges).toContain('plan');
  });
});

it('新会话的向导问题未受理时保留 /guide 前缀，重试仍激活技能', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const session = makeSession('guide-retry');
    const send = vi.fn(async (_input: SendMessageInput) => ({ replayed: false }))
      .mockRejectedValueOnce(new Error('send failed before acceptance'));
    const app = mountHeadlessApp(modules, {
      commandResolve: resolveCommand,
      send,
      createSession: async () => session,
      listSessions: async () => [session],
      getSession: async () => makeEmptyDetail(session),
    });
    await app.drain();
    (app.findNewSessionInlineInput()!.props.onChange as (text: string) => void)('/guide How does routing work?');
    await app.drain();
    (app.findNewSessionSendButton()!.props.onClick as () => void)();
    await app.drain(10);
    expect(send).toHaveBeenCalledTimes(1);
    expect(app.findActiveInlineInput()?.props.value).toBe('/guide How does routing work?');
    expect(app.findActiveSendButton()?.props.disabled).toBe(false);
    (app.findActiveSendButton()!.props.onClick as () => void)();
    await app.drain(10);
    expect(send).toHaveBeenCalledTimes(2);
    const retryArg = send.mock.calls.at(-1)![0];
    expect(retryArg.sessionId).toBe(session.id);
    expect(retryArg.forcedSkillSlugs).toEqual(['guide']);
    const retryUnpacked = extractUserMessageMeta(retryArg.text);
    expect(retryUnpacked.body).toBe('How does routing work?');
    expect(retryUnpacked.meta?.command).toBe('/guide');
  });
});

it('速查抽屉不跨层导入 core/，命令元数据统一来自 shared/builtin-commands', async () => {
  const drawerSource = (await import('../../src/renderer/src/components/common/ProductHelpDrawer.tsx?raw')).default;
  // 渲染层不得再直接导入无头核心实现（首包膨胀与分层破坏的根因）。
  expect(drawerSource).not.toMatch(/from\s+['"][^'"]*core\//);
  expect(drawerSource).not.toMatch(/require\(['"][^'"]*core\//);
  expect(drawerSource).not.toContain('BUILTIN_COMMANDS');
  expect(drawerSource).toContain("from '@shared/builtin-commands'");

  const sharedSource = (await import('../../src/shared/builtin-commands.ts?raw')).default;
  expect(sharedSource).not.toMatch(/from\s+['"][^'"]*core\//);
  expect(sharedSource).toContain('BUILTIN_COMMAND_METADATA');

  const { BUILTIN_COMMAND_METADATA } = await import('../../src/shared/builtin-commands');
  const { BUILTIN_COMMANDS } = await import('../../src/core/commands/builtin-commands');
  // 共享元数据只能承载 ASCII 标识，展示文案一律留在 i18n。
  for (const item of BUILTIN_COMMAND_METADATA) {
    expect(item.command).toMatch(/^[a-z][a-z0-9-]*$/);
    expect(item.actionId).toMatch(/^[a-z][a-z0-9_]*$/);
  }
  // 核心与渲染层共用同一份命令/动作清单，顺序也必须一致，杜绝两侧漂移。
  expect(BUILTIN_COMMAND_METADATA.map(({ command }) => command))
    .toEqual(BUILTIN_COMMANDS.map(({ command }) => command));
  expect(BUILTIN_COMMAND_METADATA.map(({ actionId }) => actionId))
    .toEqual(BUILTIN_COMMANDS.map(({ actionId }) => actionId));
});
