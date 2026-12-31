import { useI18n } from '@renderer/i18n';
import { t } from '@shared/i18n/index.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box } from 'lucide-react';
import type { ModelTarget, ProviderConfigPublic } from '@shared/contracts';
import type { ModelMetadata } from '@shared/desktop';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { isLocalEndpoint } from '@renderer/components/settings/ProviderDraft';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';

/**
 * 子代理会话「换模型」入口（Tier 1 临时子代理 / Tier 2 独立专员共用）。
 *
 * 为什么不直接把输入台的 ModelPicker 搬过来：那个浮层绑定了推理档滑条与「模型设置…」
 * 跳转，而子代理侧契约 collaborationSetSubagentModel 只接受「具体模型 | 继承（null）」，
 * 既没有推理档参数，也不该从这里跳进设置页——照搬会把两个选了不生效的控件一起端出来。
 * 这里复用「专员档案 → 使用模型」同款形态（共享下拉选择器，首项是继承/跟随），
 * 数据源复用同一份 listProviderConfigs（与输入台、团队名册同源），不新造模型清单。
 *
 * 为什么不给「用便宜点的」这类模糊偏好：宿主 setRunModel 走的是同步 resolveModel，
 * preference（模糊低价）分支在子代理侧还没接异步，暴露它等于让用户以为选中即生效。
 * 要放开必须先扩宿主契约，不是渲染层单方面能给的。
 *
 * 语义边界：本控件只设置「下一次续聊轮次」要用的模型，不冒充「当前正在生效」的模型。
 * 当前生效模型由会话详情（session.modelId）给出，两者在界面上分开呈现。
 *
 * 「下一轮换模型」的值从 `run.pendingModel` 回读（由宿主从 `app_state` 注入），
 * 关闭并重开专员页签后仍能对齐宿主状态；正在运行或刚完成的那一轮实际所用模型
 * 仍由页签头部（`session.modelId`）负责展示，不与待用切换器混淆。
 */

/** null = 继承主会话模型（IPC 里显式传 model: null，不是省略字段）。 */
export type SubagentModelSelection = ModelTarget | null;

export interface SubagentModelOption {
  providerId: string;
  modelId: string;
  providerName: string;
  /** 「供应商 · 显示名」：换模后页面直接显示这一行，避免只看到裸模型 ID。 */
  label: string;
}

/** 能真正跑起来的供应商：有 Key，或本机端点（本地服务本来就不需要 Key）。 */
function providerUsable(provider: ProviderConfigPublic): boolean {
  return provider.hasApiKey || isLocalEndpoint(provider.baseUrl);
}

/**
 * 供应商清单 → 可选模型项。只列「已加入该供应商」的模型（models 与默认模型），
 * 与输入台模型浮层同一口径：同步缓存里的发现结果不当可用模型。
 */
export function buildSubagentModelOptions(
  providers: readonly ProviderConfigPublic[] | null | undefined,
  modelMetadata?: readonly ModelMetadata[] | null,
): SubagentModelOption[] {
  const displayNameOf = (providerId: string, modelId: string): string => {
    const meta = modelMetadata?.find(
      (item) => item.providerId === providerId && item.modelId === modelId,
    );
    const name = meta?.displayName?.trim();
    return name && name.length > 0 ? name : modelId;
  };

  const options: SubagentModelOption[] = [];
  for (const provider of providers ?? []) {
    if (!providerUsable(provider)) continue;
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const candidate of [provider.defaultModelId, ...(provider.models ?? [])]) {
      const modelId = typeof candidate === 'string' ? candidate.trim() : '';
      if (!modelId || seen.has(modelId)) continue;
      seen.add(modelId);
      ids.push(modelId);
    }
    for (const modelId of ids) {
      options.push({
        providerId: provider.id,
        modelId,
        providerName: provider.name,
        label: `${provider.name} · ${displayNameOf(provider.id, modelId)}`,
      });
    }
  }
  return options;
}

/** select 的 value 编码：'' = 继承，其余为 [providerId, modelId] 的 JSON。 */
export function encodeSubagentModelValue(choice: SubagentModelSelection): string {
  return choice ? JSON.stringify([choice.providerId, choice.modelId]) : '';
}

/**
 * 解码 select 的 value。
 * - `null`：继承主会话模型；
 * - `undefined`：这个值不是本控件产生的（被塞进来的脏值），调用方应当忽略、不发 IPC。
 * 三种语义必须分开——把脏值当「继承」会静默清掉用户已选的模型。
 */
export function decodeSubagentModelValue(value: string): SubagentModelSelection | undefined {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.length === 2) {
      const [providerId, modelId] = parsed as unknown[];
      if (
        typeof providerId === 'string' &&
        providerId.trim().length > 0 &&
        typeof modelId === 'string' &&
        modelId.trim().length > 0
      ) {
        return { providerId: providerId.trim(), modelId: modelId.trim() };
      }
    }
  } catch {
    // 落进下面的 undefined：不是本控件编码出来的值。
  }
  return undefined;
}

/** 当前选择的人话标签：继承档与具体模型都要能一眼看懂。 */
export function describeSubagentModelChoice(
  choice: SubagentModelSelection,
  options: readonly SubagentModelOption[],
): string {
  if (!choice) return t('chat.subagentModelInherit');
  const matched = options.find(
    (item) => item.providerId === choice.providerId && item.modelId === choice.modelId,
  );
  return matched?.label ?? `${choice.providerId} · ${choice.modelId}`;
}

/** 只依赖「有没有这个方法」的桥接形状，便于在测试里注入假桥。 */
export interface SubagentModelBridge {
  collaborationSetSubagentModel?: (input: {
    runId: string;
    model: ModelTarget | null;
  }) => Promise<void>;
}

export interface ApplySubagentModelResult {
  ok: boolean;
  error: string | null;
}

/**
 * 真正落地的那一步：调 IPC。拆成纯函数是为了能在没有 jsdom 的渲染测试里
 * 断言「点了菜单到底发了什么载荷」——React 事件那一层在本仓测试环境下不可点击。
 */
export async function applySubagentModelChoice(
  bridge: SubagentModelBridge | null | undefined,
  runId: string,
  choice: SubagentModelSelection,
): Promise<ApplySubagentModelResult> {
  const setModel = bridge?.collaborationSetSubagentModel;
  if (typeof setModel !== 'function') {
    return { ok: false, error: t('chat.subagentModelUnsupported', { method: 'collaborationSetSubagentModel' }) };
  }
  if (!runId.trim()) {
    return { ok: false, error: t('chat.subagentModelMissingRun') };
  }
  try {
    // 显式传 null：宿主 schema 是 nullable 而非 optional，省略字段会被判成非法输入。
    await setModel({ runId, model: choice });
    return { ok: true, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message.trim() || t('chat.subagentModelFailedUnknown') };
  }
}

/** select 的 change 走这一条：解码 → 发 IPC，返回可直接上屏的结果。 */
export async function commitSubagentModelValue(
  bridge: SubagentModelBridge | null | undefined,
  runId: string,
  rawValue: string,
): Promise<ApplySubagentModelResult & { choice: SubagentModelSelection }> {
  const choice = decodeSubagentModelValue(rawValue);
  if (choice === undefined) {
    return { ok: false, error: t('chat.subagentModelInvalid'), choice: null };
  }
  const result = await applySubagentModelChoice(bridge, runId, choice);
  return { ...result, choice };
}

export interface SubagentModelSwitcherProps {
  runId: string;
  /** 已提交给宿主的「下一次续聊轮次」模型；null = 继承主会话。 */
  choice: SubagentModelSelection;
  onApplied: (choice: SubagentModelSelection, label: string) => void;
  onError: (message: string) => void;
  /** 传了就跳过自取（宿主已把清单上抛时用），不传则自己问 listProviderConfigs。 */
  providers?: readonly ProviderConfigPublic[] | null;
  modelMetadata?: readonly ModelMetadata[] | null;
  disabled?: boolean;
}

export const SubagentModelSwitcher: React.FC<SubagentModelSwitcherProps> = ({
  runId,
  choice,
  onApplied,
  onError,
  providers = null,
  modelMetadata = null,
  disabled = false,
}) => {
  useI18n();
  const [loadedProviders, setLoadedProviders] = useState<readonly ProviderConfigPublic[]>([]);
  const [loadedMetadata, setLoadedMetadata] = useState<readonly ModelMetadata[]>([]);
  const [loading, setLoading] = useState(providers === null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const latestRunIdRef = useRef(runId);
  latestRunIdRef.current = runId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setBusy(false);
  }, [runId]);

  useEffect(() => {
    if (providers !== null) {
      setLoading(false);
      setLoadError(null);
      return undefined;
    }
    const bridge = getBridgeOrNull();
    if (!bridge?.listProviderConfigs) {
      setLoading(false);
      setLoadError(t('chat.subagentModelProvidersUnavailable'));
      return undefined;
    }
    let alive = true;
    setLoading(true);
    setLoadError(null);
    void bridge
      .listProviderConfigs()
      .then((items) => {
        if (alive) setLoadedProviders(items);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setLoadError(
          err instanceof Error ? err.message : t('chat.subagentModelProvidersFailed'),
        );
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    // 显示名是锦上添花：拿不到就退回裸模型 ID，不因为元数据失败而挡住换模。
    if (bridge.listModelMetadata) {
      void bridge
        .listModelMetadata()
        .then((items) => {
          if (alive) setLoadedMetadata(items);
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [providers]);

  const effectiveProviders = providers ?? loadedProviders;
  const effectiveMetadata = modelMetadata ?? loadedMetadata;
  const options = useMemo(
    () => buildSubagentModelOptions(effectiveProviders, effectiveMetadata),
    [effectiveProviders, effectiveMetadata],
  );
  const decodedChoice = choice;
  const matched = decodedChoice
    ? options.find(
        (item) =>
          item.providerId === decodedChoice.providerId && item.modelId === decodedChoice.modelId,
      )
    : null;
  // 已提交但没有对应候选项（供应商被删/模型被移出）时，仍要把真实待用模型显示出来，
  // 否则 select 会静默跳回「继承」，用户以为改动丢了。
  const orphanChoice = decodedChoice && !matched ? decodedChoice : null;
  const orphanValue = orphanChoice ? encodeSubagentModelValue(orphanChoice) : '';
  const value = matched ? encodeSubagentModelValue(decodedChoice) : orphanValue;
  const currentLabel = describeSubagentModelChoice(decodedChoice, options);
  const selectDisabled = disabled || busy || loading;

  const handleChange = (rawValue: string): void => {
    if (busy || disabled) return;
    const requestedRunId = runId;
    setBusy(true);
    void commitSubagentModelValue(getBridgeOrNull(), requestedRunId, rawValue).then((result) => {
      if (!mountedRef.current || latestRunIdRef.current !== requestedRunId) return;
      setBusy(false);
      if (result.ok) {
        onApplied(result.choice, describeSubagentModelChoice(result.choice, options));
        return;
      }
      onError(result.error ?? t('chat.subagentModelFailed'));
    });
  };

  const nextTurnHint = decodedChoice
    ? t('chat.subagentModelNextExact', { label: currentLabel })
    : t('chat.subagentModelNextInherit');

  return (
    <span
      className="inline-flex min-w-0 items-center gap-1.5"
      data-subagent-model-switcher={runId}
      // 触发器换成共享下拉后不再带 aria-busy：忙碌态改挂在这行容器上，配合「切换中…」文字一起报。
      aria-busy={busy || undefined}
      title={t('chat.subagentModelTooltip', { hint: nextTurnHint })}
    >
      <Box className="icon-12 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
      {/* 标签必须写「下一轮」：这里是待用值，正在跑的模型由页签头部那一行
          （session.modelId）承担。把待用值叫成「当前」就是 Design.md:145 要罚的说反。 */}
      <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
        {busy ? t('chat.subagentModelChanging') : t('chat.subagentModelChangeNext')}
      </span>
      <SelectMenu
        ariaLabel={t('chat.subagentModelControl', { hint: nextTurnHint })}
        // 行内紧凑控件：共享触发器默认 w-full，这里按内容取宽并保住原有的宽度上下限与等宽字体。
        className="w-auto! min-w-[132px] max-w-[220px] font-[family-name:var(--font-mono)]"
        value={value}
        disabled={selectDisabled}
        onValueChange={handleChange}
        options={[
          { value: '', label: t('chat.subagentModelInherit') },
          ...(orphanChoice
            ? [{ value: orphanValue, label: `${orphanChoice.providerId} · ${orphanChoice.modelId}` }]
            : []),
          ...options.map((option) => ({ value: encodeSubagentModelValue(option), label: option.label })),
        ]}
      />
      {loadError ? (
        <span
          role="alert"
          className="max-w-[180px] truncate text-[length:var(--fs-count)] text-[var(--status-danger)]"
          title={loadError}
        >
          {loadError}
        </span>
      ) : null}
    </span>
  );
};
