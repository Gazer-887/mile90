/**
 * Mermaid flowchart 子集解析（零依赖）。
 *
 * 为什么自己解析而不是引入 mermaid：mermaid 完整包 ~2.8MB min（含 dagre 等子依赖），
 * 而我们只需要「flowchart/graph 的节点与边」。解析后生成现有 diagram 组件要的
 * 节点坐标，复用 `DiagramView` 已有的渲染能力，体积增加为 0。
 *
 * 支持的语法子集（够覆盖绝大多数模型输出）：
 *   flowchart TD / graph LR 等方向声明
 *   A[方框] / A(圆角) / A{菱形} / A>旗形] / A((圆))
 *   A --> B / A --- B / A -.-> B / A ==> B
 *   A -->|标签| B
 *
 * 不支持的语法（子图、样式类、点击事件、classDef 等）如实降级为源码展示，
 * 不假装渲染成功。
 */

export interface MermaidNode {
  id: string;
  label: string;
  shape: 'rect' | 'round' | 'diamond' | 'circle' | 'flag';
}

export interface MermaidEdge {
  from: string;
  to: string;
  label: string | null;
}

export type MermaidFailureCode = 'empty-source' | 'unsupported-diagram' | 'unsupported-syntax' | 'no-nodes';

export type MermaidParseResult = {
  direction: 'TD' | 'LR' | 'BT' | 'RL';
  nodes: MermaidNode[];
  edges: MermaidEdge[];
} & (
  | { ok: true; reason: null; reasonCode?: never; reasonToken?: never }
  | { ok: false; reason: string; reasonCode: MermaidFailureCode; reasonToken?: string }
);

const NODE_PATTERN = /^([A-Za-z0-9_][A-Za-z0-9_-]*)\s*(\[\[?|\(\(?|\{\{?|>\s*)?(.*)$/;
const UNSUPPORTED_KEYWORDS = [
  'subgraph',
  'classDef',
  'class ',
  'click ',
  'style ',
  'linkStyle',
  'sequenceDiagram',
  'gantt',
  'classDiagram',
  'stateDiagram',
  'erDiagram',
  'pie',
  'journey',
];

/** 解析节点声明（可能是 `A[label]`，也可能只有 `A`）。 */
function parseNodeToken(token: string): { id: string; node: MermaidNode } | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const m = /^([A-Za-z0-9_][A-Za-z0-9_-]*)\s*(.*)$/.exec(trimmed);
  if (!m) return null;
  const id = m[1] as string;
  const rest = (m[2] ?? '').trim();
  if (!rest) {
    return { id, node: { id, label: id, shape: 'rect' } };
  }

  // 按开括号判定形状；顺序重要：`((` 先于 `(`，`[[` 先于 `[`
  const shapes: Array<[string, string, MermaidNode['shape']]> = [
    ['((', '))', 'circle'],
    ['[[', ']]', 'rect'],
    ['[', ']', 'rect'],
    ['(', ')', 'round'],
    ['{', '}', 'diamond'],
    ['>', ']', 'flag'],
  ];
  for (const [open, close, shape] of shapes) {
    if (!rest.startsWith(open)) continue;
    const inner = rest.slice(open.length);
    const closeIdx = inner.lastIndexOf(close);
    const raw = (closeIdx >= 0 ? inner.slice(0, closeIdx) : inner).trim();
    const label = raw.replace(/^["']|["']$/g, '').trim() || id;
    return { id, node: { id, label, shape } };
  }

  // 有尾巴但认不出形状：标签就是尾巴
  return { id, node: { id, label: rest.replace(/^["']|["']$/g, '').trim() || id, shape: 'rect' } };
}

/** 从节点声明里只取 id（`A[标签]` → `A`）。 */
function idOf(token: string): string {
  const trimmed = token.trim();
  const m = NODE_PATTERN.exec(trimmed);
  return (m?.[1] ?? trimmed).trim();
}

/** 从边表达式里拆出两端与标签。 */
function parseEdgeToken(
  token: string,
): { from: string; to: string; label: string | null } | null {
  // 箭头形态：--> --- -.-> ==> -.- 等；允许中间带 |标签|
  const arrow = /(-{1,3}\.{0,2}-{0,3}>|-{2,3}|={2,3}>?|-\.[-.]*->?)/;
  const m = arrow.exec(token);
  if (!m) return null;
  const fromRaw = token.slice(0, m.index).trim();
  let rest = token.slice(m.index + m[0].length).trim();

  let label: string | null = null;
  const labelMatch = /^\|([^|]*)\|/.exec(rest);
  if (labelMatch) {
    label = labelMatch[1]?.trim() || null;
    rest = rest.slice(labelMatch[0].length).trim();
  }
  // 两端可能带 `[标签]` 之类的声明，只取 id
  const from = idOf(fromRaw);
  const to = idOf(rest);
  if (!from || !to) return null;
  return { from, to, label };
}

export function parseMermaidFlowchart(code: string): MermaidParseResult {
  const lines = code
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('%%'));

  if (lines.length === 0) {
    return { ok: false, reasonCode: 'empty-source', reason: '源码为空', direction: 'TD', nodes: [], edges: [] };
  }

  const header = /^(flowchart|graph)\s+(TD|TB|LR|BT|RL)?/i.exec(lines[0] ?? '');
  if (!header) {
    return {
      ok: false,
      reasonCode: 'unsupported-diagram',
      reason: '只支持 flowchart / graph 语法，其他图表类型请改用对应组件',
      direction: 'TD',
      nodes: [],
      edges: [],
    };
  }
  const rawDir = (header[2] ?? 'TD').toUpperCase();
  const direction = (rawDir === 'TB' ? 'TD' : rawDir) as MermaidParseResult['direction'];

  for (const line of lines.slice(1)) {
    if (UNSUPPORTED_KEYWORDS.some((kw) => line.toLowerCase().startsWith(kw.toLowerCase()))) {
      const reasonToken = line.split(/\s/)[0]!;
      return {
        ok: false,
        reasonCode: 'unsupported-syntax',
        reasonToken,
        reason: `暂不支持该语法（${reasonToken}），已降级为源码展示`,
        direction,
        nodes: [],
        edges: [],
      };
    }
  }

  const nodes = new Map<string, MermaidNode>();
  const edges: MermaidEdge[] = [];

  const addNode = (raw: string) => {
    const parsed = parseNodeToken(raw);
    if (!parsed) return;
    if (!nodes.has(parsed.id)) nodes.set(parsed.id, parsed.node);
  };

  for (const line of lines.slice(1)) {
    // 按箭头拆分；标签 `|标签|` 紧跟在箭头后，作为右段的前缀保留，由 parseEdgeToken 处理。
    const parts = line
      .split(/\s*(-->|---|-\.->|==>)\s*/)
      .filter((p) => p.trim() !== '');
    if (parts.length === 0) continue;
    if (parts.length === 1) {
      addNode(parts[0] ?? '');
      continue;
    }
    // 节点段位于偶数下标，箭头位于奇数下标
    for (let i = 0; i < parts.length; i += 2) {
      // 右段可能带 `|标签|` 前缀：建节点前剥掉
      addNode((parts[i] ?? '').replace(/^\|[^|]*\|\s*/, ''));
    }
    for (let i = 1; i < parts.length; i += 2) {
      const leftRaw = (parts[i - 1] ?? '').trim();
      const rightRaw = (parts[i + 1] ?? '').trim();
      const edge = parseEdgeToken(`${leftRaw} ${parts[i] ?? ''} ${rightRaw}`);
      if (edge) {
        edges.push({ from: edge.from, to: edge.to, label: edge.label });
      }
    }
  }

  if (nodes.size === 0) {
    return { ok: false, reasonCode: 'no-nodes', reason: '没有解析出任何节点', direction, nodes: [], edges: [] };
  }

  return { ok: true, reason: null, direction, nodes: [...nodes.values()], edges };
}

/** 把解析结果排成坐标：按层级（拓扑深度）分布，够画一张可读的图。 */
export function layoutMermaidFlowchart(
  parsed: MermaidParseResult,
): Array<{ id: string; label: string; x: number; y: number; kind: string }> {
  const depth = new Map<string, number>();
  for (const node of parsed.nodes) depth.set(node.id, 0);

  // 迭代松弛求层级（边数很少，几轮即收敛；限制轮数防环）
  for (let round = 0; round < parsed.nodes.length; round += 1) {
    let changed = false;
    for (const edge of parsed.edges) {
      const from = depth.get(edge.from) ?? 0;
      const to = depth.get(edge.to) ?? 0;
      if (to < from + 1) {
        depth.set(edge.to, from + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const byDepth = new Map<number, string[]>();
  for (const node of parsed.nodes) {
    const d = depth.get(node.id) ?? 0;
    const list = byDepth.get(d) ?? [];
    list.push(node.id);
    byDepth.set(d, list);
  }

  const horizontal = parsed.direction === 'LR' || parsed.direction === 'RL';
  const gap = 180;
  const out: Array<{ id: string; label: string; x: number; y: number; kind: string }> = [];
  for (const [d, ids] of byDepth) {
    ids.forEach((id, index) => {
      const node = parsed.nodes.find((n) => n.id === id)!;
      out.push({
        id: node.id,
        label: node.label,
        x: horizontal ? d * gap : index * gap,
        y: horizontal ? index * gap : d * gap,
        kind: node.shape,
      });
    });
  }
  return out;
}
