import React, { createContext, useContext } from 'react';

/**
 * 团队组件内部的「减少动态」开关（上下文，不走 prop 逐层传）。
 *
 * 为什么不从 prop 传：徽章出现在胶囊、浮层、看板头、花名册、关系图五处，
 * 每处都带一个 `reducedMotion` 只会制造五份拷贝；而它又是**全局偏好**，天然属于上下文。
 *
 * 两层保障：这里决定 JS 是否挂动画元素，`team.css` 的
 * `[data-reduced-motion='true']` 与 `@media (prefers-reduced-motion)` 是兜底。
 * 只有 CSS 一层不够——动画元素不挂出来，就不存在「被主题覆盖漏掉」的可能。
 */
const ReducedMotionContext = createContext(false);

export const TeamReducedMotionProvider: React.FC<{
  reducedMotion: boolean;
  children: React.ReactNode;
}> = ({ reducedMotion, children }) => (
  <ReducedMotionContext.Provider value={reducedMotion}>{children}</ReducedMotionContext.Provider>
);

export function useTeamReducedMotion(): boolean {
  return useContext(ReducedMotionContext);
}