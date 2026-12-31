import React from 'react';

interface CollapsibleSectionProps {
  open: boolean;
  id?: string;
  className?: string;
  innerClassName?: string;
  children: React.ReactNode;
  /**
   * 折叠态不挂载子 DOM。默认 `false`，对既有调用方零影响。
   *
   * 只在「折叠区里是重内容」时开启（例如时间线的过程区/工具组：折叠态下每帧都在
   * `JSON.parse` 工具消息）。
   */
  lazyUnmount?: boolean;
}

/**
 * 3.0-R5-2：展开/折叠必须 0ms 落地。
 *
 * 样式表的 `.collapsible-section` 用 `grid-template-rows` 做高度动画，长输出下每次展开都要
 * 跑一整段布局动画——点击到内容可见之间有明显滞后。这里用行内 `transition: none` 覆盖它
 * （不改全局样式表，避免影响其它动效），让展开与收起即时生效。
 */
const INSTANT_STYLE: React.CSSProperties = { transition: 'none' };

export function CollapsibleSection({
  open,
  id,
  className = '',
  innerClassName = '',
  children,
  lazyUnmount = false,
}: CollapsibleSectionProps) {
  return (
    <div
      id={id}
      data-expanded={open}
      inert={!open || undefined}
      className={`collapsible-section ${className}`}
      style={INSTANT_STYLE}
    >
      <div className={`collapsible-section-content ${innerClassName}`}>
        {open || !lazyUnmount ? children : null}
      </div>
    </div>
  );
}
