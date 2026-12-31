import {
  FakeBrowserEnv, browserFixture, mountReactTree, activeUnmounts, findElements,
  extractNodeText,
} from './plan18-stage2-ui-harness';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PluginSummary } from '@shared/plugin';
import {
  notifyPluginConfigSaved, PluginSlotRenderer,
} from '../../src/renderer/src/components/plugins/PluginSlotRenderer';
import { ScheduledTasksPane } from '../../src/renderer/src/components/settings/ScheduledTasksPane';
import {
  HooksSettingsPane, DEFAULT_HOOKS_CONFIG,
} from '../../src/renderer/src/components/settings/HooksSettingsPane';
import { StickerManagementPanel } from '../../src/renderer/src/components/settings/PluginsPane';
import type { HookEntry, HookTemplate, PersonalScheduleRun, PersonalScheduleTask } from '@shared/contracts';

describe('桌面快捷操作回归', () => {

  it('表情配置保存后自动重扫索引，并替换已打开浮层中的旧结果', async () => {
    const plugin: PluginSummary = {
      manifest: {
        schemaVersion: 1, id: 'sticker-pack', name: '表情包', version: '1.0.0', kind: 'capability',
        description: '测试表情包',
        configSchema: [{ key: 'stickerDir', label: '表情目录', type: 'string', defaultValue: 'F:/stickers' }],
        uiSlots: [
          { slot: 'settings.page', id: 'config', title: '表情配置', uiKind: 'config-form' },
          { slot: 'composer.toolbar', id: 'picker', title: '表情包', uiKind: 'picker-grid', invokeMethod: 'listStickers' },
        ],
      },
      dir: 'F:/plugins/sticker-pack', enabled: true, loadError: null, scope: 'builtin', trustState: 'builtin',
    };
    let label = '旧表情';
    const invokePlugin = vi.fn(async (_input: { method: string }) => {
      const item = { id: 'same.png', label, fileName: 'same.png', tags: [], pack: 'test' };
      return { configured: true, entries: [item], items: [item] };
    });
    const snapshot = { values: { stickerDir: 'F:/stickers' }, secretKeysSet: [] };
    const pluginSaveConfig = vi.fn(async () => {
      label = '新表情';
      return snapshot;
    });
    const env = new FakeBrowserEnv({
      pluginGetConfig: async () => snapshot,
      pluginSaveConfig,
      invokePlugin,
    });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(
      <>
        <PluginSlotRenderer plugins={[plugin]} slot="settings.page" onConfigSaved={notifyPluginConfigSaved} />
        <StickerManagementPanel />
        <PluginSlotRenderer plugins={[plugin]} slot="composer.toolbar" />
      </>,
    );
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    const pickerTrigger = findElements(mounted.tree, (el) => el.type === 'button' && el.props['aria-label'] === '表情包')[0]!;
    (pickerTrigger.props.onClick as () => void)();
    await mounted.settle(env);
    expect(findElements(mounted.tree, (el) => el.type === 'button' && el.props.title === '旧表情')).toHaveLength(1);
    invokePlugin.mockClear();
    const form = findElements(mounted.tree, (el) => el.type === 'form')[0]!;
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} });
    await mounted.settle(env);
    expect(pluginSaveConfig).toHaveBeenCalledTimes(1);
    expect(invokePlugin.mock.calls.map(([arg]) => arg.method).sort())
      .toEqual(['listIndexedStickers', 'listStickers']);
    expect(extractNodeText(mounted.tree)).toContain('配置已保存，扫描到 1 张表情');
    expect(findElements(mounted.tree, (el) => el.type === 'button' && el.props.title === '旧表情')).toHaveLength(0);
    expect(findElements(mounted.tree, (el) => el.type === 'button' && el.props.title === '新表情')).toHaveLength(1);
  });


  it('表情保存重扫携带跳过摘要；若重扫失败，后续手动刷新不误报保存提示', async () => {
    const plugin: PluginSummary = {
      manifest: {
        schemaVersion: 1, id: 'sticker-pack', name: '表情包', version: '1.0.0', kind: 'capability',
        description: '测试表情包',
        configSchema: [{ key: 'stickerDir', label: '表情目录', type: 'string', defaultValue: 'F:/stickers' }],
        uiSlots: [{ slot: 'settings.page', id: 'config', title: '表情配置', uiKind: 'config-form' }],
      },
      dir: 'F:/plugins/sticker-pack', enabled: true, loadError: null, scope: 'builtin', trustState: 'builtin',
    };
    const snapshot = { values: { stickerDir: 'F:/stickers' }, secretKeysSet: [] };
    let mode: 'skip-summary' | 'fail' | 'manual-ok' | 'partial-unavailable' | 'hardlink-skipped' = 'skip-summary';
    const invokePlugin = vi.fn(async (): Promise<{
      configured: boolean;
      directoryKey?: string;
      entries: Array<{ id: string; label: string; fileName: string; tags: string[]; pack: string }>;
      diagnostics?: { matched: number; skippedDepth?: number; skippedSize?: number; skippedUnavailable?: number; skippedHardlink?: number };
    }> => {
      if (mode === 'fail') throw new Error('索引读取失败');
      const item = { id: 'a.png', label: 'A', fileName: 'a.png', tags: [], pack: 'test' };
      if (mode === 'hardlink-skipped') {
        return {
          configured: true,
          directoryKey: 'dir-key-1',
          entries: [item],
          diagnostics: { matched: 1, skippedHardlink: 2, skippedUnavailable: 0 },
        };
      }
      if (mode === 'partial-unavailable') {
        const preserved = { id: 'b.png', label: 'B', fileName: 'b.png', tags: ['旧签'], pack: 'test' };
        return {
          configured: true,
          directoryKey: 'dir-key-1',
          entries: [item, preserved],
          diagnostics: { matched: 1, skippedUnavailable: 1 },
        };
      }
      return {
        configured: true,
        directoryKey: 'dir-key-1',
        entries: [item],
        diagnostics: { matched: 1, skippedDepth: 1, skippedSize: 2 },
      };
    });
    const env = new FakeBrowserEnv({
      pluginGetConfig: async () => snapshot,
      pluginSaveConfig: async () => snapshot,
      invokePlugin,
    });
    browserFixture.activeEnv = env;
    const onError = vi.fn();
    const mounted = mountReactTree(
      <>
        <PluginSlotRenderer plugins={[plugin]} slot="settings.page" onConfigSaved={notifyPluginConfigSaved} />
        <StickerManagementPanel onError={onError} />
      </>,
    );
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);

    const form = findElements(mounted.tree, (el) => el.type === 'form')[0]!;
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('配置已保存，扫描到 1 张表情（跳过 1 个超深目录和2 个超限文件）。');

    const expandStickerRow = async () => {
      const row = findElements(mounted.tree, (el) => el.type === 'button' && String(el.props['aria-label'] ?? '').startsWith('展开')).at(0)!;
      await (row.props.onClick as () => void)();
      await mounted.settle(env);
    };
    await expandStickerRow();
    const tagBtn = findElements(mounted.tree, (el) => el.type === 'button' && extractNodeText(el).trim() === '保存标签')[0]!;
    await (tagBtn.props.onClick as () => void)();
    await mounted.settle(env);
    expect(invokePlugin).toHaveBeenCalledWith(expect.objectContaining({
      method: 'updateStickerTags',
      args: expect.objectContaining({ id: 'a.png', expectedDirectoryKey: 'dir-key-1' }),
    }));

    mode = 'fail';
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} });
    await mounted.settle(env);
    expect(onError).toHaveBeenCalledWith('索引读取失败');
    expect(extractNodeText(mounted.tree)).not.toContain('配置已保存，扫描到');

    mode = 'manual-ok';
    const refreshBtn = findElements(mounted.tree, (el) => el.type === 'button' && extractNodeText(el).includes('刷新索引'))[0]!;
    (refreshBtn.props.onClick as () => void)();
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('表情标签（1 张）');
    expect(extractNodeText(mounted.tree)).not.toContain('配置已保存，扫描到');

    mode = 'partial-unavailable';
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('配置已保存，扫描到 1 张表情（跳过 1 个暂不可读（已保留原有标签））。');
    expect(extractNodeText(mounted.tree)).not.toContain('扫描到 2 张表情');

    mode = 'hardlink-skipped';
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('配置已保存，扫描到 1 张表情（跳过 2 个硬链接文件）。');
    expect(extractNodeText(mounted.tree)).not.toContain('已保留原有标签');

    invokePlugin.mockImplementationOnce(async () => ({
      configured: true,
      entries: [{ id: 'no-key.png', label: 'NoKey', fileName: 'no-key.png', tags: [], pack: 'test' }],
    }));
    (refreshBtn.props.onClick as () => void)();
    await mounted.settle(env);
    invokePlugin.mockClear();
    onError.mockClear();
    await expandStickerRow();
    const tagBtnNoKey = findElements(mounted.tree, (el) => el.type === 'button' && extractNodeText(el).trim() === '保存标签')[0]!;
    await (tagBtnNoKey.props.onClick as () => void)();
    expect(invokePlugin).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith('表情目录索引尚未就绪，请先刷新索引后再保存标签。');
  });


  it('定时任务同时保护重复提交和每个任务自己的执行请求', async () => {
    const task: PersonalScheduleTask = {
      id: 'a', name: '任务 A', enabled: true, projectId: null, workspaceRoot: null, prompt: '检查',
      providerId: null, modelId: null, permissionMode: 'ask', schedule: { kind: 'daily', timeOfDay: '09:00' },
      lastRunAt: null, nextRunAt: null, lastStatus: 'idle', lastSessionId: null, lastError: null,
      createdAt: '2026-11-28', updatedAt: '2026-11-28',
    };
    const overview = { tasks: [task, { ...task, id: 'b', name: '任务 B' }], runs: [] };
    const save = Promise.withResolvers<void>();
    const run = Promise.withResolvers<{ status: string }>();
    const scheduleSave = vi.fn(() => save.promise);
    const scheduleRunNow = vi.fn((_input: { id: string }) => run.promise);
    const env = new FakeBrowserEnv({ scheduleSave, scheduleRunNow, scheduleList: async () => overview });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(<ScheduledTasksPane initialOverview={overview} />);
    activeUnmounts.push(() => mounted.unmount());
    const buttons = (text: string) => findElements(mounted.tree, (el) =>
      el.type === 'button' && extractNodeText(el).trim() === text);
    (buttons('创建定时任务')[0]!.props.onClick as () => void)();
    for (const id of ['schedule-name-input', 'schedule-prompt-input']) {
      const field = findElements(mounted.tree, (el) => el.props.id === id)[0]!;
      (field.props.onChange as (event: unknown) => void)({ target: { value: '测试内容' } });
    }
    const submit = findElements(mounted.tree, (el) => el.type === 'form')[0]!.props.onSubmit as (event: unknown) => void;
    submit({ preventDefault() {} });
    submit({ preventDefault() {} });
    expect(scheduleSave).toHaveBeenCalledTimes(1);
    expect(findElements(mounted.tree, (el) => el.type === 'button' && el.props.type === 'submit')[0]?.props.disabled).toBe(true);
    save.resolve();
    await mounted.settle(env);

    const [runA, runB] = buttons('立即执行').map((element) => element.props.onClick as () => void);
    runA!();
    runB!();
    runA!();
    expect(scheduleRunNow.mock.calls).toEqual([[{ id: 'a' }], [{ id: 'b' }]]);
    run.resolve({ status: 'completed' });
    await mounted.settle(env);
    (buttons('立即执行')[0]!.props.onClick as () => void)();
    expect(scheduleRunNow).toHaveBeenCalledTimes(3);
    await mounted.settle(env);
  });


  it('模板按钮从一键启用切到已启用，停用后只恢复原记录', async () => {
    const template: HookTemplate = {
      id: 'template', name: '模板样例', description: '测试', event: 'TurnStart',
      kind: 'prompt', matcher: null, command: null, prompt: '测试', timeoutMs: 5000,
    };
    const entry: HookEntry = {
      id: 'global-hook', name: template.name, description: template.description, templateId: template.id,
      event: template.event, kind: 'prompt', matcher: null, command: null, prompt: '测试', timeoutMs: 5000,
      source: 'global', sourceLabel: '全局配置', filePath: 'hooks.json', enabled: true,
      readonly: false, trustStatus: 'trusted', fileHash: null,
    };
    let globalHook: HookEntry | undefined;
    const overview = () => ({
      hooks: [{ ...entry, id: 'project-hook', source: 'project' }, ...(globalHook ? [globalHook] : [])],
      templates: [template], recentLogs: [], projectTrustFiles: [],
      config: { ...DEFAULT_HOOKS_CONFIG, disabledHookIds: globalHook?.enabled === false ? [entry.id] : [] },
    });
    const hookSave = vi.fn(async () => (globalHook = entry));
    const hookUpdateConfig = vi.fn(async (patch: { disabledHookIds: string[] }) => {
      globalHook = { ...entry, enabled: !patch.disabledHookIds.includes(entry.id) };
      return overview();
    });
    const env = new FakeBrowserEnv({ hookListOverview: async () => overview(), hookSave, hookUpdateConfig });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(<HooksSettingsPane />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    const button = (text: string, partial = false) => findElements(mounted.tree, (el) => {
      if (el.type !== 'button') return false;
      const label = extractNodeText(el).trim();
      return partial ? label.includes(text) : label === text;
    })[0]!;
    (button('常用模板', true).props.onClick as () => void)();
    (button('一键启用').props.onClick as () => void)();
    await mounted.settle(env);
    expect(button('已启用').props.disabled).toBe(true);
    await hookUpdateConfig({ disabledHookIds: [entry.id] });
    mounted.update(<HooksSettingsPane workspaceRoot="F:/repo" />);
    await mounted.settle(env);
    (button('重新启用').props.onClick as () => void)();
    await mounted.settle(env);
    expect(button('已启用').props.disabled).toBe(true);
    expect(hookSave).toHaveBeenCalledTimes(1);
    expect(hookUpdateConfig).toHaveBeenLastCalledWith({ disabledHookIds: [], workspaceRoot: 'F:/repo' });
  });

  it('钩子列表搜索时新建草稿不会被首项自动选中抢走，取消后回到原列表', async () => {
    const entry: HookEntry = {
      id: 'existing-hook', name: '已有钩子', description: '', event: 'TurnStart',
      kind: 'prompt', matcher: null, command: null, prompt: '检查', timeoutMs: 5000,
      source: 'global', sourceLabel: '全局配置', filePath: 'hooks.json', enabled: true,
      readonly: false, trustStatus: 'trusted', fileHash: null,
    };
    const env = new FakeBrowserEnv({
      hookListOverview: async () => ({
        hooks: [entry], templates: [], recentLogs: [], projectTrustFiles: [], config: DEFAULT_HOOKS_CONFIG,
      }),
    });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(<HooksSettingsPane />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);
    const byLabel = (label: string) => findElements(mounted.tree, el =>
      el.type === 'button' && extractNodeText(el).trim() === label)[0];
    const selectedRow = () => findElements(mounted.tree, el =>
      el.props['data-master-item'] === entry.id && el.props['aria-current'] === 'true')[0];
    expect(selectedRow()).toBeDefined();
    const [search] = findElements(mounted.tree, el => el.type === 'input' && el.props.type === 'search');
    expect(search).toBeDefined();
    (search!.props.onChange as (event: { currentTarget: { value: string } }) => void)({ currentTarget: { value: entry.name } });
    const create = byLabel('新建钩子');
    expect(create).toBeDefined();
    (create!.props.onClick as () => void)();
    await mounted.settle(env);
    const editorInputs = () => findElements(mounted.tree, el => el.type === 'input' && el.props['aria-label'] === '钩子名称');
    expect(editorInputs()).toHaveLength(1);
    const back = byLabel('返回钩子');
    expect(back).toBeDefined();
    (back!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(editorInputs()).toHaveLength(0);
    expect(selectedRow()).toBeDefined();
  });
});

describe('定时任务主舞台与操作回归', () => {
  const baseTask: PersonalScheduleTask = {
    id: 'a', name: '任务 A', enabled: true, projectId: null, workspaceRoot: null, prompt: '检查构建',
    providerId: null, modelId: null, permissionMode: 'ask', schedule: { kind: 'daily', timeOfDay: '09:00' },
    lastRunAt: '2026-11-28T01:00:00.000Z', nextRunAt: '2026-11-30T01:00:00.000Z', lastStatus: 'idle',
    lastSessionId: null, lastError: null, createdAt: '2026-11-28', updatedAt: '2026-11-28',
  };

  function mountPane(overrides?: {
    tasks?: PersonalScheduleTask[];
    runs?: NonNullable<React.ComponentProps<typeof ScheduledTasksPane>['initialOverview']>['runs'];
    bridge?: Record<string, unknown>;
    props?: Partial<React.ComponentProps<typeof ScheduledTasksPane>>;
  }) {
    const overview = { tasks: overrides?.tasks ?? [
      baseTask,
      { ...baseTask, id: 'b', name: '任务 B', enabled: false, lastStatus: 'completed' as const },
      { ...baseTask, id: 'c', name: '任务 C', lastStatus: 'failed' as const, lastError: '端点不可达' },
    ], runs: overrides?.runs ?? [] };
    const env = new FakeBrowserEnv({ scheduleList: async () => overview, ...overrides?.bridge });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(<ScheduledTasksPane initialOverview={overview} {...overrides?.props} />);
    activeUnmounts.push(() => mounted.unmount());
    return { env, mounted, overview };
  }

  const cards = (tree: React.ReactNode) => findElements(tree, (el) => el.props['data-schedule-task-card'] === '');
  const filterButton = (tree: React.ReactNode, label: string) => findElements(tree, (el) =>
    el.type === 'button' && el.props['aria-pressed'] !== undefined && extractNodeText(el).trim() === label)[0]!;
  const recentRunsToggle = (tree: React.ReactNode) => findElements(tree, (el) =>
    el.type === 'button' && extractNodeText(el).startsWith('最近执行记录'))[0]!;
  const openDeleteDialog = (tree: React.ReactNode) => {
    const remove = findElements(tree, (el) =>
      el.type === 'button' && el.props['aria-label'] === '删除定时任务 任务 A')[0]!;
    (remove.props.onClick as (event: unknown) => void)({ currentTarget: { isConnected: true } });
  };

  it('四态筛选按任务自身生命周期过滤，运行中优先于停用态', async () => {
    const { mounted } = mountPane({
      tasks: [
        baseTask,
        { ...baseTask, id: 'b', name: '任务 B', enabled: false, lastStatus: 'completed' },
        { ...baseTask, id: 'c', name: '任务 C', lastStatus: 'failed' },
        // 前提校准：停用但仍在执行的任务必须留在「进行中」，不能落进「已完成」。
        { ...baseTask, id: 'd', name: '任务 D', enabled: false, lastStatus: 'running' },
        { ...baseTask, id: 'e', name: '暂停未跑', enabled: false },
        { ...baseTask, id: 'f', name: '成功后仍排程', lastStatus: 'completed' },
      ],
    });
    await mounted.settle(browserFixture.activeEnv!);
    expect(cards(mounted.tree).map((el) => el.props['data-schedule-lifecycle'])).toEqual([
      'inProgress', 'completed', 'failed', 'inProgress', 'inProgress', 'inProgress',
    ]);
    (filterButton(mounted.tree, '失败').props.onClick as () => void)();
    expect(cards(mounted.tree).map((el) => extractNodeText(el))).toHaveLength(1);
    expect(extractNodeText(cards(mounted.tree)[0])).toContain('任务 C');
    (filterButton(mounted.tree, '已完成').props.onClick as () => void)();
    expect(cards(mounted.tree)).toHaveLength(1);
    expect(extractNodeText(cards(mounted.tree)[0])).toContain('任务 B');
    (filterButton(mounted.tree, '进行中').props.onClick as () => void)();
    expect(cards(mounted.tree).map((el) => extractNodeText(el)).join()).toMatch(/任务 D.*执行中.*暂停未跑.*已暂停.*成功后仍排程/);
    (filterButton(mounted.tree, '全部').props.onClick as () => void)();
    expect(cards(mounted.tree)).toHaveLength(6);
  });

  it('卡片按任务统计已保留的执行记录，包含失败执行且不串入其他任务', async () => {
    const run = {
      id: 'run1', taskId: 'a', taskName: '任务 A', sessionId: null, trigger: 'manual' as const,
      status: 'completed' as const, startedAt: baseTask.createdAt, finishedAt: baseTask.updatedAt,
      summary: null, error: null,
    };
    const { mounted } = mountPane({ runs: [
      run, { ...run, id: 'run2', status: 'failed' },
      { ...run, id: 'run3', taskId: 'c', taskName: '任务 C' },
    ] });
    await mounted.settle(browserFixture.activeEnv!);
    expect(cards(mounted.tree).map((card) => extractNodeText(card))).toEqual([
      expect.stringContaining('执行 2 次'), expect.stringContaining('执行 0 次'), expect.stringContaining('执行 1 次'),
    ]);
  });

  it('最近执行记录默认收起，展开后按记录打开对应产物会话', async () => {
    const olderRun: PersonalScheduleRun = {
      id: 'earlier', taskId: 'a', taskName: baseTask.name, sessionId: 'artifact-session', trigger: 'manual',
      status: 'completed', startedAt: '2026-11-28T01:00:00.000Z', finishedAt: '2026-11-28T01:01:00.000Z',
      summary: '构建与测试通过', error: null,
    };
    const recentFailure: PersonalScheduleRun = {
      ...olderRun, id: 'latest', sessionId: null, status: 'failed', trigger: 'schedule',
      startedAt: '2026-11-29T01:00:00.000Z', finishedAt: '2026-11-29T01:01:00.000Z',
      summary: null, error: '运行环境不可用',
    };
    const onOpenSession = vi.fn(async () => undefined);
    const { mounted, env } = mountPane({ runs: [recentFailure, olderRun], props: { onOpenSession } });
    await mounted.settle(env);
    const toggle = () => recentRunsToggle(mounted.tree);
    const artifactButtons = () => findElements(mounted.tree, (el) =>
      el.type === 'button' && extractNodeText(el).trim() === '打开产物会话');
    const records = () => findElements(mounted.tree, (el) => el.props.id === toggle().props['aria-controls'])[0]!;

    expect(extractNodeText(toggle())).toContain('最近执行记录（2）');
    expect(extractNodeText(toggle())).toContain('最近一次 · 失败');
    expect(toggle().props['aria-expanded']).toBe(false);
    expect(records().props).toMatchObject({ 'data-expanded': false, inert: true });
    expect(artifactButtons()).toHaveLength(1);
    (toggle().props.onClick as () => void)();
    expect(toggle().props['aria-expanded']).toBe(true);
    expect(records().props['data-expanded']).toBe(true);
    expect(records().props.inert).toBeUndefined();
    expect(extractNodeText(records())).toContain('构建与测试通过');
    expect(extractNodeText(records())).toContain('运行环境不可用');
    const diagnostic = findElements(records(), (el) => el.props.children === recentFailure.error)[0];
    expect(String(diagnostic?.props.className).split(/\s+/)).toContain('select-text');
    expect(artifactButtons()).toHaveLength(1);
    expect(onOpenSession).not.toHaveBeenCalled();
    (artifactButtons()[0]!.props.onClick as () => void)();
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith('artifact-session');
    (toggle().props.onClick as () => void)();
    expect(toggle().props['aria-expanded']).toBe(false);
    expect(records().props.inert).toBe(true);
    expect(artifactButtons()).toHaveLength(1);
  });

  it('刷新失败可重试，较早的列表响应不能覆盖启停后的新状态', async () => {
    const overview = { tasks: [baseTask], runs: [] };
    const stale = Promise.withResolvers<typeof overview>();
    const scheduleList = vi.fn()
      .mockRejectedValueOnce(new Error('读取暂不可用'))
      .mockResolvedValueOnce(overview)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ tasks: [{ ...baseTask, enabled: false }], runs: [] });
    const scheduleToggle = vi.fn(async () => ({ ...baseTask, enabled: false }));
    const { mounted, env } = mountPane({ props: { initialOverview: undefined }, bridge: { scheduleList, scheduleToggle } });
    const refresh = () => (findElements(mounted.tree, (el) =>
      el.type === 'button' && el.props.title === '刷新定时任务')[0]!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('刷新定时任务列表失败：读取暂不可用');
    expect(extractNodeText(mounted.tree)).not.toContain('还没有定时任务');
    refresh();
    await mounted.settle(env);
    expect(cards(mounted.tree).map((card) => extractNodeText(card))).toEqual([expect.stringContaining('进行中')]);
    refresh();
    expect(extractNodeText(mounted.tree)).toContain('刷新中');
    const toggle = findElements(mounted.tree, (el) => el.props.role === 'switch')[0]!;
    (toggle.props.onClick as () => void)();
    expect(scheduleToggle).toHaveBeenCalledWith({ id: 'a', enabled: false });
    await mounted.settle(env);
    expect(cards(mounted.tree).map((card) => extractNodeText(card))).toEqual([expect.stringContaining('已暂停')]);
    stale.resolve({ ...overview, tasks: [{ ...baseTask, name: '过期列表' }] });
    await mounted.settle(env);
    expect(scheduleList).toHaveBeenCalledTimes(4);
    expect(cards(mounted.tree).map((card) => extractNodeText(card))).toEqual([
      expect.stringMatching(/任务 A.*已暂停/),
    ]);
  });

  it('两张卡并行启停时，各自保留请求锁直到对应请求完成', async () => {
    const second = Promise.withResolvers<void>();
    const overview = { tasks: [baseTask, { ...baseTask, id: 'b', name: '任务 B' }], runs: [] };
    const scheduleToggle = vi.fn(({ id }: { id: string }) => id === 'a' ? Promise.resolve() : second.promise);
    const { mounted, env } = mountPane({
      tasks: overview.tasks,
      bridge: { scheduleToggle, scheduleList: async () => overview },
    });
    const switches = () => findElements(mounted.tree, (el) => el.props.role === 'switch');
    const [toggleA, toggleB] = switches().map((button) => button.props.onClick as () => void);
    toggleA!();
    toggleB!();
    await mounted.settle(env);
    expect(switches().map((button) => button.props.disabled)).toEqual([false, true]);
    toggleB!();
    expect(scheduleToggle.mock.calls).toEqual([[{ id: 'a', enabled: false }], [{ id: 'b', enabled: false }]]);
    second.resolve();
    await mounted.settle(env);
    expect(switches().map((button) => button.props.disabled)).toEqual([false, false]);
  });

  it('手动重试期间在进行中筛选显示执行中，已由宿主执行的任务不能重复运行', async () => {
    const run = Promise.withResolvers<{ status: string }>();
    const scheduleRunNow = vi.fn(() => run.promise);
    const scheduleList = vi.fn(async () => ({ tasks: [{ ...baseTask, id: 'b', name: '宿主正在运行', lastStatus: 'running' }], runs: [] }));
    const { mounted, env } = mountPane({
      tasks: [
        { ...baseTask, lastStatus: 'failed', lastError: '端点不可达' },
        { ...baseTask, id: 'b', name: '宿主正在运行', lastStatus: 'running' },
      ],
      bridge: { scheduleRunNow, scheduleList },
    });
    const runButtons = () => findElements(mounted.tree, (el) => el.type === 'button' && extractNodeText(el).trim() === '立即执行');
    expect(runButtons().map((el) => el.props.disabled)).toEqual([false, true]);
    (runButtons()[0]!.props.onClick as () => void)();
    expect(scheduleRunNow).toHaveBeenCalledExactlyOnceWith({ id: 'a' });
    (filterButton(mounted.tree, '进行中').props.onClick as () => void)();
    expect(cards(mounted.tree).map((card) => extractNodeText(card))).toEqual([
      expect.stringMatching(/任务 A.*执行中/), expect.stringMatching(/宿主正在运行.*执行中/),
    ]);
    run.resolve({ status: 'completed' });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('任务「任务 A」已执行完成');
  });

  it('筛选无结果时给出空态而不是空白，并保留其余任务', async () => {
    const { mounted } = mountPane({ tasks: [baseTask] });
    await mounted.settle(browserFixture.activeEnv!);
    (filterButton(mounted.tree, '失败').props.onClick as () => void)();
    expect(cards(mounted.tree)).toHaveLength(0);
    expect(extractNodeText(mounted.tree)).toContain('没有符合条件的任务');
    // 成对断言：空态不代表数据被清掉，切回全部仍能拿到原任务。
    (filterButton(mounted.tree, '全部').props.onClick as () => void)();
    expect(cards(mounted.tree)).toHaveLength(1);
  });

  it('模板卡只预填表单，不直接保存；频次与提示词进入对应字段', async () => {
    const scheduleSave = vi.fn(async () => undefined);
    const { mounted } = mountPane({ tasks: [], bridge: { scheduleSave } });
    await mounted.settle(browserFixture.activeEnv!);
    const template = findElements(mounted.tree, (el) => el.props['data-schedule-template'] === 'weekday-build-watch')[0]!;
    (template.props.onClick as () => void)();
    expect(scheduleSave).not.toHaveBeenCalled();
    const name = findElements(mounted.tree, (el) => el.props.id === 'schedule-name-input')[0]!;
    const prompt = findElements(mounted.tree, (el) => el.props.id === 'schedule-prompt-input')[0]!;
    const kind = findElements(mounted.tree, (el) => el.props['aria-label'] === '调度方式')[0]!;
    expect(name.props.value).toBe('工作日构建巡检');
    expect(prompt.props.value).toContain('构建与测试结果');
    expect(kind.props.title).toBe('每周');
    expect(findElements(mounted.tree, (el) => el.props.id === 'schedule-time-input')[0]!.props.value).toBe('09:30');
    const interval = findElements(mounted.tree, (el) => el.props['data-schedule-template'] === 'hourly-tidy')[0]!;
    (interval.props.onClick as () => void)();
    expect(findElements(mounted.tree, (el) => el.props['aria-label'] === '调度方式')[0]!.props.title).toBe('固定间隔');
    expect(findElements(mounted.tree, (el) => el.props.id === 'schedule-time-input')).toHaveLength(0);
    expect(scheduleSave).not.toHaveBeenCalled();
    const submit = findElements(mounted.tree, (el) => el.type === 'form')[0]!.props.onSubmit as (event: unknown) => void;
    submit({ preventDefault() {} });
    expect(scheduleSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: '定时整理临时产物', schedule: { kind: 'interval', intervalMinutes: 60 },
    }));
    await mounted.settle(browserFixture.activeEnv!);
  });

  it('周模板缺少重复日时显示并保存周一', async () => {
    const scheduleSave = vi.fn(async () => undefined);
    const { mounted, env } = mountPane({ tasks: [], bridge: { scheduleSave }, props: { templates: [{
      id: 'weekly-without-days', title: '每周检查', description: '检查', prompt: '每周检查',
      schedule: { kind: 'weekly', timeOfDay: '14:00', daysOfWeek: [] }, icon: 'report',
    }] } });
    const template = findElements(mounted.tree, (el) => el.props['data-schedule-template'] === 'weekly-without-days')[0]!;
    (template.props.onClick as () => void)();
    const monday = findElements(mounted.tree, (el) => el.type === 'button' && extractNodeText(el).trim() === '周一')[0]!;
    expect(monday.props['aria-pressed']).toBe(true);
    expect(scheduleSave).not.toHaveBeenCalled();
    const submit = findElements(mounted.tree, (el) => el.type === 'form')[0]!.props.onSubmit as (event: unknown) => void;
    submit({ preventDefault() {} });
    expect(scheduleSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      schedule: { kind: 'weekly', timeOfDay: '14:00', daysOfWeek: [1] },
    }));
    await mounted.settle(env);
  });

  it('模板列表为空时显示不可用提示；无任务时保留创建入口和可展开的空记录', async () => {
    const { mounted } = mountPane({ tasks: [], props: { templates: [] } });
    await mounted.settle(browserFixture.activeEnv!);
    expect(extractNodeText(mounted.tree)).toContain('暂无可用模板');
    expect(extractNodeText(mounted.tree)).toContain('还没有定时任务');
    expect(findElements(mounted.tree, (el) => el.props['data-schedule-empty-state'] === '')).toHaveLength(1);
    expect(findElements(mounted.tree, (el) =>
      el.type === 'button' && extractNodeText(el).trim() === '创建定时任务')).toHaveLength(1);
    const toggle = recentRunsToggle(mounted.tree);
    expect(extractNodeText(toggle)).toBe('最近执行记录（0）');
    expect(toggle.props['aria-expanded']).toBe(false);
    (toggle.props.onClick as () => void)();
    expect(extractNodeText(mounted.tree)).toContain('暂无执行记录。');
  });

  it('定时任务在主舞台内滚动，Esc 收起表单并让位给删除对话框', async () => {
    const tasks = Array.from({ length: 9 }, (_, index) => index === 0
      ? baseTask
      : { ...baseTask, id: `task-${index}`, name: `任务 ${index}` });
    const onKeepAwakeChange = vi.fn(async () => true);
    const scheduleList = vi.fn(async () => ({ tasks, runs: [], keepAwakeActive: true }));
    const { mounted, env, overview } = mountPane({
      tasks,
      props: { keepAwake: false, onKeepAwakeChange },
      bridge: { scheduleList },
    });
    await mounted.settle(env);
    const pane = () => findElements(mounted.tree, (el) => el.props['data-scheduled-tasks-pane'] === '')[0]!;
    const stageClasses = String(pane().props.className).trim().split(/\s+/);
    expect(stageClasses).toEqual(expect.arrayContaining(['min-h-0', 'flex-1', 'max-w-[1280px]', 'overflow-y-auto', 'thin-scrollbar']));
    expect(stageClasses).toContain('mx-auto');
    expect(stageClasses).not.toContain('fixed');
    expect(pane().props.role).toBeUndefined();
    expect(pane().props['aria-modal']).toBeUndefined();
    expect(findElements(pane(), (el) => el.type === 'h2' && el.props.id === pane().props['aria-labelledby'])).toHaveLength(1);
    const stageText = extractNodeText(pane());
    expect(stageText).not.toContain('返回工作区');
    expect(stageText).toMatch(/定时任务.*刷新.*创建定时任务.*全部.*进行中.*已完成.*失败.*运行时保持电脑唤醒.*已创建任务.*定时任务模板.*最近执行记录/);
    const [taskGrid] = findElements(pane(), (el) => el.props['data-schedule-task-grid'] === '');
    expect(String(taskGrid?.props.className)).toContain('/schedules:grid-cols-2');
    expect(String(taskGrid?.props.className)).not.toContain('overflow-y-auto');
    expect(cards(pane())).toHaveLength(9);
    const [templates] = findElements(pane(), (el) => el.props['data-schedule-templates'] === '');
    expect(String(templates?.props.className)).toContain('border-t');
    expect(findElements(templates, (el) => el.props['data-schedule-template'] !== undefined)).toHaveLength(4);
    expect(findElements(templates, (el) => String(el.props.className).includes('/schedules:grid-cols-2'))).toHaveLength(1);
    const wakeSwitch = findElements(pane(), (el) =>
      el.props.role === 'switch' && el.props['aria-label'] === '运行时保持电脑唤醒')[0]!;
    expect(wakeSwitch.props['aria-checked']).toBe(false);
    (wakeSwitch.props.onClick as () => void)();
    await mounted.settle(env);
    expect(onKeepAwakeChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(scheduleList).toHaveBeenCalledTimes(1);
    expect(extractNodeText(pane())).toContain('电脑正在保持唤醒');

    const keyDown = (key: string, isComposing = false) => {
      const event = { key, nativeEvent: { isComposing }, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      (pane().props.onKeyDown as (event: unknown) => void)(event);
      return event;
    };
    const forms = () => findElements(pane(), (el) => el.type === 'form');
    expect(keyDown('Escape').preventDefault).not.toHaveBeenCalled();
    const create = findElements(pane(), (el) =>
      el.type === 'button' && extractNodeText(el).trim() === '创建定时任务')[0]!;
    (create.props.onClick as () => void)();
    expect(forms()).toHaveLength(1);
    expect(keyDown('Tab').preventDefault).not.toHaveBeenCalled();
    expect(keyDown('Escape', true).preventDefault).not.toHaveBeenCalled();
    expect(forms()).toHaveLength(1);

    openDeleteDialog(mounted.tree);
    expect(extractNodeText(pane())).toContain('删除定时任务「任务 A」？');
    expect(keyDown('Escape').preventDefault).not.toHaveBeenCalled();
    expect(forms()).toHaveLength(1);
    const [cancelDelete] = findElements(pane(), (el) =>
      el.type === 'button' && el.props['aria-label'] === '关闭对话框');
    (cancelDelete!.props.onClick as () => void)();
    expect(extractNodeText(pane())).not.toContain('删除定时任务「任务 A」？');
    // 同一个按键在没有删除对话框时必须真正收起表单。
    expect(keyDown('Escape').preventDefault).toHaveBeenCalledTimes(1);
    expect(forms()).toHaveLength(0);
    expect(cards(pane())).toHaveLength(9);
    expect(keyDown('Escape').preventDefault).not.toHaveBeenCalled();

    mounted.update(<ScheduledTasksPane initialOverview={overview} surface="embedded" />);
    expect(String(pane().props.className)).not.toContain('overflow-y-auto');
    expect(cards(pane())).toHaveLength(9);
  });

  it('目标已删除时提示刷新，不再只显示原始错误', async () => {
    const scheduleDelete = vi.fn().mockResolvedValueOnce({ deleted: false }).mockResolvedValueOnce({ deleted: true });
    const scheduleList = vi.fn()
      .mockResolvedValueOnce({ tasks: [baseTask], runs: [] })
      .mockResolvedValueOnce({ tasks: [], runs: [] });
    const { mounted } = mountPane({ bridge: { scheduleDelete, scheduleList } });
    await mounted.settle(browserFixture.activeEnv!);
    const deleteTask = () => {
      openDeleteDialog(mounted.tree);
      const confirm = findElements(mounted.tree, (el) => el.type === 'button' && extractNodeText(el).trim() === '确认删除')[0]!;
      (confirm.props.onClick as () => void)();
    };
    deleteTask();
    await mounted.settle(browserFixture.activeEnv!);
    expect(scheduleDelete).toHaveBeenCalledWith({ id: 'a' });
    expect(extractNodeText(mounted.tree)).toContain('删除定时任务失败：任务不存在或已被删除，请刷新列表。');
    expect(extractNodeText(mounted.tree)).not.toContain('已删除定时任务「任务 A」');
    expect(scheduleList).not.toHaveBeenCalled();
    const refresh = findElements(mounted.tree, (el) => el.type === 'button' && el.props.title === '刷新定时任务')[0]!;
    (refresh.props.onClick as () => void)();
    await mounted.settle(browserFixture.activeEnv!);
    expect(scheduleList).toHaveBeenCalledTimes(1);
    expect(extractNodeText(mounted.tree)).not.toContain('请刷新列表');
    deleteTask();
    await mounted.settle(browserFixture.activeEnv!);
    expect(scheduleDelete).toHaveBeenCalledTimes(2);
    expect(scheduleList).toHaveBeenCalledTimes(2);
    expect(extractNodeText(mounted.tree)).toContain('已删除定时任务「任务 A」');
    expect(cards(mounted.tree)).toHaveLength(0);
  });

  it('找不到所绑项目的执行错误保留根因，找不到定时任务才提示刷新任务列表', async () => {
    const scheduleRunNow = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('定时任务绑定的项目不存在或目录不可访问'), { code: 'VALIDATION_ERROR' }))
      .mockRejectedValueOnce(Object.assign(new Error('未找到 PersonalScheduleTask：a'), { code: 'NOT_FOUND' }));
    const { mounted, env } = mountPane({ bridge: { scheduleRunNow } });
    const run = () => {
      const button = findElements(mounted.tree, (el) => el.type === 'button' && extractNodeText(el).trim() === '立即执行')[0]!;
      (button.props.onClick as () => void)();
    };
    run();
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('立即执行失败：定时任务绑定的项目不存在或目录不可访问');
    run();
    await mounted.settle(env);
    expect(scheduleRunNow.mock.calls).toEqual([[{ id: 'a' }], [{ id: 'a' }]]);
    expect(extractNodeText(mounted.tree)).toContain('立即执行失败：任务不存在或已被删除，请刷新列表。');
  });
});
