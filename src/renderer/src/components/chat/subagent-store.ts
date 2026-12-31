import { t, translate, type TranslationKey } from '@shared/i18n/index.js';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  SubagentPendingApproval,
  SubagentProfile,
  SubagentRunRecord,
  SubagentRunStatus,
  SubagentTier,
  SubagentUsageItem,
  Team,
  UsageTotals,
} from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import type { MemberPendingApproval } from '@renderer/components/team/team-approvals';
import { toCount } from '@renderer/utils/usage';

export interface SubagentSessionSnapshot {
  runs: SubagentRunRecord[];
  usage: { items: SubagentUsageItem[]; total: UsageTotals } | null;
  approvals: SubagentPendingApproval[];
  loaded: boolean;
  error: string | null;
}

const EMPTY_SUBAGENT_SNAPSHOT: SubagentSessionSnapshot = {
  runs: [],
  usage: null,
  approvals: [],
  loaded: false,
  error: null,
};

export interface ParsedSubagentToolResult {
  ok: boolean;
  runId: string | null;
  childSessionId: string | null;
  tier: SubagentTier;
  agentSlug: string | null;
  agentName: string;
  status: SubagentRunStatus;
  output: string;
  suggestPromote: boolean;
  errorMessage: string | null;
  usage: {
    inputTokens?: number | null;
    outputTokens?: number | null;
    totalTokens?: number | null;
  } | null;
}

const LEGACY_EPHEMERAL_SUBAGENT_NAME = '临时子代理';

const BUILTIN_SUBAGENT_NAME_KEYS = {
  'code-reviewer': 'chat.subagentBuiltinCodeReviewer',
  'issue-investigator': 'chat.subagentBuiltinIssueInvestigator',
  'test-engineer': 'chat.subagentBuiltinTestEngineer',
  'feature-engineer': 'chat.subagentBuiltinFeatureEngineer',
  'docs-specialist': 'chat.subagentBuiltinDocsSpecialist',
  'frontend-ui': 'chat.subagentBuiltinFrontendUi',
  'research-analyst': 'chat.subagentBuiltinResearchAnalyst',
  'writer': 'chat.subagentBuiltinWriter',
  'editor': 'chat.subagentBuiltinEditor',
} as const satisfies Readonly<Record<string, TranslationKey>>;

export function subagentRunDisplayName(
  run: Pick<SubagentRunRecord, 'tier' | 'agentSlug' | 'agentName'>,
): string {
  if (
    run.tier === 'ephemeral' &&
    !run.agentSlug &&
    (run.agentName === translate('zh-CN', 'chat.composerTempAgent') ||
      run.agentName === LEGACY_EPHEMERAL_SUBAGENT_NAME)
  ) {
    return t('chat.composerTempAgent');
  }
  // 旧运行记录只存 slug 和名称。名称校验避免覆盖用户自定义的同 slug 专员。
  const builtinKey = run.tier === 'persistent' && run.agentSlug &&
    Object.hasOwn(BUILTIN_SUBAGENT_NAME_KEYS, run.agentSlug)
    ? BUILTIN_SUBAGENT_NAME_KEYS[run.agentSlug as keyof typeof BUILTIN_SUBAGENT_NAME_KEYS]
    : undefined;
  return builtinKey && run.agentName === translate('zh-CN', builtinKey) ? t(builtinKey) : run.agentName;
}

export function subagentTierLabel(tier: SubagentTier): string {
  return tier === 'persistent' ? t('chat.collaborationSpecialist') : t('chat.composerTemporary');
}

export function subagentRunStatusLabel(
  status: SubagentRunStatus,
  hasPendingApproval = false,
): string {
  if (hasPendingApproval) return t('chat.subagentAwaitingApproval');
  switch (status) {
    case 'running':
      return t('chat.subagentStatusRunning');
    case 'done':
      return t('chat.subagentStatusDone');
    case 'stopped':
      return t('chat.subagentStatusStopped');
    case 'failed':
      return t('chat.subagentStatusFailed');
    default:
      return t('chat.subagentStatusDone');
  }
}

export function parseSubagentToolResult(content: string): ParsedSubagentToolResult | null {
  const trimmed = (content ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsedJson = JSON.parse(trimmed) as unknown;
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) return null;
    const envelope = parsedJson as Record<string, unknown>;
    let raw: Record<string, unknown>;
    if (typeof envelope.phase === 'string') {
      // 运行时工具消息外包了 `{ phase, toolName, input, output }` 信封：未终结阶段不提前当完成卡。
      if (envelope.phase !== 'result' && envelope.phase !== 'error') return null;
      const inner = envelope.output;
      if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return null;
      raw = inner as Record<string, unknown>;
    } else {
      raw = envelope;
    }

    const runId = typeof raw.runId === 'string' && raw.runId ? raw.runId : null;
    const childSessionId =
      typeof raw.childSessionId === 'string' && raw.childSessionId ? raw.childSessionId : null;
    const agentName =
      typeof raw.agentName === 'string' && raw.agentName.trim()
        ? raw.agentName.trim()
        : typeof raw.agentSlug === 'string' && raw.agentSlug.trim()
          ? raw.agentSlug.trim()
          : '';
    if (!runId && !childSessionId && !agentName) return null;
    const tier: SubagentTier = raw.tier === 'persistent' ? 'persistent' : 'ephemeral';
    const rawStatus = raw.status;
    const status: SubagentRunStatus =
      rawStatus === 'running' ||
      rawStatus === 'done' ||
      rawStatus === 'stopped' ||
      rawStatus === 'failed'
        ? rawStatus
        : raw.ok === false || envelope.isError === true
          ? 'failed'
          : 'done';
    const output =
      typeof raw.output === 'string'
        ? raw.output
        : typeof raw.summary === 'string'
          ? raw.summary
          : '';
    const envelopeErrorObj =
      envelope.error && typeof envelope.error === 'object' && !Array.isArray(envelope.error)
        ? (envelope.error as Record<string, unknown>)
        : null;
    const errorMessage =
      typeof raw.errorMessage === 'string'
        ? raw.errorMessage
        : typeof raw.error === 'string'
          ? raw.error
          : raw.ok === false && typeof raw.message === 'string'
            ? raw.message
            : typeof envelope.error === 'string'
              ? envelope.error
              : typeof envelopeErrorObj?.message === 'string'
                ? envelopeErrorObj.message
                : null;
    const usageRaw =
      raw.usage && typeof raw.usage === 'object'
        ? (raw.usage as Record<string, unknown>)
        : null;
    return {
      ok: raw.ok !== false && envelope.isError !== true,
      runId,
      childSessionId,
      tier,
      agentSlug: typeof raw.agentSlug === 'string' && raw.agentSlug ? raw.agentSlug : null,
      agentName: agentName || t('chat.defaultSubagentName'),
      status,
      output,
      suggestPromote: raw.suggestPromote === true,
      errorMessage,
      usage: usageRaw
        ? {
            inputTokens: typeof usageRaw.inputTokens === 'number' ? usageRaw.inputTokens : null,
            outputTokens: typeof usageRaw.outputTokens === 'number' ? usageRaw.outputTokens : null,
            totalTokens: typeof usageRaw.totalTokens === 'number' ? usageRaw.totalTokens : null,
          }
        : null,
    };
  } catch {
    return null;
  }
}

export function summarizeSubagentUsage(
  items: readonly SubagentUsageItem[],
  fallback?: UsageTotals | null,
): {
  totalTokens: number;
  inputTokens: number;
  cacheRead: number;
  uncachedInput: number;
  output: number;
  cacheRate: number | null;
} {
  let inputTokens = 0;
  let cacheRead = 0;
  let output = 0;
  let totalTokens = 0;
  for (const item of items) {
    inputTokens += toCount(item.inputTokens);
    cacheRead += toCount(item.cacheReadTokens);
    output += toCount(item.outputTokens);
    totalTokens += toCount(item.totalTokens);
  }
  const resolvedTotal = totalTokens > 0 ? totalTokens : toCount(fallback?.totalTokens);
  const resolvedInput = inputTokens > 0 ? inputTokens : toCount(fallback?.inputTokens);
  const resolvedCache = cacheRead > 0 ? cacheRead : toCount(fallback?.cacheReadTokens);
  const resolvedOutput = output > 0 ? output : toCount(fallback?.outputTokens);
  return {
    totalTokens: resolvedTotal,
    inputTokens: resolvedInput,
    cacheRead: resolvedCache,
    uncachedInput: Math.max(0, resolvedInput - resolvedCache),
    output: resolvedOutput,
    cacheRate:
      resolvedInput > 0 && resolvedCache <= resolvedInput
        ? resolvedCache / resolvedInput
        : (fallback?.cacheHitRate ?? null),
  };
}

export function fromSubagentPendingApproval(
  item: SubagentPendingApproval,
): MemberPendingApproval {
  return {
    memberId: item.runId,
    memberName: item.agentName,
    sessionId: item.sessionId,
    state: item.state,
    decision: item.decision,
    request: {
      id: item.approvalId,
      sessionId: item.sessionId,
      turnId: '',
      callId: '',
      action: {
        sessionId: item.sessionId,
        turnId: '',
        callId: '',
        toolName: item.toolName,
        actionType: item.actionType,
        normalizedPath: null,
        cwd: null,
        command: null,
        args: [],
        beforeContentHash: null,
        afterContentHash: null,
        envPolicy: null,
        actionDigest: '',
      },
      summary: item.summary,
      consequence: item.consequence,
      isProtectedPath: item.isProtectedPath,
      isCrossWorkspace: item.isCrossWorkspace,
      sendsToModel: item.sendsToModel,
      requestedAt: item.requestedAt,
      expiresAt: item.expiresAt,
    },
  };
}

export async function stopSubagentRun(
  runId: string,
): Promise<{ ok: boolean; message: string }> {
  const bridge = getBridgeOrNull();
  if (!bridge?.subagentStopRun) {
    return { ok: false, message: t('chat.subagentStopUnavailable') };
  }
  try {
    const res = await bridge.subagentStopRun(runId);
    return res.stopped
      ? { ok: true, message: t('team.subagentStopRequested') }
      : { ok: false, message: t('chat.subagentStopInactive') };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : t('chat.subagentStopFailed') };
  }
}

export async function mergeSubagentsToTeam(
  parentSessionId: string,
  title?: string,
): Promise<{ ok: boolean; team?: Team; message: string }> {
  const bridge = getBridgeOrNull();
  if (!bridge?.subagentMergeToTeam) {
    return { ok: false, message: t('chat.subagentMergeUnavailable') };
  }
  try {
    const team = await bridge.subagentMergeToTeam(parentSessionId, title);
    return { ok: true, team, message: t('chat.subagentMerged', { title: team.title }) };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : t('chat.subagentMergeFailed') };
  }
}

export async function respondSubagentApproval(input: {
  sessionId: string;
  approvalId: string;
  decision: 'approved' | 'denied';
  reason?: string | null;
}): Promise<{ ok: boolean; message: string }> {
  const bridge = getBridgeOrNull();
  if (!bridge?.respondApproval) {
    return { ok: false, message: t('chat.subagentApprovalUnavailable') };
  }
  try {
    await bridge.respondApproval({
      sessionId: input.sessionId,
      approvalId: input.approvalId,
      decision: input.decision,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    return {
      ok: true,
      message: input.decision === 'approved' ? t('chat.subagentApprovalApproved') : t('chat.subagentApprovalDenied'),
    };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : t('chat.subagentApprovalFailed') };
  }
}

export function useSubagentSessionState(parentSessionId: string | null): SubagentSessionSnapshot & {
  refresh: () => void;
} {
  const [snapshot, setSnapshot] = useState<SubagentSessionSnapshot>(EMPTY_SUBAGENT_SNAPSHOT);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeq = useRef(0);
  const parentIdRef = useRef(parentSessionId);
  parentIdRef.current = parentSessionId;

  const refreshNow = useCallback(async () => {
    const sid = parentIdRef.current;
    if (!sid) {
      setSnapshot(EMPTY_SUBAGENT_SNAPSHOT);
      return;
    }
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    const seq = ++requestSeq.current;
    try {
      const [runs, usage, approvals] = await Promise.all([
        bridge.subagentListRuns ? bridge.subagentListRuns(sid) : Promise.resolve([]),
        bridge.subagentListUsage ? bridge.subagentListUsage(sid) : Promise.resolve(null),
        bridge.subagentListPendingApprovals
          ? bridge.subagentListPendingApprovals(sid)
          : Promise.resolve([]),
      ]);
      if (parentIdRef.current !== sid || seq !== requestSeq.current) return;
      setSnapshot({
        runs: Array.isArray(runs) ? runs : [],
        usage: usage ?? null,
        approvals: Array.isArray(approvals) ? approvals : [],
        loaded: true,
        error: null,
      });
    } catch (err) {
      if (parentIdRef.current !== sid || seq !== requestSeq.current) return;
      setSnapshot({
        ...EMPTY_SUBAGENT_SNAPSHOT,
        loaded: true,
        error: err instanceof Error ? err.message : t('chat.subagentStateFailed'),
      });
    }
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void refreshNow();
    }, 120);
  }, [refreshNow]);

  useLayoutEffect(() => {
    setSnapshot(EMPTY_SUBAGENT_SNAPSHOT);
    return () => { requestSeq.current += 1; };
  }, [parentSessionId]);

  useEffect(() => {
    if (!parentSessionId) return;
    void refreshNow();

    const bridge = getBridgeOrNull();
    const unsub = bridge?.onSubagentEvent?.((event) => {
      if (parentIdRef.current !== parentSessionId) return;
      if ('parentSessionId' in event && event.parentSessionId !== parentSessionId) {
        return;
      }
      if (event.type === 'run.created' || event.type === 'run.updated') {
        setSnapshot((prev) => {
          const exists = prev.runs.some((r) => r.id === event.run.id);
          const nextRuns = exists
            ? prev.runs.map((r) => (r.id === event.run.id ? event.run : r))
            : [event.run, ...prev.runs];
          return { ...prev, runs: nextRuns, loaded: true };
        });
        scheduleRefresh();
        return;
      }
      if (event.type === 'run.usage') {
        setSnapshot((prev) => {
          const currentItems = prev.usage?.items ?? [];
          const exists = currentItems.some((item) => item.runId === event.usage.runId);
          const nextItems = exists
            ? currentItems.map((item) =>
                item.runId === event.usage.runId ? event.usage : item,
              )
            : [...currentItems, event.usage];
          const fallbackTotal = prev.usage?.total ?? {
            callCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
            cacheHitRate: null,
          };
          return {
            ...prev,
            usage: { items: nextItems, total: fallbackTotal },
          };
        });
        scheduleRefresh();
        return;
      }
      if (event.type === 'approval') {
        setSnapshot((prev) => {
          const others = prev.approvals.filter(
            (item) => item.approvalId !== event.approval.approvalId,
          );
          const nextApprovals =
            event.approval.state === 'pending'
              ? [event.approval, ...others]
              : [...others, event.approval];
          return { ...prev, approvals: nextApprovals };
        });
        scheduleRefresh();
      }
    });

    return () => {
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      unsub?.();
    };
  }, [parentSessionId, refreshNow, scheduleRefresh]);

  return {
    ...snapshot,
    refresh: () => void refreshNow(),
  };
}

export function useSubagentProfiles(workspaceRoot?: string | null, projectId?: string | null): {
  profiles: SubagentProfile[];
  refresh: () => void;
} {
  const [profiles, setProfiles] = useState<SubagentProfile[]>([]);
  const rootRef = useRef(workspaceRoot);
  const projectRef = useRef(projectId);
  const refreshSequence = useRef(0);
  rootRef.current = workspaceRoot;
  projectRef.current = projectId;

  const refresh = useCallback(async () => {
    const bridge = getBridgeOrNull();
    const sequence = ++refreshSequence.current;
    if (!bridge?.subagentListProfiles && !bridge?.collaborationCatalog) {
      setProfiles([]);
      return;
    }
    try {
      const list = bridge.collaborationCatalog && projectRef.current !== undefined
        ? (await bridge.collaborationCatalog({ projectId: projectRef.current })).profiles
        : await bridge.subagentListProfiles?.(rootRef.current ?? null);
      if (sequence === refreshSequence.current) setProfiles(Array.isArray(list) ? list : []);
    } catch {
      if (sequence === refreshSequence.current) setProfiles([]);
    }
  }, []);

  useEffect(() => {
    setProfiles([]);
    void refresh();
    const bridge = getBridgeOrNull();
    const unsub = bridge?.onSubagentEvent?.((event) => {
      if (event.type === 'profile.changed') {
        void refresh();
      }
    });
    return () => {
      unsub?.();
    };
  }, [workspaceRoot, projectId, refresh]);

  return {
    profiles,
    refresh: () => void refresh(),
  };
}
