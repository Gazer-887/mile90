import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GenuiSpec } from '@shared/genui/client/spec';
import { EMPTY_INTERACTION_STATE, type GenuiInteractionState } from './RenderNode';
import { GenuiPanelContext, type GenuiPanelApi } from './panel-context';
import {
  reducePanelEntries,
  removePanelEntry,
  upsertPanelEntry,
  type GenuiPanelEntry,
} from '@shared/genui-state/panel-state';
import { GenuiPanelDock, type PanelInteraction } from './GenuiPanelDock';
import { getBridgeOrNull } from '@renderer/services/host-bridge';

/**
 * 对话区的面板停靠宿主（G3）。
 *
 * 布局口径：
 * - 宽容器：面板在对话区右侧并排停靠（`--genui-dock-width`），正文按剩余宽度重排；
 * - 窄容器：面板转覆盖式浮层（CSS 容器查询 `@container genui-dock`），
 *   绝不把正文挤到不可用宽度——阈值按对话区自身宽度判定，不看窗口宽度。
 *
 * 关闭即卸载，不残留空栏；内容与用户已填的交互状态留在宿主里，
 * 从正文引用行再次打开时原样恢复。
 */

export interface GenuiPanelHostProps {
  /** 会话切换时清空面板内容（不同会话的界面不串）。 */
  sessionId: string;
  onAction?: (action: string, payload: Record<string, unknown>) => void;
  children: React.ReactNode;
  /**
   * 停靠区之外的内容（输入台、审批条）。
   *
   * 单独成一个 prop 而不是塞进 children：窄容器下面板转覆盖式浮层，覆盖范围
   * 必须止于阅读区——把输入台一起盖住，用户开着面板就没法继续打字了。
   */
  footer?: React.ReactNode;
  /**
   * 已持久化的面板状态（来自 SessionDetail.genuiPanels）。
   * 只含开/关与交互态；内容仍由消息重放重建。
   */
  initialPanels?: Array<{ panelId: string; open: boolean; interaction: unknown }>;
}

export const GenuiPanelHost: React.FC<GenuiPanelHostProps> = ({
  sessionId,
  onAction,
  children,
  footer,
  initialPanels,
}) => {
  const [entries, setEntries] = useState<GenuiPanelEntry[]>([]);
  const [open, setOpen] = useState(() => initialPanels?.[0]?.open === true);
  const [sessionRef, setSessionRef] = useState(sessionId);
  const [state, setState] = useState<GenuiInteractionState>(() => {
    const saved = initialPanels?.[0]?.interaction;
    return saved && typeof saved === 'object'
      ? ({ ...EMPTY_INTERACTION_STATE, ...(saved as Partial<GenuiInteractionState>) } as GenuiInteractionState)
      : EMPTY_INTERACTION_STATE;
  });
  // 面板内容被整体替换（非 append）时重置交互状态：旧表单答案不能套到新界面上。
  const [contentRef, setContentRef] = useState('');
  // 是否已经用持久状态初始化过：只在首次挂载恢复，之后由用户操作主导。
  const restoredRef = useRef(initialPanels?.[0] !== undefined);

  // 切会话：面板内容属于上一个会话，整块清空后按新会话的持久状态恢复。
  if (sessionId !== sessionRef) {
    setSessionRef(sessionId);
    setEntries([]);
    setContentRef('');
    const saved = initialPanels?.[0];
    setOpen(saved?.open === true);
    setState(
      saved?.interaction && typeof saved.interaction === 'object'
        ? ({ ...EMPTY_INTERACTION_STATE, ...(saved.interaction as Partial<GenuiInteractionState>) } as GenuiInteractionState)
        : EMPTY_INTERACTION_STATE,
    );
    restoredRef.current = saved !== undefined;
  }

  const publish = useCallback((sourceId: string, spec: GenuiSpec) => {
    setEntries((prev) => upsertPanelEntry(prev, { sourceId, spec, append: spec.append === true }));
    // 首次发布才自动打开；用户手动关掉后，后续新内容不强行弹开
    // （否则重启/流式追加会把用户关掉的面板又打开）。
    if (!restoredRef.current) {
      restoredRef.current = true;
      setOpen(true);
    }
  }, []);

  // 状态写回：open / interaction 变化时防抖落库（与草稿保存同节奏）。
  // 切会话时旧的 300ms 定时会被清掉；清掉前先把它 flush 掉，否则刚填的内容和关态都会丢（R46 B#37）。
  const saveTimerRef = useRef<number | null>(null);
  const pendingSaveRef = useRef<{ sessionId: string; open: boolean; interaction: GenuiInteractionState } | null>(null);

  const flushPendingSave = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingSaveRef.current;
    pendingSaveRef.current = null;
    if (!pending) return;
    const bridge = getBridgeOrNull();
    void bridge
      ?.saveGenuiPanel?.({
        sessionId: pending.sessionId,
        panelId: `panel:${pending.sessionId}`,
        open: pending.open,
        interaction: pending.interaction,
      })
      .catch(() => {
        // 写回失败不打扰用户：面板仍可用，只是下次打开可能回到上次状态
      });
  }, []);

  // 切会话/卸载时先写回上一份待存状态（声明在防抖 effect 之前，保证先执行）。
  useEffect(() => {
    if (pendingSaveRef.current && pendingSaveRef.current.sessionId !== sessionId) {
      flushPendingSave();
    }
  }, [sessionId, flushPendingSave]);
  useEffect(() => () => flushPendingSave(), [flushPendingSave]);

  useEffect(() => {
    pendingSaveRef.current = { sessionId, open, interaction: state };
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      flushPendingSave();
    }, 300);
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [sessionId, open, state, flushPendingSave]);

  const release = useCallback((sourceId: string) => {
    setEntries((prev) => {
      if (!prev.some((entry) => entry.sourceId === sourceId)) return prev;
      const next = removePanelEntry(prev, sourceId);
      // 内容全部撤销后自动收起，不留空面板。
      if (next.length === 0) setOpen(false);
      return next;
    });
  }, []);

  const spec = useMemo(() => reducePanelEntries(entries), [entries]);

  // 面板内容身份：整体替换会换掉它；append 不换（追加项不重置已有答案）。
  const contentId = useMemo(() => {
    const last = entries[entries.length - 1];
    return last === undefined ? '' : `${last.sourceId}:${last.append ? 'append' : 'replace'}`;
  }, [entries]);
  if (contentId !== contentRef) {
    setContentRef(contentId);
    const last = entries[entries.length - 1];
    // 仅在已有内容被新面板整体替换时清空交互答案；首次挂载/切会话重放（contentRef=''）须保留持久态。
    if (contentRef !== '' && last !== undefined && last.append !== true) {
      setState(EMPTY_INTERACTION_STATE);
    }
  }

  const interaction: PanelInteraction = useMemo(
    () => ({
      state,
      setField: (id, value) => setState((prev) => ({ ...prev, fields: { ...prev.fields, [id]: value } })),
      setAnswer: (group, label) =>
        setState((prev) => ({ ...prev, answers: { ...prev.answers, [group]: label } })),
      toggleMulti: (group, label) =>
        setState((prev) => {
          const current = prev.multiAnswers[group] ?? [];
          const next = current.includes(label)
            ? current.filter((value) => value !== label)
            : [...current, label];
          return { ...prev, multiAnswers: { ...prev.multiAnswers, [group]: next } };
        }),
      lock: () => setState((prev) => ({ ...prev, locked: true })),
      resetGroups: (groups) =>
        setState((prev) => {
          const answers = { ...prev.answers };
          const multiAnswers = { ...prev.multiAnswers };
          for (const group of groups) {
            delete answers[group];
            delete multiAnswers[group];
          }
          return { ...prev, answers, multiAnswers, locked: false };
        }),
      setCellEdit: (key, value) =>
        setState((prev) => {
          if (value === null) {
            if (!(key in prev.cellEdits)) return prev;
            const next = { ...prev.cellEdits };
            delete next[key];
            return { ...prev, cellEdits: next };
          }
          return { ...prev, cellEdits: { ...prev.cellEdits, [key]: value } };
        }),
    }),
    [state],
  );

  const panelIdRef = useRef(`panel:${sessionId}`);
  panelIdRef.current = `panel:${sessionId}`;

  const api: GenuiPanelApi = useMemo(
    () => ({
      spec,
      open,
      publish,
      release,
      openPanel: () => setOpen(true),
      closePanel: () => setOpen(false),
    }),
    [spec, open, publish, release],
  );

  const dock = open && spec !== null ? (
    <GenuiPanelDock
      spec={spec}
      panelId={panelIdRef.current}
      interaction={interaction}
      onClose={() => setOpen(false)}
      onAction={onAction}
    />
  ) : null;

  return (
    <GenuiPanelContext.Provider value={api}>
      <div className="genui-panel-shell">
        <div className="genui-dock-layout">
          <div className="genui-dock-main">{children}</div>
          {dock}
        </div>
        {footer}
      </div>
    </GenuiPanelContext.Provider>
  );
};
