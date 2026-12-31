import { classifySubagentRecovery } from '@renderer/utils/recovery-semantics';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Sparkles, X } from 'lucide-react';
import type {
  CollaborationModelChoice,
  MemberUsage,
  SubagentPendingApproval,
  SubagentProfile,
  SubagentRunRecord,
  SubagentUsageItem,
  TeamMember,
} from '@shared/contracts';
import { TeamMemberSessionView } from '@renderer/components/team/TeamMemberSessionView';
import type { TeamDisplayState } from '@renderer/components/team/team-view-model';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { SubagentPromoteDraftCard } from '@renderer/components/chat/SubagentPromoteDraftCard';
import {
  SubagentModelSwitcher,
  type SubagentModelSelection,
} from '@renderer/components/chat/SubagentModelSwitcher';
import {
  fromSubagentPendingApproval,
  subagentRunDisplayName,
  subagentRunStatusLabel,
  subagentTierLabel,
} from '@renderer/components/chat/subagent-store';

export interface SubagentSessionTabViewProps {
  run: SubagentRunRecord | null;
  fallbackSessionId?: string | null;
  fallbackTitle?: string | null;
  workspaceRoot: string;
  usageItem?: SubagentUsageItem | null;
  approvals: readonly SubagentPendingApproval[];
  onRefreshApprovals: () => void;
  onStopRun: (runId: string) => void;
  stopBusy?: boolean;
  onPromoted?: (result: { profile: SubagentProfile; run: SubagentRunRecord }) => void;
}

function extractExactPendingModel(
  pending: CollaborationModelChoice | null | undefined,
): SubagentModelSelection {
  if (!pending || typeof pending !== 'object') return null;
  if ('providerId' in pending && 'modelId' in pending) {
    const providerId = typeof pending.providerId === 'string' ? pending.providerId.trim() : '';
    const modelId = typeof pending.modelId === 'string' ? pending.modelId.trim() : '';
    if (providerId && modelId) return { providerId, modelId };
  }
  return null;
}

function hasAutoPendingPreference(
  pending: CollaborationModelChoice | null | undefined,
): boolean {
  if (!pending || typeof pending !== 'object') return false;
  return 'preference' in pending && typeof pending.preference === 'string' && pending.preference.trim().length > 0;
}

function toDisplayState(run: SubagentRunRecord, hasPendingApproval: boolean): TeamDisplayState {
  if (hasPendingApproval) return 'needs-you';
  switch (run.status) {
    case 'running':
      return 'working';
    case 'stopped':
      return 'stopped';
    case 'failed':
      return 'failed';
    case 'done':
    default:
      return 'done';
  }
}

export const SubagentSessionTabView: React.FC<SubagentSessionTabViewProps> = ({
  run,
  fallbackSessionId = null,
  fallbackTitle = null,
  workspaceRoot,
  usageItem = null,
  approvals,
  onRefreshApprovals,
  onStopRun,
  stopBusy = false,
  onPromoted,
}) => {
  const [promoteOpen, setPromoteOpen] = useState(false);
  const { t } = useI18n();
  /**
   * 「下一次续聊轮次」的模型选择（null = 继承主会话）。
   * 从 `run.pendingModel`（由宿主 `SubagentService` 从 `app_state` 回读）初始化与同步，
   * 避免关闭并重开专员页签后界面退回「继承」而与宿主状态脱节；正在运行或刚完成的
   * 当轮生效模型仍由页签头部（`session.modelId`）展示。
   */
  const serverChoice = extractExactPendingModel(run?.pendingModel);
  const serverProviderId = serverChoice?.providerId ?? null;
  const serverModelId = serverChoice?.modelId ?? null;
  const autoPreferencePending =
    run?.tier === 'persistent' && hasAutoPendingPreference(run?.pendingModel);
  const [modelChoice, setModelChoice] = useState<SubagentModelSelection>(
    () => extractExactPendingModel(run?.pendingModel),
  );
  const [modelNotice, setModelNotice] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const activeRunId = run?.id ?? null;
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [reconnectBusy, setReconnectBusy] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [continuedRunIds, setContinuedRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reconnectEpoch, setReconnectEpoch] = useState(0);
  const actionInFlightRef = useRef(false);

  // 换页签/换运行必须清空临时回执，避免旧专员的提示语串页。
  useEffect(() => {
    actionInFlightRef.current = false;
    setModelNotice(null);
    setModelError(null);
    setConfirmOpen(false);
    setConfirmBusy(false);
    setReconnectBusy(false);
    setRecoveryError(null);
  }, [activeRunId]);

  // 同步宿主下发的 pendingModel（开关页签重建、或续聊消耗清空后都能对齐真实状态）。
  useEffect(() => {
    setModelChoice(
      serverProviderId && serverModelId
        ? { providerId: serverProviderId, modelId: serverModelId }
        : null,
    );
  }, [activeRunId, serverProviderId, serverModelId]);

  useEffect(() => {
    if (!modelNotice) return undefined;
    const timer = window.setTimeout(() => setModelNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [modelNotice]);

  const effectiveRun = useMemo<SubagentRunRecord | null>(() => {
    if (run) return run;
    if (!fallbackSessionId) return null;
    const now = new Date().toISOString();
    return {
      id: fallbackSessionId,
      parentSessionId: '',
      childSessionId: fallbackSessionId,
      tier: 'ephemeral',
      agentSlug: null,
      agentName: fallbackTitle || '',
      taskSummary: '',
      status: 'done',
      suggestPromote: false,
      promotedSlug: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };
  }, [run, fallbackSessionId, fallbackTitle]);

  const mappedApprovals = useMemo(
    () =>
      effectiveRun
        ? approvals
            .filter(
              (item) =>
                item.runId === effectiveRun.id ||
                item.sessionId === effectiveRun.childSessionId,
            )
            .map((item) => ({
              ...fromSubagentPendingApproval(item),
              memberId: effectiveRun.id,
            }))
        : [],
    [approvals, effectiveRun],
  );

  const hasPendingApproval = mappedApprovals.some(
    (item) => item.state !== 'resolved' && item.state !== 'timedOut',
  );

  const displayName = effectiveRun
    ? subagentRunDisplayName(effectiveRun) || t('common.workbenchTab.subagent-session')
    : '';
  const member = useMemo<TeamMember | null>(() => {
    if (!effectiveRun) return null;
    return {
      id: effectiveRun.id,
      teamId: 'subagent',
      name: displayName,
      role: 'executor',
      sessionId: effectiveRun.childSessionId,
      modelId: null,
      enableWrite: true,
      enableMcp: false,
      enableSubagent: false,
      workspaceMode: 'inherit',
      workspacePath: workspaceRoot,
      spawnedByMemberId: null,
      state:
        effectiveRun.status === 'running'
          ? 'working'
          : effectiveRun.status === 'stopped'
            ? 'stopped'
            : 'waiting',
      createdAt: effectiveRun.createdAt,
    };
  }, [effectiveRun, workspaceRoot, displayName]);

  const usageDisplayName = usageItem ? subagentRunDisplayName(usageItem) : '';
  const memberUsage = useMemo<MemberUsage | null>(() => {
    if (!usageItem || !effectiveRun) return null;
    return {
      memberId: effectiveRun.id,
      memberName: usageDisplayName,
      role: 'executor',
      sessionId: usageItem.childSessionId,
      callCount: 1,
      inputTokens: usageItem.inputTokens,
      uncachedInputTokens: usageItem.uncachedInputTokens,
      outputTokens: usageItem.outputTokens,
      cacheReadTokens: usageItem.cacheReadTokens,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: usageItem.totalTokens,
    };
  }, [usageItem, effectiveRun, usageDisplayName]);

  if (!effectiveRun || !member) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <Bot className="icon-24 text-[var(--text-muted)]" aria-hidden="true" />
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
          {t('chat.subagentSessionMissing')}
        </div>
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('chat.subagentSessionReopen')}
        </div>
      </div>
    );
  }

  const recovery = classifySubagentRecovery(effectiveRun, { hasPendingApproval });
  const showRecovery = Boolean(recovery.labelKey) && !continuedRunIds.has(effectiveRun.id);
  const canPromote =
    Boolean(run) && effectiveRun.tier === 'ephemeral' && !effectiveRun.promotedSlug;

  const openRecoveryConfirm = () => {
    if (actionInFlightRef.current) return;
    setRecoveryError(null);
    setInstruction(recovery.action === 'manual_restart'
      ? effectiveRun.taskSummary
      : t('team.subagentReviewPrompt', { task: effectiveRun.taskSummary }));
    setConfirmOpen(true);
  };

  const runReconnect = async () => {
    if (actionInFlightRef.current) return;
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    actionInFlightRef.current = true;
    setReconnectBusy(true);
    setRecoveryError(null);
    try {
      await bridge.ensureSessionEvents?.(effectiveRun.childSessionId);
      onRefreshApprovals();
      setReconnectEpoch(epoch => epoch + 1);
    } catch (err) {
      setRecoveryError(err instanceof Error ? err.message : String(err));
    } finally {
      actionInFlightRef.current = false;
      setReconnectBusy(false);
    }
  };

  const confirmRecoverySend = async () => {
    const text = instruction.trim();
    if (!text || actionInFlightRef.current) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.resume) {
      setRecoveryError(t('team.resumeUnavailable'));
      return;
    }
    actionInFlightRef.current = true;
    setConfirmBusy(true);
    setRecoveryError(null);
    const exactModel = extractExactPendingModel(run?.pendingModel);
    try {
      await bridge.ensureSessionEvents?.(effectiveRun.childSessionId);
      await bridge.resume({
        sessionId: effectiveRun.childSessionId,
        text,
        ...(exactModel ? { providerId: exactModel.providerId, modelId: exactModel.modelId } : {}),
      });
      setContinuedRunIds(prev => new Set(prev).add(effectiveRun.id));
      setConfirmOpen(false);
      onRefreshApprovals();
    } catch (err) {
      setRecoveryError(err instanceof Error ? err.message : String(err));
    } finally {
      actionInFlightRef.current = false;
      setConfirmBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-subagent-session-tab={effectiveRun.id}>
      {showRecovery && recovery.labelKey && (
        <div
          data-subagent-recovery-banner={recovery.action}
          className="flex flex-col gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
            <span className="font-medium text-[var(--text-primary)]">{recovery.subject || displayName}</span>
            {recovery.riskLabelKey && (
              <span className="shrink-0 text-[var(--text-secondary)]">{t(recovery.riskLabelKey)}</span>
            )}
          </div>
          <div className="break-words text-[var(--text-secondary)]">
            {effectiveRun.taskSummary || subagentRunStatusLabel(effectiveRun.status, hasPendingApproval)}
          </div>
          {(recovery.action === 'reconnect' || !confirmOpen) && (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              {recovery.action === 'reconnect' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={reconnectBusy}
                  data-subagent-recovery-action="reconnect"
                  onClick={() => void runReconnect()}
                >
                  {t('team.subagentReconnect')}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={confirmBusy}
                  data-subagent-recovery-action={recovery.action}
                  onClick={openRecoveryConfirm}
                >
                  {t(recovery.labelKey)}
                </Button>
              )}
            </div>
          )}
          {confirmOpen && (
            <div className="flex flex-col gap-1.5">
              <textarea
                rows={2}
                value={instruction}
                aria-label={t(recovery.labelKey)}
                disabled={confirmBusy}
                onChange={event => setInstruction(event.target.value)}
                className="thin-scrollbar w-full rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-island)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none"
              />
              {recoveryError && (
                <p role="alert" className="text-[var(--status-danger)]">{recoveryError}</p>
              )}
              <div className="flex items-center justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={confirmBusy}
                  onClick={() => { setConfirmOpen(false); setRecoveryError(null); }}
                >
                  {t('team.cancel')}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={confirmBusy}
                  disabled={!instruction.trim()}
                  data-subagent-confirm-send
                  onClick={() => void confirmRecoverySend()}
                >
                  {t('team.subagentConfirmSend')}
                </Button>
              </div>
            </div>
          )}
          {recoveryError && !confirmOpen && (
            <p role="alert" className="text-[var(--status-danger)]">{recoveryError}</p>
          )}
        </div>
      )}
      {promoteOpen && run ? (
        <div className="thin-scrollbar max-h-[60vh] overflow-y-auto border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3">
          <SubagentPromoteDraftCard
            runId={run.id}
            onPromoted={(res) => {
              setPromoteOpen(false);
              onPromoted?.(res);
            }}
            onCancel={() => setPromoteOpen(false)}
          />
        </div>
      ) : null}

      {/* 换模型的回执：成功一行、失败一行。错误不自动消失——用户要能照着原文去查。 */}
      {modelError || modelNotice ? (
        <div
          data-subagent-model-feedback={effectiveRun.id}
          role={modelError ? 'alert' : 'status'}
          className={[
            'flex items-start gap-2 border-b bg-[var(--bg-subtle)] px-3 py-1.5 text-[length:var(--fs-xs)]',
            modelError
              ? 'border-[var(--status-danger)] text-[var(--status-danger)]'
              : 'border-[var(--border-hairline)] text-[var(--text-secondary)]',
          ].join(' ')}
        >
          <span className="min-w-0 flex-1 break-words">{modelError ?? modelNotice}</span>
          <IconButton
            label={t('chat.subagentSessionDismissModelNotice')}
            size="sm"
            className="h-5 w-5"
            onClick={() => {
              setModelError(null);
              setModelNotice(null);
            }}
          >
            <X className="icon-12" aria-hidden="true" />
          </IconButton>
        </div>
      ) : null}

      <div className="min-h-0 flex-1">
        <TeamMemberSessionView
          key={`${effectiveRun.childSessionId}:${reconnectEpoch}`}
          member={member}
          displayState={toDisplayState(effectiveRun, hasPendingApproval)}
          memberUsage={memberUsage}
          approvals={mappedApprovals}
          onRefreshApprovals={onRefreshApprovals}
          onBack={() => undefined}
          onStopMember={() => onStopRun(effectiveRun.id)}
          stopBusy={stopBusy}
          hideBackButton
          roleLabelOverride={subagentTierLabel(effectiveRun.tier)}
          headerExtra={
            <>
              {/* 换模型只对**可续聊的专员**开放，两个前提缺一不可：
                  ① 真实 run：宿主 setRunModel 对未知 runId 抛 NOT_FOUND，仅有 fallbackSessionId
                     的历史页签没有可写对象；
                  ② tier === 'persistent'：待用模型存在子会话上，而临时子代理每次派活都新建子会话，
                     旧会话上的设置永远读不到。给临时页签显示这个下拉，等于承诺一个不会发生的切换。 */}
              {run && run.tier === 'persistent' ? (
                <>
                  <SubagentModelSwitcher
                    runId={run.id}
                    choice={modelChoice}
                    onApplied={(choice, label) => {
                      setModelChoice(choice);
                      setModelError(null);
                      setModelNotice(t('chat.subagentSessionModelApplied', { label }));
                    }}
                    onError={(message) => {
                      setModelNotice(null);
                      setModelError(message);
                    }}
                  />
                  {autoPreferencePending ? (
                    <span
                      data-subagent-pending-preference={run.id}
                      className="rounded-full border border-[var(--border-hairline)] bg-[var(--bg-island)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]"
                    >
                      {t('chat.subagentSessionModelAutoNext')}
                    </span>
                  ) : null}
                </>
              ) : null}
              {canPromote ? (
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<Sparkles className="icon-12" aria-hidden="true" />}
                  onClick={() => setPromoteOpen((prev) => !prev)}
                >
                  {t('team.promoteSubagent')}
                </Button>
              ) : effectiveRun.promotedSlug ? (
                <span className="rounded-full border border-[var(--border-hairline)] bg-[var(--bg-island)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--status-success)]">
                  {t('team.promotedAs', { name: effectiveRun.promotedSlug })}
                </span>
              ) : null}
            </>
          }
        />
      </div>
    </div>
  );
};
