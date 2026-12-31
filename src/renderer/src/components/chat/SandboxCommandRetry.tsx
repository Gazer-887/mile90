import { useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { formatErrorMessage } from '@renderer/services/host-bridge';
import type { DesktopBridge, RetryCommandDirectInput, RetryCommandDirectResult } from '@shared/desktop';

interface SandboxCommandRetryProps extends RetryCommandDirectInput {
  onRetry?: DesktopBridge['retryCommandDirect'];
}

export function SandboxCommandRetry({ sessionId, messageId, onRetry }: SandboxCommandRetryProps) {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<RetryCommandDirectResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const retry = async () => {
    if (!onRetry || pending) return;
    setPending(true);
    setResult(null);
    setError(null);
    try {
      setResult(await onRetry({ sessionId, messageId }));
    } catch (reason) {
      setError(formatErrorMessage(reason).message);
    } finally {
      setPending(false);
    }
  };

  if (!onRetry && !result && !error) return null;
  return (
    <div className="ml-5 min-w-0 space-y-1">
      {onRetry && !result?.ok ? (
        <Button size="sm" loading={pending} onClick={() => void retry()}>
          {t(pending ? 'chat.sandbox.retryRunning' : 'chat.sandbox.retryOnce')}
        </Button>
      ) : null}
      <div role="status">
        {error && <div className="break-words text-[var(--status-danger)]">{error}</div>}
        {result && (
          <>
            <div className={result.ok ? 'text-[var(--text-secondary)]' : 'text-[var(--status-danger)]'}>
              {t(result.ok ? 'chat.sandbox.retrySucceeded' : 'chat.sandbox.retryFailed')}
              {result.exitCode !== null ? ` · ${t('chat.sandbox.exitCode', { code: result.exitCode })}` : ''}
            </div>
            {result.output && <pre className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-[var(--text-secondary)]">{result.output}</pre>}
          </>
        )}
      </div>
    </div>
  );
}
