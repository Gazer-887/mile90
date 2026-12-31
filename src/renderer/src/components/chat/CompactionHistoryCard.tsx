import React, { useState } from 'react';
import type { CompactHistoryRecord, CompactionStatus, Message, Turn } from '@shared/contracts';
import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';

export function mapCompactionHistorySlots(
  turns: readonly Pick<Turn, 'id'>[],
  messages: readonly Pick<Message, 'turnId' | 'seq'>[],
  history: readonly CompactHistoryRecord[],
) {
  const beforeFirst: CompactHistoryRecord[] = [];
  const afterTurnIndex = new Map<number, CompactHistoryRecord[]>();
  if (!history.length) return { beforeFirst, afterTurnIndex };
  const index = new Map(turns.map((turn, i) => [turn.id, i]));
  // 常规写入按会话递增。恢复时补写的轮内序号可能重复，同号只认最早的轮次。
  const owners = new Map<number, number>();
  for (const message of messages) {
    const i = index.get(message.turnId);
    if (i !== undefined) owners.set(message.seq, Math.min(i, owners.get(message.seq) ?? i));
  }
  for (const record of history) {
    let last = -1;
    for (const [seq, i] of owners) {
      if (seq <= record.compactedBeforeSeq) last = Math.max(last, i);
    }
    if (last < 0) beforeFirst.push(record);
    else afterTurnIndex.set(last, [...(afterTurnIndex.get(last) ?? []), record]);
  }
  return { beforeFirst, afterTurnIndex };
}

export function CompactionHistoryCard({ record }: { record: CompactHistoryRecord }) {
  const { locale } = useI18n();
  const [open, setOpen] = useState(false);
  const date = new Date(record.compactedAt);
  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
      <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
        className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left cursor-pointer hover:bg-[var(--bg-hover)]">
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
        <strong>{record.trigger === 'manual' ? t('chat.compactManualLabel') : t('chat.compactAutoLabel')}</strong>
        <span>{t('chat.compactApplied')}</span>
        <span>{t('chat.compactCounts', { dropped: record.droppedCount, kept: record.keptCount })}</span>
        {Number.isFinite(date.getTime()) && (
          <time dateTime={record.compactedAt} title={date.toLocaleString(locale)} className="ml-auto text-[var(--text-muted)]">
            {date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
          </time>
        )}
      </button>
      {open && (
        <div className="space-y-2 px-3 pb-3 [overflow-wrap:anywhere]">
          {record.focus && <p>{t('chat.compactPriority', { focus: record.focus })}</p>}
          <div className="max-h-64 overflow-y-auto thin-scrollbar select-text whitespace-pre-wrap text-[var(--text-primary)]">{record.summary}</div>
          <p>{t('chat.compactRange', { seq: record.compactedBeforeSeq })}</p>
        </div>
      )}
    </section>
  );
}

export function CompactionRunningCard({ compacting }: { compacting: NonNullable<CompactionStatus['compacting']> }) {
  return (
    <div role="status" className="px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
      {compacting.trigger === 'manual' ? t('chat.compactRunningManual') : t('chat.compactRunningAuto')}
    </div>
  );
}
