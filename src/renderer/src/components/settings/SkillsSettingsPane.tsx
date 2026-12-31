import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  FolderOpen,
  Layers,
  Pencil,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ExternalSkillMount,
  RuleEntry,
  RuleSourceKind,
  SaveSkillInput,
  SkillCategory,
  SkillDetail,
  SkillEntry,
  SkillMountIndexMode,
  SkillSourceKind,
  SkillsAutoDiscoverConfig,
  SkillsConfig,
  SkillsOverviewSnapshot,
  UpdateSkillsConfigInput,
} from '@shared/contracts';
import {
  hasSkillHost,
  pickSkillDirectory,
  skillDelete,
  skillListOverview,
  skillReadContent,
  skillSave,
  skillUpdateConfig,
} from '@renderer/services/skill-host';
import { PaneSwitch } from './PaneSwitch';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { MasterDetailLayout } from './MasterDetailLayout';

const SKILL_PRESET_KEYS = {
  'brainstorming': ['settings.c.skill.preset.brainstorming.name', 'settings.c.skill.preset.brainstorming.description'],
  'grill-me': ['settings.c.skill.preset.grill-me.name', 'settings.c.skill.preset.grill-me.description'],
  'deep-research': ['settings.c.skill.preset.deep-research.name', 'settings.c.skill.preset.deep-research.description'],
  'writing-and-polish': ['settings.c.skill.preset.writing-and-polish.name', 'settings.c.skill.preset.writing-and-polish.description'],
  'visual-briefing': ['settings.c.skill.preset.visual-briefing.name', 'settings.c.skill.preset.visual-briefing.description'],
  'systematic-debugging': ['settings.c.skill.preset.systematic-debugging.name', 'settings.c.skill.preset.systematic-debugging.description'],
  'code-review-standards': ['settings.c.skill.preset.code-review-standards.name', 'settings.c.skill.preset.code-review-standards.description'],
  'verification-before-completion': ['settings.c.skill.preset.verification-before-completion.name', 'settings.c.skill.preset.verification-before-completion.description'],
  'planning-and-handoff': ['settings.c.skill.preset.planning-and-handoff.name', 'settings.c.skill.preset.planning-and-handoff.description'],
  'team-orchestration': ['settings.c.skill.preset.team-orchestration.name', 'settings.c.skill.preset.team-orchestration.description'],
  'skill-creator': ['settings.c.skill.preset.skill-creator.name', 'settings.c.skill.preset.skill-creator.description'],
  'find-skills': ['settings.c.skill.preset.find-skills.name', 'settings.c.skill.preset.find-skills.description'],
  guide: ['settings.c.skill.preset.guide.name', 'settings.c.skill.preset.guide.description'],
} as const;

function skillPresetText(id: string | null | undefined, field: 0 | 1, fallback: string): string {
  const keys = id && Object.hasOwn(SKILL_PRESET_KEYS, id)
    ? SKILL_PRESET_KEYS[id as keyof typeof SKILL_PRESET_KEYS]
    : undefined;
  return keys ? t(keys[field]) : fallback;
}

export function getSkillDisplayName(entry: Pick<SkillEntry, 'source' | 'slug' | 'name'>): string {
  return skillPresetText(entry.source === 'builtin' ? entry.slug : null, 0, entry.name);
}

const ISLAND_CARD =
  'rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5';
const SECTION_LABEL = 'text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]';
const FIELD_INPUT =
  'min-h-[32px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none';
const FIELD_TEXTAREA =
  'w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[length:var(--fs-sm)] text-[var(--text-primary)] leading-[var(--lh-base)] focus:border-[var(--focus-ring)] focus:outline-none thin-scrollbar resize-y';
const BADGE_TAG =
  'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-muted)]';

const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type SkillsSubTab = 'skills' | 'rules';

export const BUILTIN_SKILL_CATEGORIES: readonly SkillCategory[] = [
  'thinking',
  'engineering',
  'meta',
];

export const SKILL_CATEGORY_LABELS: Record<SkillCategory, string> = {
  get thinking() { return t('settings.c.skill.thinkingAndWriting'); },
  get engineering() { return t('settings.c.skill.engineeringAndTeamwork'); },
  get meta() { return t('settings.c.skill.skillManagement'); },
  get custom() { return t('settings.c.skill.customAndExternal'); },
};

export const SKILL_SOURCE_LABELS: Record<SkillSourceKind, string> = {
  get project() { return t('settings.c.skill.project'); },
  get 'project-external'() { return t('settings.c.skill.discoveredInProject'); },
  get global() { return t('settings.c.skill.customGlobal'); },
  get 'global-external'() { return t('settings.c.skill.discoveredGlobally'); },
  get mounted() { return t('settings.c.skill.externalDirectories'); },
  get builtin() { return t('settings.c.skill.builtIn'); },
};

export const RULE_SOURCE_LABELS: Record<RuleSourceKind, string> = {
  get project() { return t('settings.c.skill.projectRules'); },
  get 'project-external'() { return t('settings.c.skill.externalProjectRules'); },
  get global() { return t('settings.c.skill.globalRules'); },
  get 'agents-md'() { return t('settings.c.skill.projectInstructions'); },
};

const SOURCE_PRIORITY: Record<SkillSourceKind, number> = {
  project: 0,
  'project-external': 1,
  global: 2,
  'global-external': 3,
  mounted: 4,
  builtin: 5,
};

export const DEFAULT_SKILLS_CONFIG: SkillsConfig = {
  disabledSkillIds: [],
  enabledMountedSkillIds: [],
  disabledRuleIds: [],
  autoDiscoverExternal: {
    projectAgents: true,
    projectClaude: true,
    projectCursorRules: true,
    globalAgents: true,
  },
  mounts: [],
};

export const AUTO_DISCOVER_ITEMS: ReadonlyArray<{
  key: keyof SkillsAutoDiscoverConfig;
  label: string;
  desc: string;
}> = [
  {
    key: 'projectAgents',
    get label() { return t('settings.c.skill.standardProjectSkillDirectory'); },
    get desc() { return t('settings.c.skill.discoversSkillsInAgentsSkillsIn'); },
  },
  {
    key: 'projectClaude',
    get label() { return t('settings.c.skill.compatibleProjectSkillDirectory'); },
    get desc() { return t('settings.c.skill.discoversSkillsInClaudeSkillsIn'); },
  },
  {
    key: 'projectCursorRules',
    get label() { return t('settings.c.skill.projectConditionalRulesDirectory'); },
    get desc() { return t('settings.c.skill.discoversRulesInCursorRulesIn'); },
  },
  {
    key: 'globalAgents',
    get label() { return t('settings.c.skill.globalSkillsInYourHomeDirectory'); },
    get desc() { return t('settings.c.skill.discoversSkillsInAgentsSkillsRead'); },
  },
];

export interface SkillDraft {
  isNew: boolean;
  readonlyPreview: boolean;
  originalSlug?: string;
  originalScope?: 'project' | 'global';
  sourceLabel?: string;
  source?: SkillSourceKind;
  slug: string;
  name: string;
  description: string;
  body: string;
  scope: 'project' | 'global';
  tags: string[];
  resourceFiles: string[];
}

export function formatSkillOverrideBadge(
  entry: Pick<SkillEntry, 'overridesSource' | 'shadowedBy'>,
): { text: string; kind: 'override' | 'shadowed' } | null {
  if (entry.shadowedBy) {
    const target = SKILL_SOURCE_LABELS[entry.shadowedBy] ?? t('settings.c.skill.higherPrioritySource');
    const shortTarget = target === t('settings.c.skill.project') ? t('settings.c.skill.project2') : target;
    return { text: t('settings.c.skill.overriddenBy', { source: shortTarget }), kind: 'shadowed' };
  }
  if (entry.overridesSource) {
    const target =
      entry.overridesSource === 'builtin'
        ? t('settings.c.skill.builtIn2')
        : (SKILL_SOURCE_LABELS[entry.overridesSource] ?? t('settings.c.skill.lowerPrioritySource'));
    return { text: t('settings.c.skill.overrides', { source: target }), kind: 'override' };
  }
  return null;
}

export function suggestSkillSlug(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (ascii && SLUG_PATTERN.test(ascii)) return ascii;
  return '';
}

function hashSkillName(name: string): string {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).slice(0, 6) || 'custom';
}

function isSkillSlugConflict(
  candidate: string,
  draft: Pick<SkillDraft, 'isNew' | 'scope' | 'originalSlug' | 'originalScope'>,
  existing: readonly SkillEntry[],
): boolean {
  return existing.some((item) => {
    if (item.source !== draft.scope) return false;
    if (item.slug !== candidate) return false;
    if (!draft.isNew && item.slug === draft.originalSlug && item.source === draft.originalScope) {
      return false;
    }
    return true;
  });
}

export function resolveSkillSlug(
  draft: Pick<SkillDraft, 'slug' | 'name' | 'scope' | 'isNew' | 'originalSlug' | 'originalScope'>,
  existing: readonly SkillEntry[] = [],
): string {
  const manual = draft.slug.trim();
  if (manual) return manual;
  const base =
    suggestSkillSlug(draft.name) || `skill-${hashSkillName(draft.name.trim() || 'skill')}`;
  if (!isSkillSlugConflict(base, draft, existing)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!isSkillSlugConflict(candidate, draft, existing)) return candidate;
  }
  return `${base.slice(0, 56)}-${Date.now().toString(36).slice(-6)}`;
}

export function parseSkillTagsInput(raw: string): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,，]/)) {
    const tag = part.trim().slice(0, 30);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    deduped.push(tag);
    if (deduped.length >= 20) break;
  }
  return deduped;
}

export function newSkillDraft(scope: 'project' | 'global' = 'global'): SkillDraft {
  return {
    isNew: true,
    readonlyPreview: false,
    slug: '',
    name: '',
    description: '',
    body: '',
    scope,
    tags: [],
    resourceFiles: [],
  };
}

export function skillDetailToDraft(detail: SkillDetail, asCopy = false): SkillDraft {
  const { entry, body, resourceFiles } = detail;
  if (asCopy) {
    return {
      isNew: true,
      readonlyPreview: false,
      slug: '',
      name: t('settings.c.skill.custom', { name: entry.name }),
      description: entry.description,
      body,
      scope: entry.source === 'project' ? 'project' : 'global',
      tags: [...(entry.tags ?? [])],
      resourceFiles: [],
    };
  }
  const editableScope: 'project' | 'global' = entry.source === 'project' ? 'project' : 'global';
  return {
    isNew: false,
    readonlyPreview: entry.readonly,
    originalSlug: entry.slug,
    originalScope: editableScope,
    sourceLabel: entry.sourceLabel || SKILL_SOURCE_LABELS[entry.source],
    source: entry.source,
    slug: entry.slug,
    name: entry.name,
    description: entry.description,
    body,
    scope: editableScope,
    tags: [...(entry.tags ?? [])],
    resourceFiles: [...(resourceFiles ?? [])],
  };
}

export function validateSkillDraft(
  draft: SkillDraft,
  existing: readonly SkillEntry[] = [],
  hasWorkspace = true,
): string | null {
  const name = draft.name.trim();
  if (!name) return t('settings.c.skill.enterASkillName');
  if (name.length > 80) return t('settings.c.skill.skillNamesCanContainUpTo');
  const desc = draft.description.trim();
  if (!desc) return t('settings.c.skill.describeWhenToUseTheSkill');
  if (desc.length > 240) return t('settings.c.skill.triggerDescriptionsCanContainUpTo');
  if (!draft.body.trim()) return t('settings.c.skill.enterSkillInstructions');

  const slug = draft.slug.trim();
  if (slug && !SLUG_PATTERN.test(slug)) {
    return t('settings.c.skill.useLowercaseLettersDigitsHyphensOr');
  }
  if (draft.scope === 'project' && !hasWorkspace) {
    return t('settings.c.skill.openAWorkspaceToSaveA');
  }
  if (slug && isSkillSlugConflict(slug, draft, existing)) {
    return t('settings.c.skill.alreadyHasAnEntryWithThat', { scope: SKILL_SOURCE_LABELS[draft.scope] });
  }
  return null;
}

export function draftToSaveSkillInput(
  draft: SkillDraft,
  workspaceRoot?: string | null,
  existing: readonly SkillEntry[] = [],
): SaveSkillInput {
  const cleanTags = parseSkillTagsInput(draft.tags.join(','));
  const resolvedSlug = resolveSkillSlug(draft, existing);
  return {
    slug: resolvedSlug,
    ...(!draft.isNew && draft.originalSlug ? { originalSlug: draft.originalSlug } : {}),
    name: draft.name.trim(),
    description: draft.description.trim(),
    body: draft.body,
    scope: draft.scope,
    ...(draft.scope === 'project' && workspaceRoot ? { workspaceRoot } : {}),
    tags: cleanTags,
  };
}

export function partitionAndFilterSkills(
  skills: readonly SkillEntry[],
  query: string,
): {
  customAndExternal: SkillEntry[];
  builtinGroups: Array<{ category: SkillCategory; label: string; items: SkillEntry[] }>;
  totalBuiltinCount: number;
} {
  const needle = query.trim().toLowerCase();
  const matched = needle
    ? skills.filter((item) => {
        const haystacks = [
          item.name,
          item.description,
          getSkillDisplayName(item),
          skillPresetText(item.source === 'builtin' ? item.slug : null, 1, item.description),
          item.sourceLabel,
          item.slug,
          ...(item.tags ?? []),
        ];
        return haystacks.some((val) => val && val.toLowerCase().includes(needle));
      })
    : [...skills];

  const customAndExternal = matched
    .filter((item) => item.source !== 'builtin')
    .sort((a, b) => {
      const rankDiff = SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
      if (rankDiff !== 0) return rankDiff;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

  const builtins = matched.filter((item) => item.source === 'builtin');
  const builtinGroups = BUILTIN_SKILL_CATEGORIES.map((category) => ({
    category,
    label: SKILL_CATEGORY_LABELS[category],
    items: builtins
      .filter((item) => item.category === category)
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
  })).filter((group) => group.items.length > 0);

  return {
    customAndExternal,
    builtinGroups,
    totalBuiltinCount: builtins.length,
  };
}

export function toggleSkillEnabledPatch(
  entry: Pick<SkillEntry, 'id' | 'enabled'>,
  config: SkillsConfig,
): UpdateSkillsConfigInput {
  const nextSet = new Set(config.disabledSkillIds);
  if (entry.enabled) {
    nextSet.add(entry.id);
  } else {
    nextSet.delete(entry.id);
  }
  return { disabledSkillIds: [...nextSet] };
}

export function toggleMountedSkillExposedPatch(
  entry: Pick<SkillEntry, 'id' | 'exposedInPrompt'>,
  config: SkillsConfig,
): UpdateSkillsConfigInput {
  const nextSet = new Set(config.enabledMountedSkillIds);
  if (entry.exposedInPrompt) {
    nextSet.delete(entry.id);
  } else {
    nextSet.add(entry.id);
  }
  return { enabledMountedSkillIds: [...nextSet] };
}

export function toggleRuleEnabledPatch(
  rule: Pick<RuleEntry, 'id' | 'enabled'>,
  config: SkillsConfig,
): UpdateSkillsConfigInput {
  const nextSet = new Set(config.disabledRuleIds);
  if (rule.enabled) {
    nextSet.add(rule.id);
  } else {
    nextSet.delete(rule.id);
  }
  return { disabledRuleIds: [...nextSet] };
}

function normalizePosixPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePosixPath(pattern);
  let regexStr = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '{') {
      const closeIdx = normalized.indexOf('}', i + 1);
      if (closeIdx > i + 1) {
        const inner = normalized
          .slice(i + 1, closeIdx)
          .split(',')
          .map((alt) => alt.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .filter(Boolean);
        if (inner.length > 0) {
          regexStr += `(?:${inner.join('|')})`;
          i = closeIdx + 1;
          continue;
        }
      }
    }
    regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

export function matchRuleGlob(globPattern: string, relativePath: string): boolean {
  const cleanPattern = normalizePosixPath(globPattern);
  const cleanPath = normalizePosixPath(relativePath);
  if (!cleanPattern || !cleanPath) return false;

  if (!cleanPattern.includes('/')) {
    const baseName = cleanPath.split('/').pop() ?? cleanPath;
    return globToRegExp(cleanPattern).test(baseName) || globToRegExp(cleanPattern).test(cleanPath);
  }
  return globToRegExp(cleanPattern).test(cleanPath);
}

export function matchRuleEntry(
  rule: Pick<RuleEntry, 'alwaysApply' | 'globs' | 'enabled'>,
  relativePath: string,
): boolean {
  if (!rule.enabled) return false;
  if (rule.alwaysApply) return true;
  const cleanPath = normalizePosixPath(relativePath);
  if (!cleanPath || rule.globs.length === 0) return false;
  return rule.globs.some((glob) => matchRuleGlob(glob, cleanPath));
}

export function partitionRules(rules: readonly RuleEntry[]): {
  alwaysRules: RuleEntry[];
  conditionalRules: RuleEntry[];
} {
  const alwaysRules: RuleEntry[] = [];
  const conditionalRules: RuleEntry[] = [];
  for (const rule of rules) {
    if (rule.alwaysApply || rule.globs.length === 0) {
      alwaysRules.push(rule);
    } else {
      conditionalRules.push(rule);
    }
  }
  return { alwaysRules, conditionalRules };
}


const SkillCardRow: React.FC<{
  entry: SkillEntry;
  busy: boolean;
  onToggleEnabled: () => void;
  onOpenDetail: () => void;
  onCopyCustomize: () => void;
  onDelete: () => void;
  onToggleMountExpose?: () => void;
}> = ({
  entry,
  busy,
  onToggleEnabled,
  onOpenDetail,
  onCopyCustomize,
  onDelete,
  onToggleMountExpose,
}) => {
  useI18n();
  const overrideBadge = formatSkillOverrideBadge(entry);
  const sourceText = entry.sourceLabel || SKILL_SOURCE_LABELS[entry.source];
  const isShadowed = Boolean(entry.shadowedBy);

  return (
    <div
      className={[
        ISLAND_CARD,
        'transition-opacity',
        !entry.enabled || isShadowed ? 'opacity-75' : '',
      ].join(' ')}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] truncate">
              {getSkillDisplayName(entry)}
            </span>
            <span className={BADGE_TAG}>{sourceText}</span>
            {overrideBadge ? (
              <span
                className={[
                  'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] text-[length:var(--fs-count)]',
                  overrideBadge.kind === 'override'
                    ? 'bg-[var(--accent)]/12 text-[var(--accent)]'
                    : 'bg-[var(--bg-subtle)] text-[var(--text-muted)] line-through',
                ].join(' ')}
              >
                {overrideBadge.text}
              </span>
            ) : null}
            {entry.source === 'mounted' && entry.enabled ? (
              <button
                type="button"
                disabled={busy}
                onClick={onToggleMountExpose}
                className="shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:border-[var(--accent)] cursor-pointer"
                title={t('settings.c.skill.changeWhenThisSkillIsMade')}
              >
                {entry.exposedInPrompt ? t('settings.c.skill.alwaysAvailable') : t('settings.c.skill.discoverOnDemand')}
              </button>
            ) : null}
            {entry.hasExecutableScripts ? (
              <span className={BADGE_TAG}>{t('settings.c.skill.includesScripts')}</span>
            ) : null}
          </div>

          <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-[var(--lh-base)]">
            {skillPresetText(entry.source === 'builtin' ? entry.slug : null, 1, entry.description) || t('settings.c.skill.noTriggerDescription')}
          </p>

          {(entry.tags?.length ?? 0) > 0 ? (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {entry.tags.map((tag) => (
                <span key={tag} className={BADGE_TAG}>
                  #{tag}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <PaneSwitch
            checked={entry.enabled}
            label={t('settings.c.skill.enableSkill', { name: entry.name })}
            disabled={busy}
            onToggle={onToggleEnabled}
          />
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border-hairline)] pt-2">
        <Button
          size="sm"
          variant="ghost"
          leftIcon={
            entry.readonly ? (
              <Eye className="icon-14" aria-hidden="true" />
            ) : (
              <Pencil className="icon-14" aria-hidden="true" />
            )
          }
          disabled={busy}
          onClick={onOpenDetail}
        >
          {entry.readonly ? t('settings.c.skill.view') : t('settings.c.skill.edit')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<Copy className="icon-14" aria-hidden="true" />}
          disabled={busy}
          onClick={onCopyCustomize}
        >
          {t('settings.c.skill.customizeCopy')}
        </Button>
        {!entry.readonly ? (
          <Button
            size="sm"
            variant="ghost-danger"
            leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
            disabled={busy}
            onClick={onDelete}
          >
            {t('settings.c.skill.delete')}
          </Button>
        ) : null}
      </div>
    </div>
  );
};

export const SkillDetailSubpage: React.FC<{
  draft: SkillDraft;
  error: string | null;
  busy: boolean;
  hasWorkspace: boolean;
  onChange: (next: SkillDraft) => void;
  onSave: () => void;
  onCopyToCustom: () => void;
  onBack: () => void;
}> = ({
  draft,
  error,
  busy,
  hasWorkspace,
  onChange,
  onSave,
  onCopyToCustom,
  onBack,
}) => {
  useI18n();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [tagsText, setTagsText] = useState(draft.tags.join(', '));

  useEffect(() => {
    setTagsText(draft.tags.join(', '));
  }, [draft.originalSlug, draft.isNew, draft.readonlyPreview]);

  return (
    <section className="space-y-4">
      <div className="flex items-center gap-2 min-h-[36px]">
        <Button
          size="md"
          variant="secondary"
          leftIcon={<ArrowLeft className="icon-16" aria-hidden="true" />}
          onClick={onBack}
          className="min-h-[36px] shrink-0"
        >
          {t('settings.c.skill.backToSkills')}
        </Button>
        <h2 className="m-0 flex-1 min-w-0 text-[length:var(--fs-lg)] font-semibold truncate">
          {draft.readonlyPreview ? t('settings.c.skill.viewSkill') : draft.isNew ? t('settings.c.skill.newSkill') : t('settings.c.skill.editSkill')}
        </h2>
      </div>

      {draft.readonlyPreview ? (
        <div className={`${ISLAND_CARD} space-y-3`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)]">
                {skillPresetText(draft.source === 'builtin' ? draft.slug : null, 0, draft.name)}
              </span>
              {draft.sourceLabel ? <span className={BADGE_TAG}>{draft.sourceLabel}</span> : null}
              <span className={BADGE_TAG}>{t('settings.c.skill.readOnlySource')}</span>
            </div>
            <Button
              size="sm"
              variant="primary"
              leftIcon={<Copy className="icon-14" aria-hidden="true" />}
              onClick={onCopyToCustom}
            >
              {t('settings.c.skill.copyAsCustomSkill')}
            </Button>
          </div>

          <div className="space-y-1">
            <div className={SECTION_LABEL}>{t('settings.c.skill.whenToUse')}</div>
            <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
              {skillPresetText(draft.source === 'builtin' ? draft.slug : null, 1, draft.description) || t('settings.c.skill.noTriggerDescription')}
            </p>
          </div>

          <div className="space-y-1">
            <div className={SECTION_LABEL}>{t('settings.c.skill.skillInstructions')}</div>
            <pre className="m-0 max-h-[380px] overflow-auto rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)] whitespace-pre-wrap break-words thin-scrollbar">
              {draft.body || t('settings.c.skill.noInstructions')}
            </pre>
          </div>

          {draft.resourceFiles.length > 0 ? (
            <div className="space-y-1">
              <div className={SECTION_LABEL}>{t('settings.c.skill.supportingFilesCount', { count: draft.resourceFiles.length })}</div>
              <ul className="m-0 list-none space-y-1 p-0">
                {draft.resourceFiles.map((file) => (
                  <li
                    key={file}
                    className="rounded-[var(--radius-control)] bg-[var(--bg-subtle)] px-2.5 py-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
                  >
                    {file}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : (
        <div className={`${ISLAND_CARD} space-y-3.5`}>
          <label className="block space-y-1">
            <span className={SECTION_LABEL}>{t('settings.c.skill.skillName')}</span>
            <input
              value={draft.name}
              onChange={(e) => onChange({ ...draft, name: e.target.value })}
              placeholder={t('settings.c.skill.eGApiRegressionCheck')}
              aria-label={t('settings.c.skill.skillName')}
              className={FIELD_INPUT}
            />
          </label>

          <label className="block space-y-1">
            <span className={SECTION_LABEL}>{t('settings.c.skill.whenToUse')}</span>
            <input
              value={draft.description}
              onChange={(e) => onChange({ ...draft, description: e.target.value })}
              placeholder={t('settings.c.skill.describeWhenTheAssistantShouldUse')}
              aria-label={t('settings.c.skill.whenToUse')}
              className={FIELD_INPUT}
            />
          </label>

          <label className="block space-y-1">
            <span className={SECTION_LABEL}>{t('settings.c.skill.skillInstructions')}</span>
            <textarea
              rows={8}
              value={draft.body}
              onChange={(e) => onChange({ ...draft, body: e.target.value })}
              placeholder={t('settings.c.skill.enterStepsConstraintsAndOutputRequirements')}
              aria-label={t('settings.c.skill.skillInstructions')}
              className={FIELD_TEXTAREA}
            />
          </label>

          <div className="space-y-1">
            <span className={SECTION_LABEL}>{t('settings.c.skill.saveTo')}</span>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { id: 'global', label: t('settings.c.skill.globalAllProjects'), disabled: false },
                  { id: 'project', label: t('settings.c.skill.projectCurrentWorkspaceOnly'), disabled: !hasWorkspace },
                ] as const
              ).map((opt) => {
                const active = draft.scope === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={!draft.isNew || opt.disabled}
                    onClick={() => onChange({ ...draft, scope: opt.id })}
                    className={[
                      'rounded-[var(--radius-control)] border px-3 py-1.5 text-[length:var(--fs-xs)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed',
                      active
                        ? 'border-[var(--accent)] bg-[var(--accent)]/12 text-[var(--text-primary)] font-medium'
                        : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
                    ].join(' ')}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/30">
            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] cursor-pointer"
            >
              <span className="inline-flex items-center gap-1.5">
                {advancedOpen ? (
                  <ChevronDown className="icon-14" aria-hidden="true" />
                ) : (
                  <ChevronRight className="icon-14" aria-hidden="true" />
                )}
                {t('settings.c.skill.advancedSettings')}
              </span>
              <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {advancedOpen ? t('settings.c.skill.collapse') : t('settings.c.skill.identifierAndTagsOptional')}
              </span>
            </button>

            {advancedOpen ? (
              <div className="space-y-3 border-t border-[var(--border-hairline)] p-3">
                <label className="block space-y-1">
                  <span className={SECTION_LABEL}>{t('settings.c.skill.identifierOptional')}</span>
                  <input
                    value={draft.slug}
                    onChange={(e) => onChange({ ...draft, slug: e.target.value })}
                    placeholder={t('settings.c.skill.generatedIfLeftBlankEG')}
                    aria-label={t('settings.c.skill.identifierOptional')}
                    className={`${FIELD_INPUT} font-[family-name:var(--font-mono)]`}
                  />
                </label>

                <label className="block space-y-1">
                  <span className={SECTION_LABEL}>{t('settings.c.skill.tagsCommaSeparated')}</span>
                  <input
                    value={tagsText}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setTagsText(raw);
                      onChange({ ...draft, tags: parseSkillTagsInput(raw) });
                    }}
                    placeholder={t('settings.c.skill.eGApiRegressionReview')}
                    aria-label={t('settings.c.skill.tags')}
                    className={FIELD_INPUT}
                  />
                </label>
              </div>
            ) : null}
          </div>

          {error ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</div>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              leftIcon={<X className="icon-14" aria-hidden="true" />}
              onClick={onBack}
            >
              {t('settings.c.skill.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              leftIcon={<Save className="icon-14" aria-hidden="true" />}
              loading={busy}
              onClick={onSave}
            >
              {t('settings.c.skill.saveSkill')}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
};

export interface SkillsSettingsPaneProps {
  workspaceRoot?: string | null;
}

export const SkillsSettingsPane: React.FC<SkillsSettingsPaneProps> = ({
  workspaceRoot = null,
}) => {
  const { locale } = useI18n();
  const [subTab, setSubTab] = useState<SkillsSubTab>('skills');
  const [snapshot, setSnapshot] = useState<SkillsOverviewSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [builtinExpanded, setBuiltinExpanded] = useState<boolean | null>(null);
  const [ruleTestPath, setRuleTestPath] = useState('');
  const [draft, setDraft] = useState<SkillDraft | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SkillEntry | null>(null);

  const hasWorkspace = Boolean(workspaceRoot && workspaceRoot.trim());
  const config = snapshot?.config ?? DEFAULT_SKILLS_CONFIG;
  const skills = snapshot?.skills ?? [];
  const rules = snapshot?.rules ?? [];

  const refreshOverview = useCallback(async () => {
    if (!hasSkillHost()) return;
    setLoading(true);
    setError(null);
    const res = await skillListOverview(workspaceRoot);
    if (res.ok && res.data) {
      setSnapshot(res.data);
    } else if (res.message) {
      setError(res.message);
    }
    setLoading(false);
  }, [workspaceRoot]);

  useEffect(() => {
    void refreshOverview();
  }, [refreshOverview]);

  const { customAndExternal, builtinGroups, totalBuiltinCount } = useMemo(
    () => partitionAndFilterSkills(skills, ''),
    [skills, locale],
  );

  const builtinItems = useMemo(
    () => builtinGroups.flatMap((group) => group.items),
    [builtinGroups],
  );
  const showBuiltinExpanded = builtinExpanded ?? (customAndExternal.length === 0 && builtinItems.length > 0);

  const mapSkillToItem = useCallback((entry: SkillEntry) => {
    const sourceText = entry.sourceLabel || SKILL_SOURCE_LABELS[entry.source];
    return {
      id: entry.id,
      label: getSkillDisplayName(entry),
      description: [skillPresetText(entry.source === 'builtin' ? entry.slug : null, 1, entry.description), sourceText]
        .filter(Boolean)
        .join(' · '),
      icon: <Sparkles className="icon-14" aria-hidden="true" />,
      keywords: `${entry.name} ${entry.description} ${entry.sourceLabel ?? ''} ${(entry.tags ?? []).join(' ')} ${entry.slug}`,
    };
  }, [locale]);

  const sections = useMemo(() => {
    const draftItem = draft
      ? [{
        id: '__draft__',
        label: draft.isNew ? t('settings.c.skill.newSkill') : draft.name,
        description: draft.isNew ? '' : t('settings.c.skill.editSkill'),
        icon: <Pencil className="icon-14" aria-hidden="true" />,
        keywords: draft.name,
      }]
      : [];
    return [
      {
        id: 'custom',
        label: t('settings.c.skill.customAndDiscoveredSkillsCount', { count: customAndExternal.length }),
        items: [...draftItem, ...customAndExternal.map(mapSkillToItem)],
        keepWhenEmpty: true,
      },
      {
        id: 'builtin',
        label: t('settings.c.skill.builtInSkillsCount', { count: totalBuiltinCount }),
        items: builtinItems.map(mapSkillToItem),
        collapsible: true,
        collapsed: !showBuiltinExpanded,
        onToggleCollapsed: (nextCollapsed: boolean) => setBuiltinExpanded(!nextCollapsed),
        keepWhenEmpty: true,
      },
    ];
  }, [draft, customAndExternal, builtinItems, totalBuiltinCount, showBuiltinExpanded, mapSkillToItem]);

  const { alwaysRules, conditionalRules } = useMemo(() => partitionRules(rules), [rules]);

  const applyConfigPatch = async (
    patch: UpdateSkillsConfigInput,
  ): Promise<SkillsOverviewSnapshot | null> => {
    setBusy(true);
    setError(null);
    const res = await skillUpdateConfig({ ...patch, workspaceRoot });
    if (res.ok && res.data) {
      setSnapshot(res.data);
      setBusy(false);
      return res.data;
    }
    if (res.message) {
      setError(res.message);
    }
    setBusy(false);
    return null;
  };

  const handleOpenDetail = async (entry: SkillEntry, asCopy = false) => {
    setSelectedSkillId(entry.id);
    setBusy(true);
    setError(null);
    const res = await skillReadContent({ skillId: entry.id, workspaceRoot });
    setBusy(false);
    if (res.ok && res.data) {
      setDraftError(null);
      setDraft(skillDetailToDraft(res.data, asCopy));
      return;
    }
    setError(res.message ?? t('settings.c.skill.couldNotLoadSkillInstructionsTry'));
  };

  const handleSaveDraft = async () => {
    if (!draft) return;
    const validationErr = validateSkillDraft(draft, skills, hasWorkspace);
    if (validationErr) {
      setDraftError(validationErr);
      return;
    }
    setBusy(true);
    setDraftError(null);
    const input = draftToSaveSkillInput(draft, workspaceRoot, skills);
    const res = await skillSave(input);
    setBusy(false);
    if (res.ok) {
      setDraft(null);
      await refreshOverview();
      return;
    }
    setDraftError(res.message ?? t('settings.c.skill.couldNotSaveTheSkillCheck'));
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const targetScope: 'project' | 'global' =
      deleteTarget.source === 'project' ? 'project' : 'global';
    setBusy(true);
    setError(null);
    const res = await skillDelete({
      slug: deleteTarget.slug,
      scope: targetScope,
      ...(targetScope === 'project' && workspaceRoot ? { workspaceRoot } : {}),
    });
    setBusy(false);
    if (res.ok) {
      setDeleteTarget(null);
      await refreshOverview();
      return;
    }
    setError(res.message ?? t('settings.c.skill.couldNotDeleteTheSkillTry'));
  };

  const handleAddMount = async () => {
    const picked = await pickSkillDirectory();
    if (picked.canceled || !picked.path) {
      if (picked.error) setError(picked.error);
      return;
    }
    const dirPath = picked.path.trim();
    if (!dirPath) return;
    const normalizeExactMount = (value: string) =>
      value.trim().replace(/[\\/]+/g, '/').replace(/\/$/, '').replace(/^([A-Z]):/, (_, d: string) => `${d.toLowerCase()}:`);
    const exactKey = normalizeExactMount(dirPath);
    if (config.mounts.some((m) => normalizeExactMount(m.dirPath) === exactKey)) {
      setError(t('settings.c.skill.thisDirectoryIsAlreadyListed'));
      return;
    }
    const nextMount: ExternalSkillMount = {
      id: `mount-${Date.now().toString(36)}`,
      dirPath,
      enabled: true,
      indexMode: 'on-demand',
      addedAt: new Date().toISOString(),
    };
    const nextSnapshot = await applyConfigPatch({ mounts: [...config.mounts, nextMount] });
    if (nextSnapshot && nextSnapshot.config.mounts.length <= config.mounts.length) {
      setError(t('settings.c.skill.thisDirectoryIsAlreadyListed'));
    }
  };

  const handleToggleMountMode = async (mount: ExternalSkillMount) => {
    const nextMode: SkillMountIndexMode =
      mount.indexMode === 'on-demand' ? 'exposed' : 'on-demand';
    await applyConfigPatch({
      mounts: config.mounts.map((m) => (m.id === mount.id ? { ...m, indexMode: nextMode } : m)),
    });
  };

  const handleToggleMountEnabled = async (mount: ExternalSkillMount) => {
    await applyConfigPatch({
      mounts: config.mounts.map((m) => (m.id === mount.id ? { ...m, enabled: !m.enabled } : m)),
    });
  };

  const handleRemoveMount = async (mountId: string) => {
    await applyConfigPatch({
      mounts: config.mounts.filter((m) => m.id !== mountId),
    });
  };

  const closeDraft = () => {
    setDraft(null);
    setDraftError(null);
    if (selectedSkillId === '__draft__') setSelectedSkillId(null);
  };

  const renderSkillDetail = (id: string) => {
    const entry = skills.find((item) => item.id === id);
    if (!entry && !draft) {
      return (
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.c.skill.noSkillsYet')}
        </p>
      );
    }
    if (draft) {
      return (
        <SkillDetailSubpage
          draft={draft}
          error={draftError}
          busy={busy}
          hasWorkspace={hasWorkspace}
          onChange={setDraft}
          onSave={() => void handleSaveDraft()}
          onCopyToCustom={() => {
            setDraft({
              ...draft,
              isNew: true,
              readonlyPreview: false,
              slug: '',
              name: t('settings.c.skill.custom', { name: draft.name }),
              scope: 'global',
            });
            setDraftError(null);
          }}
          onBack={closeDraft}
        />
      );
    }
    if (!entry) return null;
    return (
      <SkillCardRow
        entry={entry}
        busy={busy}
        onToggleEnabled={() => void applyConfigPatch(toggleSkillEnabledPatch(entry, config))}
        onOpenDetail={() => void handleOpenDetail(entry, false)}
        onCopyCustomize={() => void handleOpenDetail(entry, true)}
        onDelete={() => setDeleteTarget(entry)}
        onToggleMountExpose={() => void applyConfigPatch(toggleMountedSkillExposedPatch(entry, config))}
      />
    );
  };

  const testPathClean = ruleTestPath.trim();
  const matchedConditionalCount = testPathClean
    ? conditionalRules.filter((rule) => matchRuleEntry(rule, testPathClean)).length
    : 0;

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.c.skill.skillsAndRules')}</h2>
        </div>

        <div
          role="tablist"
          aria-label={t('settings.c.skill.switchBetweenSkillsAndRules')}
          className="inline-flex rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5"
        >
          {(
            [
              { id: 'skills', label: t('settings.c.skill.skills') },
              { id: 'rules', label: t('settings.c.skill.rules') },
            ] as const
          ).map((tab) => {
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSubTab(tab.id)}
                className={[
                  'px-3 py-1 rounded-[var(--radius-control)] text-[length:var(--fs-xs)] font-medium transition-colors cursor-pointer',
                  active
                    ? 'bg-[var(--bg-island)] text-[var(--text-primary)] shadow-xs'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                ].join(' ')}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {error ? (
        <div className="rounded-[var(--radius-control)] border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-3 py-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {error}
        </div>
      ) : null}

      {subTab === 'skills' ? (
        <div className="space-y-4">
          <MasterDetailLayout
            className="min-[880px]:max-h-[460px]"
            listLabel={t('settings.c.skill.skills')}
            searchPlaceholder={t('settings.c.skill.searchSkillNamesDescriptionsOrTags')}
            loading={loading}
            loadingLabel={t('settings.c.skill.loading')}
            items={[]}
            sections={sections}
            selectedId={draft ? '__draft__' : selectedSkillId}
            hideList={Boolean(draft)}
            onSelect={(id) => {
              if (id === '__draft__') {
                setSelectedSkillId(id);
                return;
              }
              setDraft(null);
              setDraftError(null);
              setSelectedSkillId(id);
            }}
            createAction={{
              label: t('settings.c.skill.newSkill'),
              disabled: busy,
              onClick: () => {
                setDraftError(null);
                setDraft(newSkillDraft(hasWorkspace ? 'project' : 'global'));
                setSelectedSkillId('__draft__');
              },
            }}
            renderDetail={renderSkillDetail}
            emptyDetail={
              <div className={`${ISLAND_CARD} text-[length:var(--fs-xs)] text-[var(--text-muted)]`}>
                {t('settings.c.skill.noSkillsYet')}
              </div>
            }
          />

          <div className="space-y-2.5">
            <div className={SECTION_LABEL}>{t('settings.c.skill.externalDiscoveryAndReadOnlyDirectories')}</div>
            <div className={`${ISLAND_CARD} space-y-3`}>
              <div className="space-y-2.5">
                {AUTO_DISCOVER_ITEMS.map((item) => {
                  const checked = config.autoDiscoverExternal[item.key];
                  return (
                    <div key={item.key} className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                          {item.label}
                        </div>
                        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                          {item.desc}
                        </div>
                      </div>
                      <PaneSwitch
                        checked={checked}
                        label={item.label}
                        disabled={busy}
                        onToggle={() =>
                          void applyConfigPatch({
                            autoDiscoverExternal: {
                              ...config.autoDiscoverExternal,
                              [item.key]: !checked,
                            },
                          })
                        }
                      />
                    </div>
                  );
                })}
              </div>

              <div className="border-t border-[var(--border-hairline)] pt-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                      {t('settings.c.skill.readOnlySkillDirectories')}
                    </div>
                    <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                      {t('settings.c.skill.chooseWhenToMakeTheSkills')}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
                    disabled={busy}
                    onClick={() => void handleAddMount()}
                  >
                    {t('settings.c.skill.addDirectory')}
                  </Button>
                </div>

                {config.mounts.length === 0 ? (
                  <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                    {t('settings.c.skill.noDirectories')}
                  </div>
                ) : (
                  <div className="@container/skill-mounts space-y-2">
                    {config.mounts.map((mount) => (
                      <div
                        key={mount.id}
                        className="grid min-w-0 grid-cols-1 items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 px-3 py-2 @min-[44rem]/skill-mounts:grid-cols-[minmax(0,1fr)_17rem]"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)]">
                            {mount.dirPath}
                          </div>
                          <div className="mt-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                            {mount.indexMode === 'on-demand'
                              ? t('settings.c.skill.discoverOnDemand')
                              : t('settings.c.skill.alwaysAvailable')}
                          </div>
                        </div>

                        <div
                          data-skill-mount-actions=""
                          className="flex flex-wrap items-center gap-1.5 @min-[44rem]/skill-mounts:grid @min-[44rem]/skill-mounts:grid-cols-[11rem_2.5rem_2.5rem]"
                        >
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => void handleToggleMountMode(mount)}
                          >
                            {mount.indexMode === 'on-demand' ? t('settings.c.skill.makeAlwaysAvailable') : t('settings.c.skill.makeDiscoverableOnDemand')}
                          </Button>
                          <div className="flex justify-center">
                            <PaneSwitch
                              checked={mount.enabled}
                              label={t('settings.c.skill.enableDirectory', { path: mount.dirPath })}
                              disabled={busy}
                              onToggle={() => void handleToggleMountEnabled(mount)}
                            />
                          </div>
                          <Button
                            size="sm"
                            variant="ghost-danger"
                            className="justify-self-center"
                            aria-label={t('settings.c.skill.removeDirectory', { path: mount.dirPath })}
                            disabled={busy}
                            onClick={() => void handleRemoveMount(mount.id)}
                          >
                            <Trash2 className="icon-14" aria-hidden="true" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className={`${ISLAND_CARD} space-y-2`}>
            <div className="flex items-center justify-between gap-2">
              <span className={SECTION_LABEL}>{t('settings.c.skill.testAPath')}</span>
              {testPathClean ? (
                <span className={BADGE_TAG}>{t('settings.c.skill.matches')}{' '} {matchedConditionalCount} {' '}{t('settings.c.skill.conditionalRules')}</span>
              ) : null}
            </div>
            <input
              value={ruleTestPath}
              onChange={(e) => setRuleTestPath(e.target.value)}
              placeholder={t('settings.c.skill.enterARelativePathEG')}
              aria-label={t('settings.c.skill.testAPath')}
              className={`${FIELD_INPUT} font-[family-name:var(--font-mono)]`}
            />
          </div>

          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5">
              <ShieldCheck className="icon-14 text-[var(--accent)]" aria-hidden="true" />
              <span className={SECTION_LABEL}>{t('settings.c.skill.alwaysOnRulesCount', { count: alwaysRules.length })}</span>
            </div>

            {alwaysRules.length === 0 ? (
              <div className={`${ISLAND_CARD} text-[length:var(--fs-xs)] text-[var(--text-muted)]`}>
                {t('settings.c.skill.noAlwaysOnRulesOrProject')}
              </div>
            ) : (
              <div className="space-y-2">
                {alwaysRules.map((rule) => (
                  <div key={rule.id} className={ISLAND_CARD}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                            {rule.name}
                          </span>
                          <span className={BADGE_TAG}>
                            {RULE_SOURCE_LABELS[rule.source] ?? t('settings.c.skill.rules')}
                          </span>
                          <span className={BADGE_TAG}>{t('settings.c.skill.alwaysApplies')}</span>
                        </div>
                        <div className="truncate font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]">
                          {rule.filePath}
                        </div>
                        {rule.preview ? (
                          <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)] line-clamp-2">
                            {rule.preview}
                          </p>
                        ) : null}
                      </div>
                      <PaneSwitch
                        checked={rule.enabled}
                        label={t('settings.c.skill.enableRule', { name: rule.name })}
                        disabled={busy}
                        onToggle={() =>
                          void applyConfigPatch(toggleRuleEnabledPatch(rule, config))
                        }
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5">
              <Layers className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
              <span className={SECTION_LABEL}>{t('settings.c.skill.conditionalRules2Count', { count: conditionalRules.length })}</span>
            </div>

            {conditionalRules.length === 0 ? (
              <div className={`${ISLAND_CARD} text-[length:var(--fs-xs)] text-[var(--text-muted)]`}>
                {t('settings.c.skill.noRulesYet')}
              </div>
            ) : (
              <div className="space-y-2">
                {conditionalRules.map((rule) => {
                  const matched = Boolean(testPathClean && matchRuleEntry(rule, testPathClean));
                  return (
                    <div
                      key={rule.id}
                      className={[
                        ISLAND_CARD,
                        matched ? 'border-[var(--accent)] bg-[var(--accent)]/8' : '',
                      ].join(' ')}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                              {rule.name}
                            </span>
                            <span className={BADGE_TAG}>
                              {RULE_SOURCE_LABELS[rule.source] ?? t('settings.c.skill.rules')}
                            </span>
                            {matched ? (
                              <span className="shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--accent)]/15 text-[length:var(--fs-count)] text-[var(--accent)] font-medium">
                                {t('settings.c.skill.matchesTheTestPath')}
                              </span>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {rule.globs.map((g) => (
                              <span
                                key={g}
                                className={`${BADGE_TAG} font-[family-name:var(--font-mono)]`}
                              >
                                {g}
                              </span>
                            ))}
                          </div>
                          {rule.preview ? (
                            <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)] line-clamp-2">
                              {rule.preview}
                            </p>
                          ) : null}
                        </div>
                        <PaneSwitch
                          checked={rule.enabled}
                          label={t('settings.c.skill.enableRule', { name: rule.name })}
                          disabled={busy}
                          onToggle={() =>
                            void applyConfigPatch(toggleRuleEnabledPatch(rule, config))
                          }
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      <ModalDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={t('settings.c.skill.deleteSkill')}
        description={
          deleteTarget
            ? t('settings.c.skill.deleteSkillItWillBePermanently', { name: deleteTarget.name })
            : undefined
        }
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setDeleteTarget(null)}>
              {t('settings.c.skill.cancel')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              loading={busy}
              onClick={() => void handleConfirmDelete()}
            >
              {t('settings.c.skill.confirmDeletion')}
            </Button>
          </>
        }
      >
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.c.skill.ifThisSkillOverridesALower')}
        </p>
      </ModalDialog>
    </section>
  );
};
