import { t as translateSetting, translate, type TranslationKey } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type {
  PagedResult,
  Project,
  UserProfileCategory,
  UserProfileItem,
  UserProfileScope,
} from '@shared/contracts';
import {
  hasMemoryHost,
  memoryDeleteProfile,
  memoryListProfiles,
  memoryRollbackProfile,
  memorySaveProfile,
  memorySubscribe,
  memoryToggleProfile,
} from '@renderer/services/host-bridge';
import { PaneSwitch } from './PaneSwitch';
import { Button } from '@renderer/components/ui/Button';
import {
  ProjectScopePicker,
  type ProjectScopeSelection,
} from '@renderer/components/settings/ProjectScopePicker';
import { formatRelativeTime } from '@renderer/utils/format';

const ISLAND_CARD =
  'rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5';
const FIELD_INPUT =
  'min-h-[32px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none';
const FIELD_TEXTAREA =
  'w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[length:var(--fs-sm)] text-[var(--text-primary)] leading-[var(--lh-base)] focus:border-[var(--focus-ring)] focus:outline-none thin-scrollbar';
const BADGE_TAG =
  'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-muted)]';
const SECTION_TITLE =
  'text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]';

export const PROFILE_PAGE_SIZE = 10;
const PROFILE_FETCH_PAGE_SIZE = 100;

export type ProfileCategoryFilter = UserProfileCategory | 'all';
export type ProfileScopeFilter = UserProfileScope | 'all';

export const PROFILE_CATEGORY_LABELS: Record<UserProfileCategory, string> = {
  get identity() { return translateSetting('settings.b.personalProfileSettingsPane.nameAndIdentity'); },
  get tone() { return translateSetting('settings.b.personalProfileSettingsPane.tone'); },
  get workflow() { return translateSetting('settings.b.personalProfileSettingsPane.workHabits'); },
  get taboo() { return translateSetting('settings.b.personalProfileSettingsPane.boundaries'); },
  get companion() { return translateSetting('settings.b.personalProfileSettingsPane.companionAndTone'); },
};

interface ProfilePreset {
  key: string;
  labelKey: Extract<TranslationKey, `settings.b.personalProfileSettingsPane.presetLabel.${string}`>;
  descriptionKey: Extract<TranslationKey, `settings.b.personalProfileSettingsPane.presetValue.${string}`>;
  value: string;
}

const IDENTITY_PRESETS: readonly ProfilePreset[] = [
  { key: 'preset_identity_zh_cn', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.conversationLanguage', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.conversationLanguage', value: '默认简体中文交流' },
  { key: 'preset_identity_partner', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.workingRelationship', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.workingRelationship', value: '技术合伙人平视沟通' },
];

const TONE_PRESETS: readonly ProfilePreset[] = [
  { key: 'preset_tone_conclusion_first', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.answerFirst', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.answerFirst', value: '结论先行，先答案后展开' },
  { key: 'preset_tone_concise', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.directAndConcise', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.directAndConcise', value: '直爽精炼，少废话' },
  { key: 'preset_tone_patient', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.warmAndPatient', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.warmAndPatient', value: '温和耐心，循序解释' },
  { key: 'preset_tone_plain', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.plainLanguage', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.plainLanguage', value: '用人话解释，少堆术语' },
  { key: 'preset_tone_tradeoffs', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.letMeDecideTradeOffs', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.letMeDecideTradeOffs', value: '关键取舍列利弊给我拍板' },
];

const WORKFLOW_PRESETS: readonly ProfilePreset[] = [
  { key: 'preset_workflow_plan_first', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.explainBeforeEditing', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.explainBeforeEditing', value: '改动前先说明方案与影响面' },
  { key: 'preset_workflow_small_steps', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.verifyInSmallSteps', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.verifyInSmallSteps', value: '小步验证，跑通再推进' },
  { key: 'preset_workflow_facts_first', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.factsFirst', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.factsFirst', value: '先查代码与事实，再问决策' },
  { key: 'preset_workflow_confirm_destructive', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.confirmRiskyChanges', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.confirmRiskyChanges', value: '涉及删除或覆盖前先确认' },
];

const TABOO_PRESETS: readonly ProfilePreset[] = [
  { key: 'preset_taboo_no_silent_overwrite', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.protectImportantFiles', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.protectImportantFiles', value: '禁止擅自删改或覆盖重要文件' },
  { key: 'preset_taboo_no_fabrication', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.noInventedInformation', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.noInventedInformation', value: '禁止编造未核实的路径与数据' },
  { key: 'preset_taboo_no_unverified', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.noUnfinishedWork', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.noUnfinishedWork', value: '禁止把未验证的半成品交付' },
  { key: 'preset_taboo_no_leak', labelKey: 'settings.b.personalProfileSettingsPane.presetLabel.keepPrivateContentLocal', descriptionKey: 'settings.b.personalProfileSettingsPane.presetValue.keepPrivateContentLocal', value: '禁止越权外发本地私密内容' },
];

const COMPANION_TEMPLATES: ReadonlyArray<{ id: string; title: string; value: string }> = [
  {
    id: 'warm_partner',
    get title() { return translateSetting('settings.b.personalProfileSettingsPane.trustedFriend'); },
    value: '像并肩工作的熟友一样保持温度与默契，遇到卡点先稳住情绪，再把技术细节理清落地。',
  },
  {
    id: 'rigorous_partner',
    get title() { return translateSetting('settings.b.personalProfileSettingsPane.thoroughTechnicalPartner'); },
    value: '以资深技术合伙人视角把关质量与边界，温和但绝不在关键风险上妥协，直接指出隐患并给出稳妥方案。',
  },
  {
    id: 'calm_architect',
    get title() { return translateSetting('settings.b.personalProfileSettingsPane.calmArchitectureAdviser'); },
    value: '保持克制冷静与全局视野，遇到复杂分支先梳理长期演进代价与简单方案，帮助快速拍板。',
  },
];

type PreferenceCategory = 'tone' | 'workflow' | 'taboo';

/**
 * 沟通偏好收口为一块：语气/习惯/禁忌的高频项共用同一组开关胶囊。
 * 分组合并的是呈现与操作，保存时仍按各自 category 落库，数据结构不变。
 */
const PREFERENCE_PRESET_GROUPS: ReadonlyArray<{
  category: PreferenceCategory;
  title: string;
  placeholder: string;
  presets: readonly ProfilePreset[];
}> = [
  {
    category: 'tone',
    get title() { return PROFILE_CATEGORY_LABELS.tone; },
    get placeholder() { return translateSetting('settings.b.personalProfileSettingsPane.addATonePreference'); },
    presets: TONE_PRESETS,
  },
  {
    category: 'workflow',
    get title() { return PROFILE_CATEGORY_LABELS.workflow; },
    get placeholder() { return translateSetting('settings.b.personalProfileSettingsPane.addAWorkHabit'); },
    presets: WORKFLOW_PRESETS,
  },
  {
    category: 'taboo',
    get title() { return PROFILE_CATEGORY_LABELS.taboo; },
    get placeholder() { return translateSetting('settings.b.personalProfileSettingsPane.addABoundary'); },
    presets: TABOO_PRESETS,
  },
];

const ALL_PRESETS_BY_CATEGORY: Readonly<Record<UserProfileCategory, readonly ProfilePreset[]>> = {
  identity: IDENTITY_PRESETS,
  tone: TONE_PRESETS,
  workflow: WORKFLOW_PRESETS,
  taboo: TABOO_PRESETS,
  companion: [],
};

const ALL_PROFILE_PRESETS: readonly ProfilePreset[] = [
  ...IDENTITY_PRESETS,
  ...TONE_PRESETS,
  ...WORKFLOW_PRESETS,
  ...TABOO_PRESETS,
];

function formatProfileItemLabel(item: Pick<UserProfileItem, 'key' | 'label'>): string {
  const preset = ALL_PROFILE_PRESETS.find((entry) => entry.key === item.key);
  if (preset) return translateSetting(preset.labelKey);
  if (item.key === 'preferred_address' || item.label === '期望称呼') {
    return translateSetting('settings.b.personalProfileSettingsPane.whatShouldWeCallYou');
  }
  if (item.key === 'companion_persona' || item.label === '专属搭档与温度') {
    return translateSetting('settings.b.personalProfileSettingsPane.companionAndTone');
  }
  return item.label;
}

export interface PaginationModel {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  pages: number[];
  hasPrev: boolean;
  hasNext: boolean;
}

export function buildPaginationModel(
  total: number,
  page: number,
  pageSize = PROFILE_PAGE_SIZE,
): PaginationModel {
  const safeSize = Math.max(1, Math.floor(pageSize));
  const safeTotal = Math.max(0, Math.floor(total));
  const totalPages = Math.max(1, Math.ceil(safeTotal / safeSize));
  const current = Math.min(totalPages, Math.max(1, Math.floor(page)));

  const start = Math.max(1, current - 2);
  const end = Math.min(totalPages, start + 4);
  const adjustedStart = Math.max(1, end - 4);
  const pages: number[] = [];
  for (let p = adjustedStart; p <= end; p += 1) {
    pages.push(p);
  }

  return {
    page: current,
    pageSize: safeSize,
    total: safeTotal,
    totalPages,
    pages,
    hasPrev: current > 1,
    hasNext: current < totalPages,
  };
}

export function filterAndPaginateProfiles(
  items: readonly UserProfileItem[],
  opts: {
    category: ProfileCategoryFilter;
    scope: ProfileScopeFilter;
    projectId: string | null;
    query: string;
    page: number;
    pageSize?: number;
  },
): PagedResult<UserProfileItem> {
  const q = opts.query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (item.revokedAt) return false;
    if (opts.category !== 'all' && item.category !== opts.category) return false;
    if (opts.scope === 'global' && item.scope !== 'global') return false;
    if (opts.scope === 'project') {
      if (item.scope !== 'project') return false;
      if (opts.projectId && item.projectId !== opts.projectId) return false;
    }
    if (q) {
      const hay = `${item.label} ${item.value} ${item.sourceSnippet ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const pageSize = opts.pageSize ?? PROFILE_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(totalPages, Math.max(1, opts.page));
  const start = (page - 1) * pageSize;
  return {
    items: filtered.slice(start, start + pageSize),
    total: filtered.length,
    page,
    pageSize,
  };
}

export interface QuickAddProfileDraft {
  category: UserProfileCategory;
  scope: UserProfileScope;
  label: string;
  value: string;
}

export function validateQuickAddProfileDraft(
  draft: QuickAddProfileDraft,
  activeProjectId: string | null,
): string | null {
  if (!draft.label.trim()) return translateSetting('settings.b.personalProfileSettingsPane.enterAShortTitleEGWhat');
  if (draft.label.trim().length > 60) return translateSetting('settings.b.personalProfileSettingsPane.useUpTo60CharactersForThe');
  if (!draft.value.trim()) return translateSetting('settings.b.personalProfileSettingsPane.enterAPreference');
  if (draft.value.trim().length > 1000) return translateSetting('settings.b.personalProfileSettingsPane.useUpTo1000CharactersFor');
  if (draft.scope === 'project' && !activeProjectId) {
    return translateSetting('settings.b.personalProfileSettingsPane.selectAProjectFirstOrUseGlobal');
  }
  return null;
}

/**
 * 构造个性化画像列表查询：仅「指定项目」作用域传 projectId；
 * 「全部范围」与「全局」必须省略 projectId，避免 projectId=null 把项目偏好隐藏。
 */
export function buildProfileListQuery(opts: {
  category: ProfileCategoryFilter;
  scope: ProfileScopeFilter;
  projectId?: string | null;
  activeProjectId: string | null;
  query: string;
  page: number;
  pageSize?: number;
}): {
  category: ProfileCategoryFilter;
  scope: ProfileScopeFilter;
  projectId?: string | null;
  query?: string;
  includeRevoked: false;
  page: number;
  pageSize: number;
} {
  const targetProjectId = opts.projectId ?? opts.activeProjectId;
  return {
    category: opts.category,
    scope: opts.scope,
    ...(opts.scope === 'project' ? { projectId: targetProjectId } : {}),
    query: opts.query.trim() || undefined,
    includeRevoked: false,
    page: opts.page,
    pageSize: opts.pageSize ?? PROFILE_PAGE_SIZE,
  };
}

function autoTitleFromValue(value: string): string {
  const clean = value.trim().replace(/\s+/g, ' ');
  return clean.length > 16 ? `${clean.slice(0, 16)}…` : clean;
}


export const PaginationBar: React.FC<{
  model: PaginationModel;
  onPageChange: (nextPage: number) => void;
  disabled?: boolean;
}> = ({ model, onPageChange, disabled = false }) => {
  const { t } = useI18n();
  if (model.total <= model.pageSize && model.page === 1) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
      <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)] tabular-nums">
        {t('settings.b.personalProfileSettingsPane.pagination', { total: model.total, page: model.page, pages: model.totalPages })}
      </span>
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled || !model.hasPrev}
          leftIcon={<ChevronLeft className="icon-14" aria-hidden="true" />}
          onClick={() => onPageChange(model.page - 1)}
        >
          {t('settings.b.personalProfileSettingsPane.previousPage')}
        </Button>
        {model.pages.map((p) => (
          <Button
            key={p}
            size="sm"
            variant={p === model.page ? 'primary' : 'ghost'}
            disabled={disabled}
            aria-current={p === model.page ? 'page' : undefined}
            onClick={() => onPageChange(p)}
          >
            {p}
          </Button>
        ))}
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled || !model.hasNext}
          rightIcon={<ChevronRight className="icon-14" aria-hidden="true" />}
          onClick={() => onPageChange(model.page + 1)}
        >
          {t('settings.b.personalProfileSettingsPane.nextPage')}
        </Button>
      </div>
    </div>
  );
};

interface ProfileItemRowProps {
  item: UserProfileItem;
  projectMap: Map<string, string>;
  editing: boolean;
  editingValue: string;
  expanded: boolean;
  busy: boolean;
  onStartEdit: (item: UserProfileItem) => void;
  onChangeEditingValue: (val: string) => void;
  onCommitEdit: (item: UserProfileItem) => void;
  onCancelEdit: () => void;
  onToggle: (item: UserProfileItem) => void;
  onToggleExpand: (id: string) => void;
  onDelete: (item: UserProfileItem) => void;
  onRollback?: (item: UserProfileItem) => void;
}

const ProfileItemRow: React.FC<ProfileItemRowProps> = ({
  item,
  projectMap,
  editing,
  editingValue,
  expanded,
  busy,
  onStartEdit,
  onChangeEditingValue,
  onCommitEdit,
  onCancelEdit,
  onToggle,
  onToggleExpand,
  onDelete,
  onRollback,
}) => {
  const { t } = useI18n();
  const displayLabel = formatProfileItemLabel(item);
  const scopeText =
    item.scope === 'global'
      ? t('settings.b.personalProfileSettingsPane.global')
      : (item.projectId && projectMap.get(item.projectId)) || t('settings.b.personalProfileSettingsPane.currentProject');
  const canRollback =
    item.protectedPersona &&
    (item.previousValue !== null || (item.versionHistory?.length ?? 0) > 0);

  return (
    <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {displayLabel}
            </span>
            <span className={BADGE_TAG}>{scopeText}</span>
            {item.version > 1 ? (
              <span className={`${BADGE_TAG} tabular-nums`}>v{item.version}</span>
            ) : null}
          </div>

          {editing ? (
            <div className="pt-1 flex items-center gap-2">
              <input
                type="text"
                value={editingValue}
                autoFocus
                aria-label={t('settings.b.personalProfileSettingsPane.edit', { p1: displayLabel })}
                onChange={(e) => onChangeEditingValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onCommitEdit(item);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    onCancelEdit();
                  }
                }}
                className={FIELD_INPUT}
              />
              <Button size="sm" variant="primary" disabled={busy} onClick={() => onCommitEdit(item)}>
                {t('settings.b.personalProfileSettingsPane.save')}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={onCancelEdit}>
                {t('settings.b.personalProfileSettingsPane.cancel')}
              </Button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onStartEdit(item)}
              title={t('settings.b.personalProfileSettingsPane.clickToEditEnterToSaveEsc')}
              className={[
                'block w-full text-left text-[length:var(--fs-sm)] rounded-[var(--radius-tag)] px-1 -mx-1 py-0.5 hover:bg-[var(--bg-hover)] cursor-text transition-colors break-words',
                item.enabled
                  ? 'text-[var(--text-secondary)]'
                  : 'text-[var(--text-muted)] line-through',
              ].join(' ')}
            >
              {item.value}
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <PaneSwitch
            checked={item.enabled}
            disabled={busy}
            label={t('settings.b.personalProfileSettingsPane.enable', { p1: displayLabel })}
            onToggle={() => onToggle(item)}
          />
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            aria-label={t('settings.b.personalProfileSettingsPane.edit2', { p1: displayLabel })}
            leftIcon={<Pencil className="icon-14" aria-hidden="true" />}
            onClick={() => onStartEdit(item)}
          >
            {t('settings.b.personalProfileSettingsPane.edit3')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={expanded}
            aria-label={t('settings.b.personalProfileSettingsPane.viewSourceAndVersionsFor', { p1: displayLabel })}
            leftIcon={
              <ChevronDown
                className={['icon-14 transition-transform', expanded ? 'rotate-180' : ''].join(' ')}
                aria-hidden="true"
              />
            }
            onClick={() => onToggleExpand(item.id)}
          >
            {t('settings.b.personalProfileSettingsPane.source')}
          </Button>
          <Button
            size="sm"
            variant="ghost-danger"
            disabled={busy}
            aria-label={t('settings.b.personalProfileSettingsPane.delete', { p1: displayLabel })}
            leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
            onClick={() => onDelete(item)}
          >
            {t('settings.b.personalProfileSettingsPane.delete2')}
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="mt-2.5 pt-2 border-t border-[var(--border-hairline)] space-y-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {item.protectedPersona && canRollback && onRollback ? (
            <div className="flex flex-wrap items-center justify-end gap-2 pb-1">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
                onClick={() => onRollback(item)}
              >
                {t('settings.b.personalProfileSettingsPane.restorePreviousVersion')}
              </Button>
            </div>
          ) : null}

          {item.previousValue !== null ? (
            <div>
              <span className="text-[var(--text-muted)]">{t('settings.b.personalProfileSettingsPane.previousVersion')}</span>
              <span className="text-[var(--text-secondary)] break-words">
                {item.previousValue}
              </span>
            </div>
          ) : null}

          {item.sourceMissing ? (
            <div className="text-[var(--status-warning)]">{t('settings.b.personalProfileSettingsPane.originalSessionUnavailable')}</div>
          ) : item.sourceSnippet ? (
            <div>
              <span className="text-[var(--text-muted)]">{t('settings.b.personalProfileSettingsPane.sourceExcerpt')}</span>
              <span className="break-words">{item.sourceSnippet}</span>
            </div>
          ) : (
            <div className="text-[var(--text-muted)]">{t('settings.b.personalProfileSettingsPane.enteredByYouInSettings')}</div>
          )}

          {item.versionHistory && item.versionHistory.length > 0 ? (
            <div className="space-y-1">
              <div className="text-[var(--text-muted)]">{t('settings.b.personalProfileSettingsPane.versionHistory')}</div>
              {item.versionHistory.slice(-3).map((ver) => (
                <div
                  key={`${item.id}-v${ver.version}`}
                  className="flex flex-wrap items-center justify-between gap-2 text-[var(--text-muted)]"
                >
                  <span className="truncate max-w-[460px]">
                    v{ver.version} · {ver.changedBy === 'user' ? t('settings.b.personalProfileSettingsPane.editedManually') : t('settings.b.personalProfileSettingsPane.updatedFromAConversation')}：{ver.value}
                  </span>
                  <span className="tabular-nums shrink-0">
                    {formatRelativeTime(ver.createdAt)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          <div className="text-[var(--text-muted)] tabular-nums">
            {t('settings.b.personalProfileSettingsPane.updated')} {formatRelativeTime(item.updatedAt)}
          </div>
        </div>
      ) : null}
    </div>
  );
};

export interface PersonalProfileSettingsPaneProps {
  activeProjectId?: string | null;
  activeSessionId?: string | null;
  projects?: Project[];
  initialProfiles?: PagedResult<UserProfileItem>;
}

export const PersonalProfileSettingsPane: React.FC<PersonalProfileSettingsPaneProps> = ({
  activeProjectId = null,
  activeSessionId = null,
  projects = [],
  initialProfiles,
}) => {
  const { t } = useI18n();
  const [scopeSelection, setScopeSelection] = useState<ProjectScopeSelection>({
    scope: 'all',
    projectId: null,
  });
  const [query, setQuery] = useState('');

  const [result, setResult] = useState<PagedResult<UserProfileItem>>(
    () =>
      initialProfiles ?? {
        items: [],
        total: 0,
        page: 1,
        pageSize: PROFILE_FETCH_PAGE_SIZE,
      },
  );
  const [loading, setLoading] = useState(!initialProfiles);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');

  const [addressInput, setAddressInput] = useState(
    () =>
      initialProfiles?.items.find(
        (item) => !item.revokedAt && item.category === 'identity' && item.key === 'preferred_address',
      )?.value ?? '',
  );
  const [sectionDrafts, setSectionDrafts] = useState<Record<PreferenceCategory, string>>({
    tone: '',
    workflow: '',
    taboo: '',
  });
  const [openCustomFor, setOpenCustomFor] = useState<PreferenceCategory | null>(null);
  const [companionDraft, setCompanionDraft] = useState(
    () =>
      initialProfiles?.items.find(
        (item) => !item.revokedAt && item.category === 'companion',
      )?.value ?? '',
  );
  const [companionHistoryOpen, setCompanionHistoryOpen] = useState(false);

  const hostAvailable = initialProfiles ? true : hasMemoryHost();
  const projectMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const effectiveProjectId =
    scopeSelection.scope === 'project'
      ? scopeSelection.projectId ?? activeProjectId
      : null;
  const writeScope: UserProfileScope =
    scopeSelection.scope === 'project' && effectiveProjectId ? 'project' : 'global';
  const writeProjectId: string | null = writeScope === 'project' ? effectiveProjectId : null;
  const writeProjectName = writeProjectId ? projectMap.get(writeProjectId) ?? t('settings.b.personalProfileSettingsPane.selectedProject') : null;

  const showTransientNote = (msg: string) => {
    setStatusNote(msg);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => setStatusNote(null), 2600);
    }
  };

  const refresh = useCallback(async () => {
    if (initialProfiles) return;
    if (!hasMemoryHost()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMessage(null);
    const res = await memoryListProfiles(
      buildProfileListQuery({
        category: 'all',
        scope: scopeSelection.scope,
        projectId: scopeSelection.projectId,
        activeProjectId,
        query,
        page: 1,
        pageSize: PROFILE_FETCH_PAGE_SIZE,
      }),
    );
    if (res.ok) {
      setResult(res.data);
    } else if (res.message) {
      setErrorMessage(res.message);
    }
    setLoading(false);
  }, [initialProfiles, scopeSelection, activeProjectId, query]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (initialProfiles) return undefined;
    return memorySubscribe((event) => {
      if (event.type === 'profile.changed') {
        void refresh();
      }
    });
  }, [initialProfiles, refresh]);

  const visibleItems = useMemo(
    () => result.items.filter((item) => !item.revokedAt),
    [result.items],
  );

  const byCategory = useMemo(() => {
    const grouped: Record<UserProfileCategory, UserProfileItem[]> = {
      identity: [],
      tone: [],
      workflow: [],
      taboo: [],
      companion: [],
    };
    for (const item of visibleItems) {
      grouped[item.category]?.push(item);
    }
    return grouped;
  }, [visibleItems]);

  const preferredAddressItem = useMemo(() => {
    const candidates = byCategory.identity.filter((item) => item.key === 'preferred_address');
    if (candidates.length === 0) return null;
    if (writeScope === 'project' && writeProjectId) {
      return (
        candidates.find((c) => c.scope === 'project' && c.projectId === writeProjectId) ??
        candidates[0]
      );
    }
    return candidates.find((c) => c.scope === 'global') ?? candidates[0];
  }, [byCategory.identity, writeScope, writeProjectId]);

  const primaryCompanionItem = useMemo(() => {
    const candidates = byCategory.companion;
    if (candidates.length === 0) return null;
    if (writeScope === 'project' && writeProjectId) {
      return (
        candidates.find((c) => c.scope === 'project' && c.projectId === writeProjectId) ??
        candidates[0]
      );
    }
    return candidates.find((c) => c.scope === 'global') ?? candidates[0];
  }, [byCategory.companion, writeScope, writeProjectId]);

  useEffect(() => {
    if (!query.trim()) {
      setAddressInput(preferredAddressItem?.value ?? '');
    }
  }, [preferredAddressItem?.id, preferredAddressItem?.value, query]);

  useEffect(() => {
    if (!query.trim()) {
      setCompanionDraft(primaryCompanionItem?.value ?? '');
    }
  }, [primaryCompanionItem?.id, primaryCompanionItem?.value, query]);

  const findPresetItem = (category: UserProfileCategory, preset: ProfilePreset): UserProfileItem | null => {
    const list = byCategory[category];
    const inTargetScope = list.find(
      (item) =>
        item.scope === writeScope &&
        (writeScope === 'global' || item.projectId === writeProjectId) &&
        (item.key === preset.key || item.value === preset.value),
    );
    if (inTargetScope) return inTargetScope;
    if (scopeSelection.scope === 'all') {
      return list.find((item) => item.key === preset.key || item.value === preset.value) ?? null;
    }
    return null;
  };

  const handleTogglePreset = async (category: UserProfileCategory, preset: ProfilePreset) => {
    if (!hostAvailable) return;
    const existing = findPresetItem(category, preset);
    setBusyKey(`preset:${category}:${preset.key}`);
    setErrorMessage(null);
    if (existing) {
      const res = await memoryToggleProfile({ id: existing.id, enabled: !existing.enabled });
      setBusyKey(null);
      if (!res.ok) {
        setErrorMessage(res.message ?? t('settings.b.personalProfileSettingsPane.couldNotChangeThePresetSStatus'));
        return;
      }
      showTransientNote(existing.enabled ? t('settings.b.personalProfileSettingsPane.disabled', { p1: t(preset.descriptionKey) }) : t('settings.b.personalProfileSettingsPane.enabled', { p1: t(preset.descriptionKey) }));
      await refresh();
      return;
    }
    const res = await memorySaveProfile({
      category,
      scope: writeScope,
      projectId: writeProjectId,
      key: preset.key,
      label: translate('zh-CN', preset.labelKey),
      value: preset.value,
      enabled: true,
      sourceSessionId: activeSessionId,
      changedBy: 'user',
    });
    setBusyKey(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.personalProfileSettingsPane.couldNotSaveThePreset'));
      return;
    }
    showTransientNote(t('settings.b.personalProfileSettingsPane.enabled', { p1: t(preset.descriptionKey) }));
    await refresh();
  };

  const savePreferredAddress = async () => {
    const stored = (preferredAddressItem?.value ?? '').trim();
    const trimmed = addressInput.trim();
    if (busyKey === 'preferred_address') return;
    if (!trimmed) {
      setAddressInput(stored);
      return;
    }
    if (trimmed === stored) return;
    if (trimmed.length > 60) {
      setErrorMessage(t('settings.b.personalProfileSettingsPane.useUpTo60CharactersForThe2'));
      return;
    }
    setBusyKey('preferred_address');
    setErrorMessage(null);
    const sameScopeExisting =
      preferredAddressItem &&
      preferredAddressItem.scope === writeScope &&
      (writeScope === 'global' || preferredAddressItem.projectId === writeProjectId)
        ? preferredAddressItem
        : null;
    const res = await memorySaveProfile({
      id: sameScopeExisting?.id,
      category: 'identity',
      scope: writeScope,
      projectId: writeProjectId,
      key: 'preferred_address',
      label: '期望称呼',
      value: trimmed,
      enabled: true,
      sourceSessionId: activeSessionId,
      changedBy: 'user',
    });
    setBusyKey(null);
    if (!res.ok) {
      // 保存失败保留用户仍在编辑的文本，只报错不吞掉输入
      setErrorMessage(res.message ?? t('settings.b.personalProfileSettingsPane.couldNotSaveYourPreferredName'));
      return;
    }
    showTransientNote(t('settings.b.personalProfileSettingsPane.preferredNameSaved'));
    await refresh();
  };

  const handleAddSectionCustom = async (category: PreferenceCategory) => {
    const valueTrimmed = sectionDrafts[category].trim();
    if (!valueTrimmed) return;
    if (valueTrimmed.length > 1000) {
      setErrorMessage(t('settings.b.personalProfileSettingsPane.useUpTo1000CharactersFor'));
      return;
    }
    setBusyKey(`add:${category}`);
    setErrorMessage(null);
    const res = await memorySaveProfile({
      category,
      scope: writeScope,
      projectId: writeProjectId,
      label: autoTitleFromValue(valueTrimmed),
      value: valueTrimmed,
      enabled: true,
      sourceSessionId: activeSessionId,
      changedBy: 'user',
    });
    setBusyKey(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.personalProfileSettingsPane.couldNotSaveTryAgain'));
      return;
    }
    setSectionDrafts((prev) => ({ ...prev, [category]: '' }));
    setOpenCustomFor(null);
    showTransientNote(t('settings.b.personalProfileSettingsPane.addedTo', { p1: PROFILE_CATEGORY_LABELS[category] }));
    await refresh();
  };

  const handleSaveCompanion = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = companionDraft.trim();
    if (!trimmed) {
      setErrorMessage(t('settings.b.personalProfileSettingsPane.enterYourCompanionPreferences'));
      return;
    }
    if (trimmed.length > 1000) {
      setErrorMessage(t('settings.b.personalProfileSettingsPane.useUpTo1000CharactersFor2'));
      return;
    }
    setBusyKey('save:companion');
    setErrorMessage(null);
    const sameScopeExisting =
      primaryCompanionItem &&
      primaryCompanionItem.scope === writeScope &&
      (writeScope === 'global' || primaryCompanionItem.projectId === writeProjectId)
        ? primaryCompanionItem
        : null;
    const res = await memorySaveProfile({
      id: sameScopeExisting?.id,
      category: 'companion',
      scope: writeScope,
      projectId: writeProjectId,
      key: sameScopeExisting?.key ?? 'companion_persona',
      label: sameScopeExisting?.label ?? '专属搭档与温度',
      value: trimmed,
      enabled: sameScopeExisting?.enabled ?? true,
      sourceSessionId: activeSessionId,
      changedBy: 'user',
    });
    setBusyKey(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.personalProfileSettingsPane.couldNotSaveYourCompanionPreferences'));
      return;
    }
    showTransientNote(t('settings.b.personalProfileSettingsPane.companionPreferencesSaved'));
    await refresh();
  };

  const handleToggle = async (item: UserProfileItem) => {
    setBusyKey(item.id);
    setErrorMessage(null);
    const res = await memoryToggleProfile({ id: item.id, enabled: !item.enabled });
    setBusyKey(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.personalProfileSettingsPane.couldNotChangeTheStatus'));
      return;
    }
    await refresh();
  };

  const startInlineEdit = (item: UserProfileItem) => {
    setEditingId(item.id);
    setEditingValue(item.value);
    setErrorMessage(null);
  };

  const commitInlineEdit = async (item: UserProfileItem) => {
    const trimmed = editingValue.trim();
    if (!trimmed) {
      setErrorMessage(t('settings.b.personalProfileSettingsPane.enterSomeContent'));
      return;
    }
    if (trimmed === item.value) {
      setEditingId(null);
      return;
    }
    setBusyKey(item.id);
    setErrorMessage(null);
    const res = await memorySaveProfile({
      id: item.id,
      category: item.category,
      scope: item.scope,
      projectId: item.projectId,
      key: item.key,
      label: item.label,
      value: trimmed,
      enabled: item.enabled,
      changedBy: 'user',
    });
    setBusyKey(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.personalProfileSettingsPane.couldNotUpdate'));
      return;
    }
    setEditingId(null);
    showTransientNote(t('settings.b.personalProfileSettingsPane.updated2'));
    await refresh();
  };

  const handleRollback = async (item: UserProfileItem) => {
    setBusyKey(item.id);
    setErrorMessage(null);
    const res = await memoryRollbackProfile({ id: item.id, changedBy: 'user' });
    setBusyKey(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.personalProfileSettingsPane.couldNotRestoreThePreviousVersion'));
      return;
    }
    showTransientNote(t('settings.b.personalProfileSettingsPane.previousVersionRestored'));
    await refresh();
  };

  const handleDelete = async (item: UserProfileItem) => {
    setBusyKey(item.id);
    setErrorMessage(null);
    const res = await memoryDeleteProfile({ id: item.id });
    setBusyKey(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.personalProfileSettingsPane.couldNotDelete'));
      return;
    }
    showTransientNote(t('settings.b.personalProfileSettingsPane.deleted'));
    await refresh();
  };

  const renderPresetChips = (
    category: 'identity' | 'tone' | 'workflow' | 'taboo',
    presets: readonly ProfilePreset[],
  ) => (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('settings.b.personalProfileSettingsPane.presets', { p1: PROFILE_CATEGORY_LABELS[category] })}>
      {presets.map((preset) => {
        const matched = findPresetItem(category, preset);
        const active = Boolean(matched?.enabled);
        const busy = busyKey === `preset:${category}:${preset.key}`;
        return (
          <button
            key={preset.key}
            type="button"
            disabled={!hostAvailable || busy}
            aria-pressed={active}
            aria-label={`${t(preset.labelKey)}: ${t(preset.descriptionKey)}`}
            title={t(preset.descriptionKey)}
            onClick={() => void handleTogglePreset(category, preset)}
            className={[
              'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-control)] border text-[length:var(--fs-xs)] cursor-pointer transition-colors',
              'disabled:opacity-40 disabled:pointer-events-none',
              active
                ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)] font-medium'
                : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
            ].join(' ')}
          >
            {active ? (
              <Check className="icon-12 text-[var(--accent)] shrink-0" aria-hidden="true" />
            ) : null}
            <span>{t(preset.labelKey)}</span>
          </button>
        );
      })}
    </div>
  );

  const renderSectionCustomForm = (category: PreferenceCategory, placeholder: string) => {
    const open = openCustomFor === category;
    const adding = busyKey === `add:${category}`;
    if (!open) {
      return (
        <button
          type="button"
          disabled={!hostAvailable}
          onClick={() => setOpenCustomFor(category)}
          className="inline-flex items-center gap-1 -ml-1.5 px-1.5 py-1 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors disabled:opacity-40 disabled:pointer-events-none"
        >
          <Plus className="icon-12" aria-hidden="true" />
          {t('settings.b.personalProfileSettingsPane.custom')}
        </button>
      );
    }
    return (
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          autoFocus
          value={sectionDrafts[category]}
          onChange={(e) =>
            setSectionDrafts((prev) => ({ ...prev, [category]: e.target.value }))
          }
          placeholder={placeholder}
          aria-label={t('settings.b.personalProfileSettingsPane.customContentFor', { p1: PROFILE_CATEGORY_LABELS[category] })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleAddSectionCustom(category);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setSectionDrafts((prev) => ({ ...prev, [category]: '' }));
              setOpenCustomFor(null);
            }
          }}
          className={`${FIELD_INPUT} min-w-[200px] flex-1`}
        />
        <Button
          type="button"
          size="sm"
          variant="secondary"
          loading={adding}
          disabled={!hostAvailable}
          onClick={() => void handleAddSectionCustom(category)}
        >
          {t('settings.b.personalProfileSettingsPane.add')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={adding}
          onClick={() => {
            setSectionDrafts((prev) => ({ ...prev, [category]: '' }));
            setOpenCustomFor(null);
          }}
        >
          {t('settings.b.personalProfileSettingsPane.cancel')}
        </Button>
      </div>
    );
  };

  /**
   * 下方列表不再重复渲染「已由胶囊完整表达」的那一条：胶囊的点亮/熄灭就是它的当前状态。
   * 只有内容仍等于预设默认值才算完整表达；用户行内改过的条目内容不同，继续以条目形式露出，
   * 避免修改被胶囊吞掉，也保留它的开关、来源与删除入口。
   */
  const presetBackedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const category of ['identity', 'tone', 'workflow', 'taboo'] as const) {
      for (const preset of ALL_PRESETS_BY_CATEGORY[category]) {
        const matched = findPresetItem(category, preset);
        if (matched && matched.value === preset.value) ids.add(matched.id);
      }
    }
    return ids;
    // findPresetItem 的结果只取决于这几个输入
  }, [byCategory, writeScope, writeProjectId, scopeSelection.scope]);

  const customItemsFor = (category: UserProfileCategory) =>
    byCategory[category].filter((item) => !presetBackedIds.has(item.id));

  const renderSectionItemList = (items: UserProfileItem[]) => {
    if (items.length === 0) return null;
    return (
      <div className="space-y-2 pt-1">
        {items.map((item) => (
          <ProfileItemRow
            key={item.id}
            item={item}
            projectMap={projectMap}
            editing={editingId === item.id}
            editingValue={editingValue}
            expanded={Boolean(expandedIds[item.id])}
            busy={busyKey === item.id}
            onStartEdit={startInlineEdit}
            onChangeEditingValue={setEditingValue}
            onCommitEdit={(target) => void commitInlineEdit(target)}
            onCancelEdit={() => setEditingId(null)}
            onToggle={(target) => void handleToggle(target)}
            onToggleExpand={(id) =>
              setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }))
            }
            onDelete={(target) => void handleDelete(target)}
            onRollback={(target) => void handleRollback(target)}
          />
        ))}
      </div>
    );
  };

  const identityCustomItems = customItemsFor('identity').filter(
    (item) => item.key !== 'preferred_address',
  );
  const companionExtraItems = primaryCompanionItem
    ? byCategory.companion.filter((item) => item.id !== primaryCompanionItem.id)
    : [];
  const companionCanRollback = Boolean(
    primaryCompanionItem &&
      primaryCompanionItem.protectedPersona &&
      (primaryCompanionItem.previousValue !== null ||
        (primaryCompanionItem.versionHistory?.length ?? 0) > 0),
  );

  return (
    <section className="space-y-6">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.b.personalProfileSettingsPane.personalization')}</h2>
      </div>

      {/* 轻量工具条：项目作用域选择 + 搜索 */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <ProjectScopePicker
            value={scopeSelection}
            onChange={setScopeSelection}
            projects={projects}
            activeProjectId={activeProjectId}
            ariaLabel={t('settings.b.personalProfileSettingsPane.filterPersonalizationByScopeAndProject')}
          />

          <div className="relative flex-1 min-w-[180px]">
            <Search
              className="icon-14 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('settings.b.personalProfileSettingsPane.searchTitlesPreferencesOrSources')}
              aria-label={t('settings.b.personalProfileSettingsPane.searchProfileEntries')}
              className={`${FIELD_INPUT} pl-8`}
            />
          </div>
        </div>

        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {writeProjectName
            ? t('settings.b.personalProfileSettingsPane.saveToProject', { p1: writeProjectName })
            : t('settings.b.personalProfileSettingsPane.saveGlobally')}
        </div>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          className="rounded-[var(--radius-panel)] border border-[var(--status-danger)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]"
        >
          {errorMessage}
        </div>
      ) : null}

      {statusNote ? (
        <div role="status" className="text-[length:var(--fs-xs)] text-[var(--status-success)]">
          {statusNote}
        </div>
      ) : null}

      {!hostAvailable ? (
        <div className={ISLAND_CARD}>
          <div className="text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
            {t('settings.b.personalProfileSettingsPane.personalizationIsUnavailableInThisVersion')}
          </div>
        </div>
      ) : loading && visibleItems.length === 0 ? (
        <div className={ISLAND_CARD}>
          <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('settings.b.personalProfileSettingsPane.loadingPersonalizationSettings')}
          </div>
        </div>
      ) : null}

      {/* 1. 称呼 */}
      <div className="space-y-2.5">
        <div className={SECTION_TITLE}>{PROFILE_CATEGORY_LABELS.identity}</div>
        <div className={`${ISLAND_CARD} space-y-3`}>
          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor="preferred-address-input"
              className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] shrink-0"
            >
              {t('settings.b.personalProfileSettingsPane.whatShouldWeCallYou')}
            </label>
            <input
              id="preferred-address-input"
              type="text"
              value={addressInput}
              disabled={!hostAvailable}
              onChange={(e) => setAddressInput(e.target.value)}
              onBlur={() => void savePreferredAddress()}
              onKeyDown={(e) => {
                // 输入法选词回车不提交（R46 A#7）。
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setAddressInput(preferredAddressItem?.value ?? '');
                }
              }}
              placeholder={t('settings.b.personalProfileSettingsPane.forExampleYourNameOrNickname')}
              className={`${FIELD_INPUT} min-w-[180px] flex-1 disabled:opacity-40`}
            />
            {busyKey === 'preferred_address' ? (
              <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.b.personalProfileSettingsPane.saving')}</span>
            ) : null}
          </div>

          {renderPresetChips('identity', IDENTITY_PRESETS)}
          {renderSectionItemList(identityCustomItems)}
        </div>
      </div>

      {/* 2. 沟通偏好：语气 / 习惯 / 禁忌合并为一块开关胶囊 */}
      <div className="space-y-2.5">
        <div className={SECTION_TITLE}>{t('settings.b.personalProfileSettingsPane.communicationPreferences')}</div>
        <div className={`${ISLAND_CARD} space-y-3`}>
          {PREFERENCE_PRESET_GROUPS.map((group) => (
            <div key={group.category} className="space-y-2">
              <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {group.title}
              </div>
              {renderPresetChips(group.category, group.presets)}
              {renderSectionItemList(customItemsFor(group.category))}
              {renderSectionCustomForm(group.category, group.placeholder)}
            </div>
          ))}
        </div>
      </div>

      {/* 5. 专属搭档与温度 */}
      <div className="space-y-2.5">
        <div className={SECTION_TITLE}>{PROFILE_CATEGORY_LABELS.companion}</div>
        <div className={`${ISLAND_CARD} space-y-3`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-[length:var(--fs-xs)] text-[var(--status-ask)]">
              <ShieldAlert className="icon-14 shrink-0" aria-hidden="true" />
              <span>{t('settings.b.personalProfileSettingsPane.confirmBeforeChanging')}</span>
            </div>
            <div className="flex items-center gap-1.5">
              {primaryCompanionItem ? (
                <span className={`${BADGE_TAG} tabular-nums`}>
                  v{primaryCompanionItem.version}
                </span>
              ) : null}
              {primaryCompanionItem ? (
                <PaneSwitch
                  checked={primaryCompanionItem.enabled}
                  disabled={busyKey === primaryCompanionItem.id}
                  label={t('settings.b.personalProfileSettingsPane.enableCompanionPreferences')}
                  onToggle={() => void handleToggle(primaryCompanionItem)}
                />
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('settings.b.personalProfileSettingsPane.companionTemplates')}>
            <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.b.personalProfileSettingsPane.fillFromTemplate')}</span>
            {COMPANION_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                onClick={() => setCompanionDraft(tpl.value)}
                className="px-2.5 py-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
              >
                {tpl.title}
              </button>
            ))}
          </div>

          {!primaryCompanionItem && companionExtraItems.length === 0 ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.b.personalProfileSettingsPane.noCompanionPreferencesYet')}
            </div>
          ) : null}
          <form onSubmit={(e) => void handleSaveCompanion(e)} className="space-y-2.5">
            <textarea
              rows={3}
              value={companionDraft}
              onChange={(e) => setCompanionDraft(e.target.value)}
              placeholder={t('settings.b.personalProfileSettingsPane.describeThePersonalityBoundariesAndWarmthYou')}
              aria-label={t('settings.b.personalProfileSettingsPane.companionPreferences')}
              className={FIELD_TEXTAREA}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  loading={busyKey === 'save:companion'}
                  disabled={!hostAvailable}
                >
                  {t('settings.b.personalProfileSettingsPane.saveCompanionPreferences')}
                </Button>
                {companionCanRollback && primaryCompanionItem ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={busyKey === primaryCompanionItem.id}
                    leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
                    onClick={() => void handleRollback(primaryCompanionItem)}
                  >
                    {t('settings.b.personalProfileSettingsPane.restorePreviousVersion')}
                  </Button>
                ) : null}
              </div>

              {primaryCompanionItem ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-expanded={companionHistoryOpen}
                  leftIcon={
                    <ChevronDown
                      className={[
                        'icon-14 transition-transform',
                        companionHistoryOpen ? 'rotate-180' : '',
                      ].join(' ')}
                      aria-hidden="true"
                    />
                  }
                  onClick={() => setCompanionHistoryOpen((prev) => !prev)}
                >
                  {t('settings.b.personalProfileSettingsPane.versionsAndSource')}
                </Button>
              ) : null}
            </div>
          </form>

          {companionHistoryOpen && primaryCompanionItem ? (
            <div className="pt-2 border-t border-[var(--border-hairline)] space-y-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {primaryCompanionItem.previousValue !== null ? (
                <div>
                  <span className="text-[var(--text-muted)]">{t('settings.b.personalProfileSettingsPane.previousVersion')}</span>
                  <span className="break-words">{primaryCompanionItem.previousValue}</span>
                </div>
              ) : null}
              {primaryCompanionItem.sourceSnippet ? (
                <div>
                  <span className="text-[var(--text-muted)]">{t('settings.b.personalProfileSettingsPane.sourceExcerpt')}</span>
                  <span className="break-words">{primaryCompanionItem.sourceSnippet}</span>
                </div>
              ) : (
                <div className="text-[var(--text-muted)]">{t('settings.b.personalProfileSettingsPane.enteredByYouInSettings')}</div>
              )}
              {primaryCompanionItem.versionHistory &&
              primaryCompanionItem.versionHistory.length > 0 ? (
                <div className="space-y-1">
                  <div className="text-[var(--text-muted)]">{t('settings.b.personalProfileSettingsPane.versionHistory')}</div>
                  {primaryCompanionItem.versionHistory.slice(-3).map((ver) => (
                    <div
                      key={`${primaryCompanionItem.id}-v${ver.version}`}
                      className="flex flex-wrap items-center justify-between gap-2 text-[var(--text-muted)]"
                    >
                      <span className="truncate max-w-[460px]">
                        v{ver.version} · {ver.changedBy === 'user' ? t('settings.b.personalProfileSettingsPane.editedManually') : t('settings.b.personalProfileSettingsPane.updatedFromAConversation')}：
                        {ver.value}
                      </span>
                      <span className="tabular-nums shrink-0">
                        {formatRelativeTime(ver.createdAt)}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="text-[var(--text-muted)] tabular-nums">
                {t('settings.b.personalProfileSettingsPane.updated')} {formatRelativeTime(primaryCompanionItem.updatedAt)}
              </div>
            </div>
          ) : null}

          {renderSectionItemList(companionExtraItems)}
        </div>
      </div>
    </section>
  );
};
