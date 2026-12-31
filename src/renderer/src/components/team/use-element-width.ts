import { useEffect, useState } from 'react';

/**
 * 元素宽度测量（团队三档显示模式的容器口径）。
 *
 * 为什么抽成 hook：U1 的根因是「声明了一个从未绑定的 ref，测量 effect 恒早退，
 * 宽度永远停在 0，常驻面板成死代码」。把测量逻辑收进一个**可独立测试**的 hook，
 * 就能用 DOM 桩 + ResizeObserver 桩真验「元素挂载→量到宽→resize→更新→卸载→断开」，
 * 而不是只靠源码正则断言「看起来接对了」。
 *
 * 三条口径（与 Design.md 团队节一致）：
 * - **量传入的元素，不量自身**：调用方传 workspace-canvas 包裹容器（main+面板+右工作台
 *   的共同父层），不传面板自己——自引用会永远判窄（#162 教训）。
 * - **元素由 callback ref 落地**：调用方用 `ref={setElement}` 把真实 DOM 存进 state，
 *   hook 依赖这个 state 元素——元素一挂载 effect 就因依赖变化重新装上 observer，
 *   天然解决「首帧 null / 条件渲染重挂」的时序（空依赖 [] 会让 observer 永远装不上）。
 * - **初始先量一次 getBoundingClientRect**：ResizeObserver 首帧回调有延迟，
 *   先同步量一次避免首帧停在 0（那会让自动档首帧误判窄）。
 */
export function useElementWidth(element: HTMLElement | null): number {
  const [width, setWidth] = useState(0);

  useEffect(() => {
    if (!element) return undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setWidth(entry.contentRect.width);
    });
    observer.observe(element);
    setWidth(element.getBoundingClientRect().width);
    return () => observer.disconnect();
  }, [element]);

  return width;
}