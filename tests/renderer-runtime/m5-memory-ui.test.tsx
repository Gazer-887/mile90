import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import personalPaneSource from '../../src/renderer/src/components/settings/PersonalProfileSettingsPane.tsx?raw';
import memoryPaneSource from '../../src/renderer/src/components/settings/MemorySettingsPane.tsx?raw';
import projectPickerSource from '../../src/renderer/src/components/settings/ProjectScopePicker.tsx?raw';
import handoffBannerSource from '../../src/renderer/src/components/chat/HandoffBanner.tsx?raw';
import behaviorSource from '../../src/renderer/src/components/settings/sections/BehaviorSettingsPane.tsx?raw';
import overlaySource from '../../src/renderer/src/components/settings/SettingsOverlay.tsx?raw';
import newSessionSource from '../../src/renderer/src/components/chat/NewSessionView.tsx?raw';
import hostBridgeSource from '../../src/renderer/src/services/host-bridge.ts?raw';
import type {
  MemoryEntry,
  MemorySystemConfig,
  PagedResult,
  Project,
  ProviderConfigPublic,
  Session,
  SessionHandoff,
  UserProfileItem,
} from '../../src/shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import {
  PROFILE_CATEGORY_LABELS,
  PROFILE_PAGE_SIZE,
  PersonalProfileSettingsPane,
  buildPaginationModel,
  buildProfileListQuery,
  filterAndPaginateProfiles,
  validateQuickAddProfileDraft,
} from '../../src/renderer/src/components/settings/PersonalProfileSettingsPane';
import {
  DEFAULT_MEMORY_CONFIG,
  MEMORY_FACT_FILTERS,
  MEMORY_LAYER_LABELS,
  MEMORY_PAGE_SIZE,
  MemorySettingsPane,
  buildMemoryEpisodesQuery,
  buildMemoryFactsQuery,
  buildMemoryHandoffsQuery,
  buildMemoryRevokedQuery,
  buildMemorySupersededQuery,
  filterFactEntriesClientSide,
  formatDreamSummary,
  formatReflectReasonText,
  formatReflectSummary,
  formatRevokeReasonText,
  parseHandoffListInput,
} from '../../src/renderer/src/components/settings/MemorySettingsPane';
import {
  getUnaddedProjectRoots,
  resolveProjectScopeLabel,
} from '../../src/renderer/src/components/settings/ProjectScopePicker';
import {
  HandoffBanner,
  executeClaimHandoffFlow,
  selectVisibleOpenHandoffs,
} from '../../src/renderer/src/components/chat/HandoffBanner';
import { formatToolRowSummary } from '../../src/renderer/src/components/chat/TimelineList';
import { NewSessionView } from '../../src/renderer/src/components/chat/NewSessionView';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import * as hostBridge from '../../src/renderer/src/services/host-bridge';

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const PROVIDERS: ProviderConfigPublic[] = [
  {
    id: 'prov-deepseek',
    name: 'DeepSeek',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModelId: 'deepseek-chat',
    models: ['deepseek-chat'],
    hasApiKey: true,
    updatedAt: '2026-11-21T00:00:00.000Z',
  },
];

const PROJECTS: Project[] = [
  {
    id: 'proj_1',
    name: '核心演示项目',
    rootPath: 'F:\\Projects\\CoreDemo',
    createdAt: '2026-11-21T00:00:00.000Z',
    updatedAt: '2026-11-21T00:00:00.000Z',
  },
  {
    id: 'proj_2',
    name: '辅助演示项目',
    rootPath: 'F:/Projects/AuxDemo',
    createdAt: '2026-11-21T00:00:00.000Z',
    updatedAt: '2026-11-21T00:00:00.000Z',
  },
];

function makeProfile(overrides: Partial<UserProfileItem> = {}): UserProfileItem {
  return {
    id: 'prof_1',
    category: 'identity',
    scope: 'global',
    projectId: null,
    key: 'preferred_address',
    label: '期望称呼',
    value: 'Alice',
    enabled: true,
    protectedPersona: false,
    version: 1,
    previousValue: null,
    versionHistory: [],
    sourceSessionId: 'sess_1',
    sourceTurnId: 'turn_1',
    sourceSnippet: '以后直接叫我 Alice 就好',
    sourceMissing: false,
    createdAt: '2026-11-21T10:00:00.000Z',
    updatedAt: '2026-11-21T10:00:00.000Z',
    revokedAt: null,
    ...overrides,
  };
}

function makeEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: 'mem_1',
    projectId: 'proj_1',
    scope: 'project',
    layer: 'fact',
    title: '渲染测试使用 Node 环境',
    summary: 'Vitest 渲染测试运行在 node env，不支持 jsdom',
    body: 'Vitest 渲染测试运行在 node env，使用 renderToString 与 ?raw 源码门禁。',
    triggerCondition: '编写 renderer-runtime 测试时',
    tags: ['vitest', 'renderer'],
    touchedFiles: ['vitest.config.ts'],
    emotion: null,
    intensity: null,
    quoteAnchor: null,
    occurredOn: null,
    sourceSessionId: 'sess_1',
    sourceTurnId: 'turn_1',
    sourceSnippet: '本仓渲染测试跑在 node env',
    sourceMissing: false,
    extractorVersion: 'm5-v1',
    status: 'active',
    supersededById: null,
    mergedFromIds: [],
    hitCount: 3,
    lastInjectedAt: '2026-11-21T11:00:00.000Z',
    decayScore: 1,
    revokedAt: null,
    revokedReason: null,
    createdAt: '2026-11-21T09:00:00.000Z',
    updatedAt: '2026-11-21T11:00:00.000Z',
    ...overrides,
  };
}

function makeHandoff(overrides: Partial<SessionHandoff> = {}): SessionHandoff {
  return {
    id: 'ho_1',
    projectId: 'proj_1',
    title: '完成 M5 前端设置与交接横条',
    completedSummary: '已完成桥接类型与桌面接口定义',
    commitBaseline: 'abc1234',
    nextSteps: ['补充渲染层门禁测试', '跑通 typecheck'],
    verifiedPitfalls: ['不要在组件里硬编码 hex'],
    touchedFiles: ['src/renderer/src/App.tsx'],
    blockers: [],
    sourceSessionId: 'sess_prev',
    sourceTurnId: 'turn_9',
    acceptedSessionId: null,
    state: 'open',
    createdAt: '2026-11-21T12:00:00.000Z',
    updatedAt: '2026-11-21T12:00:00.000Z',
    ...overrides,
  };
}

// ================================================================ 源码与视觉合规门禁

describe('M5 记忆与画像前端源码门禁', () => {
  it('零货币/费用字样、零硬编码 hex 色值、零 divide-y 与纯文字链接', () => {
    const targets = [
      { name: 'PersonalProfileSettingsPane.tsx', raw: personalPaneSource },
      { name: 'MemorySettingsPane.tsx', raw: memoryPaneSource },
      { name: 'ProjectScopePicker.tsx', raw: projectPickerSource },
      { name: 'HandoffBanner.tsx', raw: handoffBannerSource },
    ];
    for (const target of targets) {
      const code = stripComments(target.raw);
      for (const re of [/费用/, /扣费/, /计费/, /美元/, /人民币/, /账单/, /¥/, /￥/, /\bUSD\b/, /[0-9]\s*元/]) {
        expect(re.test(code), `${target.name} 命中禁用货币词 ${re}`).toBe(false);
      }
      expect(/(?<![`{\\])\$\s?\d/.test(code), `${target.name} 命中裸 $ 金额`).toBe(false);
      expect(/#[0-9a-fA-F]{3,8}\b/.test(code), `${target.name} 存在硬编码 hex 色值`).toBe(false);
      expect(code, `${target.name} 不得使用 divide-y`).not.toContain('divide-y');
      expect(code, `${target.name} 不得使用 <a `).not.toMatch(/<a\s/);
      expect(code, `${target.name} 不得使用 underline`).not.toContain('underline');
    }
  });

  it('个性化保持纵向分节浮岛；记忆页按 R47#2 允许顶部轻量分组页签但仍禁止横向滚动胶囊', () => {
    const strippedPersonal = stripComments(personalPaneSource);
    const strippedMemory = stripComments(memoryPaneSource);
    expect(strippedPersonal).not.toContain('no-scrollbar-x');
    expect(strippedPersonal).not.toContain('role="tablist"');
    // R47#2 明确要求记忆页拆「事实与经验 / 经历与交接 / 策略与导入 / 回收撤回」四个顶部子页签，
    // 旧门禁「记忆页不得出现 tablist」随之失效；仍保留的约束是不得回到会裁切焦点的横向滚动胶囊。
    expect(strippedMemory).not.toContain('no-scrollbar-x');
    expect(strippedMemory).toContain("role=\"tablist\"");

    const overlayUi = stripComments(overlaySource);
    expect(overlayUi).not.toContain('提示费用');
    expect(overlaySource).toContain('<PersonalProfileSettingsPane');
    expect(overlaySource).toContain('<MemorySettingsPane');
    expect(behaviorSource).toContain('<QuickAddProjectRootButton');
    expect(newSessionSource).toContain('<HandoffBanner');
  });

  it('host-bridge 为全部 memory* 接口提供安全兜底包装且 SSR 下不抛未捕获异常', async () => {
    const expectedFns = [
      'memoryGetStatus',
      'memoryGetConfig',
      'memoryUpdateConfig',
      'memoryListProfiles',
      'memorySaveProfile',
      'memoryToggleProfile',
      'memoryRollbackProfile',
      'memoryDeleteProfile',
      'memoryListEntries',
      'memorySaveEntry',
      'memoryUpdateEntry',
      'memoryRevokeEntry',
      'memoryRestoreEntry',
      'memoryListJournal',
      'memoryDistillTurn',
      'memoryRunDream',
      'memoryCancelDream',
      'memoryListHandoffs',
      'memoryCreateHandoff',
      'memoryPeekHandoff',
      'memoryClaimHandoff',
      'memoryDismissHandoff',
      'memorySubscribe',
    ] as const;

    for (const fnName of expectedFns) {
      expect(hostBridgeSource).toContain(`export async function ${fnName}`.replace('async function memorySubscribe', 'function memorySubscribe'));
      expect(typeof (hostBridge as Record<string, unknown>)[fnName]).toBe('function');
    }

    const listProf = await hostBridge.memoryListProfiles();
    expect(listProf.ok).toBe(false);
    expect(listProf.data.items).toEqual([]);

    const listEntries = await hostBridge.memoryListEntries();
    expect(listEntries.ok).toBe(false);
    expect(listEntries.data.items).toEqual([]);

    const claim = await hostBridge.memoryClaimHandoff({ id: 'ho_1', targetSessionId: 's_1' });
    expect(claim.claimed).toBe(false);
    expect(claim.reason).toBeTruthy();

    const peek = await hostBridge.memoryPeekHandoff({ id: 'ho_1' });
    expect(peek.ok).toBe(false);
    expect(peek.data).toBeNull();

    const unsub = hostBridge.memorySubscribe(() => undefined);
    expect(typeof unsub).toBe('function');
    unsub();
  });
});

// ================================================================ 内联项目选择器（#10）

describe('设置内联项目选择器与行为目录快选（ProjectScopePicker）', () => {
  it('resolveProjectScopeLabel 与 getUnaddedProjectRoots 准确识别并过滤跨斜杠路径', () => {
    expect(resolveProjectScopeLabel({ scope: 'all', projectId: null }, PROJECTS, 'proj_1')).toBe('全部范围');
    expect(resolveProjectScopeLabel({ scope: 'global', projectId: null }, PROJECTS, 'proj_1')).toBe('全局生效');
    expect(resolveProjectScopeLabel({ scope: 'project', projectId: 'proj_1' }, PROJECTS, 'proj_1')).toBe('核心演示项目（当前）');
    expect(resolveProjectScopeLabel({ scope: 'project', projectId: 'proj_2' }, PROJECTS, 'proj_1')).toBe('辅助演示项目');

    const unadded = getUnaddedProjectRoots(PROJECTS, ['f:/projects/coredemo']);
    expect(unadded.map((p) => p.id)).toEqual(['proj_2']);
  });

  it('行为与工具页在传入 projects 时渲染「从已有项目添加」且未添加前不误显示已加入', () => {
    const html = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-behavior"
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          modelMetadata={[]}
          appInfo={null}
          projects={PROJECTS}
          onRefreshProviders={async () => undefined}
          onRefreshModels={async () => undefined}
          onClose={() => undefined}
        />,
      ),
    );
    expect(html).toContain('永久放行目录');
    expect(html).toContain('从已有项目添加');

    const allAddedHtml = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-behavior"
          settings={{
            ...DEFAULT_HOST_APP_SETTINGS,
            permanentExternalRoots: [
              { path: 'F:/Projects/CoreDemo', access: 'ro' },
              { path: 'F:\\Projects\\AuxDemo', access: 'rw' },
            ],
          }}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          modelMetadata={[]}
          appInfo={null}
          projects={PROJECTS}
          onRefreshProviders={async () => undefined}
          onRefreshModels={async () => undefined}
          onClose={() => undefined}
        />,
      ),
    );
    expect(allAddedHtml).toContain('已有项目均已加入');
  });
});

// ================================================================ 个性化设置页（5 大纵向分节浮岛 + 预设 + 项目选择）

describe('个性化设置页（agents-personal）', () => {
  it('renderToString 同屏渲染 5 大纵向分节浮岛、一键预设、专属称呼输入与受保护 companion', () => {
    const items = [
      makeProfile({ id: 'p1', category: 'identity', key: 'preferred_address', label: '期望称呼', value: 'Alice' }),
      makeProfile({ id: 'p_tone', category: 'tone', key: 'preset_tone_conclusion_first', label: '结论先行', value: '结论先行，先答案后展开' }),
      makeProfile({
        id: 'p2',
        category: 'companion',
        key: 'companion_persona',
        label: '专属搭档与温度',
        value: '温和熟友风格',
        protectedPersona: true,
        previousValue: '纯冷静风格',
        version: 2,
        sourceMissing: true,
      }),
    ];
    const paged: PagedResult<UserProfileItem> = {
      items,
      total: 3,
      page: 1,
      pageSize: 100,
    };
    const html = textOf(
      renderToString(
        <PersonalProfileSettingsPane
          activeProjectId="proj_1"
          projects={PROJECTS}
          initialProfiles={paged}
        />,
      ),
    );
    expect(PROFILE_PAGE_SIZE).toBe(10);
    for (const catLabel of Object.values(PROFILE_CATEGORY_LABELS)) {
      expect(html).toContain(catLabel);
    }
    expect(html).toContain('怎么称呼你');
    expect(html).toContain('value="Alice"');
    expect(html).not.toContain('保存称呼');
    expect(html).toContain('preferred-address-input');
    expect(html).toContain('协作关系');
    expect(html).toContain('结论先行，先答案后展开');
    expect(html).toContain('改动前先说明方案与影响面');
    expect(html).toContain('禁止擅自删改或覆盖重要文件');
    expect(html).toContain('模板预填');
    expect(html).toContain('熟友并肩');
    expect(html).toContain('保存搭档设定');
    expect(html).toContain('恢复上一版本');
    expect(html).toContain('v2');
    expect(html).toContain('全部范围');
  });

  it('无宿主桥接时在 SettingsOverlay 中如实渲染提示且不回落规划中占位', () => {
    const html = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-personal"
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          modelMetadata={[]}
          appInfo={null}
          projects={PROJECTS}
          onRefreshProviders={async () => undefined}
          onRefreshModels={async () => undefined}
          onClose={() => undefined}
        />,
      ),
    );
    expect(html).toContain('个性化');
    expect(html).toContain('专属搭档与温度');
    expect(html).toContain('当前版本无法管理个性化设置');
    expect(html).not.toContain('规划中</span>');
  });

  it('纯函数：画像筛选、分页、快速新增校验与 PaginationBar', () => {
    const list: UserProfileItem[] = Array.from({ length: 13 }, (_, idx) =>
      makeProfile({
        id: `p_${idx}`,
        category: idx % 2 === 0 ? 'identity' : 'taboo',
        scope: idx < 5 ? 'global' : 'project',
        projectId: idx < 5 ? null : 'proj_1',
        label: `偏好 ${idx}`,
        value: idx === 3 ? '禁止使用 any' : `内容 ${idx}`,
      }),
    );

    const p1 = filterAndPaginateProfiles(list, {
      category: 'all',
      scope: 'all',
      projectId: 'proj_1',
      query: '',
      page: 1,
    });
    expect(p1.total).toBe(13);
    expect(p1.items).toHaveLength(10);

    const searched = filterAndPaginateProfiles(list, {
      category: 'taboo',
      scope: 'global',
      projectId: null,
      query: 'any',
      page: 1,
    });
    expect(searched.total).toBe(1);
    expect(searched.items[0]?.id).toBe('p_3');

    expect(
      validateQuickAddProfileDraft(
        { category: 'identity', scope: 'project', label: '习惯', value: '先跑测试' },
        null,
      ),
    ).toContain('当前未选中项目');
    expect(buildPaginationModel(25, 2, 10)).toMatchObject({
      page: 2,
      totalPages: 3,
      hasPrev: true,
      hasNext: true,
      pages: [1, 2, 3],
    });
  });
});

// ================================================================ 记忆设置页（纵向分节浮岛 + 策略直显 + 折叠回收站）

describe('记忆设置页（agents-memory）', () => {
  it('每页 6 条且梦境默认关闭、事实筛选选项完整、episodic 统一显示为「情感与经历」', () => {
    expect(MEMORY_FACT_FILTERS.map((f) => f.label)).toEqual([
      '全部',
      '环境事实',
      '成功配方',
      '避坑雷区',
    ]);
    expect(MEMORY_LAYER_LABELS.episode).toBe('情感与经历');
    expect(MEMORY_LAYER_LABELS.episodic).toBe('情感与经历');
    expect(MEMORY_PAGE_SIZE).toBe(6);
    expect(DEFAULT_MEMORY_CONFIG.dreamEnabled).toBe(false);
  });

  it('同屏渲染「后台整理与策略」「会话交接单」「事实与经验」「情感与共同经历」与默认折叠回收站', () => {
    const dreamConfig: MemorySystemConfig = {
      ...DEFAULT_MEMORY_CONFIG,
      lastReflectStatus: 'succeeded',
      lastReflectReason: '提炼 2 条新配方',
      lastDreamStatus: 'skipped',
      lastDreamSummary: '近期记忆暂无可归并冲突',
    };

    const html = textOf(
      renderToString(
        <MemorySettingsPane
          activeSessionId="sess_cur"
          projects={PROJECTS}
          initialSubTab="facts"
          initialConfig={dreamConfig}
          initialHandoffs={[makeHandoff()]}
          initialEntries={{
            items: [makeEntry()],
            total: 1,
            page: 1,
            pageSize: 6,
          }}
        />,
      ),
    );
    expect(html).toContain('后台整理与策略');
    expect(html).toContain('自动提取画像');
    expect(html).toContain('自动复盘经验');
    expect(html).toContain('提炼 2 条新配方');
    expect(html).toContain('空闲梦境整固');
    expect(html).toContain('启用后仅在空闲时调用模型整理记忆，会产生额外 Token 消耗');
    expect(html).toContain('立即归纳一次');
    expect(html).not.toMatch(/费用|美元|人民币|¥/);

    expect(html).toContain('会话交接单');
    expect(html).toContain('完成 M5 前端设置与交接横条');
    expect(html).toContain('核心演示项目');

    expect(html).toContain('事实与经验');
    expect(html).toContain('渲染测试使用 Node 环境');
    expect(html).toContain('命中 3 次');

    expect(html).toContain('情感与共同经历');
    expect(html).toContain('已撤回与归并历史');
    expect(html).toContain('aria-expanded="false"');

    // 显式展开回收站与情感经历样例渲染核对
    const epHtml = textOf(
      renderToString(
        <MemorySettingsPane
          initialSubTab="episodes"
          initialEntries={{
            items: [
              makeEntry({
                id: 'ep_1',
                layer: 'episodic',
                title: '深夜排障顺利收工',
                summary: '一起把阻塞测试修绿并完成交付',
                emotion: '安心',
                intensity: 4,
                occurredOn: '2026-11-21',
                quoteAnchor: '这次配合很稳',
              }),
            ],
            total: 1,
            page: 1,
            pageSize: 6,
          }}
        />,
      ),
    );
    expect(epHtml).toContain('2026-11-21');
    expect(epHtml).toContain('情绪：安心');
    expect(epHtml).toContain('强度 4/5');
    expect(epHtml).toContain('这次配合很稳');
    expect(epHtml).not.toContain('任务摘要');

    const revokedHtml = textOf(
      renderToString(
        <MemorySettingsPane
          initialSubTab="revoked"
          initialEntries={{
            items: [
              makeEntry({
                id: 'rev_1',
                title: '过时配置记录',
                status: 'revoked',
                revokedAt: '2026-11-21T10:00:00.000Z',
                revokedReason: '已废弃旧写法',
              }),
            ],
            total: 1,
            page: 1,
            pageSize: 6,
          }}
        />,
      ),
    );
    expect(revokedHtml).toContain('aria-expanded="true"');
    expect(revokedHtml).toContain('按来源会话批量撤回');
    expect(revokedHtml).toContain('过时配置记录');
    expect(revokedHtml).toContain('已废弃旧写法');
    expect(revokedHtml).toContain('恢复');
  });

  it('无宿主桥接时在 SettingsOverlay 中如实渲染记忆页且不再有规划中标记', () => {
    const html = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-memory"
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          modelMetadata={[]}
          appInfo={null}
          projects={PROJECTS}
          onRefreshProviders={async () => undefined}
          onRefreshModels={async () => undefined}
          onClose={() => undefined}
        />,
      ),
    );
    expect(html).toContain('记忆');
    // 3.0-R3-2 已将范围筛选器收敛至 hostAvailable 内的列表型 Tab 顶栏，无宿主桥接时不再渲染失效筛选器。
    expect(html).not.toContain('全部范围');
    expect(html).toContain('当前版本无法管理记忆');
    expect(html).not.toContain('规划中</span>');
  });

  it('纯函数：事实过滤分页、三态摘要与交接单列表解析', () => {
    const entries = [
      makeEntry({ id: 'e1', layer: 'fact', title: '事实一' }),
      makeEntry({ id: 'e2', layer: 'playbook', title: '配方一' }),
      makeEntry({ id: 'e3', layer: 'negative', title: '雷区一', status: 'revoked' }),
    ];
    const activeFacts = filterFactEntriesClientSide(entries, {
      layer: 'facts_and_experience',
      scope: 'all',
      projectId: 'proj_1',
      query: '',
      page: 1,
    });
    expect(activeFacts.total).toBe(2);

    const playbooks = filterFactEntriesClientSide(entries, {
      layer: 'playbook',
      scope: 'all',
      projectId: 'proj_1',
      query: '配方',
      page: 1,
    });
    expect(playbooks.items.map((x) => x.id)).toEqual(['e2']);

    expect(
      formatReflectSummary({
        lastReflectStatus: 'failed',
        lastReflectAt: null,
        lastReflectReason: '模型超时',
      }),
    ).toEqual({ label: '失败', detail: '模型超时' });

    expect(formatReflectReasonText('NO_ENTRY')).toBe('本轮无需新增可复用经验。');
    expect(formatReflectReasonText('distilled_3')).toBe('本轮新提炼 3 条可用经验。');
    expect(formatReflectReasonText('revoked_during_flight')).toContain('已拦截后台写回');
    expect(formatRevokeReasonText('user_revoked')).toBe('手动撤回');
    expect(formatRevokeReasonText('cascade_upstream_revoked')).toContain('上游来源已撤回');

    const memoryCode = stripComments(memoryPaneSource);
    expect(memoryCode).toContain('max={240}');
    expect(memoryCode).not.toContain('max={1440}');
    expect(memoryCode).not.toContain('M5 前端');
    expect(memoryCode).not.toContain('提取版本');

    expect(
      formatDreamSummary({
        lastDreamStatus: 'aborted',
        lastDreamAt: null,
        lastDreamSummary: '用户手动中止',
      }),
    ).toEqual({ label: '已中止', detail: '用户手动中止' });

    expect(parseHandoffListInput('step 1\nstep 2, step 3；step 4')).toEqual([
      'step 1',
      'step 2',
      'step 3',
      'step 4',
    ]);
  });
});

// ================================================================ 交接横条与过程行摘要（#3 + #6）

describe('新建会话交接横条与过程区摘要', () => {
  it('只显示 state=open 且本次未跳过的交接单，并限制长 commitBaseline 防遮挡按钮', () => {
    const list = [
      makeHandoff({ id: 'h1', state: 'open' }),
      makeHandoff({ id: 'h2', state: 'accepted' }),
      makeHandoff({ id: 'h3', state: 'dismissed' }),
      makeHandoff({ id: 'h4', state: 'open' }),
    ];
    expect(selectVisibleOpenHandoffs(list, []).map((h) => h.id)).toEqual(['h1', 'h4']);
    expect(selectVisibleOpenHandoffs(list, ['h1']).map((h) => h.id)).toEqual(['h4']);

    const longBaseline = '无代码提交：本轮仅记忆数据变更（画像 4 条、记忆 3 条），工作区 C:\\mock-data\\Mile90-Test 无文件改动且附加超长说明防止压盖右侧查看详情按钮';
    const html = textOf(
      renderToString(
        <HandoffBanner
          handoffs={[makeHandoff({ commitBaseline: longBaseline })]}
          skippedHandoffIds={[]}
          claimingHandoffId={null}
          onPeek={async () => null}
          onSkip={() => undefined}
          onClaim={async () => undefined}
        />,
      ),
    );
    expect(html).toContain(`title="${longBaseline}"`);
    expect(html).toContain('min-w-0 max-w-full truncate');
    expect(html).toContain('overflow-hidden');
  });

  it('NewSessionView 渲染三按钮且认领期间禁用防连点；跳过后自动收起', () => {
    const handoff = makeHandoff();
    const commonProps = {
      leftCollapsed: false,
      onExpandLeft: () => undefined,
      projects: PROJECTS,
      selectedProjectId: 'proj_1',
      onSelectProject: () => undefined,
      draft: '',
      onDraftChange: () => undefined,
      onCreateAndSend: async () => undefined,
      permissionMode: 'full' as const,
      onPermissionModeChange: () => undefined,
      workMode: 'chat' as const,
      onWorkModeChange: () => undefined,
      providers: PROVIDERS,
      modelMetadata: [],
      selectedProviderId: 'prov-deepseek',
      selectedModelId: 'deepseek-chat',
      onSelectModel: () => undefined,
      reasoningEffort: null,
      onReasoningEffortChange: () => undefined,
      reasoningSliderEffect: 'stars' as const,
      reducedMotion: false,
      onOpenProviderSettings: () => undefined,
      openHandoffs: [handoff],
      onPeekHandoff: async () => handoff,
      onSkipHandoff: () => undefined,
      onClaimHandoff: async () => undefined,
      error: null,
      onDismissError: () => undefined,
    };

    const html = textOf(renderToString(<NewSessionView {...commonProps} />));
    expect(html).toContain('待接续：完成 M5 前端设置与交接横条');
    expect(html).toContain('查看详情');
    expect(html).toContain('本次不接');
    expect(html).toContain('认领并接续');

    const claimingHtml = textOf(
      renderToString(
        <HandoffBanner
          handoffs={[handoff]}
          skippedHandoffIds={[]}
          claimingHandoffId={handoff.id}
          onPeek={async () => handoff}
          onSkip={() => undefined}
          onClaim={async () => undefined}
        />,
      ),
    );
    expect(claimingHtml).toContain('disabled=""');

    const skippedHtml = textOf(
      renderToString(<NewSessionView {...commonProps} skippedHandoffIds={[handoff.id]} />),
    );
    expect(skippedHtml).not.toContain('待接续：完成 M5 前端设置与交接横条');
  });

  it('formatToolRowSummary：将 JSON envelope 转为可读中文摘要，绝不裸露 phase JSON', () => {
    const memSaveEnvelope = JSON.stringify({
      phase: 'result',
      stepIndex: 0,
      toolName: 'memory',
      input: { action: 'save_profile', category: 'identity', label: '期望称呼', value: 'Alice' },
      output: { ok: true },
    });
    expect(formatToolRowSummary('memory', memSaveEnvelope)).toBe('保存画像：期望称呼');

    const memErrEnvelope = JSON.stringify({
      phase: 'result',
      stepIndex: 0,
      toolName: 'memory',
      input: { action: 'save_memory', title: '编码规范' },
      output: { ok: false, code: 'VALIDATION_ERROR', message: '缺少摘要' },
    });
    expect(formatToolRowSummary('memory', memErrEnvelope)).toBe('保存记忆：编码规范（缺少摘要）');

    const handoffEnvelope = JSON.stringify({
      phase: 'result',
      stepIndex: 0,
      toolName: 'memory',
      input: { action: 'create_handoff', title: '收尾交接' },
      output: { ok: true },
    });
    expect(formatToolRowSummary('memory', handoffEnvelope)).toBe('生成交接单：收尾交接');

    const inspectEnvelope = JSON.stringify({
      phase: 'result',
      stepIndex: 0,
      toolName: 'inspect_app',
      input: { section: 'memory' },
      output: { ok: true },
    });
    expect(formatToolRowSummary('inspect_app', inspectEnvelope)).toBe('检查记忆系统快照');

    const readEnvelope = JSON.stringify({
      phase: 'result',
      stepIndex: 1,
      toolName: 'read_file',
      input: { path: 'src/core/memory/memory-service.ts' },
      output: { content: '...' },
    });
    const readSummary = formatToolRowSummary('read_file', readEnvelope);
    expect(readSummary).toBe('src/core/memory/memory-service.ts');
    expect(readSummary).not.toContain('"phase"');

    expect(formatToolRowSummary('run_command', 'npm run check\nok')).toBe('npm run check');
  });

  it('executeClaimHandoffFlow：先建新会话再原子认领；claimed=false 时清理空会话并提示', async () => {
    const handoff = makeHandoff();
    const order: string[] = [];
    const session: Session = {
      id: 'sess_new',
      projectId: 'proj_1',
      title: '接续会话',
      workspaceRoot: 'F:/repo',
      status: 'idle',
      permissionMode: 'full',
      activeTurnId: null,
      draftText: '',
      draftUpdatedAt: null,
      kind: 'main',
      parentSessionId: null,
      providerId: null,
      modelId: null,
      workMode: 'chat',
      archivedAt: null,
      pinnedAt: null,
      starredAt: null,
      sectionId: null,
      deletedAt: null,
      createdAt: '2026-11-21T13:00:00.000Z',
      updatedAt: '2026-11-21T13:00:00.000Z',
    };

    const okResult = await executeClaimHandoffFlow({
      handoff,
      createSession: async () => {
        order.push('createSession');
        return session;
      },
      claimHandoff: async (input) => {
        order.push(`claimHandoff:${input.targetSessionId}`);
        return { claimed: true, handoff: { ...handoff, state: 'accepted' }, reason: null };
      },
    });
    expect(order).toEqual(['createSession', 'claimHandoff:sess_new']);
    expect(okResult.ok).toBe(true);
    expect(okResult.session?.id).toBe('sess_new');

    const cleanupSpy = vi.fn(async () => undefined);
    const conflictResult = await executeClaimHandoffFlow({
      handoff,
      createSession: async () => session,
      claimHandoff: async () => ({
        claimed: false,
        handoff: { ...handoff, state: 'accepted' },
        reason: '已被另一个窗口认领',
      }),
      cleanupSession: cleanupSpy,
    });
    expect(conflictResult.ok).toBe(false);
    expect(conflictResult.reason).toBe('已被另一个窗口认领');
    expect(cleanupSpy).toHaveBeenCalledWith('sess_new');
  });
});

describe('设置页 scope=all 与空项目上下文查询隔离防退化', () => {
  it('activeProjectId=null 且 scope=all 时不传 projectId=null；切到 scope=project 才传 proj_1', () => {
    const profAll = buildProfileListQuery({
      category: 'all',
      scope: 'all',
      activeProjectId: null,
      query: '  ',
      page: 1,
    });
    expect('projectId' in profAll).toBe(false);
    expect(profAll.query).toBeUndefined();

    const profGlobal = buildProfileListQuery({
      category: 'tone',
      scope: 'global',
      activeProjectId: 'proj_1',
      query: '语气',
      page: 2,
    });
    expect('projectId' in profGlobal).toBe(false);

    const profProj = buildProfileListQuery({
      category: 'all',
      scope: 'project',
      projectId: 'proj_2',
      activeProjectId: 'proj_1',
      query: '',
      page: 1,
    });
    expect(profProj.projectId).toBe('proj_2');

    const factsAll = buildMemoryFactsQuery({
      factLayer: 'facts_and_experience',
      factScope: 'all',
      activeProjectId: null,
      factQuery: '',
      factPage: 1,
    });
    const epAll = buildMemoryEpisodesQuery({
      episodeScope: 'all',
      activeProjectId: null,
      episodeQuery: '',
      episodePage: 1,
    });
    const handoffsAll = buildMemoryHandoffsQuery({ handoffFilter: 'all' });
    const supAll = buildMemorySupersededQuery({ mergePage: 1 });
    const revAll = buildMemoryRevokedQuery({ revokedQuery: '', revokedPage: 1 });

    expect('projectId' in factsAll).toBe(false);
    expect('projectId' in epAll).toBe(false);
    expect('projectId' in handoffsAll).toBe(false);
    expect('projectId' in supAll).toBe(false);
    expect('projectId' in revAll).toBe(false);

    const factsProj = buildMemoryFactsQuery({
      factLayer: 'playbook',
      factScope: 'project',
      activeProjectId: 'proj_1',
      factQuery: 'vitest',
      factPage: 1,
    });
    const epProj = buildMemoryEpisodesQuery({
      episodeScope: 'project',
      activeProjectId: 'proj_1',
      episodeQuery: '茶',
      episodePage: 1,
    });
    expect(factsProj.projectId).toBe('proj_1');
    expect(epProj.projectId).toBe('proj_1');

    const strippedPersonal = stripComments(personalPaneSource);
    const strippedMemory = stripComments(memoryPaneSource);
    expect(strippedPersonal).toContain('buildProfileListQuery(');
    expect(strippedMemory).toContain('buildMemoryFactsQuery(');
    expect(strippedMemory).toContain('buildMemoryEpisodesQuery(');
    expect(strippedMemory).toContain('buildMemoryHandoffsQuery(');
    expect(strippedMemory).toContain('buildMemorySupersededQuery(');
    expect(strippedMemory).toContain('buildMemoryRevokedQuery(');
    expect(strippedMemory).toContain('memoryGetStatus()');
    expect(strippedMemory).toContain('memoryRunDream()');
    expect(strippedMemory).toContain('memoryListJournal({ limit: 30 })');
  });
});
