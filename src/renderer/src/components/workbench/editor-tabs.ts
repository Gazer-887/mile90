/**
 * 编辑器页签的寻址规则（纯函数，供外层页签层使用）。
 *
 * 编辑器面板自身支持在同一页签内打开多个文件，因此外层不能再「一个文件一个页签」：
 * 同一分栏、同一会话归属下只保留一个编辑器页签，新文件通过 selectedFilePath 交给它，
 * 由面板内部累积成多文件。
 *
 * 归属按会话区分：侧边对话点开的文件必须由侧边会话自己的页签承载，
 * 否则读取守卫与保存记录会算到主会话名下。
 *
 * 这里用最小结构类型而不是直接引用 WorkbenchTab：页签模型由工作台层持有并演进
 * （如多窗布局会给页签加字段），编辑器只依赖自己真正读取的那几个字段。
 */
export interface EditorTabLike {
  id: string;
  kind: string;
  pane: string;
  selectedFilePath?: string | null;
  sessionId?: string | null;
}

export interface EditorTabTarget {
  /** 目标编辑器页签 id。 */
  tabId: string;
  /** true 表示需要新建页签；false 表示复用已有页签，只更新它指向的文件。 */
  existing: boolean;
}

export function findEditorTab<T extends EditorTabLike>(
  tabs: readonly T[],
  pane: 'primary' | 'secondary',
  ownerSessionId: string | null,
): T | null {
  return (
    tabs.find(
      (tab) =>
        tab.kind === 'editor' &&
        tab.pane === pane &&
        (tab.sessionId ?? null) === (ownerSessionId ?? null),
    ) ?? null
  );
}

export function resolveEditorTabTarget(
  tabs: readonly EditorTabLike[],
  pane: 'primary' | 'secondary',
  ownerSessionId: string | null,
  makeId: () => string,
): EditorTabTarget {
  const existing = findEditorTab(tabs, pane, ownerSessionId);
  return existing ? { tabId: existing.id, existing: true } : { tabId: makeId(), existing: false };
}

/** 页签标题取文件名；取不到时退回完整路径，不留空白标题。 */
export function editorTabTitle(filePath: string): string {
  return filePath.split(/[\\/]/u).pop() || filePath;
}

/**
 * 是否该对这次「打开文件」递增 openNonce。
 * 复用页签且指向同一路径时，props 值不变，面板的 effect 不会重跑；
 * 递增 nonce 才能让「再次点开同一个文件」把焦点带回该文件。
 */
export function shouldBumpOpenNonce(
  tab: EditorTabLike | null,
  filePath: string,
  ownerSessionId: string | null,
): boolean {
  if (!tab) return true;
  if ((tab.sessionId ?? null) !== (ownerSessionId ?? null)) return true;
  return tab.selectedFilePath === filePath;
}
