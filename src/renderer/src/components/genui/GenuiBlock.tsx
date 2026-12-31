import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { PanelRightOpen } from 'lucide-react';
import { compileSubmissionRegistry } from '@shared/genui/client/submission-registry';
import { resolveFence } from '@shared/genui/shared/fence-resolve';
import {
  EMPTY_INTERACTION_STATE,
  RenderNode,
  type GenuiActionContext,
  type GenuiInteractionState,
} from './RenderNode';
import { panelSourceId, useGenuiPanel } from './panel-context';

/**
 * GenUI 围栏块：把助手正文中的 dsh-ui 围栏解析为原生组件树。
 * 解析/校验/降级全部走移植协议层；流式期间渲染已闭合前缀，
 * 回合结束后允许 tier-2 补全；无法渲染时整块退化为代码块由调用方处理。
 * 交互状态按「消息+内容指纹」持久化（localStorage），相同内容恢复、新内容重置。
 *
 * `panel: true` 的围栏不进正文：内容登记到对话区的面板停靠区，
 * 正文只留一条轻量引用行（点回面板）。这样生成的界面不会把阅读轴撑长，
 * 也不会在流式重发时把同一块内容塞进消息流。
 */

export interface GenuiBlockProps {
  raw: string;
  settled: boolean;
  messageId?: string;
  /** 同一消息内围栏的序号，用于面板发布源身份与正文块的持久化键。 */
  fenceIndex?: number;
  onAction?: (action: string, payload: Record<string, unknown>) => void;
}

function fingerprint(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

function storageKey(messageId: string | undefined, fp: string, fenceIndex: number): string {
  // 同一消息里两个内容完全相同的围栏会得到同一个指纹；带上围栏序号才不会共用输入态，
  // 否则改一处两处一起变（R46 B#36）。
  return `genui:${messageId ?? 'anon'}:${fenceIndex}:${fp}`;
}

function loadState(key: string): GenuiInteractionState {
  if (typeof window === 'undefined') return EMPTY_INTERACTION_STATE;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return EMPTY_INTERACTION_STATE;
    const parsed = JSON.parse(raw) as Partial<GenuiInteractionState>;
    return {
      answers: parsed.answers ?? {},
      multiAnswers: parsed.multiAnswers ?? {},
      fields: parsed.fields ?? {},
      cellEdits: parsed.cellEdits ?? {},
      locked: parsed.locked ?? false,
    };
  } catch {
    return EMPTY_INTERACTION_STATE;
  }
}

function saveState(key: string, state: GenuiInteractionState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(state));
  } catch {
    // 存储不可用（隐私模式/配额）时静默降级为会话内状态。
  }
}

export const GenuiBlock: React.FC<GenuiBlockProps> = ({
  raw,
  settled,
  messageId,
  fenceIndex = 0,
  onAction,
}) => {
  const { locale, t } = useI18n();
  const resolution = useMemo(() => resolveFence(raw, { settled, diagnosticLocale: locale }), [raw, settled, locale]);
  const spec = resolution.spec;
  const panel = useGenuiPanel();

  const registry = useMemo(
    () => (spec ? compileSubmissionRegistry(spec) : { members: new Map() }),
    [spec],
  );

  const fp = useMemo(() => (spec ? fingerprint(JSON.stringify(spec)) : ''), [spec]);
  // 流式期间钉住首个 stateKey（上游语义），落定后按最终内容指纹更新；
  // 避免每个 delta 指纹变化重置用户已输入的状态。
  const keyRef = useRef<string | null>(null);
  if (keyRef.current === null || settled) {
    keyRef.current = storageKey(messageId, fp, fenceIndex);
  }
  const key = keyRef.current;
  const blockId = key;

  const [state, setState] = useState<GenuiInteractionState>(() => loadState(key));

  // 内容指纹变化（新 spec）时重置状态；同一消息同一内容恢复。
  const [lastKey, setLastKey] = useState(key);
  if (key !== lastKey) {
    setLastKey(key);
    setState(loadState(key));
  }

  const update = useCallback(
    (updater: (prev: GenuiInteractionState) => GenuiInteractionState) => {
      setState((prev) => updater(prev));
    },
    [],
  );

  // 持久化在 effect 中执行，保持 setState updater 纯净（StrictMode 双调用安全）。
  useEffect(() => {
    saveState(key, state);
  }, [key, state]);

  // 面板围栏：把内容登记到面板停靠区。只在「能渲染且已落定」时登记——
  // 流式半成品进面板会在每次增量时闪动，且 append 语义要求完整正文。
  const isPanel = spec?.panel === true;
  const sourceId = panelSourceId(messageId, fenceIndex);
  const publish = panel?.publish;
  const release = panel?.release;
  const panelSpec = isPanel ? spec : null;
  useEffect(() => {
    if (panelSpec === null || publish === undefined) return;
    if (!settled) return;
    publish(sourceId, panelSpec);
  }, [panelSpec, settled, publish, sourceId]);
  useEffect(
    () => () => {
      release?.(sourceId);
    },
    [release, sourceId],
  );

  const ctx: GenuiActionContext = useMemo(
    () => ({
      onAction,
      state,
      registry,
      blockId,
      setField: (id, value) =>
        update((prev) => ({ ...prev, fields: { ...prev.fields, [id]: value } })),
      setAnswer: (group, label) =>
        update((prev) => ({ ...prev, answers: { ...prev.answers, [group]: label } })),
      toggleMulti: (group, label) =>
        update((prev) => {
          const current = prev.multiAnswers[group] ?? [];
          const next = current.includes(label)
            ? current.filter((v) => v !== label)
            : [...current, label];
          return { ...prev, multiAnswers: { ...prev.multiAnswers, [group]: next } };
        }),
      lock: () => update((prev) => ({ ...prev, locked: true })),
      setCellEdit: (key, value) =>
        update((prev) => {
          if (value === null) {
            if (!(key in prev.cellEdits)) return prev;
            const next = { ...prev.cellEdits };
            delete next[key];
            return { ...prev, cellEdits: next };
          }
          return { ...prev, cellEdits: { ...prev.cellEdits, [key]: value } };
        }),
      resetGroups: (groups) =>
        update((prev) => {
          const answers = { ...prev.answers };
          const multiAnswers = { ...prev.multiAnswers };
          for (const g of groups) {
            delete answers[g];
            delete multiAnswers[g];
          }
          return { ...prev, answers, multiAnswers, locked: false };
        }),
    }),
    [onAction, state, registry, blockId, update],
  );

  if (!spec) {
    // 整块退化：调用方（SafeTextRenderer）在 spec 为 null 时回退代码块。
    return null;
  }

  // 面板围栏：正文只留一条引用行。没有面板宿主时（独立渲染/测试）退回内联，
  // 保证内容不会因为缺少宿主而静默消失。
  // 流式未落定时不给入口：那时面板里还没有内容，点进去只会看到空白。
  if (isPanel && panel !== null) {
    if (!settled) {
      return (
        <div className="my-2 flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          <PanelRightOpen className="icon-14 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">{t('genui.panelGenerating')}</span>
        </div>
      );
    }
    return (
      <button
        type="button"
        data-genui-panel-ref={sourceId}
        className="my-2 flex w-full items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 text-left text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors duration-[var(--duration-micro)]"
        onClick={() => panel.openPanel()}
      >
        <PanelRightOpen className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {spec.title ? t('genui.panelTitledReference', { title: spec.title }) : t('genui.panelReference')}
        </span>
        <span className="ml-auto shrink-0 text-[var(--text-muted)]">{t('genui.panelOpen')}</span>
      </button>
    );
  }

  const gap = typeof spec.gap === 'number' ? spec.gap : 14;

  return (
    <div
      className="my-2.5 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-3.5"
      data-genui-block={settled ? 'settled' : 'streaming'}
    >
      {spec.title ? (
        <div className="mb-2.5 text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">
          {spec.title}
        </div>
      ) : null}
      <div className="flex flex-col" style={{ gap }}>
        {spec.items.map((node, i) => (
          <RenderNode key={i} node={node} ctx={ctx} />
        ))}
      </div>
    </div>
  );
};

/** 预判围栏正文能否渲染（供调用方决定回退代码块）。 */
export function canRenderGenui(raw: string, settled: boolean): boolean {
  return resolveFence(raw, { settled }).spec !== null;
}
