import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index';
import { GenuiPanelDock } from '../../src/renderer/src/components/genui/GenuiPanelDock';
import { GenuiBlock, canRenderGenui } from '../../src/renderer/src/components/genui/GenuiBlock';
import {
  EMPTY_INTERACTION_STATE,
  RenderNode,
  type GenuiActionContext,
} from '../../src/renderer/src/components/genui/RenderNode';
import type { GenuiNode } from '../../src/shared/genui/client/spec';
import { GenuiPanelContext } from '../../src/renderer/src/components/genui/panel-context';
import {
  compileSubmissionRegistry,
  resolveSubmitState,
} from '../../src/shared/genui/client/submission-registry';
import { resolveFenceSpec } from '../../src/shared/genui/shared/fence-resolve';

// GenUI 原生渲染层测试（SSR 字符串断言，验证组件真实产出与降级）。

function makeCtx(overrides: Partial<GenuiActionContext> = {}): GenuiActionContext {
  return {
    state: EMPTY_INTERACTION_STATE,
    registry: compileSubmissionRegistry({ items: [] }),
    blockId: 'test-block',
    setField: () => undefined,
    setAnswer: () => undefined,
    toggleMulti: () => undefined,
    lock: () => undefined,
    resetGroups: () => undefined,
    setCellEdit: () => undefined,
    ...overrides,
  };
}

function render(node: Record<string, unknown>, ctx: GenuiActionContext = makeCtx()): string {
  return renderToString(
    React.createElement(RenderNode, { node: node as unknown as GenuiNode, ctx }),
  );
}

describe('GenUI 原生渲染层', () => {
  it.each([
    ['zh-CN', '生成界面：实验面板', '关闭生成界面面板', '提交', '复制 CSV', '下一项', '图表没有数据', '3D 场景没有网格数据', '路径'],
    ['en-US', 'Generated interface: 实验面板', 'Close generated interface panel', 'Submit', 'Copy CSV', 'Next item', 'No chart data', 'No meshes in this 3D scene', 'Breadcrumb'],
  ] as const)('面板按 %s 呈现系统文案并保留模型内容', (locale, panel, close, submit, copy, next, chart, scene, breadcrumb) => {
    const previous = getLocale();
    try {
      setActiveLocale(locale);
      const items = [
        { type: 'submit', action: 'send-form' },
        { type: 'table', columns: ['原始列名'], rows: [['原始数据']], export: true },
        { type: 'carousel', items: [{ type: 'text', content: '原始内容' }, { type: 'text', content: '下一页正文' }] },
        { type: 'chart' },
        { type: 'scene3d' },
        { type: 'breadcrumb', items: ['原始路径'] },
      ] as unknown as GenuiNode[];
      const html = renderToString(<GenuiPanelDock
        spec={{ items, title: '实验面板' }} panelId="localized-panel" interaction={makeCtx()} onClose={() => undefined}
      />);
      for (const label of [panel, close, submit, copy, next, chart, scene, breadcrumb, '原始列名', '原始数据', '原始内容']) {
        expect(html).toContain(label);
      }
    } finally {
      setActiveLocale(previous);
    }
  });

  it.each([
    ['', '源码为空', 'the source is empty'],
    ['sequenceDiagram\nA->>B: 模型文本', '目前只支持流程图', 'only flowchart or graph syntax is supported'],
    ['flowchart TD\nsubgraph 原始图', '暂不支持语法「subgraph」', 'the syntax &quot;subgraph&quot; is unsupported'],
    ['flowchart TD', '没有解析到节点', 'no nodes were found'],
  ])('Mermaid 源码 %j 在两种语言显示对应诊断和原始内容', (code, chinese, english) => {
    const previous = getLocale();
    try {
      setActiveLocale('zh-CN');
      expect(render({ type: 'mermaid', code })).toContain(chinese);
      setActiveLocale('en-US');
      const html = render({ type: 'mermaid', code });
      expect(html).toContain(english);
      expect(html).not.toContain(chinese);
      expect(html).toContain(`<code>${code.replaceAll('>', '&gt;')}</code>`);
    } finally {
      setActiveLocale(previous);
    }
  });
  it('GenuiBlock：合法围栏渲染标题与组件内容', () => {
    const raw = JSON.stringify({
      title: '季度概览',
      items: [
        { type: 'stat', label: '营收', value: '128 万', delta: '+12%' },
        { type: 'text', content: '同比增长' },
      ],
    });
    const html = renderToString(React.createElement(GenuiBlock, { raw, settled: true }));
    expect(html).toContain('季度概览');
    expect(html).toContain('营收');
    expect(html).toContain('128 万');
    expect(html).toContain('同比增长');
    expect(html).toContain('+12%');
  });

  it('GenuiBlock：非法围栏返回 null（调用方回退代码块）', () => {
    const html = renderToString(
      React.createElement(GenuiBlock, { raw: 'not json', settled: true }),
    );
    expect(html).toBe('');
    expect(canRenderGenui('not json', true)).toBe(false);
  });

  it('GenuiBlock：流式部分渲染已闭合前缀', () => {
    const raw = '{"items":[{"type":"text","content":"已完成部分"},{"type":"stat","label":"未';
    expect(canRenderGenui(raw, false)).toBe(true);
    const html = renderToString(React.createElement(GenuiBlock, { raw, settled: false }));
    expect(html).toContain('已完成部分');
  });

  it('布局组件：grid/card 产出结构', () => {
    const html = render({
      type: 'grid',
      cols: 2,
      items: [
        { type: 'card', title: '卡片A', items: [{ type: 'text', content: '内容A' }] },
        { type: 'card', title: '卡片B', items: [{ type: 'text', content: '内容B' }] },
      ],
    });
    expect(html).toContain('grid-template-columns:repeat(2');
    expect(html).toContain('卡片A');
    expect(html).toContain('内容B');
  });

  it('table：列头与行数据渲染', () => {
    const html = render({
      type: 'table',
      columns: [{ key: 'name', label: '名称' }, { key: 'count', label: '数量' }],
      rows: [{ name: '甲', count: 3 }, { name: '乙', count: 1 }],
    });
    expect(html).toContain('名称');
    expect(html).toContain('数量');
    expect(html).toContain('甲');
    expect(html).toContain('乙');
    expect(html).toContain('<table');
  });

  it('callout/badge/progress：语义色调与进度属性', () => {
    const callout = render({ type: 'callout', tone: 'error', title: '错误', content: '出错详情' });
    expect(callout).toContain('出错详情');
    expect(callout).toContain('var(--status-danger)');
    const badge = render({ type: 'badge', label: '完成', tone: 'success' });
    expect(badge).toContain('完成');
    const progress = render({ type: 'progress', value: 60, label: '进度' });
    expect(progress).toContain('aria-valuenow="60"');
    expect(progress).toContain('width:60%');
  });

  it('button：无 action 时为静态呈现，不假装可点', () => {
    const noAction = render({ type: 'button', label: '空动作' });
    // T-11：以前是 disabled 的 <button>，看着能点、点不动；现在明确是展示态。
    expect(noAction).not.toContain('<button');
    expect(noAction).toContain('空动作');
    expect(noAction).toContain('未绑定动作');
    const withAction = renderToString(
      React.createElement(RenderNode, {
        node: { type: 'button', label: '执行', action: 'run-task' } as unknown as GenuiNode,
        ctx: makeCtx({ onAction: () => undefined }),
      }),
    );
    expect(withAction).toContain('执行');
    expect(withAction).not.toContain('disabled=""');
  });

  it('表单：input/select/checkbox/radio/switch/slider/submit 渲染', () => {
    expect(render({ type: 'input', label: '姓名', id: 'name', placeholder: '请输入' })).toContain('姓名');
    expect(render({ type: 'select', label: '城市', options: ['北京', '上海'] })).toContain('北京');
    expect(render({ type: 'checkbox', label: '同意', group: 'g' })).toContain('同意');
    const radio = render({ type: 'radio', label: '题', group: 'q1', options: ['A', 'B'], answer: 0 });
    expect(radio).toContain('A');
    expect(render({ type: 'switch', label: '开关' })).toContain('开关');
    expect(render({ type: 'slider', label: '音量', min: 0, max: 100, value: 30 })).toContain('音量');
    expect(render({ type: 'submit', label: '交卷', groups: ['q1'] })).toContain('交卷');
  });

  it('下拉保留原生提交字段，锁定时禁用，旧选项失效时回到首项', () => {
    const city = { type: 'select', id: 'city', label: '城市', options: ['北京', '上海'] };
    const state = { ...EMPTY_INTERACTION_STATE, fields: { city: '上海' } };
    const chosen = render(city, makeCtx({ state }));
    expect(chosen).toContain('title="上海"');
    expect(chosen).toMatch(/<input\b(?=[^>]*type="hidden")(?=[^>]*name="city")(?=[^>]*value="上海")[^>]*>/);
    expect(chosen).not.toContain('<select');
    const locked = render(city, makeCtx({ state: { ...state, locked: true } }));
    expect(locked).toMatch(/<input\b(?=[^>]*name="city")(?=[^>]* disabled="")[^>]*>/);
    expect(render({ ...city, options: ['北京'] }, makeCtx({ state }))).toContain('value="北京"');
    expect(render({ ...city, options: [] }, makeCtx({ state }))).not.toContain('name="city"');
  });

  it('quiz：题目与选项渲染，本地判题', () => {
    const html = render({
      type: 'quiz',
      question: '1+1=?',
      options: [{ label: '2', correct: true, feedback: '对' }, { label: '3' }],
      explanation: '基础算术',
    });
    expect(html).toContain('1+1=?');
    expect(html).toContain('2');
    expect(html).toContain('3');
  });

  it('radio 卷子锁定后展示判分结果（guard 规整形态：options 字符串、answer 节点级索引）', () => {
    const ctx = makeCtx({
      state: { answers: { q1: 'A' }, multiAnswers: {}, fields: {}, cellEdits: {}, locked: true },
    });
    const html = render(
      { type: 'radio', group: 'q1', options: ['A', 'B'], answer: 0, explanation: '正确解释' },
      ctx,
    );
    expect(html).toContain('正确');
    const wrongCtx = makeCtx({
      state: { answers: { q1: 'B' }, multiAnswers: {}, fields: {}, cellEdits: {}, locked: true },
    });
    const wrongHtml = render(
      { type: 'radio', group: 'q1', options: ['A', 'B'], answer: 0, explanation: '正确解释' },
      wrongCtx,
    );
    expect(wrongHtml).toContain('错误');
    expect(wrongHtml).toContain('正确答案：');
  });

  it('真实管道：radio+submit 卷子经 guard 规整后本地判卷条件成立', () => {
    const raw = JSON.stringify({
      items: [
        { type: 'radio', group: 'q1', label: '题1', options: ['A', 'B'], answer: 0 },
        { type: 'radio', group: 'q2', label: '题2', options: ['C', 'D'], answer: 'D' },
        { type: 'submit', label: '交卷', groups: ['q1', 'q2'] },
      ],
    });
    const spec = resolveFenceSpec(raw, { settled: true });
    expect(spec).not.toBeNull();
    const registry = compileSubmissionRegistry(spec!);
    // 未作答：进度 0；localGradeEligible 表示「可纯本地判卷的形态」（全 radio 且带 answer），
    // 与是否作答无关——按钮禁用由 answered<total 的 ready 闸控制。
    const empty = resolveSubmitState({
      registry,
      groups: ['q1', 'q2'],
      state: { answers: {}, multiAnswers: {}, fields: {}, secretFields: new Set() },
    });
    expect(empty.answered).toBe(0);
    expect(empty.localGradeEligible).toBe(true);
    // 全部作答：满足纯本地判卷条件
    const answered = resolveSubmitState({
      registry,
      groups: ['q1', 'q2'],
      state: { answers: { q1: 'A', q2: 'D' }, multiAnswers: {}, fields: {}, secretFields: new Set() },
    });
    expect(answered.answered).toBe(2);
    expect(answered.localGradeEligible).toBe(true);
    // 渲染块含交卷按钮
    const html = renderToString(React.createElement(GenuiBlock, { raw, settled: true }));
    expect(html).toContain('交卷');
  });

  it('table 本地过滤：真实 guard 管道规整 filterColumn 为数字索引后按列筛选', () => {
    const raw = JSON.stringify({
      items: [
        { type: 'input', id: 'q', placeholder: '筛选' },
        {
          type: 'table',
          columns: [{ key: 'name', label: '名称' }, { key: 'count', label: '数量' }],
          rows: [{ name: '甲', count: 3 }, { name: '乙', count: 1 }],
          filter: 'q',
          filterColumn: 0,
        },
      ],
    });
    const spec = resolveFenceSpec(raw, { settled: true });
    expect(spec).not.toBeNull();
    const table = spec!.items.find((n) => n.type === 'table') as unknown as Record<string, unknown>;
    // guard 规整后 filterColumn 为数字列索引（非字符串 key）。
    expect(table.filterColumn).toBe(0);
    const ctx = makeCtx({
      state: { answers: {}, multiAnswers: {}, fields: { q: '甲' }, cellEdits: {}, locked: false },
    });
    const html = render(table, ctx);
    expect(html).toContain('甲');
    expect(html).not.toContain('乙');
  });

  it('link：仅 http(s)/mailto 渲染为链接，危险协议降级文本', () => {
    const safe = render({ type: 'link', label: '文档', href: 'https://example.com' });
    expect(safe).toContain('href="https://example.com"');
    expect(safe).toContain('rel="noreferrer noopener"');
    const unsafe = render({ type: 'link', label: '恶意', href: 'javascript:alert(1)' });
    expect(unsafe).not.toContain('href=');
    expect(unsafe).toContain('恶意');
  });

  it('重型组件：scene3d 走 CSS 3D 空态，echart 明确引导换 chart，不阻断整块', () => {
    // scene3d 现在有 CSS 3D 渲染（S8b），空网格给明确空态。
    const html = render({ type: 'scene3d', meshes: [] });
    expect(html).toContain('3D 场景没有网格数据');
    // echart 仍不渲染（不引入 1MB 依赖），如实引导改用 chart。
    const echart = render({ type: 'echart', option: {} });
    expect(echart).toContain('当前无法显示 ECharts 图表');
    expect(echart).toContain('可以改用内置的柱状图、折线图或环形图');
    const block = renderToString(
      React.createElement(GenuiBlock, {
        raw: JSON.stringify({
          items: [
            { type: 'text', content: '前' },
            { type: 'scene3d', meshes: [] },
            { type: 'text', content: '后' },
          ],
        }),
        settled: true,
      }),
    );
    expect(block).toContain('前');
    expect(block).toContain('后');
    expect(block).toContain('3D 场景没有网格数据');
    // 未知类型仍然给通用占位，而不是静默空白。
    expect(render({ type: 'unknown-widget' })).toContain('暂不支持显示组件 unknown-widget');
  });

  it('timeline/steps/keyvalue/file-tree 渲染', () => {
    const timeline = render({ type: 'timeline', items: [{ title: '启动', time: '09:00' }] });
    expect(timeline).toContain('启动');
    expect(timeline).toContain('09:00');
    const steps = render({ type: 'steps', current: 1, steps: [{ title: '一' }, { title: '二' }] });
    expect(steps).toContain('一');
    expect(steps).toContain('二');
    const kv = render({ type: 'keyvalue', pairs: [{ key: '主机', value: 'srv-1' }] });
    expect(kv).toContain('主机');
    expect(kv).toContain('srv-1');
    const tree = render({
      type: 'file-tree',
      items: [{ name: 'src', type: 'dir', children: [{ name: 'a.ts', type: 'file' }] }],
    });
    expect(tree).toContain('src');
    expect(tree).toContain('a.ts');
  });

  it('table：types 列形态、合计行、导出入口、可编辑输入框', () => {
    const html = render({
      type: 'table',
      columns: [{ key: 'name', label: '名称' }, { key: 'count', label: '数量' }, { key: 'rate', label: '进度' }],
      rows: [
        { name: '甲', count: 3, rate: 60 },
        { name: '乙', count: 1, rate: 30 },
      ],
      types: ['text', 'num', 'bar'],
      total: true,
      export: true,
      editable: true,
    });
    // 合计行求和：3 + 1 = 4（数量列）；bar 列是占比，不参与合计。
    expect(html).toContain('合计');
    expect(html).toContain('>4<');
    // 导出入口
    expect(html).toContain('复制 Markdown');
    expect(html).toContain('复制 CSV');
    // 可编辑：文字/数字单元格渲染为输入框并带可访问名；bar 列保持只读展示。
    expect(html).toContain('可直接编辑单元格');
    expect(html).toContain('第 1 行 名称 单元格');
    expect(html).not.toContain('第 1 行 进度 单元格');
    // bar 列画出轨道
    expect(html).toContain('width:60%');
  });

  it('table：只读表不出现编辑控件，空数据给出空态', () => {
    const readonly = render({
      type: 'table',
      columns: ['名称'],
      rows: [['甲']],
    });
    expect(readonly).not.toContain('可直接编辑单元格');
    expect(readonly).not.toContain('<input');
    const empty = render({ type: 'table', columns: ['名称'], rows: [] });
    expect(empty).toContain('没有数据行');
  });

  it('table：details 主从明细可展开', () => {
    const html = render({
      type: 'table',
      columns: ['名称'],
      rows: [['甲']],
      details: [[{ type: 'text', content: '甲的明细' }]],
    });
    expect(html).toContain('展开明细');
  });

  it('chart：柱状/折线/环形渲染真实数值，无数据给空态', () => {
    const bars = render({
      type: 'chart',
      data: [{ label: '一月', value: 12 }, { label: '二月', value: 20 }],
    });
    expect(bars).toContain('<svg');
    expect(bars).toContain('一月');
    const line = render({
      type: 'chart',
      kind: 'line',
      data: [{ label: 'a', value: 1 }, { label: 'b', value: 3 }],
    });
    expect(line).toContain('折线图');
    const donut = render({
      type: 'chart',
      kind: 'donut',
      data: [{ label: '甲', value: 75 }, { label: '乙', value: 25 }],
    });
    expect(donut).toContain('75%');
    expect(render({ type: 'chart', data: [] })).toContain('图表没有数据');
  });

  it('plot：表达式采样绘制，参数滑条存在', () => {
    const html = render({
      type: 'plot',
      series: [{ expr: 'a*sin(x)', params: [{ name: 'a', value: 1, min: 0, max: 3 }] }],
    });
    expect(html).toContain('<polyline');
    expect(html).toContain('type="range"');
  });

  it('map：坐标点与图例渲染，空位置给空态', () => {
    const html = render({
      type: 'map',
      locations: [
        { id: 'a', label: '北京', coordinates: [116.4, 39.9] },
        { id: 'b', label: '上海', coordinates: [121.5, 31.2] },
      ],
    });
    expect(html).toContain('北京');
    expect(html).toContain('上海');
    expect(render({ type: 'map', locations: [] })).toContain('地图没有可显示的位置点');
  });

  it('diagram：有坐标画 SVG，无坐标降级为节点列表（不假装出图）', () => {
    const positioned = render({
      type: 'diagram',
      kind: 'architecture',
      nodes: [
        { id: 'a', label: '入口', x: 0, y: 0, w: 96, h: 48 },
        { id: 'b', label: '存储', x: 200, y: 0, w: 96, h: 48 },
      ],
      edges: [{ from: 'a', to: 'b' }],
    });
    expect(positioned).toContain('<svg');
    expect(positioned).toContain('入口');
    const unpositioned = render({
      type: 'diagram',
      kind: 'flowchart',
      nodes: [{ id: 'a', label: '开始' }],
    });
    expect(unpositioned).toContain('按节点列表呈现');
  });

  it('image/svg：有地址渲染媒体，缺失地址给明确空态', () => {
    const image = render({ type: 'image', src: 'https://example.com/a.png', alt: '示例图' });
    expect(image).toContain('src="https://example.com/a.png"');
    expect(render({ type: 'image' })).toContain('图片缺少地址');
    const svg = render({ type: 'svg', code: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' });
    expect(svg).toContain('data:image/svg+xml');
    expect(render({ type: 'svg' })).toContain('图形缺少 SVG 源码');
  });

  it('panel 围栏：无面板宿主时退回内联渲染（内容不静默消失）', () => {
    const html = renderToString(
      React.createElement(GenuiBlock, {
        raw: JSON.stringify({ panel: true, title: '停靠面板', items: [{ type: 'text', content: '面板内容' }] }),
        settled: true,
      }),
    );
    expect(html).toContain('面板内容');
  });

  it('panel 围栏：有面板宿主时正文只留引用行', () => {
    const published: Array<{ sourceId: string; title?: string }> = [];
    const api = {
      spec: null,
      open: true,
      publish: (sourceId: string, spec: { title?: string }) => published.push({ sourceId, title: spec.title }),
      release: () => undefined,
      openPanel: () => undefined,
      closePanel: () => undefined,
    };
    // SSR 不跑 effect，故这里断言的是「渲染成引用行」这一路径本身。
    const html = renderToString(
      React.createElement(
        GenuiPanelContext.Provider,
        { value: api },
        React.createElement(GenuiBlock, {
          raw: JSON.stringify({ panel: true, title: '停靠面板', items: [{ type: 'text', content: '面板内容' }] }),
          settled: true,
          messageId: 'msg-1',
          fenceIndex: 2,
        }),
      ),
    );
    expect(html).toContain('已在面板打开');
    expect(html).toContain('停靠面板');
    expect(html).not.toContain('面板内容');
    expect(html).toContain('data-genui-panel-ref="fence:msg-1#2"');
  });
});