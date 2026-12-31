import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  layoutMermaidFlowchart,
  parseMermaidFlowchart,
} from '../../src/shared/genui-state/mermaid-lite.js';

test('mermaid 子集：解析方向、节点形状、边与边标签', () => {
  const parsed = parseMermaidFlowchart(
    [
      'flowchart TD',
      '  A[开始] --> B{判断}',
      '  B -->|是| C(处理)',
      '  B -->|否| D((结束))',
    ].join('\n'),
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.direction, 'TD');
  assert.equal(parsed.nodes.length, 4);
  const byId = new Map(parsed.nodes.map((n) => [n.id, n]));
  assert.equal(byId.get('A')?.label, '开始');
  assert.equal(byId.get('A')?.shape, 'rect');
  assert.equal(byId.get('B')?.shape, 'diamond');
  assert.equal(byId.get('C')?.shape, 'round');
  assert.equal(byId.get('D')?.shape, 'circle');
  assert.equal(parsed.edges.length, 3);
  assert.deepEqual(
    parsed.edges.map((e) => [e.from, e.to, e.label]),
    [
      ['A', 'B', null],
      ['B', 'C', '是'],
      ['B', 'D', '否'],
    ],
  );
});

test('mermaid 子集：graph LR 方向、链式边、不同箭头', () => {
  const parsed = parseMermaidFlowchart('graph LR\n  A --> B -.-> C ==> D --- E');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.direction, 'LR');
  assert.deepEqual(
    parsed.nodes.map((n) => n.id).sort(),
    ['A', 'B', 'C', 'D', 'E'],
  );
  assert.equal(parsed.edges.length, 4);
});

test('mermaid 不支持：非 flowchart 语法与子图如实降级，不假装渲染', () => {
  for (const code of [
    'sequenceDiagram\n  A->>B: hi',
    'classDiagram\n  class A',
    'pie\n  "a": 1',
  ]) {
    const parsed = parseMermaidFlowchart(code);
    assert.equal(parsed.ok, false, code);
    assert.equal(parsed.reasonCode, 'unsupported-diagram');
    assert.ok(parsed.reason);
  }

  // flowchart 里出现 subgraph 也降级（本地不做布局引擎）
  const withSubgraph = parseMermaidFlowchart('flowchart TD\n  subgraph S1\n  A --> B\n  end');
  assert.equal(withSubgraph.ok, false);
  assert.equal(withSubgraph.reasonCode, 'unsupported-syntax');
  assert.equal(withSubgraph.reasonToken, 'subgraph');
  assert.match(withSubgraph.reason, /暂不支持/);

  const empty = parseMermaidFlowchart('   ');
  assert.equal(empty.ok, false);
  assert.equal(empty.reasonCode, 'empty-source');
  const noNodes = parseMermaidFlowchart('flowchart TD');
  assert.equal(noNodes.ok, false);
  assert.equal(noNodes.reasonCode, 'no-nodes');
});

test('mermaid 布局：按层级排坐标，LR 与 TD 轴向不同', () => {
  const td = parseMermaidFlowchart('flowchart TD\n  A --> B\n  A --> C\n  B --> D');
  const tdPlaced = layoutMermaidFlowchart(td);
  const depthOf = (id: string) => tdPlaced.find((n) => n.id === id)?.y;
  // TD：同一层级 y 相同，下游层级 y 更大
  assert.equal(depthOf('B'), depthOf('C'));
  assert.ok((depthOf('D') ?? 0) > (depthOf('A') ?? 0));

  const lr = parseMermaidFlowchart('graph LR\n  A --> B\n  B --> C');
  const lrPlaced = layoutMermaidFlowchart(lr);
  const xOf = (id: string) => lrPlaced.find((n) => n.id === id)?.x;
  // LR：层级沿 x 展开
  assert.ok((xOf('B') ?? 0) > (xOf('A') ?? 0));
  assert.ok((xOf('C') ?? 0) > (xOf('B') ?? 0));
});
