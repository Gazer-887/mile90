import type React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Tabs } from 'radix-ui';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  CollaborationCatalog,
  CollaborationCatalogInput,
  CollaborationSelection,
  SubagentProfile,
  TeamTemplate,
  TeamTemplateMember,
} from '@shared/contracts';
import { CollaborationPicker } from '@renderer/components/chat/CollaborationPicker';
import { Button } from '@renderer/components/ui/Button';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async (importActual) => {
  const actual = await importActual<typeof React>();
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const automatic = { kind: 'team', mode: 'auto', title: '即时自动编队' } as const;
const currentModel = { providerId: 'provider', modelId: '当前选用的模型' };
const emptyCatalog: CollaborationCatalog = { teams: [], profiles: [] };
const implementationProfile: SubagentProfile = {
  slug: 'implementation', assetId: 'profile-1', name: '实现子智能体', description: '负责实现改动',
  scope: 'global', systemPrompt: '', filePath: '', modelId: null, enableWrite: true, enableMcp: false,
  workspaceMode: 'inherit', autoMatch: false, relationMode: 'independent', updatedAt: '', tags: [' 实现 '],
};
const reviewProfile: SubagentProfile = {
  ...implementationProfile, slug: 'review', assetId: 'profile-2', name: '复核子智能体', enableWrite: false, tags: ['复核'],
};
const member: TeamTemplateMember = {
  name: '实现子智能体', role: 'executor', profileId: 'profile-1', duty: '负责实现改动', modelId: null,
  providerId: null, enableWrite: true, enableMcp: false, enableSubagent: false, workspaceMode: 'inherit', brief: null,
};
const saved: TeamTemplate = { id: 'saved', name: '我保存的队伍', members: [member], defaultReadonly: false, createdAt: '', archivedAt: null };
const recommended: TeamTemplate = { ...saved, id: 'recommendation', name: '研发复核搭档', builtin: true };
const fullCatalog = {
  teams: [saved, recommended, { ...saved, id: 'archived', name: '已归档队伍', archivedAt: '2026-12-02' }],
  profiles: [implementationProfile, reviewProfile],
};

type PickerProps = React.ComponentProps<typeof CollaborationPicker>;
type Drawer = React.ComponentProps<typeof ModalDialog>;
type LoadCatalog = (input?: CollaborationCatalogInput) => Promise<CollaborationCatalog>;
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mountPicker(load: LoadCatalog, selection: CollaborationSelection | null = null, kind: PickerProps['kind'] = 'team') {
  vi.stubGlobal('window', { jiushililu: { collaborationCatalog: load } });
  const hooks = createHookRuntime();
  cleanups.push(hooks.cleanupEffects);
  const onSelect = vi.fn();
  const onClose = vi.fn();
  let focusAnchor: React.RefObject<HTMLSpanElement | null> | undefined;
  let props: PickerProps = {
    kind, collaboration: { projectId: 'project', selection, onSelect }, providers: [], onClose,
    currentProviderId: currentModel.providerId, currentModelId: currentModel.modelId,
  };
  function render(patch: Partial<PickerProps> = {}) {
    props = { ...props, ...patch };
    setActiveHookRuntime(hooks.runtime);
    try {
      // 推进属性变更触发的渲染期草稿还原。
      hooks.beginRender();
      CollaborationPicker(props);
      hooks.beginRender();
      const output = CollaborationPicker(props);
      hooks.flushEffects();
      const dialog = findElementNode(output, (node) => node.type === ModalDialog);
      if (!dialog) throw new Error('没有渲染选择抽屉');
      const anchor = findElementNode(output, (node) => node.type === 'span' && node.props.hidden === true);
      focusAnchor = anchor?.props.ref as typeof focusAnchor;
      return dialog.props as unknown as Drawer;
    } finally {
      setActiveHookRuntime(null);
    }
  }
  return {
    render, onSelect, onClose,
    setSelection(next: CollaborationSelection | null) {
      props = { ...props, collaboration: { ...props.collaboration, selection: next } };
    },
    setAnchor(anchor: unknown) {
      if (!focusAnchor) throw new Error('没有渲染焦点锚点');
      focusAnchor.current = anchor as HTMLSpanElement;
    },
  };
}

const html = (drawer: Drawer) => renderToStaticMarkup(drawer.children).replaceAll('<!-- -->', '');
function button(drawer: Drawer, name: string) {
  const node = findElementNode([drawer.children, drawer.footer], (el) =>
    el.type === Button && (el.props['aria-label'] === name || el.props.children === name));
  if (!node) throw new Error(`没有找到「${name}」按钮`);
  return node.props as unknown as React.ComponentProps<typeof Button>;
}
function click(drawer: Drawer, name: string) {
  const target = button(drawer, name);
  expect(target.disabled).not.toBe(true);
  target.onClick?.({ currentTarget: { closest: () => null } } as unknown as React.MouseEvent<HTMLButtonElement>);
}
function switchTab(drawer: Drawer, tab: string) {
  const tabs = findElementNode(drawer.children, (el) => el.type === Tabs.Root);
  expect(tabs?.props.activationMode).toBe('manual');
  const trigger = findElementNode(tabs, (el) => el.type === Tabs.Trigger && el.props.value === tab);
  expect(trigger).not.toBeNull();
  (tabs!.props.onValueChange as (value: string) => void)(tab);
}
function menuOf(drawer: Drawer, name: string | undefined) {
  const menu = findElementNode(drawer.children, (el) => el.type === SelectMenu && el.props.ariaLabel === name);
  if (!menu) throw new Error(`没有找到「${name ?? '选择'}」下拉`);
  return menu.props as unknown as React.ComponentProps<typeof SelectMenu>;
}
function change(drawer: Drawer, type: 'input' | 'select', name: string | undefined, target: { value?: string; checked?: boolean }) {
  if (type === 'select') {
    const menu = menuOf(drawer, name);
    const value = target.value ?? '';
    expect(menu.disabled).not.toBe(true);
    expect(menu.options.some((option) => option.value === value && !option.disabled)).toBe(true);
    menu.onValueChange(value);
    return;
  }
  const field = findElementNode(drawer.children, (el) => el.type === type && el.props['aria-label'] === name);
  if (!field) throw new Error(`没有找到「${name ?? '队伍名称'}」输入控件`);
  (field.props.onChange as (event: { target: typeof target }) => void)({ target });
}

it.each(['即时自动编队（零预设）', '确定'])('目录仍在加载时，点击「%s」直接保存默认即时编队', (action) => {
  const pending = Promise.withResolvers<CollaborationCatalog>();
  const load = vi.fn(() => pending.promise);
  const picker = mountPicker(load);
  const drawer = picker.render();
  const markup = html(drawer);
  expect(load).toHaveBeenCalledWith({ projectId: 'project' });
  expect(drawer.variant).toBe('light');
  expect(markup).toContain('正在读取协作列表');
  expect(markup.indexOf('即时自动编队（零预设）')).toBeLessThan(markup.indexOf('role="tablist"'));
  expect(button(drawer, '即时自动编队（零预设）')['aria-pressed']).toBe(true);
  expect(picker.onSelect).not.toHaveBeenCalled();
  click(drawer, action);
  expect(picker.onSelect).toHaveBeenCalledExactlyOnceWith(automatic);
  expect(picker.onClose).toHaveBeenCalledTimes(1);
});

it('目录报错时可以选择自动编队，重试后在空目录仍保留本次模型', async () => {
  const load = vi.fn<LoadCatalog>().mockRejectedValueOnce(new Error('CATALOG_FAILURE at renderer.ts')).mockResolvedValueOnce(emptyCatalog);
  const picker = mountPicker(load);
  await vi.waitFor(() => expect(html(picker.render())).toContain('暂时无法读取协作列表。'));
  expect(html(picker.render())).not.toContain('CATALOG_FAILURE');
  expect(button(picker.render(), '即时自动编队（零预设）').disabled).toBe(false);
  expect(button(picker.render(), '确定').disabled).toBe(false);
  change(picker.render(), 'select', '本次协作模型', { value: JSON.stringify([currentModel.providerId, currentModel.modelId]) });
  click(picker.render(), '重试');
  await vi.waitFor(() => expect(html(picker.render())).toContain('还没有保存的队伍。'));
  expect(load).toHaveBeenCalledTimes(2);
  switchTab(picker.render(), 'recommended');
  expect(html(picker.render())).toContain('当前没有可用的推荐搭档。');
  expect(html(picker.render())).not.toContain('还没有保存的队伍。');
  click(picker.render(), '确定');
  expect(picker.onSelect).toHaveBeenCalledExactlyOnceWith({ ...automatic, model: currentModel });
});

it('目录超时后可以重试，旧请求回执不会覆盖重试结果', async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<CollaborationCatalog>();
  const load = vi.fn<LoadCatalog>().mockImplementationOnce(() => pending.promise).mockResolvedValueOnce(fullCatalog);
  const picker = mountPicker(load);
  expect(html(picker.render())).toContain('正在读取协作列表');
  await vi.advanceTimersToNextTimerAsync();
  expect(html(picker.render())).toContain('读取协作列表超时。');
  click(picker.render(), '重试');
  picker.render();
  await vi.advanceTimersByTimeAsync(0);
  pending.resolve(emptyCatalog);
  await vi.advanceTimersByTimeAsync(0);
  expect(html(picker.render())).toContain(saved.name);
  expect(load).toHaveBeenCalledTimes(2);
  expect(html(picker.render())).not.toContain('还没有保存的队伍。');
});

it('区分保存队伍和真实推荐，保留模板形状并在重开时定位已选推荐', async () => {
  const first = { kind: 'team', title: saved.name, templateId: saved.id, model: currentModel } as const;
  const picker = mountPicker(async () => fullCatalog, first);
  await vi.waitFor(() => expect(button(picker.render(), saved.name)['aria-pressed']).toBe(true));
  const markup = html(picker.render());
  expect(markup.match(/role="tab"/g)).toHaveLength(3);
  expect(markup).toContain('sliding-indicator');
  expect(markup).toContain('aria-selected="true"');
  expect(markup).not.toContain(recommended.name);
  expect(markup).not.toContain('已归档队伍');
  switchTab(picker.render(), 'recommended');
  expect(html(picker.render())).toContain(recommended.name);
  expect(html(picker.render())).not.toContain(saved.name);
  expect(button(picker.render(), '确定').disabled).toBe(true);
  click(picker.render(), recommended.name);
  click(picker.render(), '确定');
  const next = { ...first, title: recommended.name, templateId: recommended.id };
  expect(picker.onSelect).toHaveBeenCalledExactlyOnceWith(next);
  picker.render({ kind: null });
  picker.setSelection(next);
  picker.render({ kind: 'team' });
  await vi.waitFor(() => expect(button(picker.render(), recommended.name)['aria-pressed']).toBe(true));
});

it('手选按标签筛选，恢复旧名册时显式移除失效子智能体并校验队名', async () => {
  const picker = mountPicker(async () => fullCatalog, {
    kind: 'team', title: '以前的分工', members: [member, { ...member, profileId: 'removed', name: '原子智能体' }],
  });
  await vi.waitFor(() => expect(html(picker.render())).toContain('原名单有子智能体已不可用。'));
  expect(html(picker.render())).toContain('以前的分工');
  expect(button(picker.render(), '确定').disabled).toBe(true);
  click(picker.render(), '移除失效子智能体');
  click(picker.render(), '复核');
  expect(html(picker.render())).toContain(reviewProfile.name);
  expect(html(picker.render())).not.toContain(implementationProfile.name);
  change(picker.render(), 'input', reviewProfile.name, { checked: true });
  change(picker.render(), 'input', undefined, { value: '  ' });
  expect(html(picker.render())).toContain('请输入队伍名称。');
  expect(button(picker.render(), '确定').disabled).toBe(true);
  change(picker.render(), 'input', undefined, { value: ' 新分工 ' });
  click(picker.render(), '确定');
  expect(picker.onSelect).toHaveBeenCalledExactlyOnceWith({
    kind: 'team', title: '新分工', members: [member, { ...member, name: '复核子智能体', role: 'verifier', profileId: 'profile-2', enableWrite: false }],
  });
});

it('失效的模板不可确认，取消保留原草稿，重开后仍可直接改为自动编队', async () => {
  const picker = mountPicker(async () => emptyCatalog, { kind: 'team', title: '原队伍', templateId: 'removed' });
  await vi.waitFor(() => expect(html(picker.render())).toContain('原选择已不可用，请重新选择。'));
  expect(button(picker.render(), '确定').disabled).toBe(true);
  click(picker.render(), '取消');
  expect(picker.onClose).toHaveBeenCalledTimes(1);
  expect(picker.onSelect).not.toHaveBeenCalled();
  picker.render({ kind: null });
  const reopened = picker.render({ kind: 'team' });
  click(reopened, '即时自动编队（零预设）');
  expect(picker.onSelect).toHaveBeenCalledExactlyOnceWith(automatic);
});

it('既有自动编队重开保留模型，模型失效时可改回会话模型', () => {
  const picker = mountPicker(async () => emptyCatalog, { ...automatic, model: { providerId: 'missing-id', modelId: 'old' } });
  const drawer = picker.render();
  expect(button(drawer, '即时自动编队（零预设）')['aria-pressed']).toBe(true);
  expect(button(drawer, '确定').disabled).toBe(true);
  expect(html(drawer)).toContain('原模型已不可用，请重新选择本次模型。');
  change(drawer, 'select', '本次协作模型', { value: '' });
  click(picker.render(), '确定');
  expect(picker.onSelect).toHaveBeenCalledExactlyOnceWith(automatic);
});

it('关闭轻抽屉时优先返回输入台加号，加号不可用时返回编辑区', () => {
  const picker = mountPicker(async () => emptyCatalog);
  const drawer = picker.render();
  const addButton = { tagName: 'BUTTON' };
  const editor = { tagName: 'DIV' };
  const findAddButton = vi.fn().mockReturnValueOnce(addButton).mockReturnValueOnce(null);
  const findEditor = vi.fn(() => editor);
  const findComposer = vi.fn(() => ({ querySelector: findEditor }));
  picker.setAnchor({ parentElement: { querySelector: findAddButton }, closest: findComposer });
  expect(drawer.getReturnFocus?.()).toBe(addButton);
  expect(findAddButton).toHaveBeenCalledWith('[data-composer-add-capabilities]:not([disabled])');
  expect(drawer.getReturnFocus?.()).toBe(editor);
  expect(findComposer).toHaveBeenCalledWith('[data-composer-input]');
  expect(findEditor).toHaveBeenCalledWith('[contenteditable="true"]');
});

it('子智能体沿用选子智能体和临时子智能体入口，关抽屉不会发起选择', async () => {
  const picker = mountPicker(async () => fullCatalog, { kind: 'subagent', profileId: 'profile-1', model: currentModel }, 'subagent');
  await vi.waitFor(() => expect(menuOf(picker.render(), '选择子智能体').options).toContainEqual({ value: '', label: '临时子智能体' }));
  expect(html(picker.render())).not.toContain('即时自动编队');
  expect(html(picker.render())).not.toContain('role="tablist"');
  click(picker.render(), '复核');
  const profileMenu = menuOf(picker.render(), '选择子智能体');
  expect(profileMenu.value).toBe('profile-1');
  expect(profileMenu.options).toEqual(expect.arrayContaining([
    { value: 'profile-1', label: '实现子智能体' },
    { value: 'profile-2', label: '复核子智能体' },
  ]));
  picker.render().onOpenChange(false);
  expect(picker.onClose).toHaveBeenCalledTimes(1);
  expect(picker.onSelect).not.toHaveBeenCalled();
  change(picker.render(), 'select', '选择子智能体', { value: '' });
  click(picker.render(), '确定');
  expect(picker.onSelect).toHaveBeenCalledExactlyOnceWith({ kind: 'subagent', model: currentModel });
});
