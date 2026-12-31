import React from 'react';
import { Cpu, HardDrive, Puzzle, RefreshCw, Search, Smile, Sparkles } from 'lucide-react';
import { t, type TranslationKey } from '@shared/i18n/index.js';
import {
  HARDWARE_DIAGNOSTICS_PLUGIN_ID,
  HARDWARE_DIAGNOSTICS_SLOT_ID,
  type PluginConfigSnapshot,
  type PluginSlot,
  type PluginSummary,
  type PluginUiSlotDeclaration,
} from '@shared/plugin';
import { useI18n } from '../../i18n';
import { formatErrorMessage, getBridgeOrNull, getOfficialPluginDisplayName } from '../../services/host-bridge';
import { ErrorBoundary, redactDiagnosticText } from '../common/ErrorBoundary';
import { Button } from '../ui/Button';
import { Popover } from '../ui/Popover';
import { PluginConfigForm } from './PluginConfigForm';
import { PluginActionChecklistPanel } from './PluginActionChecklistPanel';

export interface PluginComposerInsertPayload {
  mode?: 'text' | 'attach';
  text?: string;
  imageDataUrl?: string;
  fileName?: string;
  mimeType?: string;
  filePath?: string;
  label?: string;
  tags?: string[];
  aiTags?: string[];
}

export interface PluginSlotItem {
  plugin: PluginSummary;
  declaration: PluginUiSlotDeclaration;
}

export interface CollectActivePluginUiSlotsFilter {
  pluginId?: string | null;
  slotId?: string | null;
}

export function collectActivePluginUiSlots(
  plugins: readonly PluginSummary[],
  slot: PluginSlot,
  filter?: CollectActivePluginUiSlotsFilter,
): PluginSlotItem[] {
  const result: PluginSlotItem[] = [];
  for (const plugin of plugins) {
    if (!plugin.enabled || plugin.loadError !== null || plugin.trustState === 'revoked') {
      continue;
    }
    if (filter?.pluginId && plugin.manifest.id !== filter.pluginId) {
      continue;
    }
    const uiSlots = plugin.manifest.uiSlots;
    if (!Array.isArray(uiSlots) || uiSlots.length === 0) {
      // 兼容仅有 `slots` 无 `uiSlots` 的旧插件：安全跳过，不渲染空壳
      continue;
    }
    const hardwareSlot = slot === 'workbench.tab' && plugin.manifest.id === HARDWARE_DIAGNOSTICS_PLUGIN_ID;
    const requestedSlotId = hardwareSlot && filter?.slotId === 'hardware-live' ? HARDWARE_DIAGNOSTICS_SLOT_ID : filter?.slotId;
    for (const declaration of uiSlots) {
      if (declaration.slot !== slot) continue;
      if (hardwareSlot && declaration.id === 'hardware-live') continue;
      if (requestedSlotId && declaration.id !== requestedSlotId) continue;
      result.push({ plugin, declaration });
    }
  }
  return result;
}

export interface PluginSlotRendererProps {
  plugins: readonly PluginSummary[];
  slot: PluginSlot;
  active?: boolean;
  filterPluginId?: string | null;
  filterSlotId?: string | null;
  /** 工具栏紧凑图标模式：仅渲染图标按钮，隐藏文字标签（如 composer.toolbar 表情包入口）。 */
  compactIconOnly?: boolean;
  onComposerInsert?: (payload: PluginComposerInsertPayload) => void;
  onAskAi?: (diagnostics: string) => void;
  onConfigSaved?: (pluginId: string, snapshot: PluginConfigSnapshot) => void;
  emptyFallback?: React.ReactNode;
  className?: string;
}

export function renderSlotIcon(iconName?: string): React.ReactNode {
  switch ((iconName ?? '').trim().toLowerCase()) {
    case 'cpu':
      return <Cpu className="icon-16" aria-hidden="true" />;
    case 'smile':
      return <Smile className="icon-16" aria-hidden="true" />;
    case 'sparkles':
      return <Sparkles className="icon-16" aria-hidden="true" />;
    case 'hard-drive':
      return <HardDrive className="icon-16" aria-hidden="true" />;
    default:
      return <Puzzle className="icon-16" aria-hidden="true" />;
  }
}

function isSafePreviewImageUrl(url?: string): url is string {
  if (typeof url !== 'string') return false;
  return /^(data:image\/[a-zA-Z0-9.+-]+;base64,|jiushililu-media:\/\/)/u.test(url);
}

interface PickerGridItem {
  id: string;
  label: string;
  previewDataUrl?: string;
  fileName?: string;
  mimeType?: string;
  insertText?: string;
  filePath?: string;
  insertMode?: 'markdown' | 'attach';
  tags?: string[];
  aiTags?: string[];
  insertPayload?: {
    type?: 'markdown' | 'attach';
    text?: string;
    filePath?: string;
    fileName?: string;
    mimeType?: string;
    label?: string;
    tags?: string[];
    aiTags?: string[];
  };
}

interface PickerGridResponse {
  items: PickerGridItem[];
  emptyHint?: string;
  configured?: boolean;
  hasMore?: boolean;
  nextCursor?: number | null;
  totalCount?: number;
  insertMode?: 'markdown' | 'attach';
}

export function parsePickerGridResponse(raw: unknown): PickerGridResponse {
  if (!raw || typeof raw !== 'object') {
    return { items: [] };
  }
  const obj = raw as Record<string, unknown>;
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const defaultMode: 'markdown' | 'attach' | undefined =
    obj.insertMode === 'markdown' || obj.insertMode === 'attach' ? obj.insertMode : undefined;
  const parseStringArray = (val: unknown): string[] | undefined => {
    if (!Array.isArray(val)) return undefined;
    const out = val.filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
    return out.length > 0 ? out : [];
  };
  const items: PickerGridItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id : '';
    const label = typeof item.label === 'string' ? item.label : '';
    if (!id || !label) continue;
    const itemMode =
      item.insertMode === 'markdown' || item.insertMode === 'attach'
        ? item.insertMode
        : defaultMode;
    const tags = parseStringArray(item.tags);
    const aiTags = parseStringArray(item.aiTags);
    const rawPayload =
      item.insertPayload && typeof item.insertPayload === 'object'
        ? (item.insertPayload as Record<string, unknown>)
        : null;
    const payloadType: 'markdown' | 'attach' | undefined =
      rawPayload?.type === 'markdown' || rawPayload?.type === 'attach'
        ? rawPayload.type
        : undefined;
    const insertPayload: PickerGridItem['insertPayload'] = rawPayload
      ? {
          ...(payloadType ? { type: payloadType } : {}),
          ...(typeof rawPayload.text === 'string' ? { text: rawPayload.text } : {}),
          ...(typeof rawPayload.filePath === 'string' ? { filePath: rawPayload.filePath } : {}),
          ...(typeof rawPayload.fileName === 'string' ? { fileName: rawPayload.fileName } : {}),
          ...(typeof rawPayload.mimeType === 'string' ? { mimeType: rawPayload.mimeType } : {}),
          ...(typeof rawPayload.label === 'string' ? { label: rawPayload.label } : {}),
          ...(parseStringArray(rawPayload.tags) ? { tags: parseStringArray(rawPayload.tags) } : {}),
          ...(parseStringArray(rawPayload.aiTags)
            ? { aiTags: parseStringArray(rawPayload.aiTags) }
            : {}),
        }
      : undefined;
    items.push({
      id,
      label,
      ...(typeof item.previewDataUrl === 'string' ? { previewDataUrl: item.previewDataUrl } : {}),
      ...(typeof item.fileName === 'string' ? { fileName: item.fileName } : {}),
      ...(typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {}),
      ...(typeof item.insertText === 'string' ? { insertText: item.insertText } : {}),
      ...(typeof item.filePath === 'string' ? { filePath: item.filePath } : {}),
      ...(itemMode ? { insertMode: itemMode } : {}),
      ...(tags ? { tags } : {}),
      ...(aiTags ? { aiTags } : {}),
      ...(insertPayload ? { insertPayload } : {}),
    });
  }
  const hasMore = typeof obj.hasMore === 'boolean' ? obj.hasMore : undefined;
  const nextCursor =
    typeof obj.nextCursor === 'number' && Number.isFinite(obj.nextCursor)
      ? obj.nextCursor
      : obj.nextCursor === null
        ? null
        : undefined;
  const totalCount =
    typeof obj.totalCount === 'number' && Number.isFinite(obj.totalCount)
      ? obj.totalCount
      : undefined;
  return {
    items,
    ...(typeof obj.emptyHint === 'string' ? { emptyHint: obj.emptyHint } : {}),
    ...(typeof obj.configured === 'boolean' ? { configured: obj.configured } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(totalCount !== undefined ? { totalCount } : {}),
    ...(defaultMode ? { insertMode: defaultMode } : {}),
  };
}

/**
 * U10：严格按声明模式构建插入载荷，确保 `markdown`（纯文本/名称）与 `attach`（图片附件）完全互斥。
 */
export function buildPickerInsertPayload(
  item: PickerGridItem,
  responseInsertMode?: 'markdown' | 'attach',
): PluginComposerInsertPayload {
  const payload = item.insertPayload;
  const effectiveMode =
    payload?.type ??
    item.insertMode ??
    responseInsertMode ??
    (typeof (payload?.text ?? item.insertText) === 'string' &&
    !item.filePath &&
    !payload?.filePath
      ? 'markdown'
      : 'attach');

  if (effectiveMode === 'markdown') {
    const text = payload?.text ?? item.insertText ?? `[表情:${item.label}]`;
    return {
      mode: 'text',
      text,
    };
  }

  const tags = payload?.tags ?? item.tags ?? [];
  const aiTags = payload?.aiTags ?? item.aiTags ?? [];
  return {
    mode: 'attach',
    imageDataUrl: item.previewDataUrl,
    fileName: payload?.fileName ?? item.fileName,
    mimeType: payload?.mimeType ?? item.mimeType,
    filePath: payload?.filePath ?? item.filePath,
    label: payload?.label ?? item.label,
    ...(tags.length > 0 ? { tags } : {}),
    ...(aiTags.length > 0 ? { aiTags } : {}),
  };
}

const ActionSlotWidget: React.FC<{
  pluginId: string;
  declaration: PluginUiSlotDeclaration;
  compact: boolean;
  compactIconOnly?: boolean;
  onComposerInsert?: (payload: PluginComposerInsertPayload) => void;
}> = ({ pluginId, declaration, compact, compactIconOnly = false, onComposerInsert }) => {
  const { t } = useI18n();
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const handleClick = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) {
      setError(t('main.pluginInvokeUnavailable'));
      return;
    }
    const method = declaration.invokeMethod ?? 'run';
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await bridge.invokePlugin({ pluginId, method });
      if (res && typeof res === 'object') {
        const obj = res as Record<string, unknown>;
        const insertText =
          typeof obj.insertText === 'string'
            ? obj.insertText
            : typeof obj.text === 'string'
              ? obj.text
              : undefined;
        if (insertText !== undefined) {
          onComposerInsert?.({ text: insertText });
        }
        if (typeof obj.message === 'string' && obj.message.trim()) {
          setMessage(obj.message.trim());
        }
      }
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      setBusy(false);
    }
  };

  const tooltip = declaration.description ?? declaration.title;

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      {compactIconOnly ? (
        <button
          type="button"
          disabled={busy}
          aria-label={declaration.title}
          title={tooltip}
          onClick={() => void handleClick()}
          className="inline-flex items-center justify-center h-7 w-7 rounded-[var(--radius-control)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45 cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
        >
          {renderSlotIcon(declaration.icon)}
        </button>
      ) : (
        <Button
          size="sm"
          variant={compact ? 'ghost' : 'secondary'}
          loading={busy}
          title={tooltip}
          onClick={() => void handleClick()}
        >
          {declaration.title}
        </Button>
      )}
      {message ? (
        <span className="text-[length:var(--fs-count)] text-[var(--text-secondary)]">{message}</span>
      ) : null}
      {error ? (
        <span className="text-[length:var(--fs-count)] text-[var(--status-danger)]">{error}</span>
      ) : null}
    </div>
  );
};

const PICKER_PAGE_SIZE = 24;
const PLUGIN_CONFIG_SAVED_EVENT = 'jsll:plugin-config-saved';

export function notifyPluginConfigSaved(pluginId: string): void {
  window.dispatchEvent(new CustomEvent(PLUGIN_CONFIG_SAVED_EVENT, { detail: pluginId }));
}

export function subscribePluginConfigSaved(pluginId: string, onSaved: () => void): () => void {
  const listener = (event: Event) => {
    if ((event as CustomEvent<string>).detail === pluginId) onSaved();
  };
  window.addEventListener(PLUGIN_CONFIG_SAVED_EVENT, listener);
  return () => window.removeEventListener(PLUGIN_CONFIG_SAVED_EVENT, listener);
}

const PickerGridBody: React.FC<{
  pluginId: string;
  declaration: PluginUiSlotDeclaration;
  active: boolean;
  onComposerInsert?: (payload: PluginComposerInsertPayload) => void;
  onItemPicked?: () => void;
}> = ({ pluginId, declaration, active, onComposerInsert, onItemPicked }) => {
  const { t } = useI18n();
  const [query, setQuery] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [data, setData] = React.useState<PickerGridResponse>({ items: [] });
  const requestSeqRef = React.useRef(0);
  const queryRef = React.useRef(query);
  queryRef.current = query;

  const loadPage = React.useCallback(
    async (opts: { query: string; cursor: number; append: boolean }) => {
      const bridge = getBridgeOrNull();
      if (!bridge?.invokePlugin) {
        return;
      }
      const seq = ++requestSeqRef.current;
      const method = declaration.invokeMethod ?? 'list';
      if (opts.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const trimmed = opts.query.trim();
        const raw = await bridge.invokePlugin({
          pluginId,
          method,
          args: {
            ...(trimmed ? { query: trimmed } : {}),
            cursor: opts.cursor,
            pageSize: PICKER_PAGE_SIZE,
            limit: PICKER_PAGE_SIZE,
          },
        });
        if (seq !== requestSeqRef.current) return;
        const parsed = parsePickerGridResponse(raw);
        if (!opts.append) {
          setData(parsed);
        } else {
          setData((prev) => {
            const seen = new Set(prev.items.map((item) => item.id));
            const appended = parsed.items.filter((item) => !seen.has(item.id));
            return {
              ...parsed,
              items: [...prev.items, ...appended],
              insertMode: parsed.insertMode ?? prev.insertMode,
              totalCount: parsed.totalCount ?? prev.totalCount,
            };
          });
        }
      } catch (err) {
        if (seq === requestSeqRef.current) {
          setError(formatErrorMessage(err).message);
        }
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [pluginId, declaration.invokeMethod],
  );

  React.useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(
      () => {
        void loadPage({ query: queryRef.current, cursor: 0, append: false });
      },
      query.trim() ? 180 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [active, query, loadPage]);

  React.useEffect(() => subscribePluginConfigSaved(pluginId, () => {
    requestSeqRef.current += 1;
    setData({ items: [] });
    setError(null);
    setLoading(false);
    setLoadingMore(false);
    if (active) void loadPage({ query: queryRef.current, cursor: 0, append: false });
  }), [active, loadPage, pluginId]);

  const handleLoadMore = () => {
    if (loading || loadingMore || !data.hasMore || typeof data.nextCursor !== 'number') return;
    void loadPage({ query: queryRef.current, cursor: data.nextCursor, append: true });
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search
            className="icon-14 pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('main.pluginSearchWithTags', { title: declaration.title })}
            aria-label={t('main.pluginSearch', { title: declaration.title })}
            className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] py-1 pl-7 pr-2 text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none"
          />
        </div>
        <Button
          size="sm"
          variant="ghost"
          loading={loading}
          aria-label={t('main.pluginRefreshList')}
          onClick={() => void loadPage({ query: queryRef.current, cursor: 0, append: false })}
          leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
        />
      </div>

      {error ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</div>
      ) : null}

      {data.configured === false ? (
        <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {data.emptyHint ?? t('main.pluginPickerNeedsConfig')}
        </div>
      ) : data.items.length === 0 ? (
        <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {loading ? t('main.pluginLoading') : (data.emptyHint ?? t('main.pluginPickerEmpty'))}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="max-h-[260px] overflow-y-auto thin-scrollbar grid grid-cols-3 gap-2">
            {data.items.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  onComposerInsert?.(buildPickerInsertPayload(item, data.insertMode));
                  onItemPicked?.();
                }}
                className="flex flex-col items-center justify-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-2 text-center hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] cursor-pointer"
                title={item.label}
              >
                {isSafePreviewImageUrl(item.previewDataUrl) ? (
                  <img
                    src={item.previewDataUrl}
                    alt={item.label}
                    className="h-14 w-14 rounded object-contain"
                  />
                ) : (
                  <span className="inline-flex max-w-full items-center rounded-[var(--radius-control)] bg-[var(--bg-subtle)] px-2 py-1 text-[length:var(--fs-xs)] text-[var(--text-primary)] truncate">
                    {item.label}
                  </span>
                )}
                <span className="w-full truncate text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                  {item.label}
                </span>
              </button>
            ))}
          </div>
          {data.hasMore && typeof data.nextCursor === 'number' ? (
            <Button
              size="sm"
              variant="secondary"
              loading={loadingMore}
              data-testid="picker-grid-load-more"
              onClick={handleLoadMore}
              className="w-full justify-center"
            >
              {typeof data.totalCount === 'number'
                ? t('main.pluginLoadMoreCount', { shown: data.items.length, total: data.totalCount })
                : t('main.pluginLoadMore')}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
};

const PickerGridSlotWidget: React.FC<{
  pluginId: string;
  slot: PluginSlot;
  declaration: PluginUiSlotDeclaration;
  compactIconOnly?: boolean;
  onComposerInsert?: (payload: PluginComposerInsertPayload) => void;
}> = ({ pluginId, slot, declaration, compactIconOnly = false, onComposerInsert }) => {
  const [open, setOpen] = React.useState(false);

  if (slot === 'composer.toolbar' || compactIconOnly) {
    const tooltip = declaration.description ?? declaration.title;
    return (
      <Popover
        open={open}
        onOpenChange={setOpen}
        ariaLabel={declaration.title}
        className="w-[320px]"
        trigger={
          compactIconOnly ? (
            <button
              type="button"
              aria-label={declaration.title}
              title={tooltip}
              className="inline-flex items-center justify-center h-7 w-7 rounded-[var(--radius-control)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
            >
              {renderSlotIcon(declaration.icon)}
            </button>
          ) : (
            <Button size="sm" variant="ghost" title={tooltip}>
              {declaration.title}
            </Button>
          )
        }
      >
        <PickerGridBody
          pluginId={pluginId}
          declaration={declaration}
          active={open}
          onComposerInsert={onComposerInsert}
          onItemPicked={() => setOpen(false)}
        />
      </Popover>
    );
  }

  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3">
      <div className="mb-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
        {declaration.title}
      </div>
      <PickerGridBody
        pluginId={pluginId}
        declaration={declaration}
        active
        onComposerInsert={onComposerInsert}
      />
    </div>
  );
};

const StatusBadgeSlotWidget: React.FC<{
  pluginId: string;
  declaration: PluginUiSlotDeclaration;
}> = ({ pluginId, declaration }) => {
  const [loading, setLoading] = React.useState(false);
  const { t } = useI18n();
  const [statusText, setStatusText] = React.useState<string | null>();
  const [error, setError] = React.useState<string | null>(null);

  const refresh = React.useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) return;
    const method = declaration.invokeMethod ?? 'status';
    setLoading(true);
    setError(null);
    try {
      const raw = await bridge.invokePlugin({ pluginId, method });
      if (typeof raw === 'string') {
        setStatusText(raw);
      } else if (raw && typeof raw === 'object') {
        const obj = raw as Record<string, unknown>;
        const text =
          typeof obj.label === 'string'
            ? obj.label
            : typeof obj.status === 'string'
              ? obj.status
              : typeof obj.message === 'string'
                ? obj.message
                : null;
        setStatusText(text);
      }
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      setLoading(false);
    }
  }, [pluginId, declaration.invokeMethod]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const displayStatus = statusText ?? t(statusText === undefined ? 'main.pluginStatusPending' : 'main.pluginStatusNormal');
  return (
    <div className="inline-flex items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
      <span className="font-medium text-[var(--text-primary)]">{declaration.title}</span>
      <span>·</span>
      <span className={error ? 'text-[var(--status-danger)]' : ''}>
        {error ?? displayStatus}
      </span>
      <button
        type="button"
        onClick={() => void refresh()}
        disabled={loading}
        aria-label={t('main.pluginRefresh', { title: declaration.title })}
        className="inline-flex items-center rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-45"
      >
        <RefreshCw className={`icon-12 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
      </button>
    </div>
  );
};

interface KeyValueItem {
  key: string;
  value: string;
}

interface KeyValueSnapshot {
  items: KeyValueItem[];
  sections: Array<{ id?: string; title: string; items: KeyValueItem[] }>;
}

function parseKeyValueItems(raw: unknown): KeyValueItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return [];
    const { key, value } = entry as Record<string, unknown>;
    return typeof key === 'string' && key.trim()
      ? [{ key, value: value == null ? '' : String(value) }]
      : [];
  });
}

// 官方插件继续发送原始标签，用户界面按已知标签查词典。
const HARDWARE_LABELS = {
  '处理器': 'main.pluginHardwareCpu',
  '内存': 'main.pluginHardwareMemory',
  '显卡与显存': 'main.pluginHardwareGraphics',
  '物理硬盘': 'main.pluginHardwarePhysicalDisks',
  '磁盘卷': 'main.pluginHardwareVolumes',
  '硬盘健康快照': 'main.pluginHardwareSmart',
  '型号': 'main.pluginHardwareModel',
  '逻辑处理器': 'main.pluginHardwareLogicalProcessors',
  '总容量': 'main.pluginHardwareTotalCapacity',
  '当前可用': 'main.pluginHardwareAvailable',
  '专用显存': 'main.pluginHardwareDedicatedVram',
  '温度': 'main.pluginHardwareTemperature',
  '数量': 'main.pluginHardwareCount',
  '介质类型': 'main.pluginHardwareMediaType',
  '连接方式': 'main.pluginHardwareBusType',
  '健康状态': 'main.pluginHardwareHealth',
  '运行状态': 'main.pluginHardwareOperationalStatus',
  '容量': 'main.pluginHardwareCapacity',
  '卷名': 'main.pluginHardwareVolumeName',
  '可用空间': 'main.pluginHardwareFreeSpace',
  '来源': 'main.pluginHardwareSource',
  '剩余寿命': 'main.pluginHardwareLife',
  '通电时长': 'main.pluginHardwarePowerOnHours',
  '通电次数': 'main.pluginHardwarePowerOnCount',
  '主机写入量': 'main.pluginHardwareHostWrites',
  '主机读取量': 'main.pluginHardwareHostReads',
} as const satisfies Record<string, TranslationKey>;

function getHardwareLabel(label: string): string {
  return Object.hasOwn(HARDWARE_LABELS, label)
    ? t(HARDWARE_LABELS[label as keyof typeof HARDWARE_LABELS])
    : label;
}

function getHardwareSectionTitle(title: string): string {
  const numbered = /^(硬盘|磁盘卷|硬盘快照) ([0-9]+)$/u.exec(title);
  if (!numbered) return getHardwareLabel(title);
  const [, kind, number] = numbered;
  const key = kind === '硬盘' ? 'main.pluginHardwareDiskNumber'
    : kind === '磁盘卷' ? 'main.pluginHardwareVolumeNumber' : 'main.pluginHardwareSnapshotNumber';
  return t(key, { number });
}

const HARDWARE_UNDISCLOSED = new Set(['未公开此项', 'Not disclosed']);
const HARDWARE_SMART_UNDISCLOSED = '未公开此项（需管理员权限读取完整 SMART 温度/损耗计数）';

function renderKeyValueItems(items: KeyValueItem[], groupKey: string, isHardwareDiagnostics: boolean) {
  return (
    <dl className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-x-3 gap-y-2 text-[length:var(--fs-xs)] @min-[320px]/plugin-panel:gap-y-1.5">
      {items.map(({ key, value }, index) => {
        const trimmed = value.trim();
        const missing = !trimmed || trimmed === '—' || (isHardwareDiagnostics && HARDWARE_UNDISCLOSED.has(trimmed));
        const displayValue = isHardwareDiagnostics && trimmed === HARDWARE_SMART_UNDISCLOSED
          ? t('main.pluginHardwareSmartUnavailable')
          : value;
        return (
          <div
            key={`${groupKey}:${key}:${index}`}
            className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-x-3 gap-y-0.5 @min-[320px]/plugin-panel:grid-cols-[minmax(100px,148px)_1fr]"
          >
            <dt className="min-w-0 [overflow-wrap:anywhere] text-[var(--text-secondary)]">{isHardwareDiagnostics ? getHardwareLabel(key) : key}</dt>
            <dd className={`min-w-0 [overflow-wrap:anywhere] ${missing ? 'text-[var(--text-muted)]' : 'text-[var(--text-primary)]'}`}>
              {missing ? '—' : displayValue}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function isHardwareOverviewSlot(pluginId: string, declaration: PluginUiSlotDeclaration): boolean {
  return pluginId === HARDWARE_DIAGNOSTICS_PLUGIN_ID
    && declaration.slot === 'workbench.tab' && declaration.id === HARDWARE_DIAGNOSTICS_SLOT_ID;
}

const KeyValuePanelSlotWidget: React.FC<{
  pluginId: string;
  declaration: PluginUiSlotDeclaration;
}> = ({ pluginId, declaration }) => {
  const [loading, setLoading] = React.useState(false);
  const { t } = useI18n();
  const isHardwareDiagnostics = isHardwareOverviewSlot(pluginId, declaration);
  const title = isHardwareDiagnostics ? getOfficialPluginDisplayName(pluginId, declaration.title) : declaration.title;
  const refreshLabel = t('main.pluginRefresh', { title });
  const [snapshot, setSnapshot] = React.useState<KeyValueSnapshot>({ items: [], sections: [] });
  const [error, setError] = React.useState<{ text: string } | { key: 'main.pluginReadUnavailable' | 'main.pluginInvalidResponse' } | null>(null);
  const inFlight = React.useRef(false);
  const titleId = React.useId();

  const refresh = React.useCallback(async () => {
    if (inFlight.current) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) {
      setError({ key: 'main.pluginReadUnavailable' });
      return;
    }
    const method = declaration.invokeMethod ?? 'inspect';
    inFlight.current = true;
    setLoading(true);
    try {
      const raw = await bridge.invokePlugin({ pluginId, method });
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        setError({ key: 'main.pluginInvalidResponse' });
        return;
      }
      const response = raw as Record<string, unknown>;
      const items = parseKeyValueItems(response.items);
      const sections = Array.isArray(response.sections) ? response.sections.flatMap((entry: unknown) => {
        if (!entry || typeof entry !== 'object') return [];
        const { id, title, items: rawItems } = entry as Record<string, unknown>;
        const items = parseKeyValueItems(rawItems);
        return typeof title === 'string' && title.trim() && items.length > 0
          ? [{ id: typeof id === 'string' ? id : undefined, title, items }]
          : [];
      }) : [];
      setSnapshot({ items, sections });
      setError(null);
    } catch (err) {
      setError({ text: formatErrorMessage(err).message });
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [pluginId, declaration.invokeMethod]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const { items, sections } = snapshot;
  const isEmpty = items.length === 0 && sections.length === 0;
  return (
    <section
      aria-labelledby={titleId}
      aria-busy={loading || undefined}
      className="@container/plugin-panel min-w-0 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 id={titleId} className="min-w-0 [overflow-wrap:anywhere] text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
          {title}
        </h2>
        <Button
          size="sm"
          variant="ghost"
          className="shrink-0"
          loading={loading}
          title={refreshLabel}
          aria-label={refreshLabel}
          onClick={() => void refresh()}
          leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
        />
      </div>
      {error && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2">
          <p role="alert" className="min-w-0 [overflow-wrap:anywhere] text-[length:var(--fs-xs)] text-[var(--status-danger)]">
            {t(isEmpty ? 'main.pluginRefreshFailed' : 'main.pluginRefreshFailedWithPrevious', {
              error: 'key' in error ? t(error.key) : error.text,
            })}
          </p>
          <Button size="sm" loading={loading} onClick={() => void refresh()}>{t('main.pluginRetry')}</Button>
        </div>
      )}
      {isEmpty && (!error || loading) && (
        <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {loading ? t('main.pluginLoading') : t('main.pluginNoStatus')}
        </p>
      )}
      <div className="space-y-3">
        {items.length > 0 && renderKeyValueItems(items, 'items', isHardwareDiagnostics)}
        {sections.map((section, index) => (
          <section key={`${section.id ?? index}:${index}`} className="border-t border-[var(--border-hairline)] pt-2">
            <h3 className="mb-1.5 [overflow-wrap:anywhere] text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
              {isHardwareDiagnostics ? getHardwareSectionTitle(section.title) : section.title}
            </h3>
            {renderKeyValueItems(section.items, `${section.id ?? index}`, isHardwareDiagnostics)}
          </section>
        ))}
      </div>
    </section>
  );
};

export const PluginSlotRenderer: React.FC<PluginSlotRendererProps> = ({
  plugins,
  slot,
  active = true,
  filterPluginId,
  filterSlotId,
  compactIconOnly,
  onComposerInsert,
  onAskAi,
  onConfigSaved,
  emptyFallback = null,
  className = '',
}) => {
  const items = collectActivePluginUiSlots(plugins, slot, {
    pluginId: filterPluginId,
    slotId: filterSlotId,
  });

  if (items.length === 0) {
    return emptyFallback ? <>{emptyFallback}</> : null;
  }

  const isCompactSlot = slot === 'composer.toolbar' || slot === 'header.status';
  const useIconOnly = compactIconOnly ?? slot === 'composer.toolbar';

  return (
    <div className={className || (isCompactSlot ? 'inline-flex flex-wrap items-center gap-1.5' : 'flex flex-col gap-3')}>
      {items.map(({ plugin, declaration }) => {
        const pluginId = plugin.manifest.id;
        const safeRegion = redactDiagnosticText(`插件「${plugin.manifest.name}」· ${declaration.title}`);
        return (
          <ErrorBoundary
            key={`${pluginId}:${declaration.id}`}
            compact={isCompactSlot}
            region={safeRegion}
            regionLabel={(t) => isHardwareOverviewSlot(pluginId, declaration)
              ? t('workbench.officialPluginHardwareDiagnostics')
              : t('main.pluginSlotRegion', { name: plugin.manifest.name, title: declaration.title })}
            onAskAi={onAskAi ? (diagnostics) => onAskAi(redactDiagnosticText(diagnostics)) : undefined}
          >
            {declaration.uiKind === 'action' ? (
              <ActionSlotWidget
                pluginId={pluginId}
                declaration={declaration}
                compact={isCompactSlot}
                compactIconOnly={useIconOnly}
                onComposerInsert={onComposerInsert}
              />
            ) : declaration.uiKind === 'picker-grid' ? (
              <PickerGridSlotWidget
                pluginId={pluginId}
                slot={slot}
                declaration={declaration}
                compactIconOnly={useIconOnly}
                onComposerInsert={onComposerInsert}
              />
            ) : declaration.uiKind === 'status-badge' ? (
              <StatusBadgeSlotWidget pluginId={pluginId} declaration={declaration} />
            ) : declaration.uiKind === 'key-value-panel' ? (
              <KeyValuePanelSlotWidget
                key={declaration.invokeMethod ?? 'inspect'}
                pluginId={pluginId}
                declaration={declaration}
              />
            ) : declaration.uiKind === 'action-checklist-panel' ? (
              <PluginActionChecklistPanel
                key={declaration.executeMethod ?? 'action-checklist-panel'}
                pluginId={pluginId}
                slot={declaration}
                active={active}
                onAskAi={onAskAi
                  ? (prompt) => onAskAi(redactDiagnosticText(prompt))
                  : undefined}
              />
            ) : (
              <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3">
                <div className="mb-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                  {declaration.title}
                </div>
                <PluginConfigForm
                  pluginId={pluginId}
                  schema={plugin.manifest.configSchema ?? []}
                  onSaved={(snapshot) => onConfigSaved?.(pluginId, snapshot)}
                />
              </div>
            )}
          </ErrorBoundary>
        );
      })}
    </div>
  );
};
