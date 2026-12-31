import { useI18n } from '@renderer/i18n';
import type { TranslationKey } from '@shared/i18n/index.js';
import { AUTOMATIC_TEAM_TITLE } from '@shared/contracts';
import React, { useEffect, useRef, useState } from 'react';
import { ClipboardList, ShieldAlert } from 'lucide-react';
import type { ApprovalRequest, SubmitApprovalInput } from '@shared/contracts';
import { extractBaseName } from '@renderer/utils/format';
import { CodeBlock, SafeTextRenderer } from '@renderer/components/common/SafeTextRenderer';
import { Button } from '@renderer/components/ui/Button';

export function approvalShortcut(key: string, page: number, total: number):
  { page: number } | { decision: 'approved' | 'denied' } | null {
  if (key === 'Enter') return { decision: 'approved' };
  if (key === 'Escape') return { decision: 'denied' };
  if (key === 'ArrowLeft' || key === '<') return page > 0 ? { page: page - 1 } : null;
  if (key === 'ArrowRight' || key === '>') return page + 1 < total ? { page: page + 1 } : null;
  if (!/^[1-9]$/.test(key)) return null;
  const target = Number(key) - 1;
  if (target >= total) return null;
  return target === page ? { decision: 'approved' } : { page: target };
}

export interface ApprovalBannerProps {
  request: ApprovalRequest;
  onRespond: (
    approvalId: string,
    decision: 'approved' | 'denied',
    /** 拒绝时给模型的可选说明（契约 SubmitApprovalInput.reason 早已支持，此前 UI 从不传）。 */
    reason?: string | null,
    grantScope?: SubmitApprovalInput['grantScope'],
  ) => Promise<void>;
}

const ACTION_TYPE_KEYS = {
  read: 'chat.approvalRead',
  write: 'chat.approvalWrite',
  edit: 'chat.approvalEdit',
  delete: 'chat.approvalDelete',
  exec: 'chat.approvalExec',
  network: 'chat.approvalNetwork',
  crossWorkspace: 'chat.approvalCrossWorkspace',
  sensitiveRead: 'chat.approvalSensitiveRead',
  memory_mutation: 'chat.approvalMemoryMutation',
} as const satisfies Record<ApprovalRequest['action']['actionType'], TranslationKey>;

const PLAN_MARKDOWN_MARKER = '\n\n---PLAN_MARKDOWN---\n';
const FILE_PREVIEW_MARKER = '\n\n---FILE_PREVIEW---\n';

export const ApprovalBanner: React.FC<ApprovalBannerProps> = ({ request, onRespond }) => {
  const { t } = useI18n();
  const [submitting, setSubmitting] = useState<'approved' | 'approved_goal' | 'denied' | 'once' | 'session' | 'permanent' | null>(null);
  const submission = useRef(false);
  const [failed, setFailed] = useState(false);
  const feedback = failed ? (
    <p role="alert" className="m-0 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
      {t('chat.approvalSubmitFailed')}
    </p>
  ) : null;
  /**
   * 拒绝理由（C-2）：契约与审计表都早有 reason 字段，但 UI 从来不让用户填，
   * 模型被拒后只能瞎猜下一步。现在拒绝时可顺手说明「应该怎么做」。
   */
  const [reason, setReason] = useState('');
  const [showReason, setShowReason] = useState(false);

  const handleDecision = async (
    decision: 'approved' | 'denied',
    overrideReason?: string | null,
    grantScope?: SubmitApprovalInput['grantScope'],
  ) => {
    if (submission.current) return;
    submission.current = true;
    setFailed(false);
    setSubmitting(grantScope ?? (overrideReason === 'approve_with_goal' ? 'approved_goal' : decision));
    try {
      // 拒绝时附理由引导模型改正；批准默认传 null，仅在显式透传策略标记（如 approve_with_goal）时携带。
      const resolvedReason =
        decision === 'approved'
          ? overrideReason?.trim() || null
          : ((overrideReason !== undefined ? overrideReason : reason) ?? '').trim() || null;
      if (grantScope) await onRespond(request.id, decision, resolvedReason, grantScope);
      else await onRespond(request.id, decision, resolvedReason);
    } catch {
      setFailed(true);
    } finally {
      submission.current = false;
      setSubmitting(null);
    }
  };

  // UX-21：exit_plan_mode 渲染专属「实施计划待确认」审阅卡片，与普通工具权限审批区分开，且不暴露内部工具名。
  if (request.action.toolName === 'exit_plan_mode') {
    const [introNote, explicitPlanMarkdown] = request.consequence.split(PLAN_MARKDOWN_MARKER);
    const summaryPrefix = '计划要点：';
    const teamPrefix = '批准执行后将自动启动团队：';
    const [openingLine, possibleTeamLine] = introNote.split('\n', 2);
    const teamNote = !openingLine.includes(summaryPrefix) && possibleTeamLine?.startsWith(teamPrefix)
      ? possibleTeamLine
      : undefined;
    const summaryIdx = introNote.indexOf(summaryPrefix, teamNote ? openingLine.length + teamNote.length + 2 : 0);
    const summaryPoint =
      summaryIdx >= 0 ? introNote.slice(summaryIdx + summaryPrefix.length).trim() : '';
    const teamTitle = teamNote?.slice(teamPrefix.length);
    const previewMarkdown = (explicitPlanMarkdown ?? '').trim() || summaryPoint;

    return (
      <div
        role="region"
        aria-label={t('chat.approvalPlanTitle')}
        className="composer-surface approval-surface p-3 border-[var(--status-readonly)]/45"
      >
        <div className="shrink-0 flex flex-wrap items-center gap-2">
          <ClipboardList
            className="icon-18 text-[var(--status-readonly)] mt-0.5 shrink-0"
            aria-hidden="true"
          />
          <span className="font-semibold text-[length:var(--fs-sm)] text-[var(--text-primary)]">
            {t('chat.approvalPlanTitle')}
          </span>
        </div>
        <div className="approval-details thin-scrollbar space-y-2.5" tabIndex={0}>
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)] break-words">
              {t('chat.approvalPlanHelp')}
            </p>
            {explicitPlanMarkdown && summaryPoint ? (
              <div className="text-[length:var(--fs-xs)] text-[var(--text-primary)] break-words">
                {t('chat.approvalPlanSummary', { summary: summaryPoint })}
              </div>
            ) : null}
            {previewMarkdown ? (
              <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-3 text-[length:var(--fs-xs)] text-[var(--text-primary)]">
                <SafeTextRenderer text={previewMarkdown} />
              </div>
            ) : null}
          </div>

          {showReason ? (
            <div className="space-y-1 pt-1">
              <label
                htmlFor={`approval-reason-${request.id}`}
                className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
              >
                {t('chat.approvalPlanFeedback')}
              </label>
              <textarea
                autoFocus
                id={`approval-reason-${request.id}`}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                rows={2}
                maxLength={500}
                placeholder={t('chat.approvalPlanFeedbackExample')}
                className="w-full resize-none rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] focus-visible:outline-none focus-visible:border-[var(--focus-ring)] focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)] thin-scrollbar"
              />
            </div>
          ) : null}

          {teamTitle ? (
            <p className="m-0 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--status-readonly)] break-words">
              {t('chat.approvalPlanTeam', { team: teamTitle === AUTOMATIC_TEAM_TITLE ? t('chat.collaborationAutomaticTitle') : teamTitle })}
            </p>
          ) : null}
        </div>
        {feedback}
        <div className="approval-actions flex flex-wrap items-center justify-end gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={submitting !== null}
            data-approval-quick="denied"
            onClick={() => void handleDecision('denied', '用户暂不执行计划')}
          >
            {t('chat.approvalDeferPlan')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={submitting !== null}
            loading={submitting === 'denied' && showReason}
            onClick={() => {
              if (!showReason) {
                setShowReason(true);
                return;
              }
              void handleDecision('denied', reason.trim() || '请根据我的反馈调整计划');
            }}
          >
            {t('chat.approvalRequestChanges')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={submitting !== null}
            loading={submitting === 'approved'}
            data-approval-quick="approved"
            onClick={() => void handleDecision('approved', null)}
          >
            {t('chat.approvalApprovePlan')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={submitting !== null}
            loading={submitting === 'approved_goal'}
            onClick={() => void handleDecision('approved', 'approve_with_goal')}
          >
            {t('chat.approvalApprovePlanWithGoal')}
          </Button>
        </div>
      </div>
    );
  }

  const actionKey = ACTION_TYPE_KEYS[request.action.actionType];
  const actionLabel = actionKey ? t(actionKey) : undefined;
  // 命令摘要由宿主脱敏，显示与复制均使用这一份，避免重复暴露原始参数。
  const isCommand = request.action.toolName === 'run_command';
  const commandMatch = isCommand
    ? /^执行命令(（后台）)?：([\s\S]+)$/.exec(request.summary)
    : null;
  const command = commandMatch?.[2];
  const target =
    (isCommand ? request.action.cwd : request.action.command) ??
    request.action.normalizedPath ??
    request.action.cwd ??
    (actionLabel ?? t('chat.approvalWorkspace'));

  // UX-22：从 consequence 拆出可选的文件内容/差异预览块，让用户在点「批准」前看清将写入或改动的内容。
  const previewOffset = request.consequence.indexOf(FILE_PREVIEW_MARKER);
  const consequenceNote = (previewOffset === -1 ? request.consequence : request.consequence.slice(0, previewOffset))
    .replaceAll('（sendsToModel=true）', '');
  const filePreview = previewOffset === -1 ? '' : request.consequence.slice(previewOffset + FILE_PREVIEW_MARKER.length);
  const isMcp = request.action.envPolicy === 'mcp';
  const sensitive = request.pathTier === 'L1';
  const external = request.pathTier === 'L2';
  const grantRoot = request.grantScopeRoot;
  const directoryLabel = grantRoot ? extractBaseName(grantRoot) || grantRoot : '';
  const canGrantDirectory = external && Boolean(directoryLabel && request.allowPermanentGrant && request.grantAccess);
  const commandPrefix = request.commandGrant?.prefix;
  const canGrantCommandPrefix = request.pathTier === 'L3' && !request.isProtectedPath && Boolean(commandPrefix);
  const accessLabel = request.grantAccess === 'rw' ? t('chat.approvalReadWrite') : t('chat.approvalReadOnly');

  return (
    <div
      role="region"
      aria-label={t('chat.approvalPending')}
      className="composer-surface approval-surface p-3 border-[var(--status-ask)]/45"
      style={sensitive ? { borderColor: 'color-mix(in srgb, var(--status-warning) 55%, var(--composer-border))' } : undefined}
    >
      <div className="shrink-0 flex flex-wrap items-center gap-2">
        <ShieldAlert className={`icon-18 mt-0.5 shrink-0 ${sensitive ? 'text-[var(--status-warning)]' : 'text-[var(--status-ask)]'}`} aria-hidden="true" />
        <span className="font-semibold text-[length:var(--fs-sm)] text-[var(--text-primary)]">
          {/* 外部服务器工具复用 exec 动作类型做审批绑定，标题按 envPolicy 单独说明，避免误读成「执行命令」。 */}
          {t('chat.approvalRequest', { action: isMcp ? t('chat.approvalExternalTool') : actionLabel ?? t('chat.approvalAccessFile') })}
        </span>
        {sensitive ? (
          <span className="rounded-[var(--radius-tag)] border border-[var(--border-hairline)] px-1.5 text-[length:var(--fs-xs)] text-[var(--status-warning)]">
            {t('chat.approvalSensitivePath')}
          </span>
        ) : null}
      </div>
      <div className="approval-details thin-scrollbar space-y-2.5" tabIndex={0}>
        <div className="min-w-0 flex-1 space-y-1">
          {!command && (
            <p className="m-0 whitespace-pre-wrap text-[length:var(--fs-sm)] text-[var(--text-primary)] break-words">
              {request.summary}
            </p>
          )}
          {(!command || !consequenceNote.includes(target)) && (
            <div className="text-[length:var(--fs-xs)] font-[family-name:var(--font-mono)] text-[var(--text-secondary)] break-all">
              {t('chat.approvalTarget', { target })}
            </div>
          )}
          <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)] break-words">
            {t('chat.approvalConsequence', { consequence: consequenceNote })}
          </div>
          {command && (
            <CodeBlock
              block={{ kind: 'code', lang: /shell=(pwsh|powershell)/i.test(consequenceNote) ? 'powershell' : 'shell', code: command }}
              content={command}
              defaultWrap
              highlight
            />
          )}
          {filePreview ? (
            <div
              role="region"
              aria-label={isMcp ? t('chat.approvalPreviewArgs') : t('chat.approvalPreviewFile')}
              tabIndex={0}
              className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-2.5 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] focus-visible:outline-[var(--focus-ring)]"
            >
              {isMcp ? (
                <div className="text-[var(--text-muted)] mb-1">{t('chat.approvalPreviewArgsRedacted')}</div>
              ) : null}
              {filePreview.split('\n').map((line, idx) => {
                // MCP 参数预览统一采用中性色，避免以 +/- 开头的参数值被误染成 diff 增删色
                const colorClass = isMcp
                  ? 'text-[var(--text-secondary)]'
                  : line.startsWith('+')
                    ? 'text-[var(--status-success)]'
                    : line.startsWith('-')
                      ? 'text-[var(--status-danger)]'
                      : 'text-[var(--text-secondary)]';
                return (
                  <div key={idx} className={`whitespace-pre-wrap break-all ${colorClass}`}>
                    {line || ' '}
                  </div>
                );
              })}
            </div>
          ) : null}
          {(request.isProtectedPath || request.isCrossWorkspace || request.sendsToModel) ? (
            <div className="flex flex-wrap gap-2 pt-0.5 text-[length:var(--fs-xs)] text-[var(--status-warning)]">
              {request.isProtectedPath && !sensitive ? <span>{t('chat.approvalNoteProtected')}</span> : null}
              {request.isCrossWorkspace ? <span>{t('chat.approvalNoteCrossWorkspace')}</span> : null}
              {request.sendsToModel ? <span>{t('chat.approvalNoteModel')}</span> : null}
            </div>
          ) : null}
        </div>

        {showReason ? (
          <div className="space-y-1 pt-1">
            <label htmlFor={`approval-reason-${request.id}`} className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {t('chat.approvalFeedback')}
            </label>
            <textarea
              autoFocus
              id={`approval-reason-${request.id}`}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              rows={2}
              maxLength={500}
              placeholder={t('chat.approvalFeedbackExample')}
              className="w-full resize-none rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] focus-visible:outline-none focus-visible:border-[var(--focus-ring)] focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)] thin-scrollbar"
            />
          </div>
        ) : null}

      </div>
      {feedback}
      <div className="approval-actions flex flex-wrap items-center justify-end gap-2">
        {!showReason && !external && !sensitive ? (
          <Button
            size="sm"
            variant="ghost"
            className="mr-auto"
            disabled={submitting !== null}
            onClick={() => setShowReason(true)}
          >
            {t('chat.approvalDenyWithReason')}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost-danger"
          disabled={submitting !== null}
          loading={submitting === 'denied'}
          data-approval-quick="denied"
          onClick={() => void handleDecision('denied')}
        >
          {t('chat.approvalDeny')}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={submitting !== null}
          loading={submitting === 'approved' || submitting === 'once'}
          data-approval-quick="approved"
          onClick={() => void handleDecision('approved', null, external || sensitive || canGrantCommandPrefix ? 'once' : undefined)}
        >
          {external || sensitive || canGrantCommandPrefix ? t('chat.approvalOnce') : t('chat.approvalApprove')}
        </Button>
        {sensitive || canGrantDirectory || canGrantCommandPrefix ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={submitting !== null}
            loading={submitting === 'session'}
            title={grantRoot ?? undefined}
            className="min-w-0 max-w-full [&>span]:truncate"
            onClick={() => void handleDecision('approved', null, 'session')}
          >
            {canGrantCommandPrefix && commandPrefix
              ? t('chat.approvalSessionCommandPrefix', { prefix: commandPrefix === 'git' ? t('chat.approvalReadonlyGit') : commandPrefix })
              : sensitive ? t('chat.approvalSessionTarget') : t('chat.approvalSessionDirectory', { directory: directoryLabel })}
          </Button>
        ) : null}
        {canGrantDirectory ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={submitting !== null}
            loading={submitting === 'permanent'}
            title={grantRoot ?? undefined}
            onClick={() => void handleDecision('approved', null, 'permanent')}
          >
            {t('chat.approvalPermanent', { access: accessLabel })}
          </Button>
        ) : null}
      </div>
    </div>
  );
};

export function ApprovalPager({ requests, onRespond, keyboard = true }: {
  requests: readonly ApprovalRequest[];
  onRespond: (sessionId: string, ...args: Parameters<ApprovalBannerProps['onRespond']>) => Promise<void>;
  keyboard?: boolean;
}) {
  const { t } = useI18n();
  const [index, setIndex] = useState(0);
  const [requestId, setRequestId] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const current = requests.findIndex(request => request.id === requestId);
  const page = current >= 0 ? current : Math.min(index, Math.max(0, requests.length - 1));
  const request = requests[page];

  const navigate = (next: number) => {
    setIndex(next);
    setRequestId(requests[next]?.id);
  };

  useEffect(() => {
    if (!request) {
      setIndex(0);
      setRequestId(undefined);
      return;
    }
    if (index !== page || requestId !== request.id) {
      setIndex(page);
      setRequestId(request.id);
    }
    const onKey = (event: KeyboardEvent) => {
      const element = root.current;
      const target = event.composedPath()[0];
      if (!element || element.closest('[inert],[hidden]') || !(target instanceof Element) || event.defaultPrevented || event.repeat ||
          event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey ||
          (event.shiftKey && event.key !== '<' && event.key !== '>')) return;
      const inside = element.contains(target);
      if (!inside && (!keyboard || target.closest('[data-approval-pager],[role="dialog"],[role="menu"],[inert]'))) return;
      const panel = '[data-voice-composer-panel]';
      if (!inside && target.closest(panel) !== element.closest(panel)) return;
      const overlays = document.querySelectorAll('[role="dialog"][data-state="open"],[role="alertdialog"][data-state="open"],[role="menu"][data-state="open"]');
      if (Array.from(overlays).some(overlay => !overlay.contains(element))) return;
      const editing = 'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]';
      if (target.closest(editing) || document.activeElement?.closest(editing)) return;
      if (event.key === 'Enter' && target.closest('button,a,[role="button"],[role="tab"]')) return;
      const action = approvalShortcut(event.key, page, requests.length);
      if (!action) return;
      if ('page' in action) {
        setIndex(action.page);
        setRequestId(requests[action.page]?.id);
        if (inside) element.focus({ preventScroll: true });
      } else {
        if (action.decision === 'approved' && target.closest('.approval-details')) return;
        const button = element.querySelector<HTMLButtonElement>(`[data-approval-quick="${action.decision}"]`);
        if (!button || button.disabled) return;
        button.click();
      }
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, keyboard, page, request, requestId, requests]);

  if (!request) return null;
  return (
    <div ref={root} tabIndex={0} data-approval-pager="">
      {requests.length > 1 ? (
        <div className="flex items-center justify-end gap-2 px-2 pb-1 text-[length:var(--fs-xs)]">
          <Button size="sm" variant="ghost" aria-label={t('chat.approvalPrevious')} disabled={page === 0} onClick={() => navigate(page - 1)}>‹</Button>
          <span aria-live="polite" data-testid="approval-page-indicator" className="tabular-nums">{page + 1} / {requests.length}</span>
          <Button size="sm" variant="ghost" aria-label={t('chat.approvalNext')} disabled={page + 1 === requests.length} onClick={() => navigate(page + 1)}>›</Button>
        </div>
      ) : null}
      <ApprovalBanner key={request.id} request={request} onRespond={(...args) => onRespond(request.sessionId, ...args)} />
    </div>
  );
}
