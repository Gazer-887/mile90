import { useI18n } from '@renderer/i18n';
import { useCallback, useState } from 'react';
import { Sparkles, Upload } from 'lucide-react';
import type { Project } from '@shared/contracts';
import { Button } from '@renderer/components/ui/Button';
import {
  getBridgeOrNull,
  memoryClassifyImport,
  memoryListEntries,
  memoryListProfiles,
  memorySaveEntry,
  memorySaveProfile,
} from '@renderer/services/host-bridge';
import {
  buildImportPreview,
  buildImportSavePlan,
  type ImportItemOverride,
  type ImportPreview,
  type ImportTargetCategory,
  type ImportTargetScope,
} from '@shared/memory/import-parser';

export interface MemoryImportCardProps {
  projects?: readonly Project[];
  activeProjectId?: string | null;
  onImported?: () => void;
}

/** 宿主 `memoryClassifyImport` 单次输入上限（`ipc-schemas` 的 `.max(80)`）：超出必须分批，否则整批被拒。 */
const CLASSIFY_BATCH_SIZE = 80;

/** 按宿主单次上限切批：整份导入清单可能上千条，一次性提交会被入参校验直接拒掉。 */
export function chunkForClassify<T>(items: readonly T[], size: number = CLASSIFY_BATCH_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    chunks.push(items.slice(offset, offset + size));
  }
  return chunks;
}
/** 画像分页兜底上限：宿主返回的 total 异常时也不至于把渲染层挂死。 */
const PROFILE_PAGE_LIMIT = 50;

/**
 * 「从其他 AI 搬家」两步导入（R-07 / 3.0-R3-2）。
 *
 * 硬约束：
 * 1. 默认 100% 离线零 Token 规则预分类，绝不在读文件时自动调用模型；
 * 2. 「使用模型智能归类」为显式可选按钮，点击前明示消耗少量 Token；
 * 3. `profile`（个人偏好/画像）落库走 `memorySaveProfile`，其余落 `fact / playbook / episode`；
 * 4. 重复项默认不勾选，绝不静默覆盖既有记忆；`scope='project'` 缺 `projectId` 显式拦截。
 */
export function MemoryImportCard({
  projects = [],
  activeProjectId = null,
  onImported,
}: MemoryImportCardProps = {}) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [overrides, setOverrides] = useState<Record<string, ImportItemOverride>>({});
  const [fileName, setFileName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [classifying, setClassifying] = useState(false);
  const [classifyNotice, setClassifyNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<number | null>(null);

  const defaultProjectId = activeProjectId ?? projects[0]?.id ?? null;

  const reset = useCallback(() => {
    setPreview(null);
    setSelected(new Set());
    setOverrides({});
    setFileName(null);
    setClassifyNotice(null);
    setError(null);
    setDone(null);
  }, []);

  const chooseFile = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.memoryImportPick) {
      setError(t('settings.b.memoryImportCard.memoryImportIsUnavailableHere'));
      return;
    }
    setError(null);
    setClassifyNotice(null);
    setBusy(true);
    try {
      const file = await bridge.memoryImportPick();
      if (!file) return;
      if (file.candidates.length === 0) {
        setError(t('settings.b.memoryImportCard.thisFileContainsNoImportableContent'));
        return;
      }
      const existing: Array<{ title: string; body: string; scope: ImportTargetScope; projectId: string | null }> = [];
      for (let page = 1; ; page += 1) {
        const result = await memoryListEntries({ page, pageSize: 200, layer: 'all', scope: 'all', status: 'all' });
        if (!result.ok) throw new Error(result.message ?? t('settings.b.memoryImportCard.couldNotReadExistingMemories'));
        existing.push(
          ...result.data.items.map((entry) => ({
            title: entry.title,
            body: entry.body,
            scope: entry.scope,
            projectId: entry.projectId,
          })),
        );
        if (result.data.items.length === 0 || existing.length >= result.data.total) break;
      }
      // 画像与记忆条目一样要翻完所有页：只读首页会让第 201 条之后的重复偏好漏判。
      const existingProfiles: Array<{ label: string; value: string; scope: ImportTargetScope; projectId: string | null }> = [];
      for (let page = 1; page <= PROFILE_PAGE_LIMIT; page += 1) {
        const profRes = await memoryListProfiles({ page, pageSize: 200, scope: 'all' });
        // 读不到画像只放弃画像去重，不阻断导入。
        if (!profRes.ok) break;
        existingProfiles.push(
          ...profRes.data.items.map((p) => ({
            label: p.label,
            value: p.value,
            scope: p.scope,
            projectId: p.projectId,
          })),
        );
        if (profRes.data.items.length === 0 || existingProfiles.length >= profRes.data.total) break;
      }
      const dedupedCandidates = [
        ...new Map(file.candidates.map((candidate) => [candidate.key, candidate])).values(),
      ];
      const built = buildImportPreview(dedupedCandidates, existing, {
        defaultScope: 'global',
        existingProfiles,
      });
      setFileName(file.fileName);
      setPreview(built);
      setOverrides({});
      // 默认只勾选不重复的：重复项要用户自己点。
      setSelected(new Set(built.items.filter((entry) => !entry.duplicate).map((entry) => entry.candidate.key)));
      setDone(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [t]);

  const handleAiClassify = useCallback(async () => {
    if (!preview || preview.items.length === 0) return;
    setClassifying(true);
    setError(null);
    setClassifyNotice(null);
    try {
      // 宿主单次只收 80 条：大文件必须分批，否则整次调用会被入参校验直接拒掉。
      const pending = preview.items.map((item) => ({
        key: item.candidate.key,
        title: item.candidate.title,
        summary: item.candidate.summary,
      }));
      const classified: Array<{ key: string; category: ImportTargetCategory }> = [];
      let usedModel = false;
      let modelLabel: string | null = null;
      for (const batch of chunkForClassify(pending)) {
        const result = await memoryClassifyImport({ items: batch });
        if (!result.ok || !result.data) {
          throw new Error(result.message ?? t('settings.b.memoryImportCard.aiClassifyUnavailable'));
        }
        classified.push(...result.data.items);
        usedModel = usedModel || result.data.usedModel;
        modelLabel = modelLabel ?? result.data.modelLabel;
      }
      if (!usedModel) {
        setClassifyNotice(t('settings.b.memoryImportCard.aiClassifyFallbackOffline'));
        return;
      }
      setOverrides((prev) => {
        const next = { ...prev };
        for (const row of classified) {
          next[row.key] = { ...next[row.key], category: row.category };
        }
        return next;
      });
      setClassifyNotice(
        t('settings.b.memoryImportCard.aiClassifyDone', {
          count: classified.length,
          model: modelLabel ?? '',
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setClassifying(false);
    }
  }, [preview, t]);

  const updateItemOverride = useCallback((key: string, patch: Partial<ImportItemOverride>) => {
    setOverrides((prev) => ({
      ...prev,
      [key]: { ...prev[key], ...patch },
    }));
  }, []);

  const applyBatchCategory = useCallback(
    (category: ImportTargetCategory) => {
      if (!preview) return;
      setOverrides((prev) => {
        const next = { ...prev };
        for (const key of selected) {
          next[key] = { ...next[key], category };
        }
        return next;
      });
    },
    [preview, selected],
  );

  const applyBatchScope = useCallback(
    (scope: ImportTargetScope) => {
      if (!preview) return;
      const projectId = scope === 'project' ? defaultProjectId : null;
      setOverrides((prev) => {
        const next = { ...prev };
        for (const key of selected) {
          next[key] = { ...next[key], scope, projectId };
        }
        return next;
      });
    },
    [defaultProjectId, preview, selected],
  );

  const confirmImport = useCallback(async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    let saved = 0;
    const remaining = new Set(selected);
    try {
      const plan = buildImportSavePlan(preview.items, [...remaining], overrides);
      for (const { key, input } of plan.profiles) {
        const result = await memorySaveProfile(input);
        if (!result.ok) throw new Error(result.message ?? t('settings.b.memoryImportCard.couldNotSaveMemories'));
        remaining.delete(key);
        saved += 1;
      }
      for (const { key, input } of plan.entries) {
        const result = await memorySaveEntry(input);
        if (!result.ok) throw new Error(result.message ?? t('settings.b.memoryImportCard.couldNotSaveMemories'));
        remaining.delete(key);
        saved += 1;
      }
      setDone(saved);
      setPreview(null);
      setSelected(new Set());
      setOverrides({});
      setClassifyNotice(null);
      onImported?.();
    } catch (err) {
      setDone(saved > 0 ? saved : null);
      setSelected(remaining);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [onImported, overrides, preview, selected, t]);

  const toggle = useCallback((key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5 space-y-3">
      <div className="space-y-1">
        <h3 className="m-0 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
          {t('settings.b.memoryImportCard.importFromAnotherAiApp')}
        </h3>
        <p className="m-0 text-[length:var(--fs-xs)] leading-relaxed text-[var(--text-muted)]">
          {t('settings.b.memoryImportCard.importAChatgptOrClaudeExportOr')}
        </p>
      </div>

      {error ? (
        <p role="alert" className="m-0 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {error}
        </p>
      ) : null}
      {classifyNotice ? (
        <p role="status" className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {classifyNotice}
        </p>
      ) : null}
      {done !== null ? (
        <p role="status" className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('settings.b.memoryImportCard.importedCount', { count: done })}
        </p>
      ) : null}

      {preview ? (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {t('settings.b.memoryImportCard.previewCounts', {
                name: fileName ?? '',
                count: preview.items.length,
                duplicates: preview.duplicateCount,
              })}
            </p>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || classifying}
              loading={classifying}
              leftIcon={<Sparkles className="icon-12" aria-hidden="true" />}
              onClick={() => void handleAiClassify()}
            >
              {classifying
                ? t('settings.b.memoryImportCard.aiClassifying')
                : t('settings.b.memoryImportCard.aiClassifyButton')}
            </Button>
          </div>
          <p className="m-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {t('settings.b.memoryImportCard.aiClassifyCostHint')}
          </p>

          <div className="flex flex-wrap items-center gap-2 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
            <span>{t('settings.b.memoryImportCard.batchAssignLabel')}</span>
            <select
              aria-label={t('settings.b.memoryImportCard.batchCategoryAria')}
              defaultValue=""
              disabled={busy || selected.size === 0}
              onChange={(event) => {
                const value = event.target.value as ImportTargetCategory | '';
                if (value) applyBatchCategory(value);
                event.target.value = '';
              }}
              className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-primary)]"
            >
              <option value="">{t('settings.b.memoryImportCard.batchCategoryPlaceholder')}</option>
              <option value="profile">{t('settings.b.memoryImportCard.categoryProfile')}</option>
              <option value="fact">{t('settings.b.memoryImportCard.categoryFact')}</option>
              <option value="playbook">{t('settings.b.memoryImportCard.categoryPlaybook')}</option>
              <option value="episode">{t('settings.b.memoryImportCard.categoryEpisode')}</option>
            </select>
            <select
              aria-label={t('settings.b.memoryImportCard.batchScopeAria')}
              defaultValue=""
              disabled={busy || selected.size === 0}
              onChange={(event) => {
                const value = event.target.value as ImportTargetScope | '';
                if (value) applyBatchScope(value);
                event.target.value = '';
              }}
              className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-primary)]"
            >
              <option value="">{t('settings.b.memoryImportCard.batchScopePlaceholder')}</option>
              <option value="global">{t('settings.b.memoryImportCard.scopeGlobal')}</option>
              {projects.length > 0 ? (
                <option value="project">{t('settings.b.memoryImportCard.scopeProject')}</option>
              ) : null}
            </select>
          </div>

          <div className="max-h-64 space-y-1.5 overflow-y-auto thin-scrollbar">
            {preview.items.map((item, index) => {
              const patch = overrides[item.candidate.key];
              const category = patch?.category ?? item.suggestedCategory;
              const scope = patch?.scope ?? item.suggestedScope;
              const projectId = scope === 'project' ? (patch?.projectId ?? defaultProjectId ?? '') : '';
              return (
                <div
                  key={`${item.candidate.key}:${index}`}
                  className="flex flex-wrap items-start gap-2 rounded-[var(--radius-control)] px-2 py-1.5 hover:bg-[var(--bg-hover)]"
                >
                  <input
                    type="checkbox"
                    className="mt-1 shrink-0"
                    disabled={busy}
                    checked={selected.has(item.candidate.key)}
                    onChange={() => toggle(item.candidate.key)}
                  />
                  <div className="min-w-0 flex-1">
                    <span className="block truncate text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                      {item.candidate.title}
                    </span>
                    {item.duplicate ? (
                      <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                        {t('settings.b.memoryImportCard.duplicateEntry', { name: item.duplicateOf ?? '' })}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    <select
                      aria-label={t('settings.b.memoryImportCard.itemCategoryAria', { title: item.candidate.title })}
                      disabled={busy}
                      value={category}
                      onChange={(event) =>
                        updateItemOverride(item.candidate.key, {
                          category: event.target.value as ImportTargetCategory,
                        })
                      }
                      className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
                    >
                      <option value="profile">{t('settings.b.memoryImportCard.categoryProfile')}</option>
                      <option value="fact">{t('settings.b.memoryImportCard.categoryFact')}</option>
                      <option value="playbook">{t('settings.b.memoryImportCard.categoryPlaybook')}</option>
                      <option value="episode">{t('settings.b.memoryImportCard.categoryEpisode')}</option>
                    </select>
                    <select
                      aria-label={t('settings.b.memoryImportCard.itemScopeAria', { title: item.candidate.title })}
                      disabled={busy}
                      value={scope}
                      onChange={(event) => {
                        const nextScope = event.target.value as ImportTargetScope;
                        updateItemOverride(item.candidate.key, {
                          scope: nextScope,
                          projectId: nextScope === 'project' ? (projectId || defaultProjectId) : null,
                        });
                      }}
                      className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
                    >
                      <option value="global">{t('settings.b.memoryImportCard.scopeGlobal')}</option>
                      <option value="project">{t('settings.b.memoryImportCard.scopeProject')}</option>
                    </select>
                    {scope === 'project' ? (
                      <select
                        aria-label={t('settings.b.memoryImportCard.itemProjectAria', { title: item.candidate.title })}
                        disabled={busy || projects.length === 0}
                        value={projectId}
                        onChange={(event) =>
                          updateItemOverride(item.candidate.key, {
                            scope: 'project',
                            projectId: event.target.value || null,
                          })
                        }
                        className="max-w-[140px] truncate rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
                      >
                        <option value="">{t('settings.b.memoryImportCard.chooseProjectPlaceholder')}</option>
                        {projects.map((proj) => (
                          <option key={proj.id} value={proj.id}>
                            {proj.name}
                          </option>
                        ))}
                      </select>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="flex items-center justify-end gap-1.5">
            <Button variant="ghost" size="sm" disabled={busy || classifying} onClick={reset}>
              {t('settings.b.memoryImportCard.cancel')}
            </Button>
            <Button size="sm" disabled={busy || classifying || selected.size === 0} onClick={() => void confirmImport()}>
              {t('settings.b.memoryImportCard.importSelectedCount', { count: selected.size })}
            </Button>
          </div>
        </div>
      ) : (
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void chooseFile()}
          leftIcon={<Upload className="icon-14" aria-hidden="true" />}
        >
          {busy ? t('settings.b.memoryImportCard.reading') : t('settings.b.memoryImportCard.chooseFile')}
        </Button>
      )}
    </div>
  );
}
