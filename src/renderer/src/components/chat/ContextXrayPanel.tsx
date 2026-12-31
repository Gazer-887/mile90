import { t, type TranslationKey } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Lock } from 'lucide-react';
import type {
  ContextXrayItem,
  ContextXrayLayer,
  ContextXraySettingsSection,
  ContextXraySnapshot,
} from '@shared/contracts';
import { PaneSwitch } from '@renderer/components/settings/PaneSwitch';
import { formatErrorMessage, getBridgeOrNull } from '@renderer/services/host-bridge';
import { formatCompactCount, formatCount } from '@renderer/utils/format';

/**
 * 上下文透视镜（M6-5 · 独创原语 ①）：挂在输入框下方上下文圆环的浮层里（Design.md：圆环在输入框下方），
 * 列出上一轮实际注入给模型的各层负载、估算 token 与占比，可本会话屏蔽少数可选层。
 *
 * 展示与数据获取分开：`ContextXrayView` 是纯展示（服务端渲染测试直接用），
 * `ContextXrayPanel` 负责在浮层打开时向宿主取数与切换开关。
 */
const LAYER_LABELS = {
  system: 'team.contextSystem',
  environment: 'team.contextEnvironment',
  instructions: 'team.contextInstructions',
  skills: 'team.contextSkills',
  rules: 'team.contextRules',
  memory: 'team.contextMemory',
  team: 'team.contextTeam',
  subagents: 'team.contextSubagents',
  plan: 'team.contextPlan',
  history: 'team.contextHistory',
  hooks: 'team.contextHooks',
  tools: 'team.contextTools',
  mcp: 'team.contextMcp',
  input: 'team.contextInput',
} as const satisfies Record<ContextXrayLayer, TranslationKey>;

/**
 * 上下文透视镜的层色定义。
 *
 * 四类主负载各占一枚矿物色：系统提示 灰青蓝 / 对话正文 苔松绿 / 工具输出 暖棕珀 /
 * 附件与记忆 暮梅紫红。运行环境、技能、规则、团队等扩展层按职责并入最接近的主色，
 * 保证整张清单只在同一明度区间里换色相，扫读时不会突然蹦出一枚刺眼色。
 */
const LAYER_TONE: Record<ContextXrayLayer, string> = {
  system: '--mineral-layer-system',
  environment: '--mineral-layer-system',
  instructions: '--mineral-layer-system',
  rules: '--mineral-layer-system',
  skills: '--mineral-layer-tools',
  hooks: '--mineral-layer-tools',
  tools: '--mineral-layer-tools',
  mcp: '--mineral-layer-tools',
  history: '--mineral-layer-history',
  input: '--mineral-layer-history',
  plan: '--mineral-layer-history',
  team: '--mineral-layer-history',
  subagents: '--mineral-layer-memory',
  memory: '--mineral-layer-memory',
};

/** 层色变量名；未知层回落对话正文的苔松绿，避免出现无色行。 */
export function contextXrayLayerTone(layer: ContextXrayLayer): string {
  return LAYER_TONE[layer] ?? '--mineral-layer-history';
}
export function contextXrayLayerLabel(layer: ContextXrayLayer): string {
  return t(LAYER_LABELS[layer] ?? 'team.contextOther');
}

export interface ContextXrayViewProps {
  snapshot: ContextXraySnapshot | null;
  loading?: boolean;
  error?: string | null;
  notice?: string | null;
  busyKey?: string | null;
  onToggle?: (item: ContextXrayItem) => void;
  onOpenSettings?: (section: ContextXraySettingsSection) => void;
}

export const ContextXrayView: React.FC<ContextXrayViewProps> = ({
  snapshot,
  loading = false,
  error = null,
  notice = null,
  busyKey = null,
  onToggle,
  onOpenSettings,
}) => {
  const { locale } = useI18n();
  const items = snapshot?.items ?? [];
  const total = snapshot?.totalTokens ?? 0;
  const labelOf = (key: string) => items.find((item) => item.key === key)?.label ?? t('team.contextOtherItem');
  return (
    <section aria-label={t('team.contextLastTurn')} className="space-y-1.5 pt-2 border-t border-[var(--border-hairline)]">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-[var(--text-secondary)]">{t('team.contextLastTurn')}</span>
        {items.length > 0 ? (
          <span className="shrink-0 text-[var(--text-muted)]">
            {t('team.contextEstimate')} <span className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">{formatCount(total)}</span>
          </span>
        ) : null}
      </div>
      {error ? <p role="alert" className="m-0 break-words text-[var(--status-danger)]">{error}</p> : null}
      {loading && !snapshot ? <p role="status" className="m-0 text-[var(--text-muted)]">{t('team.loading')}</p> : null}
      {!error && snapshot && items.length === 0 ? (
        <p className="m-0 text-[var(--text-muted)]">{snapshot.turnId ? t('team.contextEmpty') : t('team.contextAfterSend')}</p>
      ) : null}
      {items.length > 0 ? (
        <ul className="m-0 max-h-60 list-none space-y-1 overflow-y-auto thin-scrollbar p-0 pr-1">
          {items.map((item) => {
            const share = total > 0 && item.injected ? item.tokens / total : 0;
            const switchLabel = t('team.contextBlock', { label: item.label });
            return (
              <li key={`${item.key}:${item.injected ? 'in' : 'skip'}`} className="space-y-0.5" data-xray-key={item.key}>
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <span
                      // 层标签挂一枚 5×5px 矿物色点：清单里靠色相就能对号入座，不靠读字。
                      className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-badge)] bg-[var(--bg-active)] px-1 text-[var(--text-muted)]"
                    >
                      <span
                        className="h-[5px] w-[5px] shrink-0 rounded-[1px]"
                        style={{ backgroundColor: `var(${contextXrayLayerTone(item.layer)})` }}
                        aria-hidden="true"
                      />
                      {contextXrayLayerLabel(item.layer)}
                    </span>
                    <span
                      className={['truncate', item.injected ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)] line-through'].join(' ')}
                      title={item.detail ? `${item.label} · ${item.detail}` : item.label}
                    >
                      {item.label}
                    </span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1.5">
                    <span className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                      {item.injected ? formatCompactCount(item.tokens) : '—'}
                    </span>
                    {item.blockable ? (
                      <PaneSwitch
                        label={switchLabel}
                        checked={item.blocked}
                        disabled={!onToggle || Boolean(busyKey)}
                        onToggle={() => onToggle?.(item)}
                      />
                    ) : (
                      <span title={item.lockedReason ?? undefined} aria-label={item.lockedReason ?? t('team.contextLocked')}>
                        <Lock className="icon-14 text-[var(--text-faint)]" aria-hidden="true" />
                      </span>
                    )}
                  </span>
                </div>
                <div
                  aria-hidden="true"
                  className="h-1 w-full overflow-hidden rounded-full bg-[var(--bg-active)]"
                >
                  {/* 占比条用 scaleX：宽度动画每帧重排，scaleX 只走合成层。 */}
                  <span
                    className="metric-bar block h-full origin-left rounded-full"
                    style={{
                      transform: `scaleX(${Math.max(0, Math.min(1, share))})`,
                      backgroundColor: `var(${contextXrayLayerTone(item.layer)})`,
                    }}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-x-2 text-[var(--text-muted)]">
                  {!item.injected ? <span>{t('team.contextPreviouslyExcluded')}</span> : null}
                  {!item.blockable && item.lockedReason ? <span className="text-[var(--text-faint)]">{item.lockedReason}</span> : null}
                  {item.injected && item.blocked ? <span>{t('team.contextNextExcluded')}</span> : null}
                  {item.duplicateOf ? <span className="text-[var(--status-warning)]">{t('team.contextDuplicate', { label: labelOf(item.duplicateOf) })}</span> : null}
                  {item.injected && item.detail ? <span className="truncate" title={item.detail}>{item.detail}</span> : null}
                  {item.settingsSection && onOpenSettings ? (
                    <button
                      type="button"
                      onClick={() => onOpenSettings(item.settingsSection!)}
                      className="inline-flex items-center gap-0.5 rounded-[var(--radius-tag)] px-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {t('team.openSettings')}
                      <ExternalLink className="icon-12" aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {snapshot && snapshot.emptyLayers.length > 0 && items.length > 0 ? (
        <p className="m-0 text-[var(--text-muted)]">
          {t('team.contextExcludedLayers', {
            layers: new Intl.ListFormat(locale, { style: 'narrow' }).format(snapshot.emptyLayers.map(contextXrayLayerLabel)),
          })}
        </p>
      ) : null}
      {snapshot && (snapshot.prunedToolCount ?? 0) > 0 ? (
        <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]" data-context-pruned={snapshot.prunedToolCount}>
          {t('chat.usageCompactPruned', { count: formatCount(snapshot.prunedToolCount ?? 0) })}
        </p>
      ) : null}
      {notice ? <p role="status" className="m-0 text-[var(--status-warning)]">{notice}</p> : null}
    </section>
  );
};

export interface ContextXrayPanelProps {
  sessionId: string | null | undefined;
  refreshKey?: string | number;
  onOpenSettings?: (section: ContextXraySettingsSection) => void;
}

/** 浮层打开时挂载：取一次快照；切换屏蔽后用宿主返回的新快照刷新。 */
export const ContextXrayPanel: React.FC<ContextXrayPanelProps> = ({
  sessionId,
  refreshKey,
  onOpenSettings,
}) => {
  const [snapshot, setSnapshot] = useState<ContextXraySnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const prevSessionIdRef = useRef(sessionId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    // 切换会话时立即清空旧快照与提示，同会话因新轮次刷新时保留旧快照避免闪烁
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      setSnapshot(null);
      setError(null);
      setNotice(null);
      setBusyKey(null);
    }
    if (!sessionId) return undefined;
    const bridge = getBridgeOrNull();
    if (!bridge?.getContextXray) {
      setError(t('team.contextUnavailable'));
      return undefined;
    }
    let dead = false;
    setLoading(true);
    bridge.getContextXray(sessionId)
      .then((next) => { if (!dead) setSnapshot(next); })
      .catch((failure: unknown) => { if (!dead) setError(formatErrorMessage(failure).message); })
      .finally(() => { if (!dead) setLoading(false); });
    return () => { dead = true; };
  }, [sessionId, refreshKey]);

  const toggle = useCallback((item: ContextXrayItem) => {
    const bridge = getBridgeOrNull();
    if (!sessionId || !bridge?.setContextBlock || busyKey) return;
    const requestSessionId = sessionId;
    const blocked = !item.blocked;
    setBusyKey(item.key);
    setError(null);
    bridge.setContextBlock({ sessionId: requestSessionId, key: item.key, blocked })
      .then((next) => {
        if (!mountedRef.current || activeSessionRef.current !== requestSessionId) return;
        setSnapshot(next);
        setNotice(blocked && item.affectsPrefixCache
          ? t('team.contextCacheNotice')
          : blocked ? null : t('team.contextRestored'));
      })
      .catch((failure: unknown) => {
        if (!mountedRef.current || activeSessionRef.current !== requestSessionId) return;
        setError(formatErrorMessage(failure).message);
      })
      .finally(() => {
        if (!mountedRef.current || activeSessionRef.current !== requestSessionId) return;
        setBusyKey(null);
      });
  }, [busyKey, sessionId]);

  if (!sessionId) return null;
  return (
    <ContextXrayView
      snapshot={snapshot}
      loading={loading}
      error={error}
      notice={notice}
      busyKey={busyKey}
      onToggle={toggle}
      onOpenSettings={onOpenSettings}
    />
  );
};
