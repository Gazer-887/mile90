import { getLocale, setActiveLocale } from '@shared/i18n/index.js';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import pluginsPaneSource from '../../src/renderer/src/components/settings/PluginsPane.tsx?raw';
import toolModelSource from '../../src/renderer/src/components/settings/ToolModelSettingsPane.tsx?raw';
import errorBoundarySource from '../../src/renderer/src/components/common/ErrorBoundary.tsx?raw';
import scheduledTasksSource from '../../src/renderer/src/components/settings/ScheduledTasksPane.tsx?raw';
import { LeftSidebar, type SidebarOrgActions } from '../../src/renderer/src/components/sidebar/LeftSidebar';
import {
  ScheduledTasksPane,
  formatScheduleSummary,
} from '../../src/renderer/src/components/settings/ScheduledTasksPane';
import { formatUpcomingTime } from '../../src/renderer/src/utils/format';
import {
  MarketPackageCard,
  OfficialPluginCard,
  PluginsPane,
  StickerManagementPanel,
} from '../../src/renderer/src/components/settings/PluginsPane';
import { ToolModelSettingsPane } from '../../src/renderer/src/components/settings/ToolModelSettingsPane';
import { ErrorBoundary, readPendingDraftFromStorage } from '../../src/renderer/src/components/common/ErrorBoundary';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import type { PersonalScheduleOverview } from '../../src/shared/contracts';
import type { OfficialPluginCatalogItem } from '../../src/shared/plugin';

const noopAsync = async () => undefined;

function makeOrg(): SidebarOrgActions {
  return {
    renameSession: noopAsync,
    setPinned: noopAsync,
    setStarred: noopAsync,
    setArchived: noopAsync,
    moveToSection: noopAsync,
    requestDelete: () => undefined,
    restoreSession: noopAsync,
    listArchived: async () => [],
    listDeleted: async () => [],
    sections: [],
    createSection: noopAsync,
    renameSection: noopAsync,
    requestDeleteSection: () => undefined,
    renameProject: noopAsync,
    requestRemoveProject: () => undefined,
    copy: noopAsync,
  };
}

describe('Plan 18 #4 侧栏入口与定时任务面板', () => {
  it('LeftSidebar 在「新建会话」下方、搜索框上方渲染「定时任务」与「插件市场」，底部仅留设置', () => {
    const html = renderToString(
      <LeftSidebar
        projects={[]}
        activeProjectId={null}
        sessions={[]}
        activeSessionId={null}
        onSelectProject={() => undefined}
        onCreateProject={noopAsync}
        onSelectSession={() => undefined}
        onNewSession={() => undefined}
        onCollapse={() => undefined}
        onOpenSettings={() => undefined}
        org={makeOrg()}
      />,
    );
    const newSessionIdx = html.indexOf('新建会话');
    const scheduleIdx = html.indexOf('定时任务');
    const marketIdx = html.indexOf('插件市场');
    const searchIdx = html.indexOf('搜索会话');
    const settingsIdx = html.lastIndexOf('设置');
    expect(newSessionIdx).toBeGreaterThan(-1);
    expect(scheduleIdx).toBeGreaterThan(newSessionIdx);
    expect(marketIdx).toBeGreaterThan(scheduleIdx);
    expect(searchIdx).toBeGreaterThan(marketIdx);
    expect(settingsIdx).toBeGreaterThan(searchIdx);
    const emblem = html.match(/<span data-brand-mark=""[^>]*>[\s\S]*?<\/span><\/span>/)?.[0];
    expect(emblem).toContain('width="24"');
    expect(emblem).not.toContain(' title=');
    expect(html).toMatch(/data-sidebar-entry="new-session" aria-current="page"/);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  });

  it('侧栏真实渲染改键后的命令键帽，也保留禁用后的鼠标入口', () => {
    const renderSidebar = (commandPaletteKey: string | null) => renderToString(<LeftSidebar
      projects={[]} activeProjectId={null} sessions={[]} activeSessionId={null}
      onSelectProject={() => undefined} onCreateProject={noopAsync} onSelectSession={() => undefined}
      onNewSession={() => undefined} onCollapse={() => undefined} onOpenSettings={() => undefined}
      onOpenCommandPalette={() => undefined} commandPaletteKey={commandPaletteKey} org={makeOrg()}
    />);
    const rebound = renderSidebar('Ctrl+Shift+L');
    expect(rebound).toMatch(/aria-label="打开命令面板" aria-keyshortcuts="Ctrl\+Shift\+L"[^>]*><kbd[^>]*>Ctrl\+Shift\+L<\/kbd><\/button>/);
    const disabled = renderSidebar(null);
    expect(disabled).toMatch(/aria-label="打开命令面板"[^>]*>命令<\/button>/);
    expect(disabled).not.toContain('aria-keyshortcuts=');
  });

  it.each([['schedules', 'schedules'], ['plugins', 'plugin-market']] as const)(
    '%s 舞台只高亮对应顶导入口', (mainStage, id) => {
      const html = renderToString(<LeftSidebar
        projects={[]} activeProjectId={null} sessions={[]} activeSessionId="original-session" mainStage={mainStage}
        onSelectProject={() => undefined} onCreateProject={noopAsync} onSelectSession={() => undefined}
        onNewSession={() => undefined} onCollapse={() => undefined} onOpenSettings={() => undefined} org={makeOrg()}
      />);
      expect(html).toContain(`data-sidebar-entry="${id}" aria-current="page"`);
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    },
  );

  it('formatScheduleSummary 与 formatUpcomingTime 正确格式化未来下次执行时间（U15）', () => {
    expect(formatScheduleSummary({ kind: 'interval', intervalMinutes: 30 })).toBe('每 30 分钟');
    expect(formatScheduleSummary({ kind: 'daily', timeOfDay: '08:30' })).toBe('每天 08:30');
    expect(formatScheduleSummary({ kind: 'weekly', daysOfWeek: [1, 5], timeOfDay: '18:00' })).toBe(
      '每周 周一、周五 18:00',
    );
    expect(formatScheduleSummary({ kind: 'cron', cronExpr: '0 9 * * 1-5' })).toBe(
      'Cron: 0 9 * * 1-5',
    );

    const nowMs = new Date(2026, 10, 25, 10, 0, 0).getTime();
    expect(formatUpcomingTime(new Date(nowMs - 5_000).toISOString(), nowMs)).toBe('即将执行');
    expect(formatUpcomingTime(new Date(nowMs + 30_000).toISOString(), nowMs)).toBe('1 分钟内');
    expect(formatUpcomingTime(new Date(nowMs + 15 * 60_000).toISOString(), nowMs)).toBe('15 分钟后');
    expect(formatUpcomingTime(new Date(2026, 10, 25, 18, 30, 0).toISOString(), nowMs)).toBe('今天 18:30');
    expect(formatUpcomingTime(new Date(2026, 10, 26, 9, 5, 0).toISOString(), nowMs)).toBe('明天 09:05');
    expect(formatUpcomingTime(new Date(2026, 10, 28, 14, 0, 0).toISOString(), nowMs)).toBe('11/28 14:00');
  });

  it('ScheduledTasksPane 使用 formatUpcomingTime 并提供二次确认删除模态（U08/U15）', () => {
    expect(scheduledTasksSource).toContain('formatUpcomingTime(task.nextRunAt)');
    expect(scheduledTasksSource).toContain('setPendingDeleteTask(task)');
    expect(scheduledTasksSource).toContain("t('settings.c.schedule.confirmDeletion')");
    expect(scheduledTasksSource).toContain("t('settings.c.schedule.thisStopsTheScheduleAndPermanently')");
  });

  it('ScheduledTasksPane 渲染任务列表和操作，独立视图拥有页面滚动容器', () => {
    const overview: PersonalScheduleOverview = {
      tasks: [
        {
          id: 'sched-1',
          name: '每日构建巡检',
          enabled: true,
          projectId: null,
          workspaceRoot: 'D:/work',
          prompt: '检查最近构建与测试结果',
          providerId: null,
          modelId: null,
          permissionMode: 'smart',
          schedule: { kind: 'daily', timeOfDay: '09:00' },
          lastRunAt: '2026-11-24T01:00:00.000Z',
          nextRunAt: '2026-11-25T01:00:00.000Z',
          lastStatus: 'completed',
          lastSessionId: 'sess-99',
          lastError: null,
          createdAt: '2026-11-24T00:00:00.000Z',
          updatedAt: '2026-11-24T01:00:00.000Z',
        },
      ],
      runs: [
        {
          id: 'run-1',
          taskId: 'sched-1',
          taskName: '每日构建巡检',
          sessionId: 'sess-99',
          trigger: 'manual',
          status: 'completed',
          startedAt: '2026-11-24T01:00:00.000Z',
          finishedAt: '2026-11-24T01:01:00.000Z',
          summary: '全部通过',
          error: null,
        },
      ],
    };

    const embeddedHtml = renderToString(<ScheduledTasksPane initialOverview={overview} surface="embedded" />);
    expect(embeddedHtml).toContain('每日构建巡检');
    expect(embeddedHtml).toContain('每天 09:00');
    expect(embeddedHtml).toContain('立即执行');
    expect(embeddedHtml).toContain('最近执行记录（');
    expect(embeddedHtml).toMatch(/data-expanded="false" inert=""[^>]*>.*全部通过/);

    const stageHtml = renderToString(<ScheduledTasksPane initialOverview={overview} />);
    expect(stageHtml).toContain('定时任务');
    expect(stageHtml).not.toContain('返回工作区');
    expect(stageHtml).not.toContain('aria-modal="true"');
    expect(stageHtml).toContain('overflow-y-auto');
    expect(stageHtml).toContain('thin-scrollbar');
    expect(embeddedHtml).not.toContain('overflow-y-auto');
    expect(embeddedHtml).not.toContain('thin-scrollbar');
  });
});

describe('Plan 18 #4 / #9 / P0-01 / P2-01 插件市场、表情管理与语音引导', () => {
  it('PluginsPane 市场主舞台渲染「官方推荐」与本地市场，不带多余副标题', () => {
    const html = renderToString(
      <PluginsPane surface="stage" initialTab="market" initialFocusSection="official" />,
    );
    expect(html).toContain('官方推荐');
    expect(html).not.toContain('浏览官方推荐与本地市场');
    expect(html).not.toContain('卸载官方插件会保留配置');
    expect(html).toContain('data-focus-section="official"');
  });

  it('OfficialPluginCard 正确展示 未安装 / 数据已保留 / 已启用 状态与操作按钮', () => {
    const baseItem: OfficialPluginCatalogItem = {
      id: 'voice-input',
      name: '语音输入',
      version: '1.0.0',
      kind: 'capability',
      description: '本地离线语音转写',
      permissions: ['访问麦克风输入'],
      installed: false,
      installedVersion: null,
      updateAvailable: false,
      hasExistingData: false,
    };

    const uninstalledHtml = renderToString(
      <OfficialPluginCard
        item={baseItem}
        busy={false}
        onInstall={() => undefined}
        onUninstall={() => undefined}
      />,
    );
    expect(uninstalledHtml).toContain('未安装');
    expect(uninstalledHtml).toContain('一键安装');

    const retainedHtml = renderToString(
      <OfficialPluginCard
        item={{ ...baseItem, hasExistingData: true }}
        busy={false}
        onInstall={() => undefined}
        onUninstall={() => undefined}
      />,
    );
    expect(retainedHtml).toContain('数据已保留');
    expect(retainedHtml).toContain('一键安装');

    const installedHtml = renderToString(
      <OfficialPluginCard
        item={{ ...baseItem, installed: true, installedVersion: '1.0.0' }}
        busy={false}
        onInstall={() => undefined}
        onUninstall={() => undefined}
      />,
    );
    expect(installedHtml).toContain('已启用');
    expect(installedHtml).toContain('卸载（保留数据）');
  });

  it('官方卡保留冲突插件名称和管理指引，隐藏安装、更新和卸载动作', () => {
    const html = renderToString(
      <OfficialPluginCard
        item={{
          id: 'voice-input', name: '语音输入', version: '2.0.0',
          kind: 'capability', description: '本地离线语音转写', permissions: [],
          hasExistingData: true, installed: true, installedVersion: '1.0.0',
          updateAvailable: true, installConflict: true,
        }}
        busy={false}
        onInstall={() => undefined}
        onUninstall={() => undefined}
      />,
    );
    expect(html).toContain('语音输入');
    expect(html).toContain('同 ID 冲突');
    expect(html).toContain('请在「已安装」页管理');
    expect(html).not.toMatch(/一键安装|更新|卸载|有新版本/);
  });

  it('StickerManagementPanel 渲染离线索引与视觉识图打标按钮', () => {
    const html = renderToString(<StickerManagementPanel />);
    expect(html).toContain('表情标签');
    expect(html).toContain('用视觉模型一键识图打标');
  });

  it('PluginsPane 源码满足 P2-01 getPathForFile、P0-01 previewToken 与 #9 表情方法调用', () => {
    expect(pluginsPaneSource).toContain('getPathForFile');
    expect(pluginsPaneSource).toContain('previewToken: inspectDialogTarget.previewToken');
    expect(pluginsPaneSource).toContain('listIndexedStickers');
    expect(pluginsPaneSource).toContain('updateStickerTags');
    expect(pluginsPaneSource).toContain('aiTagStickers');
  });

  it('ToolModelSettingsPane 引导未安装语音插件的用户前往插件市场', () => {
    const html = renderToString(
      <ToolModelSettingsPane
        settings={DEFAULT_HOST_APP_SETTINGS}
        providers={[]}
        modelMetadata={[]}
        onSaveOrchestrator={async () => true}
        onUpdateSettings={async () => true}
        onOpenPluginMarket={() => undefined}
      />,
    );
    expect(html).toContain('语音输入');
    expect(toolModelSource).toContain("t('settings.b.toolModelSettingsPane.installVoiceInputFromThePluginMarketplace')");
  });
});

describe('Plan 18 P2-10 ErrorBoundary 崩溃草稿保护', () => {
  it('readPendingDraftFromStorage 优先读取 getPendingDraft 回调且不抛出异常', () => {
    expect(readPendingDraftFromStorage(() => '尚未发送的重要问题')).toBe('尚未发送的重要问题');
    expect(
      readPendingDraftFromStorage(() => {
        throw new Error('storage error');
      }),
    ).toBeNull();
  });

  it('ErrorBoundary 在存在未发送草稿时展示复制与导出按钮，且重试不清草稿', () => {
    const boundary = new ErrorBoundary({
      region: '主会话',
      children: null,
      getPendingDraft: () => '这是一段未发送的草稿内容',
    });
    boundary.state = { error: new Error('渲染崩溃') };
    const html = renderToString(boundary.render() as React.ReactElement);
    expect(html).toContain('复制未发送草稿');
    expect(html).toContain('导出草稿文本');
    expect(errorBoundarySource).not.toContain('removeItem(');
  });
});

describe('ACC-13 插件卡片图标块（36×36 圆角 + 白名单回退）', () => {
  const baseOfficial: OfficialPluginCatalogItem = {
    id: 'voice-input', name: '语音输入', version: '1.0.0', kind: 'capability',
    description: '本地离线语音转写', permissions: [], installed: false,
    installedVersion: null, updateAvailable: false, hasExistingData: false,
  };

  it('官方卡使用 manifest 声明图标，缺声明时按插件 id 回退', () => {
    const declared = renderToString(
      <OfficialPluginCard item={{ ...baseOfficial, icon: 'sparkles' }} busy={false}
        onInstall={() => undefined} onUninstall={() => undefined} />,
    );
    expect(declared).toContain('data-plugin-icon="sparkles"');
    expect(declared).toMatch(/<span[^>]*data-plugin-icon="sparkles"[^>]*aria-hidden="true"/);
    expect(declared).toContain('语音输入');
    // 固定 36px，不随根字号缩放。
    expect(declared).toContain('width:36px');
    expect(declared).toContain('height:36px');
    // 内置插件即使旧包没有 icon 字段，也有可辨识的回退而非一律拼图。
    const fallback = renderToString(
      <OfficialPluginCard item={baseOfficial} busy={false}
        onInstall={() => undefined} onUninstall={() => undefined} />,
    );
    expect(fallback).toContain('data-plugin-icon="default"');
    expect(fallback).toMatch(/<svg[^>]*class="[^"]*\blucide-mic\b/);
  });

  it('市场卡同样带图标块；图标名不影响安装按钮可用性', () => {
    const item = {
      sourceId: 's1', sourceName: '本地源', id: 'sticker-pack', name: '表情包', version: '0.2.0',
      kind: 'bundle' as const, description: '本地表情', file: 'sticker.jsllpack', packPath: 'F:/x/sticker.jsllpack',
      sha256: 'a'.repeat(64), signed: false, permissions: [], trustTier: 'yellow' as const,
      trustReason: 'test', revoked: false, revocationReason: null, installedVersion: null,
      updateAvailable: false, icon: 'smile' as const,
    };
    const html = renderToString(
      <MarketPackageCard item={item} busy={false} onInstallClick={() => undefined} />,
    );
    expect(html).toContain('data-plugin-icon="smile"');
    expect(html).toMatch(/<svg[^>]*class="[^"]*\blucide-smile\b/);
    expect(html).toContain('表情包');
    expect(html).toMatch(/<button(?![^>]*\sdisabled=)[^>]*><span>安装<\/span><\/button>/);
    const revoked = renderToString(
      <MarketPackageCard item={{ ...item, revoked: true, revocationReason: '签名已吊销' }}
        busy={false} onInstallClick={() => undefined} />,
    );
    expect(revoked).toContain('data-plugin-icon="smile"');
    expect(revoked).toContain('签名已吊销');
    expect(revoked).toMatch(/<button[^>]*disabled=""[^>]*><span>安装<\/span><\/button>/);
  });

  it('切到英文时翻译官方插件元数据，保留插件原标识与清单内容', () => {
    const previousLocale = getLocale();
    const item: OfficialPluginCatalogItem = {
      ...baseOfficial,
      id: 'hardware-diagnostics',
      name: '硬件体检',
      description: '查看本机硬件配置、硬盘健康和剩余空间，支持助手只读诊断',
    };
    const render = () => renderToString(
      <OfficialPluginCard item={item} busy={false} onInstall={() => undefined} onUninstall={() => undefined} />,
    );
    try {
      setActiveLocale('zh-CN');
      expect(render()).toContain('硬件体检');
      setActiveLocale('en-US');
      const html = render();
      expect(html).toContain('Hardware Diagnostics');
      expect(html).toContain('The assistant can run read-only diagnostics.');
      expect(html).not.toContain('硬件体检');
      expect(item).toMatchObject({ id: 'hardware-diagnostics', name: '硬件体检' });
    } finally {
      setActiveLocale(previousLocale);
    }
  });

  it('长字段与多操作卡片可换行，仍提供完整内容和操作', () => {
    const name = 'LongPluginName'.repeat(4);
    const description = 'LongPluginDescription'.repeat(8);
    const html = renderToString(
      <OfficialPluginCard item={{
        ...baseOfficial, id: 'long-test-plugin', name, description, installed: true, updateAvailable: true, icon: 'mic',
      }} busy={false} onInstall={() => undefined} onUninstall={() => undefined} />,
    );
    expect(html).toContain(name);
    expect(html).toContain(description);
    expect(html).toMatch(/<button[^>]*><span>更新<\/span><\/button>/);
    expect(html).toMatch(/<button[^>]*><span>卸载（保留数据）<\/span><\/button>/);
    expect(html).toContain('flex flex-wrap items-start justify-between gap-x-3 gap-y-2');
    expect(html).toContain('[overflow-wrap:anywhere]');
  });

  it.each(['../../etc/passwd', 'constructor', '__proto__'])('非法图标名 %s 回退至拼图', (icon) => {
    const html = renderToString(
      <OfficialPluginCard item={{ ...baseOfficial, id: 'icon-demo', icon: icon as never }} busy={false}
        onInstall={() => undefined} onUninstall={() => undefined} />,
    );
    expect(html).toMatch(/<svg[^>]*class="[^"]*\blucide-puzzle\b/);
    expect(html).not.toContain('<img');
    expect(html).not.toContain(icon);
    expect(html).toContain('data-plugin-icon="default"');
  });
});
