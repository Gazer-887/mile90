import { createContext, useContext } from 'react';
import type { GenuiSpec } from '@shared/genui/client/spec';

/**
 * 面板停靠上下文（G3）：对话区持有面板状态，正文里的 GenUI 围栏只登记内容，
 * 不把整块界面塞进消息流。没有 Provider 时（例如独立渲染测试、非会话场景）
 * GenuiBlock 退回正文内联渲染，保证内容不会静默消失。
 */
export interface GenuiPanelApi {
  /** 当前折叠后的面板内容；没有面板时为 null。 */
  spec: GenuiSpec | null;
  /** 面板是否展开。关闭后仍保留内容，用户可再次打开。 */
  open: boolean;
  /** 登记/更新一个发布源的内容。 */
  publish: (sourceId: string, spec: GenuiSpec) => void;
  /** 围栏消失时回收它贡献的内容。 */
  release: (sourceId: string) => void;
  /** 用户点「已在面板打开 · 点击查看」。 */
  openPanel: () => void;
  /** 关闭面板（内容保留，不残留空栏）。 */
  closePanel: () => void;
}

export const GenuiPanelContext = createContext<GenuiPanelApi | null>(null);

export function useGenuiPanel(): GenuiPanelApi | null {
  return useContext(GenuiPanelContext);
}

/**
 * 面板发布源身份的唯一生成处：按消息 + 围栏序号隔离。
 * GenuiBlock 用它登记、GenuiPanelHost 用它回收，两边不能各写一份公式。
 */
export function panelSourceId(messageId: string | undefined, fenceIndex: number): string {
  return `fence:${messageId ?? 'anon'}#${fenceIndex}`;
}
