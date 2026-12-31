import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { MaintenanceCluster, MemoryPromotionCandidate, TurnMemoryActivityRecord } from '@shared/contracts';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { memoryGovernance, memorySubscribe } from '@renderer/services/host-bridge';

interface Summary {
  candidates: MemoryPromotionCandidate[];
  clusters: MaintenanceCluster[];
  undoable: { id: string; createdAt: string }[];
}

export function useMemoryGovernance(projectId: string | null, turnId?: string, _activity?: TurnMemoryActivityRecord) {
  const [snapshot, setSnapshot] = useState<Summary & { projectId: string | null }>();
  const [read, setRead] = useState('');
  const version = useRef(0);
  const refresh = useCallback(async () => {
    if (!turnId) return;
    const request = ++version.current;
    try {
      const [candidates, { clusters, undoable = [] }] = await Promise.all([
        memoryGovernance('memoryListPromotionCandidates')({ projectId }),
        memoryGovernance('memoryPreviewMaintenance')({ projectId }),
      ]);
      if (request === version.current) setSnapshot({ candidates, clusters, undoable, projectId });
    } catch {
      // 旧宿主未提供治理接口，保留原来的回复记忆入口。
    }
  }, [projectId, turnId]);
  useEffect(() => {
    void refresh();
    const unsubscribe = memorySubscribe(e => { if (e.type === 'entry.changed') void refresh(); });
    return () => { version.current++; unsubscribe(); };
  }, [refresh]);
  const signature = snapshot ? [...snapshot.candidates.map(c => c.memoryId), ...snapshot.clusters.map(c => c.id)].join('|') : '';
  const sigRef = useRef(signature);
  sigRef.current = signature;
  const markRead = useCallback(() => setRead(sigRef.current), []);
  if (!turnId || snapshot?.projectId !== projectId) return {};
  if (!signature && !snapshot.undoable.length) return {};
  return {
    extraMemoryTurnId: turnId,
    hasExtraMemoryUnread: !!signature && read !== signature,
    onReadExtraMemory: markRead,
    extraMemorySections: <MemoryGovernanceSections key={projectId} {...snapshot} signature={signature}
      onRead={markRead} refresh={refresh} />,
  };
}

export function MemoryGovernanceSections({ candidates, clusters, projectId, signature, undoable, refresh, onRead }:
  Summary & { projectId: string | null; signature: string;
    refresh: () => Promise<void>; onRead: () => void }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [undone, setUndone] = useState(false);
  // 弹层打开时本组件才挂载：打开即清除未读，打开期间整理/撤销导致的内容变化不再冒红点。
  useEffect(() => { onRead(); }, [signature, onRead]);
  const duplicates = clusters.filter(c => c.kind === 'duplicate');
  const toggle = (key: string) => {
    onRead();
    setExpanded(expanded === key ? undefined : key);
  };
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(false);
    // 开始新操作时先清掉上一次“已撤销”成功条，避免失败后与失败提示同屏误导。
    setUndone(false);
    try {
      await action();
      setExpanded(undefined);
      await refresh();
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };
  return <section className="space-y-2 border-t border-[var(--border-hairline)] pt-2 break-words first:border-t-0 first:pt-0">
    {!!candidates.length && <h3 className="font-medium">{t('team.memoryGov.suggest')}</h3>}
    {candidates.map(({ memoryId, title, hitCount, mergedCount, drafts }) =>
      <div key={memoryId} className="space-y-1.5">
        <button type="button" className="w-full rounded-[var(--radius-control)] p-1.5 text-left hover:bg-[var(--bg-hover)] focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]"
          aria-expanded={expanded === memoryId}
          onClick={() => toggle(memoryId)}>{title}</button>
        {expanded === memoryId && <div className="space-y-2 px-1.5 pb-1">
          <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('team.memoryGov.basis', { hits: hitCount, merged: mergedCount })}</p>
          {drafts.map(d => <div key={d.kind} className="space-y-1">
            <p className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{d.description}</p>
            <p className="whitespace-pre-wrap text-[length:var(--fs-xs)]">{d.body}</p>
            <Button size="sm" disabled={busy} onClick={() => void run(() =>
              memoryGovernance('memoryPromote')({ memoryId, kind: d.kind }))}>{t(`team.memoryGov.${d.kind}`)}</Button>
          </div>)}
          <div className="pt-0.5">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() =>
              memoryGovernance('memoryDismissPromotion')({ memoryId }))}>{t('team.memoryGov.dismiss')}</Button>
          </div>
        </div>}
      </div>)}
    {!!clusters.length && <div className="space-y-1.5 border-t border-[var(--border-hairline)] pt-2">
      <button type="button" className="w-full rounded-[var(--radius-control)] p-1.5 text-left hover:bg-[var(--bg-hover)] focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]"
        aria-expanded={expanded === 'batch'}
        onClick={() => toggle('batch')}>
        <span className="block font-medium">{t('team.memoryGov.maintenance')}</span>
        <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('team.memoryGov.counts',
          { duplicates: duplicates.length, conflicts: clusters.length - duplicates.length })}</span>
      </button>
      {expanded === 'batch' && <div className="space-y-2 px-1.5 pb-1">
        {clusters.map(c => <div key={c.id} className="min-w-0 space-y-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-2 text-[length:var(--fs-xs)] [overflow-wrap:anywhere]">
          <strong className="block">{t(`team.memoryGov.${c.kind}`)} · {t(`team.replyMemory.${c.scope}`)}</strong>
          {c.entries.map(e => <p key={e.id} className="text-[var(--text-secondary)]">{e.title} · {e.summary} {e.triggerCondition}</p>)}
          {c.kind === 'duplicate' && <p className="whitespace-pre-wrap">→ {c.recommendedTitle} · {c.recommendedSummary}</p>}
        </div>)}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {!!duplicates.length && <Button size="sm" disabled={busy} onClick={() => void run(async () => {
            await memoryGovernance('memoryApplyMaintenanceBatch')({
              projectId, clusterIds: duplicates.map(c => c.id),
            });
            setUndone(false);
          })}>{t('team.memoryGov.apply')}</Button>}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setExpanded(undefined)}>{t('team.memoryGov.later')}</Button>
        </div>
      </div>}
    </div>}
    {undoable.map(({ id, createdAt }) => {
      const when = new Date(createdAt).toLocaleString();
      return <div key={id} className="flex flex-wrap items-center justify-between gap-2">
        <time dateTime={createdAt} className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{when}</time>
        <Button size="sm" variant="secondary" disabled={busy} aria-label={t('team.memoryGov.undo') + ' ' + when}
          onClick={() => void run(async () => {
            await memoryGovernance('memoryUndoMaintenanceBatch')({ receiptId: id, projectId });
            setUndone(true);
          })}>{t('team.memoryGov.undo')}</Button>
      </div>;
    })}
    {undone && <p role="status" className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('team.memoryGov.undone')}</p>}
    {failed && <p role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{t('team.replyMemory.failed')}</p>}
  </section>;
}
