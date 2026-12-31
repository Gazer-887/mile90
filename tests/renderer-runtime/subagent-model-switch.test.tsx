import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
// 源码门禁用 Vite 的 ?raw 导入而不是 node:fs：本目录属于 web 侧类型域
// （tsconfig.node.json 排除 tests/renderer-runtime），用 fs 会把跑不起来的门禁留在仓库里。
import switcherSource from '../../src/renderer/src/components/chat/SubagentModelSwitcher.tsx?raw';
import tabSource from '../../src/renderer/src/components/chat/SubagentSessionTabView.tsx?raw';
import type {
  ModelTarget,
  ProviderConfigPublic,
  SubagentRunRecord,
} from '../../src/shared/contracts';
import type { ModelMetadata } from '../../src/shared/desktop';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index.js';
import {
  SubagentModelSwitcher,
  applySubagentModelChoice,
  buildSubagentModelOptions,
  commitSubagentModelValue,
  decodeSubagentModelValue,
  encodeSubagentModelValue,
} from '../../src/renderer/src/components/chat/SubagentModelSwitcher';
import { SubagentSessionTabView } from '../../src/renderer/src/components/chat/SubagentSessionTabView';

/**
 * 独立专员会话「换模型」入口的回归门禁。
 *
 * 为什么这么写：本仓渲染测试跑在 node env（没有 jsdom / testing-library），
 * React 事件不可点击。所以把「点了菜单到底发了什么 IPC 载荷」抽成
 * applySubagentModelChoice / commitSubagentModelValue 两个纯函数做**真行为**断言，
 * 渲染侧只验「入口存在、选项存在、不该出现的（模糊低价偏好）不存在」。
 * React onChange → commitSubagentModelValue 这一跳在本环境下无法点击，未覆盖，
 * 已在交付说明里如实登记。
 */

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const PROVIDERS: ProviderConfigPublic[] = [
  {
    id: 'prov-1',
    name: 'DeepSeek',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModelId: 'deepseek-chat',
    // defaultModelId 也在 models 里：真实数据就是这样，必须去重，否则下拉出现两个同名项。
    models: ['deepseek-chat', 'deepseek-reasoner'],
    hasApiKey: true,
    updatedAt: '2026-11-22T00:00:00.000Z',
  },
  {
    id: 'prov-local',
    name: '本地 Ollama',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModelId: 'qwen3',
    models: ['qwen3'],
    hasApiKey: false,
    updatedAt: '2026-11-22T00:00:00.000Z',
  },
  {
    id: 'prov-nokey',
    name: '未设 Key 云供应商',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModelId: 'ghost-model',
    models: ['ghost-model'],
    hasApiKey: false,
    updatedAt: '2026-11-22T00:00:00.000Z',
  },
];

const METADATA: ModelMetadata[] = [
  {
    providerId: 'prov-1',
    modelId: 'deepseek-chat',
    displayName: 'DeepSeek V3',
    contextWindowTokens: 64000,
    reasoningEfforts: null,
    defaultReasoningEffort: null,
    supportsStreaming: true,
    supportsReasoning: false,
    supportsToolCalling: true,
  },
];

const RUN: SubagentRunRecord = {
  id: 'run-1',
  parentSessionId: 'sess-main',
  childSessionId: 'sess-child-1',
  tier: 'ephemeral',
  agentSlug: null,
  agentName: '临时检索员',
  taskSummary: '排查登录回调失败原因',
  status: 'done',
  suggestPromote: true,
  promotedSlug: null,
  errorMessage: null,
  createdAt: '2026-11-22T01:00:00.000Z',
  updatedAt: '2026-11-22T01:01:00.000Z',
};

const triggerTagOf = (html: string): string => {
  const match = /<button\b[^>]*aria-label="换模型（下一轮生效）[^>]*>/.exec(html);
  expect(match?.[0]).toContain('aria-haspopup="menu"');
  return match?.[0] ?? '';
};

describe('换模型候选：只列真能跑的「已加入模型」', () => {
  it('按供应商展开、去重、跳过没 Key 的云端供应商、保留本机端点', () => {
    const options = buildSubagentModelOptions(PROVIDERS, METADATA);

    // 前提校准：清单确实取到了内容，否则下面的「不含某个」全是空断言。
    expect(options.length).toBeGreaterThan(0);

    // 1 条 chat + 1 条 reasoner（chat 与 defaultModelId 重复 → 只留一条）+ 1 条本地 qwen3
    expect(options).toHaveLength(3);
    expect(options.filter((item) => item.providerId === 'prov-1').map((item) => item.modelId)).toEqual([
      'deepseek-chat',
      'deepseek-reasoner',
    ]);
    // 本机端点没有 Key 也能跑，必须在清单里。
    expect(options.some((item) => item.providerId === 'prov-local')).toBe(true);
    // 云供应商没 Key 就跑不起来，列出来只会让用户选了报错。
    expect(options.some((item) => item.providerId === 'prov-nokey')).toBe(false);

    // 显示名取自模型元数据；元数据里没有的退回裸模型 ID。
    const chat = options.find((item) => item.modelId === 'deepseek-chat');
    expect(chat?.label).toBe('DeepSeek · DeepSeek V3');
    const reasoner = options.find((item) => item.modelId === 'deepseek-reasoner');
    expect(reasoner?.label).toBe('DeepSeek · deepseek-reasoner');
  });

  it('空清单与缺字段不产生幽灵项', () => {
    expect(buildSubagentModelOptions(null)).toEqual([]);
    expect(buildSubagentModelOptions([])).toEqual([]);
    const emptyProvider: ProviderConfigPublic = {
      id: 'prov-empty',
      name: '空供应商',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      defaultModelId: '',
      models: ['', '   '],
      hasApiKey: true,
      updatedAt: '2026-11-22T00:00:00.000Z',
    };
    expect(buildSubagentModelOptions([emptyProvider])).toEqual([]);
  });
});

describe('换模型取值编解码：继承与具体模型必须分得开', () => {
  it('继承是空串，具体模型是成对 JSON，脏值不冒充继承', () => {
    expect(encodeSubagentModelValue(null)).toBe('');
    expect(encodeSubagentModelValue({ providerId: 'prov-1', modelId: 'deepseek-chat' })).toBe(
      '["prov-1","deepseek-chat"]',
    );

    expect(decodeSubagentModelValue('')).toBeNull();
    expect(decodeSubagentModelValue('   ')).toBeNull();
    expect(decodeSubagentModelValue('["prov-1","deepseek-chat"]')).toEqual({
      providerId: 'prov-1',
      modelId: 'deepseek-chat',
    });

    // 脏值返回 undefined：「继承」语义会让已选模型被静默清掉，必须区分开。
    expect(decodeSubagentModelValue('not-json')).toBeUndefined();
    expect(decodeSubagentModelValue('["prov-1"]')).toBeUndefined();
    expect(decodeSubagentModelValue('[1,2]')).toBeUndefined();
    expect(decodeSubagentModelValue('["   ","deepseek-chat"]')).toBeUndefined();

    const target: ModelTarget = { providerId: 'prov-local', modelId: 'qwen3' };
    expect(decodeSubagentModelValue(encodeSubagentModelValue(target))).toEqual(target);
  });
});

describe('换模型落盘：真的发 IPC，且继承显式传 null', () => {
  it('具体模型原样发 { runId, model }', async () => {
    const calls: Array<{ runId: string; model: ModelTarget | null }> = [];
    const bridge = {
      collaborationSetSubagentModel: async (input: { runId: string; model: ModelTarget | null }) => {
        calls.push(input);
      },
    };

    const target: ModelTarget = { providerId: 'prov-1', modelId: 'deepseek-reasoner' };
    const result = await applySubagentModelChoice(bridge, 'run-1', target);

    // 先证桩被调用过，再证载荷正确——否则「没调用」也会让载荷断言在这类桩上空转。
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ runId: 'run-1', model: target });
    expect(result).toEqual({ ok: true, error: null });
  });

  it('「恢复继承」发的是 model: null，不是省略字段', async () => {
    const calls: Array<{ runId: string; model: ModelTarget | null }> = [];
    const bridge = {
      collaborationSetSubagentModel: async (input: { runId: string; model: ModelTarget | null }) => {
        calls.push(input);
      },
    };

    const result = await applySubagentModelChoice(bridge, 'run-1', null);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ runId: 'run-1', model: null });
    expect('model' in (calls[0] as object)).toBe(true);
    expect(calls[0]?.model).toBeNull();
    expect(result).toEqual({ ok: true, error: null });
  });

  it('宿主没这个接口时如实报错且一发不发；宿主拒绝时把原文带回来', async () => {
    for (const bridge of [null, undefined, {}]) {
      const result = await applySubagentModelChoice(bridge, 'run-1', null);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('当前桌面应用未提供子智能体换模接口');
      expect(result.error).toContain('collaborationSetSubagentModel');
    }

    const rejectedCalls: Array<unknown> = [];
    const rejecting = {
      collaborationSetSubagentModel: async (input: unknown) => {
        rejectedCalls.push(input);
        throw new Error('NOT_FOUND: 未找到子代理运行 run-404');
      },
    };
    const rejected = await applySubagentModelChoice(rejecting, 'run-404', null);
    expect(rejectedCalls).toHaveLength(1);
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain('未找到子代理运行');

    // 没有 runId 时不能把「空 id」发出去，否则宿主侧只会报 schema 错，用户看不懂。
    const skipCalls: Array<unknown> = [];
    const silent = {
      collaborationSetSubagentModel: async (input: unknown) => {
        skipCalls.push(input);
      },
    };
    const skipped = await applySubagentModelChoice(silent, '   ', null);
    expect(skipped.ok).toBe(false);
    expect(skipCalls).toHaveLength(0);
  });

  it('select 的 change 值走同一条链路：脏值不发 IPC，继承照发 null', async () => {
    const calls: Array<{ runId: string; model: ModelTarget | null }> = [];
    const bridge = {
      collaborationSetSubagentModel: async (input: { runId: string; model: ModelTarget | null }) => {
        calls.push(input);
      },
    };

    const garbage = await commitSubagentModelValue(bridge, 'run-1', '{"oops":true}');
    expect(calls).toHaveLength(0);
    expect(garbage.ok).toBe(false);
    expect(garbage.error).toContain('无法识别');

    const inherit = await commitSubagentModelValue(bridge, 'run-1', '');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ runId: 'run-1', model: null });
    expect(inherit.ok).toBe(true);
    expect(inherit.choice).toBeNull();

    const picked = await commitSubagentModelValue(bridge, 'run-1', '["prov-1","deepseek-chat"]');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      runId: 'run-1',
      model: { providerId: 'prov-1', modelId: 'deepseek-chat' },
    });
    expect(picked.choice).toEqual({ providerId: 'prov-1', modelId: 'deepseek-chat' });
  });
});

describe('换模型入口渲染（SSR 可断言的那部分）', () => {
  const renderSwitcher = (choice: ModelTarget | null, providers: typeof PROVIDERS | null = PROVIDERS): string =>
    textOf(
      renderToString(
        <SubagentModelSwitcher
          runId="run-1"
          choice={choice}
          providers={providers}
          modelMetadata={METADATA}
          onApplied={() => undefined}
          onError={() => undefined}
        />,
      ),
    );

  it('共享下拉展示继承和待用模型，拿到清单后可操作', () => {
    const html = renderSwitcher(null);
    expect(html).toContain('data-subagent-model-switcher="run-1"');
    expect(html).toContain('下一轮换模型');
    expect(html).toContain('继承主会话模型');
    const trigger = triggerTagOf(html);
    expect(trigger).toContain('aria-label="换模型（下一轮生效）：下一轮回到继承（跟随主会话）"');
    expect(trigger).not.toMatch(/\sdisabled(?:[=/>\s])/);
    expect(html).not.toContain('aria-busy="true"');

    for (const model of buildSubagentModelOptions(PROVIDERS, METADATA)) {
      expect(triggerTagOf(renderSwitcher(model))).toContain(`title="${model.label}"`);
    }
    expect(html).not.toContain('未设 Key 云供应商');
    expect(triggerTagOf(renderSwitcher(null, null))).toMatch(/\sdisabled(?:[=/>\s])/);
  });

  it('控件措辞不得把待用值称作「当前」（Design.md:145 强制条）', () => {
    // 这个下拉里的值是「下一轮待用」，不是正在跑的模型：可见文案、title、aria-label
    // 三个出口都不许出现「当前」，否则就是把「当前生效 / 下一轮待切换」说反了。
    for (const choice of [null, { providerId: 'prov-1', modelId: 'deepseek-reasoner' }]) {
      const html = renderSwitcher(choice);
      expect(html).toContain('下一轮');
      expect(html).toContain('下一轮换模型');
      expect(html).not.toContain('下一轮换模型（当前');
      // hover 提示说清是「下一轮」，且不含「当前」。
      expect(html).toMatch(/title="换模型：只对后续轮次生效；下一轮[^"]*"/);
      expect(html).not.toMatch(/title="[^"]*当前/);
      expect(triggerTagOf(html)).not.toMatch(/aria-label="[^"]*当前/);
    }
  });

  it('已提交的待用模型会显示出来（换模后页签模型显示的刷新点）', () => {
    const html = renderSwitcher({ providerId: 'prov-1', modelId: 'deepseek-reasoner' });
    expect(html).toContain('aria-label="换模型（下一轮生效）：下一轮用「DeepSeek · deepseek-reasoner」"');
    expect(html).toContain('data-subagent-model-switcher="run-1"');
  });

  it('供应商或模型已不在清单里时，仍显示真实待用模型，不静默跳回继承', () => {
    const html = renderSwitcher({ providerId: 'gone-provider', modelId: 'gone-model' });
    expect(html).toContain('gone-provider · gone-model');
    expect(html).toContain('data-subagent-model-switcher="run-1"');
    // 待用值必须仍被称作「下一轮用 …」，而不是被当成继承/当前。
    expect(triggerTagOf(html)).toContain('下一轮用「gone-provider · gone-model」');
  });

  it('绝不提供模糊低价偏好：只有具体模型与继承两档', () => {
    const html = renderSwitcher(null);
    expect(html).not.toContain('便宜点');
    expect(html).not.toContain('fast-affordable');
    expect(html).not.toContain('preference');
  });
});

describe('子代理会话页签：换模型入口挂在真实 run 上', () => {
  const renderTab = (run: SubagentRunRecord | null, fallbackSessionId: string | null): string =>
    textOf(
      renderToString(
        <SubagentSessionTabView
          run={run}
          fallbackSessionId={fallbackSessionId}
          fallbackTitle="历史子代理会话"
          workspaceRoot="F:/repo"
          approvals={[]}
          onRefreshApprovals={() => undefined}
          onStopRun={() => undefined}
        />,
      ),
    );

  it('可续聊的专员页签里有换模型入口（升格入口只对临时 run 开放，两者互斥）', () => {
    const html = renderTab({ ...RUN, tier: 'persistent' }, null);
    // 先证页签本身渲染了，再断言里面的入口——否则「不含」类断言会在空页面上恒真。
    expect(html).toContain('data-subagent-session-tab="run-1"');
    expect(html).toContain('data-subagent-model-switcher="run-1"');
    expect(html).toContain('下一轮换模型');
    // 已经是专员就不需要再升格一次；升格入口留给临时 run（下一条用例）。
    expect(html).not.toContain('升格为子智能体');
    // 页签这一行同时有「生效模型」（左侧等宽行，来自 session.modelId）与
    // 「下一轮待用」（本控件）。控件这一半不许自称当前。
    expect(html).toContain('title="换模型：只对后续轮次生效；下一轮回到继承（跟随主会话）"');
  });

  it('临时 run 保留升格入口，但不给换模型', () => {
    const html = renderTab(RUN, null);
    expect(html).toContain('data-subagent-session-tab="run-1"');
    expect(html).toContain('升格为子智能体');
    expect(html).not.toContain('data-subagent-model-switcher');
  });

  it('英文页签按运行层级与内置标识取显示名，保留自定义名称和升格 slug', () => {
    const locale = getLocale();
    try {
      setActiveLocale('en-US');
      const builtin = {
        ...RUN, tier: 'persistent', agentSlug: 'code-reviewer', agentName: '代码审查专员',
      } as const;
      const builtinHtml = renderTab(builtin, null);
      expect(builtinHtml).toContain('data-subagent-model-switcher="run-1"');
      expect(builtinHtml).toContain('Code Review Specialist');
      expect(builtinHtml).toContain('Change model for next turn');
      expect(renderTab({ ...builtin, agentName: '用户命名的审查员' }, null))
        .toContain('用户命名的审查员');

      const ephemeralHtml = renderTab({
        ...RUN, agentSlug: null, agentName: '临时子代理', promotedSlug: 'user-defined-slug',
      }, null);
      expect(ephemeralHtml).toContain('Temporary subagent');
      expect(ephemeralHtml).toContain('@user-defined-slug');
      expect(ephemeralHtml).not.toContain('data-subagent-model-switcher');
      expect(renderTab(RUN, null)).toContain('临时检索员');
    } finally {
      setActiveLocale(locale);
    }
  });

  it('只有 fallback 会话（没有可写 run）时不挂换模型，避免点了必然 NOT_FOUND', () => {
    const html = renderTab(null, 'sess-child-9');
    expect(html).toContain('data-subagent-session-tab="sess-child-9"');
    expect(html).toContain('历史子代理会话');
    expect(html).not.toContain('data-subagent-model-switcher');
  });

  it('临时子代理不挂换模型：每次派活都新建子会话，旧会话上的待用模型永远读不到', () => {
    const html = renderTab(RUN, null);
    // 前提校准：页签本身确实渲染了，「不含」才不是空页面上的恒真。
    expect(html).toContain('data-subagent-session-tab="run-1"');
    expect(html).toContain('临时检索员');
    expect(html).not.toContain('data-subagent-model-switcher');
    // 成对：同一个 run 换成可续聊就必须出现——证明上面「不出现」是 tier 判断造成的，
    // 而不是这个页签压根没接控件。
    expect(renderTab({ ...RUN, tier: 'persistent' }, null)).toContain('data-subagent-model-switcher="run-1"');
  });

  it('首帧挂载即回读 run.pendingModel：重开页签不退回继承，auto preference 只读标示且 null 回到继承', () => {
    const exactHtml = textOf(
      renderToString(
        <SubagentSessionTabView
          run={{
            ...RUN,
            tier: 'persistent',
            pendingModel: { providerId: 'prov-1', modelId: 'deepseek-reasoner' },
          }}
          workspaceRoot="F:/tmp"
          approvals={[]}
          onRefreshApprovals={() => undefined}
          onStopRun={() => undefined}
        />,
      ),
    );
    expect(exactHtml).toContain('prov-1 · deepseek-reasoner');
    expect(exactHtml).toContain('下一轮用「prov-1 · deepseek-reasoner」');
    expect(exactHtml).not.toContain('data-subagent-pending-preference');

    const autoHtml = textOf(
      renderToString(
        <SubagentSessionTabView
          run={{
            ...RUN,
            tier: 'persistent',
            pendingModel: { preference: 'fast-affordable' },
          }}
          workspaceRoot="F:/tmp"
          approvals={[]}
          onRefreshApprovals={() => undefined}
          onStopRun={() => undefined}
        />,
      ),
    );
    expect(autoHtml).toContain('data-subagent-pending-preference="run-1"');
    expect(autoHtml).toContain('下一轮：自动挑选待用模型');

    const clearedHtml = textOf(
      renderToString(
        <SubagentSessionTabView
          run={{
            ...RUN,
            tier: 'persistent',
            pendingModel: null,
          }}
          workspaceRoot="F:/tmp"
          approvals={[]}
          onRefreshApprovals={() => undefined}
          onStopRun={() => undefined}
        />,
      ),
    );
    expect(clearedHtml).toContain('下一轮回到继承（跟随主会话）');
    expect(clearedHtml).not.toContain('data-subagent-pending-preference');
  });
});

describe('源码门禁：无硬编码 hex、无 BOM、无模糊低价偏好、无金额词汇', () => {
  it('新增与改动的两个文件都干净', () => {
    for (const [name, content] of [
      ['SubagentModelSwitcher.tsx', switcherSource],
      ['SubagentSessionTabView.tsx', tabSource],
    ] as Array<[string, string]>) {
      expect(content.charCodeAt(0), `${name} 含 UTF-8 BOM`).not.toBe(0xfeff);
      const codeOnly = stripComments(content);
      expect(codeOnly, `${name} 含硬编码 hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(codeOnly, `${name} 含 Swarm`).not.toMatch(/\bswarm\b/i);
      // preference 分支在子代理侧没接异步，渲染层不许露出它。
      expect(codeOnly, `${name} 露出模糊低价偏好`).not.toContain('fast-affordable');
    }
    const switcherCode = stripComments(switcherSource);
    // 措辞回归防线：控件代码（注释已剥）里不许把这个待用值说成「当前选择/当前「X」」。
    // 注意「当前宿主未提供…」这类宿主可用性文案不是同一个意思，不该被这条误伤。
    expect(switcherCode, 'SubagentModelSwitcher 又把待用值称作「当前选择」').not.toContain('当前选择');
    expect(switcherCode, 'SubagentModelSwitcher 又把待用值称作「当前「…」」').not.toContain('当前「');
    for (const forbidden of ['¥', '￥', 'USD', '费用', '成本', '计价', '账单']) {
      expect(switcherCode, `SubagentModelSwitcher 含 ${forbidden}`).not.toContain(forbidden);
    }
  });
});
