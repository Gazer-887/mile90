import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AppSettings } from '@shared/desktop';
import type { AttachmentInput, SessionDetail, SessionStatus, SubagentRunRecord } from '@shared/contracts';

export function canUseAutoResumeCountdown(reason: string | null | undefined): boolean {
  return reason === 'explicit_restart';
}

export function isConfigBlockedError(textOrCode: string | null | undefined): boolean {
  const text = textOrCode?.trim();
  if (!text) return false;
  return /\b(?:PROVIDER_NOT_CONFIGURED|MISSING_API_KEY|INVALID_API_KEY|AUTH_FAILED|AUTHENTICATION_FAILED|MODEL_NOT_CONFIGURED|MODEL_NOT_READY|NO_AVAILABLE_PROVIDER)\b/i.test(text)
    || /^(?:HTTP(?:\/[\d.]+)?\s*)?401\b|\bHTTP(?:\/[\d.]+)?\s+401\b|\b(?:http_401|status(?: code)?\s*[:=]?\s*401|401\s+unauthorized)\b/i.test(text)
    || /(?:未配置|缺少|未设置)(?:可用的?)?(?:模型供应商|模型提供商|模型|API\s*Key|密钥)|(?:模型供应商|模型提供商|API\s*Key|模型)(?:未配置|未就绪|无效)|鉴权失败/i.test(text)
    || /(?:未配置|未设置|缺少)[^\n]{0,32}(?:供应商|模型)[^\n]{0,32}(?:API\s*Key|密钥)|(?:API\s*Key|密钥)[^\n]{0,16}(?:未配置|未设置|无效)/i.test(text)
    || /\b(?:missing|invalid|incorrect|no)\s+(?:(?:available|usable)\s+)?(?:model provider|api key)\b|\b(?:provider|api key|model) (?:is )?not (?:configured|ready|set)\b|\bset an api key\b|\bauthentication failed\b/i.test(text);
}

export function isConfigBlockedErrorLike(err: unknown): boolean {
  if (typeof err === 'string') return isConfigBlockedError(err);
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  return [record.code, record.message, record.detail, record.displayMessage]
    .some(value => typeof value === 'string' && isConfigBlockedError(value));
}

export function resolveConfigRecoveryState(input: { hasConfigBlockedTurn: boolean; configSavedEffective: boolean }) {
  return {
    visible: input.hasConfigBlockedTurn,
    ready: input.hasConfigBlockedTurn && input.configSavedEffective,
    actionLabelKey: 'chat.recoveryContinueOriginal' as const,
    returnLabelKey: 'settings.a.shell.returnAndContinue' as const,
  };
}

export function resolveHandbackActions(pausedReason?: string | null) {
  return pausedReason === 'emergency_stop'
    ? { kind: 'clear_emergency', primaryVariant: 'secondary', showHandbackOnly: false } as const
    : { kind: 'handback', primaryVariant: 'primary', showHandbackOnly: true, autoResumeOnClose: false } as const;
}

export type SubagentRecoveryRisk = 'readonly' | 'write_or_cost' | 'unknown';
export type SubagentRecoveryAction = 'reconnect' | 'auto_retry_readonly' | 'review_and_continue' | 'manual_restart' | 'none';

const labels = {
  none: null,
  reconnect: 'team.subagentReconnect',
  manual_restart: 'team.subagentRestartManual',
  auto_retry_readonly: 'team.subagentAutoRetryReadonly',
  review_and_continue: 'team.subagentReviewAndContinue',
} as const;

export function classifySubagentRecovery(
  run: Pick<SubagentRunRecord, 'status' | 'agentName' | 'taskSummary'> & { errorMessage?: string | null },
  opts: {
    hasPendingApproval?: boolean; manualStopped?: boolean; approvalDenied?: boolean;
    expired?: boolean; readOnlySafeStep?: boolean; autoRetriedCount?: number; errorText?: string | null;
  } = {},
) {
  const error = [run.errorMessage, opts.errorText].filter(Boolean).join(' ');
  const risky = /写入|修改|删除|提交|付费|费用|计费|扣费|支付|写文件|上传|\b(?:writ\w*|wrote|edit\w*|delet\w*|cost\w*|bill\w*|charg\w*|payment|paid|upload\w*)\b/i
    .test([run.taskSummary, error].join(' '));
  const stopped = run.status === 'stopped' || opts.manualStopped || opts.approvalDenied || opts.expired
    || /审批.{0,4}拒绝|审批.{0,4}超时|拒绝授权|授权被拒绝|用户拒绝|用户停止|已过期|手动停止|approval[_ ]denied|approval[_ ]?(?:expired|timed[_ ]?out)|expired|manual[_ ]stop/i.test(error);
  const safe = opts.readOnlySafeStep === true && !risky && !opts.hasPendingApproval
    && !/结果未知|未知结果|unknown|uncertain/i.test(error) && (opts.autoRetriedCount ?? 0) < 1;
  let action: SubagentRecoveryAction = 'none';
  if (stopped) action = 'manual_restart';
  else if (run.status === 'running') action = 'reconnect';
  else if (run.status !== 'done') {
    action = safe ? 'auto_retry_readonly' : 'review_and_continue';
  }
  const allowAutoResume = action === 'auto_retry_readonly';
  const riskLevel: SubagentRecoveryRisk = risky ? 'write_or_cost' : allowAutoResume ? 'readonly' : 'unknown';
  const riskLabelKey = action === 'manual_restart' ? 'team.subagentStoppedManual'
    : action !== 'review_and_continue' ? null
    : risky ? 'team.subagentWriteRisk' : 'team.subagentUnknownRisk';
  return {
    action, labelKey: labels[action], riskLevel, allowAutoResume,
    subject: run.agentName, progress: run.taskSummary || run.status, riskLabelKey,
  } as const;
}

export function findExistingSubagentTab<T extends {
  kind: string; selectedSubagentRunId?: string | null; selectedSubagentSessionId?: string | null;
}>(tabs: readonly T[], run: { id: string; childSessionId?: string | null }): T | null {
  return tabs.find(tab => tab.kind === 'subagent-session' && (tab.selectedSubagentRunId === run.id ||
    (Boolean(run.childSessionId) && tab.selectedSubagentSessionId === run.childSessionId))) ?? null;
}

export function resolveSubagentRunForTab<T extends { id: string; childSessionId?: string | null }>(
  runs: readonly T[],
  tab: { selectedSubagentRunId?: string | null; selectedSubagentSessionId?: string | null },
): T | null {
  if (tab.selectedSubagentRunId) {
    const exact = runs.find(run => run.id === tab.selectedSubagentRunId);
    if (exact) return exact;
  }
  if (tab.selectedSubagentSessionId) {
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const candidate = runs[i];
      if (candidate && candidate.childSessionId === tab.selectedSubagentSessionId) return candidate;
    }
  }
  return null;
}

export interface BlockedSendRecord {
  sessionId: string | null;
  projectId?: string | null;
  turnId?: string;
  error: unknown;
  packedText: string;
  attachments?: AttachmentInput[];
}

export interface ConfigRecoveryControllerInput {
  activeSessionId: string | null;
  activeProjectId: string | null;
  activeDetail: SessionDetail | null;
  activeSessionStatus: SessionStatus | null;
  activeDetailRef: { current: SessionDetail | null };
  activeSessionIdRef: { current: string | null };
  blockedSend: BlockedSendRecord | null;
  clearBlockedSend: () => void;
  targetModelReady: boolean;
  worktreeCleaned: boolean;
  handleUpdateSettings: (next: AppSettings) => Promise<boolean>;
  refreshProvidersAndModels: (providerId?: string) => Promise<void>;
  sendInActiveSession: (text: string, attachments?: AttachmentInput[]) => Promise<unknown>;
  createAndSendNewSession: (text: string, attachments?: AttachmentInput[]) => Promise<unknown>;
  retryTurn: (turnId: string) => Promise<void> | undefined;
  closeSettings: () => void;
  prepareNewSessionDraft: (packedText: string) => void;
}

export function useConfigRecoveryController(input: ConfigRecoveryControllerInput) {
  const {
    activeSessionId, activeProjectId, activeDetail, activeSessionStatus,
    activeDetailRef, activeSessionIdRef, blockedSend: rawBlockedSend, clearBlockedSend,
    targetModelReady, worktreeCleaned, handleUpdateSettings, refreshProvidersAndModels,
    sendInActiveSession, createAndSendNewSession, retryTurn, closeSettings, prepareNewSessionDraft,
  } = input;
  const latestTurn = activeDetail?.session.id === activeSessionId ? activeDetail.turns.at(-1) : undefined;
  const configSessionRunning = activeSessionStatus === 'running' || activeSessionStatus === 'waitingApproval';
  const blockedSend = rawBlockedSend && rawBlockedSend.sessionId !== null &&
    rawBlockedSend.sessionId === activeSessionId &&
    (rawBlockedSend.turnId === undefined || rawBlockedSend.turnId === latestTurn?.id) &&
    !configSessionRunning
    ? rawBlockedSend : null;
  const newSessionBlockedSend = rawBlockedSend && rawBlockedSend.sessionId === null &&
    activeSessionId === null && rawBlockedSend.projectId === activeProjectId
    ? rawBlockedSend : null;
  const activeBlockedSend = blockedSend ?? newSessionBlockedSend;
  const blockedTurn = latestTurn?.status === 'failed' && !configSessionRunning &&
    isConfigBlockedErrorLike(latestTurn.error)
    ? latestTurn : null;
  const hasConfigBlockedTurn = Boolean(activeBlockedSend || blockedTurn);
  const configRecoveryVersion = useMemo(
    () => Symbol(),
    [activeSessionId, activeProjectId, blockedTurn?.id, activeBlockedSend],
  );
  const currentRecovery = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    currentRecovery.current = configRecoveryVersion;
    return () => { currentRecovery.current = null; };
  }, [configRecoveryVersion]);
  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const [savedVersion, setSavedVersion] = useState<symbol | null>(null);
  const [refreshedVersion, setRefreshedVersion] = useState<symbol | null>(null);
  const [continuing, setContinuing] = useState(false);
  const continueInFlightRef = useRef(false);

  const configSavedEffective = (savedVersion === configRecoveryVersion || refreshedVersion === configRecoveryVersion) &&
    targetModelReady && !continuing;
  const configRecovery = resolveConfigRecoveryState({ hasConfigBlockedTurn, configSavedEffective });

  const saveSettings = useCallback(async (next: AppSettings) => {
    const ok = await handleUpdateSettings(next);
    if (currentRecovery.current !== configRecoveryVersion) return ok;
    if (ok && hasConfigBlockedTurn) setSavedVersion(configRecoveryVersion);
    else if (!ok) setSavedVersion(null);
    return ok;
  }, [configRecoveryVersion, handleUpdateSettings, hasConfigBlockedTurn]);

  const refreshProvidersForRecovery = useCallback(async (providerId?: string) => {
    try {
      await refreshProvidersAndModels(providerId);
      if (currentRecovery.current !== configRecoveryVersion) return;
      if (hasConfigBlockedTurn) setRefreshedVersion(configRecoveryVersion);
      else setRefreshedVersion(null);
    } catch {
      if (currentRecovery.current === configRecoveryVersion) setRefreshedVersion(null);
    }
  }, [configRecoveryVersion, hasConfigBlockedTurn, refreshProvidersAndModels]);

  const continueOriginal = (leaveSettings: boolean) => {
    if (continueInFlightRef.current || !configRecovery.ready || currentRecovery.current !== configRecoveryVersion) return;
    if (activeBlockedSend?.sessionId === null) {
      if (activeSessionIdRef.current !== null || activeProjectIdRef.current !== activeBlockedSend.projectId) return;
    } else if (activeBlockedSend) {
      if (activeSessionIdRef.current !== activeBlockedSend.sessionId ||
        activeDetailRef.current?.session.id !== activeBlockedSend.sessionId ||
        (activeBlockedSend.turnId !== undefined && activeDetailRef.current.turns.at(-1)?.id !== activeBlockedSend.turnId) ||
        worktreeCleaned) return;
    } else if (blockedTurn) {
      if (activeSessionIdRef.current !== activeSessionId || activeDetailRef.current?.session.id !== activeSessionId ||
        activeDetailRef.current.turns.at(-1)?.id !== blockedTurn.id || worktreeCleaned) return;
    } else {
      return;
    }
    continueInFlightRef.current = true;
    setContinuing(true);
    setSavedVersion(null);
    setRefreshedVersion(null);
    clearBlockedSend();
    if (leaveSettings) closeSettings();
    let task: Promise<unknown> = Promise.resolve();
    if (activeBlockedSend?.sessionId === null) {
      prepareNewSessionDraft(activeBlockedSend.packedText);
      task = createAndSendNewSession(activeBlockedSend.packedText, activeBlockedSend.attachments);
    } else if (activeBlockedSend) {
      task = sendInActiveSession(activeBlockedSend.packedText, activeBlockedSend.attachments);
    } else if (blockedTurn) {
      task = retryTurn(blockedTurn.id) ?? Promise.resolve();
    }
    void Promise.resolve(task).catch(() => undefined).finally(() => {
      continueInFlightRef.current = false;
      setContinuing(false);
    });
  };

  return { configRecovery, saveSettings, refreshProvidersForRecovery, continueOriginal };
}
