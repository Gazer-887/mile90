import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  activeUnmounts,
  browserFixture,
  extractNodeText,
  FakeBrowserEnv,
  findElements,
  mountReactTree,
} from './plan18-stage2-ui-harness';
import { MasterDetailLayout } from '../../src/renderer/src/components/settings/MasterDetailLayout';
import { ModelRouteGroupDetailPane } from '../../src/renderer/src/components/settings/ModelRouteGroupDetailPane';
import { SubagentSettingsPane } from '../../src/renderer/src/components/settings/SubagentSettingsPane';
import { TeamSettingsPane } from '../../src/renderer/src/components/settings/sections/TeamSettingsPane';
import type { ModelRouteGroup, ProviderConfigPublic, SubagentProfile, Team, TeamStatus } from '@shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import modelSettingsSource from '../../src/renderer/src/components/settings/ModelSettingsPane.tsx?raw';

const provider: ProviderConfigPublic = {
  id: 'provider',
  name: '测试供应商',
  protocol: 'openai-compatible',
  baseUrl: 'https://example.invalid/v1',
  defaultModelId: '主模型',
  models: ['主模型', '备用模型'],
  hasApiKey: true,
  updatedAt: '',
};

const group: ModelRouteGroup = {
  id: 'route',
  name: '测试路由组',
  members: [{ providerId: 'provider', modelId: '主模型' }],
  strategy: 'priority-fallback',
  cooldownSec: 180,
};

it('团队历史在运行与归档状态下使用同一套列轨，解散只在运行行显示为红字', async () => {
  const running: Team = {
    id: 'running', coordinatorSessionId: 's1', title: '正在进行的团队',
    teamReadonly: false, createdAt: '2026-12-08T00:00:00Z', archivedAt: null,
  };
  const archived: Team = {
    ...running, id: 'archived', title: '已结束的团队', archivedAt: '2026-12-09T00:00:00Z',
  };
  const env = new FakeBrowserEnv({
    teamList: async () => [running, archived],
    teamStatus: async (id: string): Promise<TeamStatus> => ({
      team: id === running.id ? running : archived,
      members: [], channels: [], boardHeadSeq: 0, memberUsage: [],
      totalUsage: {
        callCount: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
        cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0, cacheHitRate: null,
      },
    }),
  });
  browserFixture.activeEnv = env;
  const mounted = mountReactTree(<TeamSettingsPane providers={[]} initialTemplates={[]} />);
  activeUnmounts.push(mounted.unmount);
  await mounted.settle(env);

  const rows = findElements(mounted.tree, (el) => el.type === 'div'
    && String(el.props.className ?? '').includes('/team-history:grid-cols-[minmax(0,1fr)'));
  expect(rows.map(extractNodeText)).toEqual([
    expect.stringContaining(running.title), expect.stringContaining(archived.title),
  ]);
  const matches = rows.map((row) => findElements(row, (el) => el.type === 'button'
    && extractNodeText(el).includes('解散并归档')));
  expect(matches.map((row) => row.length)).toEqual([1, 0]);
  expect(matches[0][0].props.className).toContain('hover:bg-[var(--status-danger-hover-bg)]');
});

describe('MasterDetailLayout 分组清单与窄窗详情骨架', () => {
  it('分段清单渲染分组标题、行内新建入口与选中详情', () => {
    const html = renderToString(
      <MasterDetailLayout
        listLabel="测试清单"
        searchPlaceholder="搜索测试项"
        items={[]}
        sections={[
          {
            id: 'providers',
            label: '已接入供应商',
            items: [{ id: 'provider:p1', label: '供应商一', description: '主模型' }],
          },
          {
            id: 'routes',
            label: '模型路由组',
            action: <button type="button">新建路由组</button>,
            items: [{ id: 'route:r1', label: '路由组一' }],
          },
        ]}
        selectedId="route:r1"
        onSelect={() => undefined}
        renderDetail={(id) => <div>详情 {id}</div>}
      />,
    );
    expect(html).toContain('已接入供应商');
    expect(html).toContain('模型路由组');
    expect(html).toContain('新建路由组');
    expect(html).toContain('路由组一');
    expect(html).toContain('详情');
    expect(html).toContain('route:r1');
    expect(html).toContain('data-master-list');
    // R4 英文设置中栏防截断：非折叠分组头允许换行为完整标题留出空间，不得给分组标题套 truncate
    expect(html).toContain('flex-wrap');
    expect(html).not.toContain('<span class="truncate px-1">模型路由组</span>');
    expect(modelSettingsSource).toContain('listWidthClassName="min-[880px]:w-[296px]"');
  });

  it('↑/↓ 在分组清单的可见项之间移动选中', () => {
    const calls: string[] = [];
    const mounted = mountReactTree(
      <MasterDetailLayout
        listLabel="测试清单"
        searchPlaceholder="搜索测试项"
        items={[{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }]}
        selectedId="a"
        onSelect={(id) => calls.push(id)}
        renderDetail={(id) => <div>详情 {id}</div>}
      />,
    );
    activeUnmounts.push(mounted.unmount);
    const [list] = findElements(mounted.tree, (el) => el.type === 'div' && el.props['data-master-list'] !== undefined);
    expect(list).toBeDefined();
    const onKeyDown = list!.props.onKeyDown as (event: { key: string; preventDefault: () => void }) => void;
    onKeyDown({ key: 'ArrowDown', preventDefault: () => undefined });
    expect(calls).toEqual(['b']);
    onKeyDown({ key: 'ArrowUp', preventDefault: () => undefined });
    expect(calls).toEqual(['b', 'a']);
  });

  it('行尾独立开关不嵌套进列表按钮', () => {
    const html = renderToString(
      <MasterDetailLayout
        listLabel="测试清单"
        searchPlaceholder="搜索测试项"
        items={[{
          id: 'a',
          label: '甲',
          trailing: <button type="button" role="switch" aria-checked="true">启停</button>,
        }]}
        selectedId="a"
        onSelect={() => undefined}
        renderDetail={() => <div>详情</div>}
      />,
    );
    expect(html).toContain('role="switch"');
    expect(html).not.toContain('<button type="button" data-master-item="a" aria-current="true" role="switch"');
  });

  it('有条目时自动选中首项且不误显示空态文案，同时不强切窄窗进入详情页', () => {
    const selected: string[] = [];
    const mounted = mountReactTree(
      <MasterDetailLayout
        listLabel="技能清单"
        searchPlaceholder="搜索技能"
        items={[{ id: 's1', label: '技能一' }, { id: 's2', label: '技能二' }]}
        selectedId={null}
        onSelect={(id) => selected.push(id)}
        renderDetail={(id) => <div>详情 {id}</div>}
        emptyDetail={<div>暂无技能</div>}
      />,
    );
    activeUnmounts.push(mounted.unmount);
    expect(selected).toEqual(['s1']);
    const [root] = findElements(mounted.tree, (el) => el.props['data-master-detail'] !== undefined);
    expect(root!.props['data-narrow-detail']).toBe('false');
    const htmlWithItems = renderToString(
      <MasterDetailLayout
        listLabel="技能清单"
        searchPlaceholder="搜索技能"
        items={[{ id: 's1', label: '技能一' }]}
        selectedId={null}
        onSelect={() => undefined}
        renderDetail={(id) => <div>详情 {id}</div>}
        emptyDetail={<div>暂无技能</div>}
      />,
    );
    expect(htmlWithItems).not.toContain('暂无技能');
    const htmlEmpty = renderToString(
      <MasterDetailLayout
        listLabel="技能清单"
        searchPlaceholder="搜索技能"
        items={[]}
        selectedId={null}
        onSelect={() => undefined}
        renderDetail={(id) => <div>详情 {id}</div>}
        emptyDetail={<div>暂无技能</div>}
      />,
    );
    expect(htmlEmpty).toContain('暂无技能');
  });

  it('可折叠分组默认收起，点击可展开，搜索词非空时自动展开命中项', () => {
    const collapsedHtml = renderToString(
      <MasterDetailLayout
        listLabel="技能清单"
        searchPlaceholder="搜索技能"
        items={[]}
        sections={[
          { id: 'custom', label: '自建（1）', items: [{ id: 'c1', label: '自建技能' }] },
          { id: 'builtin', label: '内置（1）', items: [{ id: 'b1', label: '内置审查' }], collapsible: true, defaultCollapsed: true },
        ]}
        selectedId="c1"
        onSelect={() => undefined}
        renderDetail={(id) => <div>详情 {id}</div>}
      />,
    );
    expect(collapsedHtml).toContain('自建技能');
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain('内置审查');

    const searchingHtml = renderToString(
      <MasterDetailLayout
        listLabel="技能清单"
        searchPlaceholder="搜索技能"
        query="审查"
        items={[]}
        sections={[
          { id: 'custom', label: '自建（1）', items: [{ id: 'c1', label: '自建技能' }] },
          { id: 'builtin', label: '内置（1）', items: [{ id: 'b1', label: '内置审查' }], collapsible: true, defaultCollapsed: true },
        ]}
        selectedId="c1"
        onSelect={() => undefined}
        renderDetail={(id) => <div>详情 {id}</div>}
      />,
    );
    expect(searchingHtml).toContain('内置审查');
    expect(searchingHtml).toContain('aria-expanded="true"');
    expect(searchingHtml).toContain('data-master-item="b1" aria-current="true"');
    expect(searchingHtml.replace(/<!-- -->/g, '')).toContain('详情 b1');
  });

  it('无自建项时内置预设默认展开但点击可真折叠；筛选强展时按钮置为禁用不可误点', async () => {
    const builtinProfile: SubagentProfile = {
      assetId: 'builtin:reviewer',
      slug: 'code-reviewer',
      name: '代码审查子智能体',
      description: '审查代码质量',
      systemPrompt: '你是代码审查员',
      scope: 'global',
      filePath: '<builtin>/code-reviewer.md',
      builtin: true,
      modelId: null,
      enableWrite: false,
      enableMcp: false,
      workspaceMode: 'share',
      relationMode: 'independent',
      autoMatch: false,
      tags: ['只读'],
      updatedAt: '2026-12-08T00:00:00Z',
    };
    const env = new FakeBrowserEnv({
      subagentListProfiles: async () => [builtinProfile],
    });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(
      <SubagentSettingsPane
        settings={DEFAULT_HOST_APP_SETTINGS}
        providers={[]}
        initialProfiles={[builtinProfile]}
        onUpdateSettings={async () => true}
      />,
    );
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const findToggle = () => findElements(
      mounted.tree,
      (el) => el.type === 'button' && el.props['aria-expanded'] !== undefined && extractNodeText(el).includes('内置预设'),
    )[0];
    const findBuiltinItem = () => findElements(
      mounted.tree,
      (el) => el.props['data-master-item'] === 'builtin:reviewer',
    );

    // 只有内置项时默认展开，且未锁定，点击后应真正折叠收起。
    const toggleInitial = findToggle();
    expect(toggleInitial).toBeDefined();
    expect(toggleInitial!.props['aria-expanded']).toBe(true);
    expect(Boolean(toggleInitial!.props.disabled)).toBe(false);
    expect(findBuiltinItem()).toHaveLength(1);

    (toggleInitial!.props.onClick as () => void)();
    mounted.flush();
    expect(findToggle()!.props['aria-expanded']).toBe(false);
    expect(findBuiltinItem()).toHaveLength(0);

    // 切到筛选（只读）强制展开内置预设，按钮同步置为禁用准确反映当前不可折叠。
    const readOnlyFilterBtn = findElements(
      mounted.tree,
      (el) => el.type === 'button' && extractNodeText(el).trim() === '只读',
    )[0];
    expect(readOnlyFilterBtn).toBeDefined();
    (readOnlyFilterBtn!.props.onClick as () => void)();
    mounted.flush();

    const toggleFiltered = findToggle();
    expect(toggleFiltered!.props['aria-expanded']).toBe(true);
    expect(toggleFiltered!.props.disabled).toBe(true);
    expect(findBuiltinItem()).toHaveLength(1);
  });
});

describe('模型路由组宽幅详情', () => {
  it('渲染冷却预设、成员顺位、探活与删除入口', () => {
    const html = renderToString(
      <ModelRouteGroupDetailPane
        groups={[group]}
        group={group}
        providers={[provider]}
        modelMetadata={[]}
        onSave={async () => true}
        onSaved={() => undefined}
        onDeleted={() => undefined}
      />,
    );
    expect(html).toContain('测试路由组');
    expect(html).toContain('1 分钟');
    expect(html).toContain('3 分钟');
    expect(html).toContain('5 分钟');
    expect(html).toContain('自定义');
    expect(html).toContain('测试路由组');
    expect(html).toContain('添加成员');
    expect(html).toContain('主模型');
    expect(html).toContain('删除');
  });

  it('ModelSettingsPane 把路由组收编进左栏 Master-Detail', () => {
    expect(modelSettingsSource).toContain('MasterDetailLayout');
    expect(modelSettingsSource).toContain('ModelRouteGroupDetailPane');
    expect(modelSettingsSource).toContain("t('settings.b.modelSettingsPane.newRouteGroup')");
    expect(modelSettingsSource).not.toContain('<ModelRouteGroupsCard groups=');
  });
});
