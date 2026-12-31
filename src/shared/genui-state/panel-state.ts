import type { GenuiSpec } from '../genui/client/spec.js';
import { mergePanelSpecs } from '../genui/shared/panel-merge.js';

/**
 * GenUI 面板停靠的纯状态层（G3）。
 *
 * 协议层把「停靠」表达为 `panel: true`（换面板）与 `panel: true, append: true`
 * （并入已有面板）。流式期间同一个围栏会反复发布，因此这里按「发布源」而不是按
 * 发布次数累加：同一源的再次发布替换它自己的那一份，绝不重复追加。
 *
 * 面板内容 = 按首次发布顺序折叠所有源：
 * - `append` 源并入当前结果（合并规则见 shared/panel-merge.ts：同标签页签追加项、
 *   其余追加到尾部）；
 * - 非 `append` 源整体替换当前结果（协议语义：不带 append 就是「换一块面板」）。
 */

export interface GenuiPanelEntry {
  /** 发布源身份：同一围栏的每次重发用同一个 sourceId。 */
  sourceId: string;
  spec: GenuiSpec;
  /** 该源是否并入前文（协议 `append`）。 */
  append: boolean;
}

/** 按发布顺序折叠出当前面板内容；没有条目时返回 null。 */
export function reducePanelEntries(entries: readonly GenuiPanelEntry[]): GenuiSpec | null {
  let current: GenuiSpec | null = null;
  for (const entry of entries) {
    current = entry.append ? mergePanelSpecs(current, entry.spec) : entry.spec;
  }
  return current;
}

/**
 * 写入一个发布源：已有同源条目原位替换（保持顺序），新源追加到末尾。
 * 返回新数组，不修改入参。
 */
export function upsertPanelEntry(
  entries: readonly GenuiPanelEntry[],
  entry: GenuiPanelEntry,
): GenuiPanelEntry[] {
  const index = entries.findIndex((item) => item.sourceId === entry.sourceId);
  if (index === -1) return [...entries, entry];
  const next = entries.slice();
  next[index] = entry;
  return next;
}

/** 移除一个发布源（该围栏从消息里消失时回收它贡献的面板内容）。 */
export function removePanelEntry(
  entries: readonly GenuiPanelEntry[],
  sourceId: string,
): GenuiPanelEntry[] {
  return entries.filter((item) => item.sourceId !== sourceId);
}
