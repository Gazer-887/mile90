import { useI18n } from '@renderer/i18n';
import { t as translate } from '@shared/i18n';
import React from 'react';
import { CircleAlert, Copy, Download, RotateCcw, Sparkles } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';

/**
 * 渲染层错误边界（2026-11-19 新建，M6-6B 扩展脱敏诊断与紧凑模式）。
 *
 * 口径：
 * - 抓住错误 → 显示可读原因 + 「重试」按钮（重新挂载子树，不清应用状态）；
 * - 把错误交给上报回调（接调试日志），不静默吞掉；
 * - 不假装没事：明确说"这一块出错了"，其余界面继续可用；
 * - 若提供 `onAskAi`，仅把脱敏诊断块填入输入台（绝不自动发送）。
 */
export interface ErrorBoundaryProps {
  /** 界面与诊断草稿的展示名，可按当前语言生成。 */
  regionLabel?: string | ((t: ReturnType<typeof useI18n>['t']) => string);
  children: React.ReactNode;
  /** 出错区域的名称，用于文案（如「主会话」「工作台」）。 */
  region?: string;
  /** 上报回调：接日志或 Toast，不抛错。 */
  onError?: (error: Error, info: React.ErrorInfo) => void;
  /** 将脱敏诊断填入输入台（绝不自动发送）。 */
  onAskAi?: (diagnostics: string) => void;
  /** 紧凑模式：用于顶栏或工具条等窄槽位，防止撑爆布局。 */
  compact?: boolean;
  fallbackHeader?: React.ReactNode;
  /** 可选：读取当前未发送的输入草稿，用于在崩溃降级界面提供复制/导出保护。 */
  getPendingDraft?: () => string | null;
}

export interface ErrorBoundaryState {
  error: Error | null;
  componentStack?: string | null;
  askedAi?: boolean;
  draftCopied?: boolean;
  draftCopying?: boolean;
  draftCopyFailed?: boolean;
}

const KNOWN_DRAFT_KEYS = [
  'jiushililu.ui-prefs/new-session-draft',
  'jiushililu.collaboration-drafts',
];

function extractNonEmptyDraft(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '{}' || trimmed === '[]') return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const entries = Object.entries(parsed)
        .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
        .map(([k, v]) => `[${k}]\n${String(v).trim()}`);
      if (entries.length > 0) return entries.join('\n\n');
      return null;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/**
 * 安全读取待发送草稿（P2-10）：优先使用外部回调，否则检查 sessionStorage / localStorage，
 * 全程只读不删，确保重试或恢复时草稿完好无损。
 */
export function readPendingDraftFromStorage(getPendingDraft?: () => string | null): string | null {
  if (getPendingDraft) {
    try {
      const direct = getPendingDraft();
      if (typeof direct === 'string') {
        return direct.trim().length > 0 ? direct : null;
      }
    } catch {
      // 读取草稿回调失败不影响降级 UI
    }
  }
  if (typeof window === 'undefined') return null;
  const storages: Storage[] = [];
  try {
    if (window.sessionStorage) storages.push(window.sessionStorage);
  } catch {
    // ignore storage access errors
  }
  try {
    if (window.localStorage) storages.push(window.localStorage);
  } catch {
    // ignore storage access errors
  }

  for (const storage of storages) {
    for (const key of KNOWN_DRAFT_KEYS) {
      try {
        const hit = extractNonEmptyDraft(storage.getItem(key));
        if (hit) return hit;
      } catch {
        // ignore
      }
    }
    try {
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (!key || !key.toLowerCase().includes('draft')) continue;
        const hit = extractNonEmptyDraft(storage.getItem(key));
        if (hit) return hit;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * 脱敏诊断文本中的敏感凭据与本机绝对路径（含带口令 URL、私密 Token、非主目录路径）。
 */
export function redactDiagnosticText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '[REDACTED]',
    )
    .replace(
      /([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@'"]{1,256}:)([^\s@/'"]{1,512})(@)/gi,
      '$1[REDACTED]$3',
    )
    .replace(
      /([?&](?:api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|password|passwd|pwd|secret(?:_key)?|client[_-]?secret|auth|sig|signature|key)=)([^&\s#'"]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})/g, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[^\s'"]+/gi, '[REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, '[REDACTED]')
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|token|password|passwd|pwd|secret|authorization|cookie|set-cookie|dsn|connection[_-]?string)\s*[:=]\s*(['"]?)[^\s'",;)}\]]+\2/gi,
      '[REDACTED]',
    )
    .replace(/file:\/\/\/?[A-Za-z]:\/Users\/[^/\s)'"`<>]+/gi, '<USER_HOME>')
    .replace(/file:\/\/\/?(?:Users|home)\/[^/\s)'"`<>]+/g, '<USER_HOME>')
    .replace(/[A-Za-z]:\\Users\\[^\\/\s)'"`<>]+/gi, '<USER_HOME>')
    .replace(/[A-Za-z]:\/Users\/[^/\s)'"`<>]+/gi, '<USER_HOME>')
    .replace(/\/Users\/[^/\s)'"`<>]+/g, '<USER_HOME>')
    .replace(/\/home\/[^/\s)'"`<>]+/g, '<USER_HOME>')
    .replace(/file:\/\/\/?[^\s)'"`<>]+/gi, '<LOCAL_PATH>')
    .replace(/\\\\[A-Za-z0-9_.-]+\\[^\s)'"`<>]+/g, '<LOCAL_PATH>')
    .replace(/(?<![A-Za-z0-9_])[A-Za-z]:(?:\\[^\s)'"`<>]*|\/(?!\/)[^\s)'"`<>]*)/g, '<LOCAL_PATH>')
    .replace(
      /(^|[\s(['"=,;:"]+)(\/(?:etc|var|opt|srv|mnt|tmp|private|usr|root|Volumes|Applications|Library|System|data|app|workspace|projects?|secrets?|keys?|config|run|proc|sys)(?:\/[^\s)'"`<>]*)?)/g,
      '$1<LOCAL_PATH>',
    )
    .replace(
      /(^|[\s(['"=,;:"]+)(\/(?!\/)[A-Za-z0-9._-]+\/[^\s)'"`<>]+)/g,
      '$1<LOCAL_PATH>',
    );
}

/**
 * 构造可安全交给 AI 排查的脱敏 Markdown 诊断块。
 */
export function buildErrorBoundaryDiagnostics(
  region: string | undefined,
  error: Error,
  componentStack?: string | null,
): string {
  const regionLabel = redactDiagnosticText(region?.trim() || translate('workbench.boundaryUnknownRegion'));
  const safeMessage = redactDiagnosticText(error?.message || translate('workbench.boundaryUnknownError'));
  const stackLines = (componentStack ?? '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(0, 8)
    .map((line) => redactDiagnosticText(line));

  const lines = [
    `### ${translate('workbench.boundaryDiagnosticTitle')}`,
    '',
    `- ${translate('workbench.boundaryDiagnosticRegion', { region: regionLabel })}`,
    `- ${translate('workbench.boundaryDiagnosticError', { error: safeMessage })}`,
  ];

  if (stackLines.length > 0) {
    lines.push('', translate('workbench.boundaryDiagnosticStack'), '```text', ...stackLines, '```');
  }

  lines.push('', translate('workbench.boundaryDiagnosticRequest'));
  return lines.join('\n');
}

function LocalizedErrorFallback({ render }: { render: (t: ReturnType<typeof useI18n>['t']) => React.ReactNode }) {
  const { t } = useI18n();
  return render(t);
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null, componentStack: null, askedAi: false };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error, askedAi: false, draftCopied: false, draftCopying: false, draftCopyFailed: false };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    this.setState({ componentStack: info.componentStack ?? null });
    // 上报但不抛：边界自身不能再炸。
    try {
      this.props.onError?.(error, info);
    } catch {
      // 上报失败不影响降级 UI
    }
    // 控制台留一条脱敏记录：开发与真机排查都要能看到且不泄漏口令或路径。
    const safeRegion = redactDiagnosticText(this.props.region ?? translate('workbench.boundaryUnknownRegion'));
    const safeMessage = redactDiagnosticText(error?.message || translate('workbench.boundaryUnknownError'));
    const safeStack = redactDiagnosticText(info.componentStack ?? '');
    console.error(safeRegion, safeMessage, safeStack);
  }

  private handleRetry = (): void => {
    // 只重挂子树，不刷新整个应用：用户的会话、草稿、队列都不丢。
    this.setState({ error: null, componentStack: null, askedAi: false, draftCopied: false, draftCopying: false, draftCopyFailed: false });
  };

  private handleCopyDraft = async (draft: string): Promise<void> => {
    const { error, draftCopying } = this.state;
    if (draftCopying) return;
    this.setState({ draftCopying: true, draftCopied: false, draftCopyFailed: false });
    let copied = false;
    try {
      await navigator.clipboard.writeText(draft);
      copied = true;
    } catch {
      // 剪贴板不可用时仍可使用旁边的导出按钮。
    }
    if (this.state.error === error) {
      this.setState({ draftCopying: false, draftCopied: copied, draftCopyFailed: !copied });
    }
  };

  private handleExportDraft = (draft: string): void => {
    try {
      const blob = new Blob([draft], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'draft-recovery.txt';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch {
      // ignore export errors
    }
  };

  private handleAskAi = (): void => {
    const { error, componentStack } = this.state;
    if (!error || !this.props.onAskAi) return;
    const { region, regionLabel } = this.props;
    const displayRegion = typeof regionLabel === 'function' ? regionLabel(translate) : regionLabel;
    const diagnostics = buildErrorBoundaryDiagnostics(displayRegion ?? region, error, componentStack);
    this.props.onAskAi(redactDiagnosticText(diagnostics));
    this.setState({ askedAi: true });
  };

  override render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return <LocalizedErrorFallback render={(t) => this.renderFallback(error, t)} />;
  }

  private renderFallback(error: Error, t: ReturnType<typeof useI18n>['t']): React.ReactNode {
    const { askedAi, draftCopied, draftCopying, draftCopyFailed } = this.state;
    const pendingDraft = readPendingDraftFromStorage(this.props.getPendingDraft);
    const { regionLabel, region } = this.props;
    const displayRegion = typeof regionLabel === 'function' ? regionLabel(t) : regionLabel;
    const safeRegion = redactDiagnosticText(displayRegion ?? region ?? '');
    const safeErrorMessage = redactDiagnosticText(error.message || t('workbench.boundaryUnknownError'));

    if (this.props.compact) {
      return (
        <div
          role="alert"
          className="inline-flex max-w-full items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
        >
          <CircleAlert className="icon-14 shrink-0 text-[var(--status-danger)]" aria-hidden="true" />
          <span className="truncate">
            {safeRegion ? t('workbench.boundaryCompactRegionError', { region: safeRegion }) : t('workbench.boundaryCompactError')}
          </span>
          <button
            type="button"
            onClick={this.handleRetry}
            className="shrink-0 rounded px-1 text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            {t('workbench.boundaryRetry')}
          </button>
          {this.props.onAskAi ? (
            <button
              type="button"
              onClick={this.handleAskAi}
              className="shrink-0 rounded px-1 text-[var(--accent)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              {askedAi ? t('workbench.boundaryDraftFilled') : t('workbench.boundaryAskAiCompact')}
            </button>
          ) : null}
        </div>
      );
    }

    return (
      <>
      {this.props.fallbackHeader}
      <div
        role="alert"
        className="flex min-h-[120px] flex-1 w-full flex-col items-start justify-center gap-3 overflow-y-auto p-6"
      >
        <div className="flex items-start gap-2">
          <CircleAlert className="icon-16 mt-0.5 shrink-0 text-[var(--status-danger)]" aria-hidden="true" />
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {safeRegion ? t('workbench.boundaryRegionError', { region: safeRegion }) : t('workbench.boundaryError')}
            </div>
            <div className="mt-1 break-words text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {safeErrorMessage}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="primary"
            leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
            onClick={this.handleRetry}
          >
            {t('workbench.boundaryRetry')}
          </Button>
          {this.props.onAskAi ? (
            <Button
              size="sm"
              variant="ghost"
              leftIcon={<Sparkles className="icon-14" aria-hidden="true" />}
              onClick={this.handleAskAi}
            >
              {t('workbench.boundaryAskAi')}
            </Button>
          ) : null}
          {pendingDraft ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={draftCopying}
                leftIcon={<Copy className="icon-14" aria-hidden="true" />}
                onClick={() => this.handleCopyDraft(pendingDraft)}
              >
                {draftCopied ? t('workbench.boundaryDraftCopied') : t('workbench.boundaryCopyDraft')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                leftIcon={<Download className="icon-14" aria-hidden="true" />}
                onClick={() => this.handleExportDraft(pendingDraft)}
              >
                {t('workbench.boundaryExportDraft')}
              </Button>
              {draftCopyFailed ? (
                <span role="status" className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  {t('workbench.boundaryDraftCopyFailed')}
                </span>
              ) : null}
            </>
          ) : null}
          {askedAi ? (
            <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('workbench.boundaryDraftFilled')}
            </span>
          ) : null}
        </div>
      </div>
      </>
    );
  }
}
