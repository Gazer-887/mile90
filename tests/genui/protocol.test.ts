import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  isRenderableProcess,
  partialRepairGenuiSpec,
  processGenuiSpec,
  repairGenuiSpec,
  validateGenuiChartSemantics,
} from '../../src/shared/genui/client/guard.js';
import { normalizeGenuiSpec } from '../../src/shared/genui/client/genui-runtime/normalize.js';
import { color, safeHref, safeMediaSrc } from '../../src/shared/genui/client/genui-runtime/value-utils.js';
import { compileMathExpr } from '../../src/shared/genui/client/safe-math.js';
import { isGenuiFenceLanguage, normalizeFenceLanguage } from '../../src/shared/genui/shared/fence-language.js';
import { resolveFence, resolveFenceSpec } from '../../src/shared/genui/shared/fence-resolve.js';
import { GENUI_TEACHING_TEXT } from '../../src/shared/genui/teaching.js';

// GenUI 协议层契约测试（移植层回归基线，规格真源见 src/shared/genui/NOTICE.md）。

test('围栏语言归一：大小写/空白/尾部标点容错，真实语言名不误接管', () => {
  assert.equal(normalizeFenceLanguage('dsh-ui'), 'dsh-ui');
  assert.equal(normalizeFenceLanguage('  DSH-UI  '), 'dsh-ui');
  assert.equal(normalizeFenceLanguage('dsh-ui>'), 'dsh-ui');
  assert.equal(normalizeFenceLanguage('dsh-ui`'), 'dsh-ui');
  assert.equal(normalizeFenceLanguage('dsh-ui.'), 'dsh-ui');
  assert.equal(normalizeFenceLanguage('dsh-ui」'), 'dsh-ui');
  assert.equal(isGenuiFenceLanguage('dsh-ui-xxx'), false);
  assert.equal(isGenuiFenceLanguage('json'), false);
  assert.equal(isGenuiFenceLanguage('svg'), false);
  assert.equal(isGenuiFenceLanguage(null), false);
  assert.equal(isGenuiFenceLanguage(undefined), false);
});

test('resolveFence：完整合法 spec 可渲染', () => {
  const raw = JSON.stringify({
    title: '测试',
    items: [
      { type: 'text', content: '你好' },
      { type: 'stat', label: '数量', value: '42' },
    ],
  });
  const spec = resolveFenceSpec(raw, { settled: true });
  assert.ok(spec);
  assert.equal(spec!.items.length, 2);
  assert.equal(spec!.title, '测试');
});

test('resolveFence：流式部分解析渲染已闭合前缀，未完成尾部丢弃', () => {
  const raw = '{"items":[{"type":"text","content":"已完成"},{"type":"stat","label":"进';
  const streaming = resolveFence(raw, { settled: false });
  assert.ok(streaming.spec, '流式应渲染已闭合组件前缀');
  assert.equal(streaming.spec!.items.length, 1);
  assert.equal((streaming.spec!.items[0] as { content: string }).content, '已完成');
});

test('resolveFence：tier-2 补全仅回合结束生效', () => {
  const raw = '{"items":[{"type":"text","content":"收尾"}';
  const streaming = resolveFenceSpec(raw, { settled: false });
  const settled = resolveFenceSpec(raw, { settled: true });
  assert.ok(settled, '回合结束应补全闭合符');
  // 流式不强制补全（可能为 null 或前缀），但不得抛错
  assert.ok(streaming === null || Array.isArray(streaming.items));
});

test('resolveFence：非法正文返回 null 不抛错', () => {
  assert.equal(resolveFenceSpec('not json at all', { settled: true }), null);
  assert.equal(resolveFenceSpec('', { settled: true }), null);
  assert.equal(resolveFenceSpec('{"items": "not-array"}', { settled: true }), null);
});

test('processGenuiSpec：白名单重建与 clamp', () => {
  const processed = processGenuiSpec({
    gap: 999,
    items: [{ type: 'col', gap: 500, items: [{ type: 'text', content: 'x' }] }],
  });
  assert.ok(isRenderableProcess(processed));
  assert.equal(processed.spec!.gap, 96);
  const col = processed.spec!.items[0] as { gap: number };
  assert.equal(col.gap, 96);
});

test('processGenuiSpec：未知 type 保持不透明，不触发原生校验失败', () => {
  const processed = processGenuiSpec({
    items: [{ type: 'custom-widget', payload: { a: 1 } }],
  });
  assert.ok(isRenderableProcess(processed));
  assert.equal(processed.spec!.items.length, 1);
});

test('processGenuiSpec：必填缺失报错', () => {
  const processed = processGenuiSpec({ items: [{ type: 'stat', label: '缺 value' }] });
  assert.ok(processed.errors.length > 0);
});

test('chart 语义：donut 禁 series', () => {
  const errors = validateGenuiChartSemantics({
    type: 'chart',
    kind: 'donut',
    data: [{ label: 'a', value: 1 }],
    series: [{ label: 's', points: [{ label: 'a', value: 1 }] }],
  });
  assert.ok(errors.length > 0);
});

test('chart 语义：空数据不判结构错误，节点保留由渲染层给空态', () => {
  // 丢节点会让用户什么也看不到（像界面坏了）；渲染层已有「图表没有数据」空态。
  for (const spec of [
    { type: 'chart', kind: 'bars', data: [] },
    { type: 'chart', kind: 'line', series: [] },
    { type: 'chart', kind: 'bars', data: [], series: [{ label: 's', data: [] }] },
  ]) {
    assert.deepEqual(validateGenuiChartSemantics(spec), [], JSON.stringify(spec));
  }
  // donut 是单系列形态，仍必须有 data。
  assert.ok(
    validateGenuiChartSemantics({ type: 'chart', kind: 'donut', data: [] }).length > 0,
  );
});

test('normalize：别名归一（badge text→label、callout danger→error）', () => {
  const normalized = normalizeGenuiSpec({
    items: [
      { type: 'badge', text: '标签' },
      { type: 'callout', content: '内容', tone: 'danger' },
    ],
  });
  const items = (normalized.value as { items: Array<Record<string, unknown>> }).items;
  assert.equal(items[0].label, '标签');
  assert.equal(items[1].tone, 'error');
});

test('根形态容错：裸数组归一为 items 包壳；单组件根由 guard 管线包壳', () => {
  const arrayRoot = normalizeGenuiSpec([{ type: 'text', content: 'a' }]);
  assert.ok(Array.isArray((arrayRoot.value as { items: unknown[] }).items));
  // normalize 保留单组件根为节点（数据组件的 items 别名仍须生效）；
  // 包壳发生在 guard 管线（wrapSingleComponentRoot）。
  const singleRoot = normalizeGenuiSpec({ type: 'text', content: 'b' });
  assert.equal((singleRoot.value as { type: string }).type, 'text');
  const processed = processGenuiSpec({ type: 'text', content: 'b' });
  assert.ok(isRenderableProcess(processed));
  assert.equal(processed.spec!.items.length, 1);
});

test('partialRepairGenuiSpec：坏节点剪除后重跑可渲染', () => {
  const processed = processGenuiSpec({
    items: [
      { type: 'text', content: '好节点' },
      { type: 'stat', label: '坏节点缺 value' },
    ],
  });
  const repaired = partialRepairGenuiSpec(processed);
  assert.ok(repaired);
  assert.equal(repaired!.items.length, 1);
  assert.equal((repaired!.items[0] as { content: string }).content, '好节点');
});

test('值安全：href 仅 http(s)/mailto，媒体拒危险协议，色值白名单', () => {
  assert.equal(safeHref('https://example.com'), 'https://example.com');
  assert.equal(safeHref('mailto:a@b.c'), 'mailto:a@b.c');
  assert.equal(safeHref('javascript:alert(1)'), undefined);
  assert.equal(safeHref('data:text/html,x'), undefined);
  assert.equal(safeMediaSrc('file:///etc/passwd'), undefined);
  assert.equal(safeMediaSrc('javascript:x'), undefined);
  assert.equal(safeMediaSrc('https://example.com/a.png'), 'https://example.com/a.png');
  assert.equal(color('#ff0000'), '#ff0000');
  assert.equal(color('rgb(1,2,3)'), 'rgb(1,2,3)');
  assert.equal(color('red'), undefined);
  assert.equal(color('url(javascript:x)'), undefined);
});

test('安全数学：白名单表达式可求值，危险语法拒绝', () => {
  const fn = compileMathExpr('sin(x) + 2');
  assert.ok(fn);
  assert.ok(Math.abs(fn!(0) - 2) < 1e-9);
  assert.equal(compileMathExpr('process.exit(1)'), null);
  assert.equal(compileMathExpr('fetch("x")'), null);
  assert.equal(compileMathExpr('constructor'), null);
});

test('教学文本：含围栏契约与本地优先协议，不含未移植工具引用', () => {
  assert.ok(GENUI_TEACHING_TEXT.includes('dsh-ui'));
  assert.ok(GENUI_TEACHING_TEXT.includes('[genui-action]'));
  assert.ok(GENUI_TEACHING_TEXT.includes('秘密禁令'));
  assert.ok(GENUI_TEACHING_TEXT.includes('本地优先'));
  assert.ok(!GENUI_TEACHING_TEXT.includes('render_ui'));
  assert.ok(!GENUI_TEACHING_TEXT.includes('validate_dsh_ui'));
  // `dsh-ui` 是围栏语法、不是工具名：模型把它当工具调用曾导致整轮 abort
  // （M4 切片 8 真机验收实测）。这条断言钉住消歧句必须存在。
  assert.ok(
    GENUI_TEACHING_TEXT.includes('不是可调用的工具'),
    '必须明确说明 dsh-ui 不是工具，否则模型会把它当工具调用并整轮失败',
  );
  assert.ok(GENUI_TEACHING_TEXT.includes('回答正文里的围栏语法'));
});
test('G3 新增协议字段：table.editable/editAction 与 chart/plot.action 经 guard 保留', () => {
  const table = repairGenuiSpec({
    items: [
      {
        type: 'table',
        columns: ['名称', '数量'],
        rows: [['甲', 3]],
        editable: true,
        editAction: 'panel-edit',
      },
    ],
  });
  const tableNode = table?.items[0] as unknown as Record<string, unknown>;
  assert.equal(tableNode.editable, true);
  assert.equal(tableNode.editAction, 'panel-edit');

  // 非布尔真值不升级成可编辑（防止 "true" 字符串把只读表变可写）。
  const notEditable = repairGenuiSpec({
    items: [{ type: 'table', columns: ['名称'], rows: [['甲']], editable: 'true' }],
  });
  assert.equal((notEditable?.items[0] as unknown as Record<string, unknown>).editable, undefined);

  const chart = repairGenuiSpec({
    items: [{ type: 'chart', data: [{ label: 'a', value: 1 }], action: 'pick' }],
  });
  assert.equal((chart?.items[0] as unknown as Record<string, unknown>).action, 'pick');

  const plot = repairGenuiSpec({
    items: [{ type: 'plot', series: [{ expr: 'x' }], action: 'sample' }],
  });
  assert.equal((plot?.items[0] as unknown as Record<string, unknown>).action, 'sample');
});

test('G3 面板标志：panel/append 经 guard 与单组件包装都保留', () => {
  const spec = repairGenuiSpec({
    panel: true,
    append: true,
    items: [{ type: 'text', content: '面板' }],
  });
  assert.equal(spec?.panel, true);
  assert.equal(spec?.append, true);

  // 单组件根（不带 items）上的 panel 要提升到包装后的 spec 根。
  const wrapped = repairGenuiSpec({ type: 'text', content: '单组件', panel: true });
  assert.equal(wrapped?.panel, true);
  assert.equal(wrapped?.items.length, 1);
});
