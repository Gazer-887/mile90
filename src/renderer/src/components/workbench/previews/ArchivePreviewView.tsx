import React, { useEffect, useMemo, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { Archive, CheckCircle2, Folder, File, FolderOutput, Loader2, Search } from 'lucide-react';
import type { WorkbenchArchiveExtractResult, WorkbenchArchiveListResult } from '@shared/contracts';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { formatBytes } from '@renderer/utils/format';

export interface ArchivePreviewViewProps {
  sessionId: string;
  filePath: string;
  sizeBytes?: number;
  onOpenExternal?: () => void;
}

export const ArchivePreviewView: React.FC<ArchivePreviewViewProps> = (props) => (
  <ArchivePreviewFile key={JSON.stringify([props.sessionId, props.filePath])} {...props} />
);

const ArchivePreviewFile: React.FC<ArchivePreviewViewProps> = ({
  sessionId,
  filePath,
  sizeBytes,
}) => {
  const { t } = useI18n();
  const [data, setData] = useState<WorkbenchArchiveListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [extracting, setExtracting] = useState<'here' | 'subfolder' | null>(null);
  const [extractResult, setExtractResult] = useState<WorkbenchArchiveExtractResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [query, setQuery] = useState('');

  const name = filePath.split(/[\\/]/u).pop() || filePath;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    setExtractResult(null);

    const bridge = getBridgeOrNull();
    if (!bridge?.workbenchListArchive) {
      setLoading(false);
      setError(new Error(t('workbench.archiveListingUnavailable')));
      return;
    }

    void bridge
      .workbenchListArchive({ sessionId, targetPath: filePath })
      .then((res) => {
        if (cancelled) return;
        setData(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [sessionId, filePath]);

  const handleExtract = async (mode: 'here' | 'subfolder') => {
    const bridge = getBridgeOrNull();
    if (!bridge?.workbenchExtractArchive) {
      setError(new Error(t('workbench.archiveExtractUnavailable')));
      return;
    }
    setExtracting(mode);
    setError(null);
    setExtractResult(null);
    try {
      const res = await bridge.workbenchExtractArchive({
        sessionId,
        targetPath: filePath,
        mode,
      });
      setExtractResult(res);
    } catch (err) {
      setError(err);
    } finally {
      setExtracting(null);
    }
  };

  const filteredEntries = useMemo(() => {
    const list = data?.entries ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((item) => item.name.toLowerCase().includes(q));
  }, [data, query]);

  const compressionRatioText = useMemo(() => {
    if (!data || data.totalUncompressedBytes <= 0) return null;
    const saved = 1 - data.totalCompressedBytes / data.totalUncompressedBytes;
    return `${Math.max(0, Math.round(saved * 100))}%`;
  }, [data]);

  const displaySize = data?.sizeBytes ?? sizeBytes;

  return (
    <div className="h-full w-full flex flex-col min-h-0 bg-[var(--bg-island)]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Archive className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
          <span className="truncate font-medium text-[var(--text-primary)]" title={filePath}>
            {name}
          </span>
          {displaySize !== undefined ? (
            <span className="text-[var(--text-muted)] shrink-0 tabular-nums">
              {formatBytes(displaySize)}
            </span>
          ) : null}
          {data ? (
            <span className="text-[var(--text-muted)] shrink-0 tabular-nums">
              {t('workbench.archiveCountAndSize', { count: data.totalEntries, size: formatBytes(data.totalUncompressedBytes) })}
              {compressionRatioText ? t('workbench.archiveCompressionRatio', { ratio: compressionRatioText }) : ''}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            size="sm"
            variant="secondary"
            loading={extracting === 'here'}
            disabled={extracting !== null}
            aria-label={t('workbench.extractHere')}
            leftIcon={<FolderOutput className="icon-14" aria-hidden="true" />}
            onClick={() => void handleExtract('here')}
          >
            {t('workbench.extractHere')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={extracting === 'subfolder'}
            disabled={extracting !== null}
            aria-label={t('workbench.extractToFolder')}
            leftIcon={<FolderOutput className="icon-14" aria-hidden="true" />}
            onClick={() => void handleExtract('subfolder')}
          >
            {t('workbench.extractToFolder')}
          </Button>
        </div>
      </div>

      {error ? (
        <div className="p-3 shrink-0">
          <ErrorBanner error={error} onDismiss={() => setError(null)} />
        </div>
      ) : null}

      {extractResult ? (
        <div
          role="status"
          className="flex items-center gap-2 px-3 py-2 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 text-[length:var(--fs-xs)] text-[var(--text-primary)] shrink-0"
        >
          <CheckCircle2 className="icon-14 text-[var(--status-success)] shrink-0" aria-hidden="true" />
          <span className="truncate">
            {t('workbench.archiveExtractResult', { fileCount: extractResult.extractedFiles, directoryCount: extractResult.extractedDirs })}
            <span className="font-[family-name:var(--font-mono)] ml-1">{extractResult.outputDir}</span>
          </span>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/25 shrink-0">
        <div className="relative flex items-center">
          <Search
            className="icon-14 text-[var(--text-muted)] absolute left-2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('workbench.archiveFilterPlaceholder')}
            aria-label={t('workbench.archiveFilter')}
            className="h-7 pl-7 pr-2.5 w-60 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)]"
          />
        </div>
        {data?.truncated ? (
          <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('workbench.archiveListLimit', { count: data.entries.length })}
          </span>
        ) : null}
      </div>

      {loading ? (
        <div className="flex-1 flex items-center justify-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          <Loader2 className="icon-16 animate-spin" aria-hidden="true" />
          {t('workbench.archiveLoading')}
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-auto thin-scrollbar">
          <table className="w-full border-collapse text-left text-[length:var(--fs-xs)]">
            <thead className="sticky top-0 z-10 bg-[var(--bg-subtle)] border-b border-[var(--border-hairline)]">
              <tr>
                <th className="px-3 py-1.5 font-medium text-[var(--text-primary)] border-r border-[var(--border-hairline)]">
                  {t('workbench.archivePath')}
                </th>
                <th className="px-3 py-1.5 font-medium text-[var(--text-primary)] border-r border-[var(--border-hairline)] text-right w-28">
                  {t('workbench.archiveOriginalSize')}
                </th>
                <th className="px-3 py-1.5 font-medium text-[var(--text-primary)] border-r border-[var(--border-hairline)] text-right w-28">
                  {t('workbench.archiveCompressedSize')}
                </th>
                <th className="px-3 py-1.5 font-medium text-[var(--text-primary)] w-40">
                  {t('workbench.archiveModified')}
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredEntries.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-3 py-8 text-center text-[var(--text-muted)]">
                    {t('workbench.archiveNoMatches')}
                  </td>
                </tr>
              ) : (
                filteredEntries.map((entry) => (
                  <tr
                    key={entry.name}
                    className="border-b border-[var(--border-hairline)] hover:bg-[var(--bg-subtle)]/40"
                  >
                    <td className="px-3 py-1 text-[var(--text-primary)] border-r border-[var(--border-hairline)] font-[family-name:var(--font-mono)]">
                      <span className="inline-flex items-center gap-1.5 min-w-0">
                        {entry.isDirectory ? (
                          <Folder className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                        ) : (
                          <File className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                        )}
                        <span className="truncate">{entry.name}</span>
                      </span>
                    </td>
                    <td className="px-3 py-1 text-[var(--text-secondary)] border-r border-[var(--border-hairline)] text-right tabular-nums">
                      {entry.isDirectory ? '—' : formatBytes(entry.uncompressedBytes)}
                    </td>
                    <td className="px-3 py-1 text-[var(--text-secondary)] border-r border-[var(--border-hairline)] text-right tabular-nums">
                      {entry.isDirectory ? '—' : formatBytes(entry.compressedBytes)}
                    </td>
                    <td className="px-3 py-1 text-[var(--text-muted)] tabular-nums">
                      {entry.modifiedAt ? entry.modifiedAt.slice(0, 19).replace('T', ' ') : '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
