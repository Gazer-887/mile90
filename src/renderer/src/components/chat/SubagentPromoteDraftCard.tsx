import { useI18n } from '@renderer/i18n';
import { t } from '@shared/i18n/index.js';
import React, { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Loader2, Sparkles, X } from 'lucide-react';
import type {
  SubagentProfile,
  SubagentPromoteDraft,
  SubagentRunRecord,
  SubagentScope,
} from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';

export interface SubagentPromoteDraftCardProps {
  runId: string;
  initialDraft?: SubagentPromoteDraft | null;
  onPromoted?: (result: { profile: SubagentProfile; run: SubagentRunRecord }) => void;
  onCancel?: () => void;
}

/**
 * 校验升格草稿必填项。
 * 英文标识为选填项，留空时在提交阶段自动安全生成，不再阻塞用户保存。
 */
export function validatePromoteDraft(draft: SubagentPromoteDraft): string | null {
  if (!draft.name.trim()) return t('chat.subagentPromoteNameRequired');
  if (!draft.description.trim()) return t('chat.subagentPromoteDescriptionRequired');
  return null;
}

/** 根据名称或运行编号生成安全的纯 ASCII 小写标识作为兜底。 */
function buildFallbackIdentifier(name: string, runId: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (ascii.length >= 2) return ascii.slice(0, 40);
  const runSuffix = runId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(-6);
  return `agent-${runSuffix || 'custom'}`;
}

export function normalizePromoteDraft(draft: SubagentPromoteDraft): SubagentPromoteDraft {
  const trimmedName = draft.name.trim();
  const trimmedSlug = draft.slug.trim();
  return {
    ...draft,
    name: trimmedName,
    slug: trimmedSlug || buildFallbackIdentifier(trimmedName, draft.runId),
    description: draft.description.trim(),
    systemPrompt: draft.systemPrompt.trim(),
  };
}

interface SegmentedOption<T extends string | boolean> {
  value: T;
  label: string;
}

function SegmentedToggle<T extends string | boolean>({
  ariaLabel,
  value,
  options,
  onChange,
}: {
  ariaLabel: string;
  value: T;
  options: readonly [SegmentedOption<T>, SegmentedOption<T>];
  onChange: (next: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex shrink-0 items-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5"
    >
      {options.map((item) => {
        const active = value === item.value;
        return (
          <button
            key={String(item.value)}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(item.value)}
            className={[
              'cursor-pointer rounded-[var(--radius-tag)] px-2 py-1 text-[length:var(--fs-count)] font-medium transition-[background-color,color] duration-[var(--duration-micro)]',
              active
                ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            ].join(' ')}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

export const SubagentPromoteDraftCard: React.FC<SubagentPromoteDraftCardProps> = ({
  runId,
  initialDraft = null,
  onPromoted,
  onCancel,
}) => {
  useI18n();
  const [draft, setDraft] = useState<SubagentPromoteDraft | null>(initialDraft);
  const [loading, setLoading] = useState(!initialDraft);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [promptOpen, setPromptOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  useEffect(() => {
    if (initialDraft) {
      setDraft(initialDraft);
      setLoading(false);
      setError(null);
      return undefined;
    }
    let cancelled = false;
    const bridge = getBridgeOrNull();
    if (!bridge?.subagentBuildPromoteDraft) {
      setError(t('chat.subagentPromoteDraftUnavailable'));
      setLoading(false);
      return undefined;
    }
    setLoading(true);
    setError(null);
    void bridge
      .subagentBuildPromoteDraft(runId)
      .then((built) => {
        if (cancelled) return;
        setDraft(built);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : t('chat.subagentPromoteDraftFailed'));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runId, initialDraft]);

  const handleConfirm = async () => {
    if (!draft || submitting) return;
    const validation = validatePromoteDraft(draft);
    if (validation) {
      setError(validation);
      return;
    }
    const bridge = getBridgeOrNull();
    if (!bridge?.subagentPromoteRun) {
      setError(t('chat.subagentPromoteConfirmUnavailable'));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await bridge.subagentPromoteRun(normalizePromoteDraft(draft));
      onPromoted?.(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('chat.subagentPromoteConfirmFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div
        data-subagent-promote-draft={runId}
        className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]"
      >
        <div className="inline-flex items-center gap-2">
          <Loader2 className="icon-14 animate-spin text-[var(--status-ask)]" aria-hidden="true" />
          <span>{t('chat.subagentPromoteDraftLoading')}</span>
        </div>
      </div>
    );
  }

  if (!draft) {
    return (
      <div
        data-subagent-promote-draft={runId}
        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--status-danger)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]"
      >
        <span className="min-w-0 flex-1 break-words">{error ?? t('chat.subagentPromoteDraftEmpty')}</span>
        {onCancel ? (
          <Button size="sm" variant="ghost" onClick={onCancel}>
            {t('team.cancel')}
          </Button>
        ) : null}
      </div>
    );
  }

  // 形态（独立/入队）已由调用入口决定，卡片不再提供该开关。

  return (
    <div
      data-subagent-promote-draft={runId}
      className="space-y-3 rounded-[var(--radius-panel)] border border-[var(--border-strong)] bg-[var(--bg-island)] p-3.5 text-[length:var(--fs-xs)]"
    >
      {/* 第 1 行：通用名 + 保存级别两态分段控件 */}
      <div className="flex flex-wrap items-center gap-2" data-promote-line="1">
        <Sparkles className="icon-14 shrink-0 text-[var(--status-ask)]" aria-hidden="true" />
        <input
          value={draft.name}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          aria-label={t('chat.subagentPromoteName')}
          placeholder={t('chat.subagentPromoteNameExample')}
          className="min-h-[30px] min-w-[160px] flex-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none"
        />
        <SegmentedToggle<SubagentScope>
          ariaLabel={t('chat.subagentPromoteScope')}
          value={draft.scope}
          options={[
            { value: 'project', label: t('chat.subagentPromoteProject') },
            { value: 'global', label: t('chat.subagentPromoteGlobal') },
          ]}
          onChange={(scope) => setDraft({ ...draft, scope })}
        />
      </div>

      {/* 第 2 行：一句话职责（多行舒展输入） */}
      <div className="space-y-1" data-promote-line="2">
        <label className="block text-[length:var(--fs-count)] font-medium text-[var(--text-secondary)]">
          {t('chat.subagentPromoteDescription')}
        </label>
        <textarea
          rows={2}
          value={draft.description}
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
          aria-label={t('chat.subagentPromoteDescription')}
          placeholder={t('chat.subagentPromoteDescriptionExample')}
          className="thin-scrollbar w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none"
        />
      </div>

      {/* 可折叠：角色指令（默认收起，点开可查看与微调多行指令） */}
      <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
        <button
          type="button"
          aria-expanded={promptOpen}
          onClick={() => setPromptOpen((prev) => !prev)}
          className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left text-[length:var(--fs-count)] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          {promptOpen ? (
            <ChevronDown className="icon-12 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          ) : (
            <ChevronRight className="icon-12 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          )}
          <span>{t('chat.subagentPromotePrompt')}</span>
          <span className="ml-auto text-[var(--text-muted)]">
            {promptOpen ? t('chat.subagentPromoteCollapse') : t('chat.subagentPromoteShowPrompt')}
          </span>
        </button>
        {promptOpen ? (
          <div className="border-t border-[var(--border-hairline)] p-2">
            <textarea
              rows={4}
              value={draft.systemPrompt}
              onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })}
              aria-label={t('chat.subagentPromotePrompt')}
              placeholder={t('chat.subagentPromotePromptExample')}
              className="thin-scrollbar w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-2.5 py-1.5 text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none"
            />
          </div>
        ) : null}
      </div>

      {/* 可折叠：高级设置（英文标识选填，留空自动生成） */}
      <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
        <button
          type="button"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left text-[length:var(--fs-count)] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          {advancedOpen ? (
            <ChevronDown className="icon-12 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          ) : (
            <ChevronRight className="icon-12 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          )}
          <span>{t('chat.subagentPromoteAdvanced')}</span>
          <span className="ml-auto text-[var(--text-muted)]">
            {draft.slug.trim() ? `@${draft.slug.trim()}` : t('chat.subagentPromoteOptional')}
          </span>
        </button>
        {advancedOpen ? (
          <div className="space-y-1 border-t border-[var(--border-hairline)] p-2">
            <label className="block text-[length:var(--fs-count)] text-[var(--text-secondary)]">
              {t('chat.subagentPromoteSlug')}
            </label>
            <input
              value={draft.slug}
              onChange={(e) => setDraft({ ...draft, slug: e.target.value })}
              aria-label={t('chat.subagentPromoteSlug')}
              placeholder={t('chat.subagentPromoteSlugExample')}
              className="min-h-[28px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-2.5 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none"
            />
          </div>
        ) : null}
      </div>

      {/* 第 3 行：权限与派活两态分段控件 + [取消] [确认升格] */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5" data-promote-line="3">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedToggle<boolean>
            ariaLabel={t('chat.subagentPromotePermissions')}
            value={draft.enableWrite}
            options={[
              { value: false, label: t('chat.subagentPromoteReadOnly') },
              { value: true, label: t('chat.subagentPromoteFileWrite') },
            ]}
            onChange={(enableWrite) => setDraft({ ...draft, enableWrite })}
          />
          <SegmentedToggle<boolean>
            ariaLabel={t('chat.subagentPromoteAssignment')}
            value={draft.autoMatch}
            options={[
              { value: true, label: t('chat.subagentPromoteAutoMatch') },
              { value: false, label: t('chat.subagentPromoteMentionOnly') },
            ]}
            onChange={(autoMatch) => setDraft({ ...draft, autoMatch })}
          />
          {/* 「独立专员 / 自动入队」开关已随多队模型退场：入队由入口决定（@ 单人 / 选队协作），
              档案本身不再带形态。这里保留开关只会让用户以为选择生效，实际会被强制改成独立。 */}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {onCancel ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={submitting}
              leftIcon={<X className="icon-12" aria-hidden="true" />}
              onClick={onCancel}
            >
              {t('team.cancel')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="primary"
            loading={submitting}
            leftIcon={<Check className="icon-12" aria-hidden="true" />}
            onClick={() => void handleConfirm()}
          >
            {t('chat.subagentPromoteConfirm')}
          </Button>
        </div>
      </div>

      {error ? (
        <div className="text-[length:var(--fs-count)] text-[var(--status-danger)]">{error}</div>
      ) : null}
    </div>
  );
};
