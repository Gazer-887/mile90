import { useI18n } from '@renderer/i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Folder, X } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import type { ExternalPathCandidate, PermissionMode, WorkMode } from '@shared/contracts';
import type { SessionPathGrants } from '@renderer/hooks/useSessionPathGrants';

const PATH_LIMIT = 5;
const PATH_DEBOUNCE_MS = 300;
const ABSOLUTE_PATH = /^(?:[a-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/(?!\/))/iu;

function extractPaths(text: string): string[] {
  const paths = new Set<string>();
  // 引号或行内代码可包住带空格的路径。普通文本按词界提取，实际路径归属由宿主判定。
  const tokens = /(?:^|[\s([{=，、：；])(?:`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|“([^”\r\n]+)”|「([^」\r\n]+)」|((?:[a-z]:[\\/]|\\\\|\/(?!\/))[^\s"'`<>(){}[\]，、。；！？]*))/giu;
  for (const match of text.matchAll(tokens)) {
    const quotedPath = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
    const path = quotedPath ?? match[6]?.replace(/[.,;!?]+$/u, '');
    if (path && ABSOLUTE_PATH.test(path)) paths.add(path);
    if (paths.size >= PATH_LIMIT) break;
  }
  return [...paths];
}

export function ExternalPathChips({ draft, controller, permissionMode, workMode, disabled }: {
  draft: string;
  controller: SessionPathGrants;
  permissionMode: PermissionMode;
  workMode: WorkMode;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const { sessionId, revision, policyVersion, inspect, grant, busy } = controller;
  const writable = permissionMode !== 'readOnly' && workMode !== 'plan';
  const pathsKey = useMemo(() => JSON.stringify(extractPaths(draft)), [draft]);
  const [attempt, setAttempt] = useState(0);
  const query = useMemo(() => ({}), [pathsKey, revision, policyVersion, permissionMode, workMode, inspect, sessionId, attempt]);
  const activeQuery = useRef(query);
  activeQuery.current = query;
  const [result, setResult] = useState<{ query: object; candidates: ExternalPathCandidate[] | null }>();
  const [dismissed, setDismissed] = useState<{ pathsKey: string; roots: Set<string> }>();
  const [chosen, setChosen] = useState<{ root: string; access: 'ro' | 'rw' }>();
  const grantInFlight = useRef(false);
  const [grantError, setGrantError] = useState<{ pathsKey: string; root: string }>();

  useEffect(() => {
    if (!sessionId || !inspect || pathsKey === '[]') return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const candidates = await inspect({ sessionId, paths: JSON.parse(pathsKey) as string[] });
        if (!cancelled && activeQuery.current === query) {
          const unique = new Map<string, ExternalPathCandidate>();
          for (const candidate of candidates) {
            if (!unique.has(candidate.root)) unique.set(candidate.root, candidate);
            if (unique.size === PATH_LIMIT) break;
          }
          setResult({ query, candidates: [...unique.values()] });
        }
      } catch {
        if (!cancelled && activeQuery.current === query) setResult({ query, candidates: null });
      }
    }, PATH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, inspect, pathsKey, query]);

  const apply = async (item: ExternalPathCandidate, access: 'ro' | 'rw') => {
    if (!grant || busy || disabled || grantInFlight.current) return;
    grantInFlight.current = true;
    setChosen({ root: item.root, access });
    setGrantError(undefined);
    try {
      await grant(item.targetPath, access);
    } catch {
      setGrantError({ pathsKey, root: item.root });
    } finally {
      grantInFlight.current = false;
      setChosen(undefined);
    }
  };

  if (result?.query !== query || !grant) return null;
  if (!result.candidates) return (
    <div className="flex flex-wrap items-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
      <span role="status">{t('chat.externalPathCheckFailed')}</span>
      <Button size="sm" variant="ghost" onClick={() => setAttempt((current) => current + 1)}>{t('chat.externalPathRetry')}</Button>
    </div>
  );

  const visible = result.candidates.filter((item) => (writable || item.allowReadOnly) &&
    !(dismissed?.pathsKey === pathsKey && dismissed.roots.has(item.root)));
  if (visible.length === 0) return null;
  return (
    <div aria-label={t('chat.externalPathSuggestions')} role="group" className="flex max-h-[min(24vh,12rem)] flex-col gap-1.5 overflow-y-auto thin-scrollbar">
      {visible.map((item) => (
        <div key={item.root} role="group" aria-label={item.root} className="flex flex-col gap-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
            <span title={item.root} className="flex min-w-0 max-w-full flex-[1_1_8rem] items-center gap-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              <Folder className="icon-14 shrink-0" aria-hidden="true" />
              <span className="truncate">{item.root}</span>
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-1">
              {item.allowReadOnly ? (
                <Button size="sm" variant="ghost" disabled={busy || disabled} loading={chosen?.root === item.root && chosen.access === 'ro'} onClick={() => void apply(item, 'ro')}>
                  {t('chat.externalPathSessionReadOnly')}
                </Button>
              ) : null}
              {writable ? (
                <Button size="sm" variant="ghost" disabled={busy || disabled} loading={chosen?.root === item.root && chosen.access === 'rw'} onClick={() => void apply(item, 'rw')}>
                  {item.allowReadOnly ? t('chat.externalPathSessionReadWrite') : t('chat.externalPathAllowReadWrite')}
                </Button>
              ) : null}
              <IconButton label={t('chat.externalPathDismiss')} size="sm" disabled={busy} onClick={() => setDismissed((previous) => ({
                pathsKey,
                roots: new Set([...(previous?.pathsKey === pathsKey ? previous.roots : []), item.root]),
              }))}>
                <X className="icon-14" aria-hidden="true" />
              </IconButton>
            </div>
          </div>
          {grantError?.pathsKey === pathsKey && grantError.root === item.root ? (
            <p role="alert" className="m-0 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
              {t('chat.externalPathGrantFailed')}
            </p>
          ) : null}
        </div>
      ))}
    </div>
  );
}
