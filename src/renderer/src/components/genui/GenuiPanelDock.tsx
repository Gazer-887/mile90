import React, { useEffect, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { PanelRightClose, X } from 'lucide-react';
import type { GenuiSpec } from '@shared/genui/client/spec';
import { compileSubmissionRegistry } from '@shared/genui/client/submission-registry';
import { IconButton } from '@renderer/components/ui/IconButton';
import {
  RenderNode,
  type GenuiActionContext,
  type GenuiInteractionState,
} from './RenderNode';

/**
 * GenUI 面板停靠容器（G3）。
 *
 * 停靠在对话区右侧、与右工作台相邻但独立：右工作台承载文件/终端/浏览器等
 * 工作页签，这里承载「生成出来的界面」。两者同时出现时由对话区容器查询决定
 * 形态——容器够宽才并排，否则本面板转为覆盖式浮层，绝不把正文挤到不可用。
 *
 * 关闭按钮只收起面板，内容留在上层状态里；用户点对话里的引用行可再次打开。
 */

export interface PanelInteraction {
  state: GenuiInteractionState;
  setField: (id: string, value: string) => void;
  setAnswer: (group: string, label: string) => void;
  toggleMulti: (group: string, label: string) => void;
  lock: () => void;
  resetGroups: (groups: string[]) => void;
  setCellEdit: (key: string, value: string | null) => void;
}

export interface GenuiPanelDockProps {
  spec: GenuiSpec;
  /** 面板内容按会话消息隔离，避免跨消息的 radio name 冲突。 */
  panelId: string;
  /**
   * 面板交互状态由宿主持有：关闭再打开时用户已填的内容不丢，
   * 只有面板内容被整体替换（非 append）时宿主才重置它。
   */
  interaction: PanelInteraction;
  onClose: () => void;
  onAction?: (action: string, payload: Record<string, unknown>) => void;
}

export const GenuiPanelDock: React.FC<GenuiPanelDockProps> = ({
  spec,
  panelId,
  interaction,
  onClose,
  onAction,
}) => {
  const { t } = useI18n();
  const registry = React.useMemo(() => compileSubmissionRegistry(spec), [spec]);
  const ctx: GenuiActionContext = React.useMemo(
    () => ({ onAction, registry, blockId: `panel:${panelId}`, ...interaction }),
    [onAction, registry, panelId, interaction],
  );
  const gap = typeof spec.gap === 'number' ? spec.gap : 14;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // 与 CSS 容器查询同一阈值（<= 820px 走覆盖式浮层）。只有覆盖形态才锁焦点、
  // 才把 Esc 当关闭——并排停靠时抢全局 Esc 会打断输入台（R46 D#53）。
  const [overlay, setOverlay] = useState(false);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    const layout = rootRef.current?.parentElement;
    if (!layout) return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? layout.clientWidth;
      setOverlay(width > 0 && width <= 820);
    });
    observer.observe(layout);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!overlay) return undefined;
    bodyRef.current
      ?.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
      ?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const body = bodyRef.current;
      if (!body) return;
      const focusables = Array.from(body.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )).filter((element) => element.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (!active || !body.contains(active)) {
        event.preventDefault();
        first?.focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [overlay, onClose]);

  return (
    <div className="genui-dock" data-genui-dock={panelId} ref={rootRef} data-overlay={overlay ? 'true' : undefined}>
      {/* 覆盖式形态的遮罩：宽容器下 CSS 把它隐藏，面板直接并排停靠。 */}
      <div className="genui-dock-scrim" onClick={onClose} aria-hidden="true" />
      <div
        className="genui-dock-body"
        ref={bodyRef}
        role={overlay ? 'dialog' : 'region'}
        aria-modal={overlay || undefined}
        aria-label={spec.title ? t('genui.panelAriaLabel', { title: spec.title }) : t('genui.panelAriaLabelDefault')}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <PanelRightClose className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            <span className="truncate text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">
              {spec.title ?? t('genui.panelTitle')}
            </span>
          </div>
          <IconButton label={t('genui.panelClose')} size="sm" className="w-7 h-7 shrink-0" onClick={onClose}>
            <X className="icon-14" aria-hidden="true" />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar p-3">
          <div className="flex flex-col" style={{ gap }}>
            {spec.items.map((node, index) => (
              <RenderNode key={index} node={node} ctx={ctx} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
