import React from 'react';
import type { FileChange } from '@shared/contracts';
import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import type { TimelinePreview } from './TimelineList';

interface DeliveredFile {
  path: string;
  latest: FileChange;
  addedLines: number | null;
  removedLines: number | null;
  editCount: number;
}

function sumLines(a: number | null, b: number | null) {
  return b === null ? a : (a ?? 0) + b;
}

export function summarizeDeliveredFiles(fileChanges: readonly FileChange[]) {
  const files = new Map<string, DeliveredFile>();
  for (const change of fileChanges) {
    const previous = files.get(change.path);
    files.set(change.path, {
      path: change.path,
      latest: previous && previous.latest.createdAt > change.createdAt ? previous.latest : change,
      editCount: (previous?.editCount ?? 0) + 1,
      addedLines: sumLines(previous?.addedLines ?? null, change.addedLines),
      removedLines: sumLines(previous?.removedLines ?? null, change.removedLines),
    });
  }
  return [...files.values()];
}

function LineDelta({ added, removed }: { added: number | null; removed: number | null }) {
  return (
    <>
      {added !== null ? <span className="text-[var(--diff-add)]">+{added}</span> : null}
      {added !== null && removed !== null ? ' ' : null}
      {removed !== null ? <span className="text-[var(--diff-del)]">-{removed}</span> : null}
    </>
  );
}

const row = 'flex w-full items-center gap-2 px-3 py-2 text-left cursor-pointer hover:bg-[var(--bg-subtle)]';

export function TurnDeliveryCard({ turnId, fileChanges, previews, readyEntries, onOpenFileDiff, onOpenWorkbenchPreview }: {
  turnId: string;
  fileChanges: readonly FileChange[];
  previews: readonly TimelinePreview[];
  readyEntries?: ReadonlySet<string>;
  onOpenFileDiff: (change: FileChange) => void;
  onOpenWorkbenchPreview?: (preview: TimelinePreview) => void;
}) {
  useI18n();
  const files = summarizeDeliveredFiles(fileChanges);
  if (!files.length && !previews.length) return null;
  const totalAdded = files.reduce<number | null>((n, file) => sumLines(n, file.addedLines), null);
  const totalRemoved = files.reduce<number | null>((n, file) => sumLines(n, file.removedLines), null);
  const hasTotals = totalAdded !== null || totalRemoved !== null;
  return (
    <section aria-label={t('team.deliveryTitle')} className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
      <h4 className="flex flex-wrap items-center gap-2 px-3 py-2">
        <strong>{t('team.deliveryTitle')}</strong>
        {files.length ? t('team.deliveryFiles', { count: files.length }) : t('team.deliveryPreviews', { count: previews.length })}
        {hasTotals && <span className="tabular-nums">· <LineDelta added={totalAdded} removed={totalRemoved} /></span>}
      </h4>
      {files.map(item => {
        const split = Math.max(item.path.lastIndexOf('/'), item.path.lastIndexOf('\\')) + 1;
        return (
          <button key={item.path} type="button" className={row} title={item.path} onClick={() => onOpenFileDiff(item.latest)}>
            <span className="truncate font-medium text-[var(--text-primary)]">{item.path.slice(split)}</span>
            <span className="flex-1 truncate text-[var(--text-muted)]">{item.path.slice(0, split)}</span>
            {item.editCount > 1 && <span className="shrink-0">{t('team.deliveryEdits', { count: item.editCount })}</span>}
            <span className="shrink-0 tabular-nums"><LineDelta added={item.addedLines} removed={item.removedLines} /></span>
          </button>
        );
      })}
      {onOpenWorkbenchPreview && previews.map(preview => (
        <button key={preview.target} type="button" title={preview.target} onClick={() => onOpenWorkbenchPreview(preview)}
          className={row + (readyEntries?.has(turnId + ':preview:' + preview.target) ? ' output-artifact-ready' : '')}>
          <span className="shrink-0">{t('team.deliveryPreview')}</span>
          <span className="truncate">{preview.target}</span>
        </button>
      ))}
    </section>
  );
}
