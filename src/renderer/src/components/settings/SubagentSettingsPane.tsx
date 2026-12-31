import { getSkillDisplayName } from './SkillsSettingsPane';
import { getLocale, t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Bot, ChevronDown, ChevronRight, Pencil, Save, Trash2, X } from 'lucide-react';
import type {
  DeleteSubagentProfileInput,
  CollaborationScope,
  Project,
  ProviderConfigPublic,
  SaveSubagentProfileInput,
  SkillEntry,
  SubagentDefaultRelation,
  SubagentProfile,
  SubagentRelationMode,
  SubagentScope,
  TeamTemplate,
  TeamWorkspaceMode,
} from '@shared/contracts';
import { TEAM_WORKSPACE_MODES } from '@shared/contracts';
import { archivedTeamReferencesProfile, teamReferencesProfile } from '@shared/collaboration-reference';
import type { AppSettings } from '@renderer/types/bridge';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { hasSkillHost, skillListOverview } from '@renderer/services/skill-host';
import { PaneSwitch } from './PaneSwitch';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { MasterDetailLayout } from './MasterDetailLayout';
import { CollaborationScopePicker } from '@renderer/components/settings/CollaborationScopePicker';
import {
  DEFAULT_SCOPE_FILTER,
  ScopeFilterDropdown,
  isScopeFilterActive,
  type ScopeFilterValue,
} from '@renderer/components/settings/ScopeFilterDropdown';

const SUBAGENT_PRESET_KEYS = {
  'code-reviewer': ['settings.c.subagent.preset.code-reviewer.name', 'settings.c.subagent.preset.code-reviewer.description'],
  'issue-investigator': ['settings.c.subagent.preset.issue-investigator.name', 'settings.c.subagent.preset.issue-investigator.description'],
  'test-engineer': ['settings.c.subagent.preset.test-engineer.name', 'settings.c.subagent.preset.test-engineer.description'],
  'feature-engineer': ['settings.c.subagent.preset.feature-engineer.name', 'settings.c.subagent.preset.feature-engineer.description'],
  'docs-specialist': ['settings.c.subagent.preset.docs-specialist.name', 'settings.c.subagent.preset.docs-specialist.description'],
  'frontend-ui': ['settings.c.subagent.preset.frontend-ui.name', 'settings.c.subagent.preset.frontend-ui.description'],
  'research-analyst': ['settings.c.subagent.preset.research-analyst.name', 'settings.c.subagent.preset.research-analyst.description'],
  'writer': ['settings.c.subagent.preset.writer.name', 'settings.c.subagent.preset.writer.description'],
  'editor': ['settings.c.subagent.preset.editor.name', 'settings.c.subagent.preset.editor.description'],
} as const;

function subagentPresetText(id: string | null | undefined, field: 0 | 1, fallback: string): string {
  const keys = id && Object.hasOwn(SUBAGENT_PRESET_KEYS, id)
    ? SUBAGENT_PRESET_KEYS[id as keyof typeof SUBAGENT_PRESET_KEYS]
    : undefined;
  return keys ? t(keys[field]) : fallback;
}

export function getSubagentDisplayName(profile: Pick<SubagentProfile, 'builtin' | 'slug' | 'name'>): string {
  return subagentPresetText(profile.builtin ? profile.slug : null, 0, profile.name);
}

const ISLAND_CARD =
  'rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5';
const FIELD_INPUT =
  'min-h-[32px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none';
const FIELD_TEXTAREA =
  'w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[length:var(--fs-sm)] text-[var(--text-primary)] leading-[var(--lh-base)] focus:border-[var(--focus-ring)] focus:outline-none thin-scrollbar resize-y';
const BADGE_TAG =
  'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-muted)]';

const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const SUBAGENT_DEFAULT_RELATION_OPTIONS: ReadonlyArray<{
  value: SubagentDefaultRelation;
  label: string;
  desc: string;
}> = [
  {
    value: 'independent',
    get label() { return t('settings.c.subagent.independentSpecialist'); },
    get desc() { return t('settings.c.subagent.runsInItsOwnSessionAnd'); },
  },
  {
    value: 'team',
    get label() { return t('settings.c.subagent.joinTeamAutomatically'); },
    get desc() { return t('settings.c.subagent.joinsTheCurrentTeamWhenPossible'); },
  },
];

export const SUBAGENT_RELATION_MODE_LABELS: Record<SubagentRelationMode, string> = {
  get inherit() { return t('settings.c.subagent.useGlobalDefault'); },
  get independent() { return t('settings.c.subagent.independentSpecialist'); },
  get team() { return t('settings.c.subagent.joinTeamAutomatically'); },
};

export const SUBAGENT_SCOPE_LABELS: Record<SubagentScope, string> = {
  get project() { return t('settings.c.subagent.project'); },
  get global() { return t('settings.c.subagent.global'); },
};

export const SUBAGENT_WORKSPACE_LABELS: Record<TeamWorkspaceMode, string> = {
  get inherit() { return t('settings.c.subagent.useCurrentWorkspace'); },
  get share() { return t('settings.c.subagent.sharedCopy'); },
  get branch() { return t('settings.c.subagent.independentCopy'); },
};

export interface SubagentProfileDraft {
  assetId?: string;
  assetScope?: CollaborationScope;
  providerId?: string | null;
  tags?: string[];
  isNew: boolean;
  originalSlug?: string;
  originalScope?: SubagentScope;
  slug: string;
  name: string;
  description: string;
  systemPrompt: string;
  scope: SubagentScope;
  modelId: string | null;
  enableWrite: boolean;
  enableMcp: boolean;
  workspaceMode: TeamWorkspaceMode;
  autoMatch: boolean;
  relationMode: SubagentRelationMode;
  defaultSkills?: string[];
}

export function suggestSubagentSlug(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (ascii && SLUG_PATTERN.test(ascii)) return ascii;
  return '';
}

export function newSubagentProfileDraft(scope: SubagentScope = 'project'): SubagentProfileDraft {
  return {
    isNew: true,
    assetScope: { kind: 'global' },
    slug: '',
    name: '',
    description: '',
    systemPrompt: '',
    scope,
    modelId: null,
    enableWrite: false,
    enableMcp: false,
    workspaceMode: 'inherit',
    autoMatch: true,
    relationMode: 'inherit',
    defaultSkills: [],
  };
}

export function subagentProfileToDraft(profile: SubagentProfile): SubagentProfileDraft {
  return {
    isNew: false,
    assetId: profile.assetId,
    assetScope: profile.assetScope ?? { kind: 'global' },
    providerId: profile.providerId,
    tags: profile.tags ?? [],
    originalSlug: profile.slug,
    originalScope: profile.scope,
    slug: profile.slug,
    name: profile.name,
    description: profile.description,
    systemPrompt: profile.systemPrompt,
    scope: profile.scope,
    modelId: profile.modelId ?? null,
    enableWrite: Boolean(profile.enableWrite),
    enableMcp: Boolean(profile.enableMcp),
    workspaceMode: profile.workspaceMode ?? 'inherit',
    autoMatch: Boolean(profile.autoMatch),
    relationMode: profile.relationMode ?? 'inherit',
    defaultSkills: [...(profile.defaultSkills ?? [])],
  };
}

function isSubagentSlugConflict(
  candidate: string,
  draft: Pick<SubagentProfileDraft, 'scope' | 'isNew' | 'assetId' | 'originalSlug' | 'originalScope' | 'assetScope'>,
  existing: readonly SubagentProfile[],
): boolean {
  return existing.some((item) => {
    if (item.slug !== candidate) return false;
    if (draft.assetId && item.assetId && item.assetId === draft.assetId) return false;
    if (
      !draft.isNew &&
      item.slug === draft.originalSlug &&
      item.scope === draft.originalScope &&
      !draft.assetId &&
      !item.assetId
    ) {
      return false;
    }
    if (draft.assetScope?.kind === 'projects' && item.assetScope?.kind === 'projects') {
      const overlaps = draft.assetScope.projectIds.some(
        (id) => item.assetScope?.kind === 'projects' && item.assetScope.projectIds.includes(id),
      );
      if (!overlaps) return false;
    }
    return item.scope === draft.scope;
  });
}

function hashSubagentName(name: string): string {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).slice(0, 6) || 'custom';
}

export function resolveSubagentSlug(
  draft: Pick<
    SubagentProfileDraft,
    'slug' | 'name' | 'scope' | 'isNew' | 'assetId' | 'originalSlug' | 'originalScope' | 'assetScope'
  >,
  existing: readonly SubagentProfile[] = [],
): string {
  const manual = draft.slug.trim();
  if (manual) return manual;

  const base =
    suggestSubagentSlug(draft.name) || `agent-${hashSubagentName(draft.name.trim() || 'agent')}`;
  if (!isSubagentSlugConflict(base, draft, existing)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!isSubagentSlugConflict(candidate, draft, existing)) return candidate;
  }
  return `${base.slice(0, 56)}-${Date.now().toString(36).slice(-6)}`;
}

export function buildDefaultSubagentSystemPrompt(
  draft: Pick<SubagentProfileDraft, 'name' | 'description' | 'enableWrite'>,
): string {
  const name = draft.name.trim() || '专员';
  const desc = draft.description.trim();
  const boundary = draft.enableWrite
    ? '仅在任务需要时修改相关文件，改动前先核对范围并保持最小变更。'
    : '严格保持只读分析，禁止修改文件或执行写入命令。';
  return `你是「${name}」。职责：${desc}。${boundary}`;
}

export function validateSubagentProfileDraft(
  draft: SubagentProfileDraft,
  existing: readonly SubagentProfile[] = [],
  hasWorkspace = true,
): string | null {
  const name = draft.name.trim();
  if (!name) return t('settings.c.subagent.enterASpecialistName');
  if (name.length > 80) return t('settings.c.subagent.specialistNamesCanContainUpTo');
  const slug = draft.slug.trim();
  if (slug && !SLUG_PATTERN.test(slug)) {
    return t('settings.c.subagent.useLowercaseLettersDigitsHyphensOr');
  }
  if (!draft.assetScope && draft.scope === 'project' && !hasWorkspace) {
    return t('settings.c.subagent.openAWorkspaceToSaveA');
  }
  if (slug && isSubagentSlugConflict(slug, draft, existing)) {
    return t('settings.c.subagent.alreadyHasAnEntryWithThe', { scope: SUBAGENT_SCOPE_LABELS[draft.scope], slug });
  }
  if (!draft.description.trim()) return t('settings.c.subagent.enterAShortDescriptionOfThe');
  if (draft.description.trim().length > 240) return t('settings.c.subagent.roleDescriptionsCanContainUpTo');
  return null;
}

export function parseSubagentTagsInput(raw: string): string[] {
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

const WRITE_MODE_REDUNDANT_TAGS = new Set(['只读', '实现', '可写']);

export function collectProfileTags(profiles: readonly SubagentProfile[]): string[] {
  const seen = new Set<string>();
  for (const profile of profiles) {
    for (const raw of profile.tags ?? []) {
      const tag = raw.trim();
      if (tag) seen.add(tag);
    }
  }
  return [...seen];
}

export function filterProfilesByTag(
  profiles: readonly SubagentProfile[],
  activeTag: string | null,
): SubagentProfile[] {
  if (!activeTag) return [...profiles];
  return profiles.filter((profile) =>
    (profile.tags ?? []).some((tag) => tag.trim() === activeTag),
  );
}

export type SubagentScopeFilter = 'all' | 'global' | 'projects';
export type SubagentWriteModeFilter = 'all' | 'readonly' | 'writable';

function normalizePathForMatch(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function profileMatchesSelectedProjects(
  profile: SubagentProfile,
  selectedProjectIds: readonly string[],
  projectMap: ReadonlyMap<string, Project>,
): boolean {
  if (profile.builtin) return false;
  const selectedSet = new Set(selectedProjectIds);
  if (profile.assetScope?.kind === 'projects') {
    return profile.assetScope.projectIds.some((id) => selectedSet.has(id));
  }
  if (profile.scope !== 'project') return false;
  if (selectedSet.size === 0) return true;

  const maybeWorkspaceRoot = (profile as { workspaceRoot?: string }).workspaceRoot;
  const normWorkspace = maybeWorkspaceRoot ? normalizePathForMatch(maybeWorkspaceRoot) : '';
  const normFile = profile.filePath ? normalizePathForMatch(profile.filePath) : '';

  for (const pid of selectedSet) {
    const proj = projectMap.get(pid);
    if (!proj) continue;
    const normRoot = normalizePathForMatch(proj.rootPath);
    if (!normRoot) continue;
    if (normWorkspace && normWorkspace === normRoot) return true;
    if (normFile && (normFile === normRoot || normFile.startsWith(`${normRoot}/`))) return true;
  }
  return false;
}

export function filterSubagentProfiles(
  profiles: readonly SubagentProfile[],
  options: {
    query?: string;
    scopeFilter?: ScopeFilterValue | SubagentScopeFilter;
    writeFilter?: SubagentWriteModeFilter;
    activeTag?: string | null;
    teams?: readonly TeamTemplate[];
    projects?: readonly Project[];
  },
): SubagentProfile[] {
  const {
    query = '',
    scopeFilter = DEFAULT_SCOPE_FILTER,
    writeFilter = 'all',
    activeTag = null,
    teams = [],
    projects = [],
  } = options;
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const resolvedScope: ScopeFilterValue =
    typeof scopeFilter === 'string'
      ? scopeFilter === 'projects'
        ? { mode: 'projects', projectIds: [] }
        : { mode: 'global', projectIds: [] }
      : scopeFilter;

  return profiles.filter((profile) => {
    if (activeTag && !(profile.tags ?? []).some((tag) => tag.trim() === activeTag)) {
      return false;
    }

    if (writeFilter === 'readonly' && profile.enableWrite) return false;
    if (writeFilter === 'writable' && !profile.enableWrite) return false;

    if (resolvedScope.mode === 'global') {
      const isGlobalScoped =
        Boolean(profile.builtin) ||
        (profile.assetScope
          ? profile.assetScope.kind === 'global'
          : profile.scope === 'global');
      if (!isGlobalScoped) return false;
    } else if (resolvedScope.mode === 'projects') {
      if (resolvedScope.projectIds.length > 0) {
        if (!profileMatchesSelectedProjects(profile, resolvedScope.projectIds, projectMap)) {
          return false;
        }
      } else {
        const isProjectScoped =
          !profile.builtin &&
          (profile.assetScope?.kind === 'projects' || profile.scope === 'project');
        if (!isProjectScoped) return false;
      }
    }

    if (tokens.length === 0) return true;

    const projectTerms: string[] = [];
    if (profile.assetScope?.kind === 'projects') {
      for (const pid of profile.assetScope.projectIds) {
        projectTerms.push(pid);
        const proj = projectMap.get(pid);
        if (proj) {
          projectTerms.push(proj.name, proj.rootPath);
        }
      }
    } else {
      projectTerms.push(t('settings.c.subagent.global2'), 'global');
    }

    const backlinkTeams = teamsReferencingProfile(teams, profile).map((t) => t.name);
    const workspaceMode = profile.workspaceMode ?? 'inherit';
    const writeTerms = profile.enableWrite ? '可写 实现 writable' : '只读 readonly';
    const haystack = [
      profile.name,
      getSubagentDisplayName(profile),
      profile.slug,
      `@${profile.slug}`,
      profile.description,
      subagentPresetText(profile.builtin ? profile.slug : null, 1, profile.description),
      writeTerms,
      ...(profile.tags ?? []),
      profile.filePath,
      workspaceMode,
      SUBAGENT_WORKSPACE_LABELS[workspaceMode],
      ...projectTerms,
      ...backlinkTeams,
    ]
      .join(' ')
      .toLowerCase();

    return tokens.every((token) => haystack.includes(token));
  });
}

export function draftToSaveSubagentProfileInput(
  draft: SubagentProfileDraft,
  workspaceRoot?: string | null,
  existing: readonly SubagentProfile[] = [],
): SaveSubagentProfileInput {
  const cleanTags = parseSubagentTagsInput((draft.tags ?? []).join(','));
  const resolvedSlug = resolveSubagentSlug(draft, existing);
  const resolvedPrompt = draft.systemPrompt.trim() || buildDefaultSubagentSystemPrompt(draft);
  const cleanDefaultSkills = [...new Set((draft.defaultSkills ?? []).map((s) => s.trim()).filter(Boolean))];
  return {
    slug: resolvedSlug,
    ...(draft.assetId ? { assetId: draft.assetId } : {}),
    ...(draft.assetScope ? { assetScope: draft.assetScope } : {}),
    providerId: draft.providerId ?? null,
    tags: cleanTags,
    defaultSkills: cleanDefaultSkills,
    name: draft.name.trim(),
    description: draft.description.trim(),
    systemPrompt: resolvedPrompt,
    scope: draft.scope,
    ...(draft.scope === 'project' && workspaceRoot ? { workspaceRoot } : {}),
    modelId: draft.modelId || null,
    enableWrite: draft.enableWrite,
    enableMcp: draft.enableMcp,
    workspaceMode: draft.workspaceMode,
    autoMatch: draft.autoMatch,
    relationMode: draft.relationMode,
  };
}

export function groupSubagentProfilesByScope(profiles: readonly SubagentProfile[]): {
  project: SubagentProfile[];
  global: SubagentProfile[];
} {
  const project: SubagentProfile[] = [];
  const global: SubagentProfile[] = [];
  for (const profile of profiles) {
    if (profile.scope === 'project') project.push(profile);
    else global.push(profile);
  }
  return { project, global };
}

/** 档案卡片的「所属团队」一条：队伍名 + 该档案在队里的席位职责（去重后给悬停说明用）。 */
export interface SubagentTeamBacklink {
  id: string;
  name: string;
  duties: string[];
}

/**
 * 档案被哪些持久队伍引用。判定规则直接用 `teamReferencesProfile`（与 core 反查同一份实现），
 * 这里只负责把「档案的 assetId + slug」和「HTTP 形状的队伍列表」映射成卡片要的展示数据。
 *
 * 为什么渲染层自己筛一遍：设置页本来就用 `collaborationCatalog({ all: true })` 取档案，
 * 同一次返回里已经带上了全部队伍模板——包括内置预设（`teamTemplateList` 拿不到内置），
 * 为一个只读徽标再开一条 IPC 不划算。
 */
export function teamsReferencingProfile(
  teams: readonly TeamTemplate[],
  profile: Pick<SubagentProfile, 'assetId' | 'slug'>,
): SubagentTeamBacklink[] {
  return collectBacklinks(teams, profile, teamReferencesProfile);
}

/**
 * 只被**已归档**队伍引用的数量。
 *
 * 归档不算在役引用，但仍然是引用：档案删掉后用户取消归档那支队，席位就指向不存在的档案。
 * 所以「未被引用」这个空态必须能区分「真的没人用」与「只有退役队伍还在用」，
 * 否则界面是在诱导用户删掉一份仍被需要的档案。
 */
export function archivedTeamsReferencingProfile(
  teams: readonly TeamTemplate[],
  profile: Pick<SubagentProfile, 'assetId' | 'slug'>,
): number {
  return collectBacklinks(teams, profile, archivedTeamReferencesProfile).length;
}

function collectBacklinks(
  teams: readonly TeamTemplate[],
  profile: Pick<SubagentProfile, 'assetId' | 'slug'>,
  match: (team: TeamTemplate, ids: readonly string[]) => { duties: string[] } | null,
): SubagentTeamBacklink[] {
  const ids: string[] = [];
  if (profile.assetId) ids.push(profile.assetId);
  if (profile.slug) ids.push(profile.slug);
  const backlinks: SubagentTeamBacklink[] = [];
  for (const team of teams) {
    const hit = match(team, ids);
    if (hit) backlinks.push({ id: team.id, name: team.name, duties: hit.duties });
  }
  return backlinks;
}


export interface SubagentSettingsPaneProps {
  settings: AppSettings;
  providers: ProviderConfigPublic[];
  workspaceRoot?: string | null;
  initialProfiles?: readonly SubagentProfile[];
  initialEditorDraft?: SubagentProfileDraft | null;
  initialScopeFilter?: ScopeFilterValue;
  onUpdateSettings: (next: AppSettings) => Promise<boolean>;
}

interface ProfileEditorProps {
  draft: SubagentProfileDraft;
  error: string | null;
  busy: boolean;
  hasWorkspace: boolean;
  workspaceRoot?: string | null;
  providers: ProviderConfigPublic[];
  projects: Project[];
  onChange: (next: SubagentProfileDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}

const SubagentProfileEditor: React.FC<ProfileEditorProps> = ({
  draft,
  error,
  busy,
  workspaceRoot = null,
  providers,
  projects,
  onChange,
  onSave,
  onCancel,
}) => {
  useI18n();
  const [slugTouched, setSlugTouched] = useState(!draft.isNew);
  const [tagsText, setTagsText] = useState(() => (draft.tags ?? []).join(', '));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [availableSkills, setAvailableSkills] = useState<SkillEntry[]>([]);
  useEffect(() => {
    setSlugTouched(!draft.isNew);
    setTagsText((draft.tags ?? []).join(', '));
    setAdvancedOpen(false);
    // 只在切换不同编辑对象时重设本地输入缓冲；普通打字不反向覆盖，免得吃掉末尾逗号。
  }, [draft.isNew, draft.assetId, draft.originalSlug, draft.originalScope]);

  useEffect(() => {
    if (!hasSkillHost()) return;
    let active = true;
    void skillListOverview(workspaceRoot).then((res) => {
      if (!active || !res.ok || !res.data) return;
      setAvailableSkills(res.data.skills.filter((item) => item.enabled && !item.shadowedBy));
    });
    return () => {
      active = false;
    };
  }, [workspaceRoot]);

  const modelOptions = useMemo(() => {
    const rows: Array<{ modelId: string; providerId: string; providerName: string }> = [];
    for (const provider of providers) {
      const seen = new Set<string>();
      for (const candidate of [provider.defaultModelId, ...(provider.models ?? [])]) {
        const modelId = typeof candidate === 'string' ? candidate.trim() : '';
        if (!modelId || seen.has(modelId)) continue;
        seen.add(modelId);
        rows.push({ modelId, providerId: provider.id, providerName: provider.name });
      }
    }
    return rows;
  }, [providers]);

  const matchedModel = draft.modelId
    ? draft.providerId
      ? modelOptions.find(
          (item) => item.providerId === draft.providerId && item.modelId === draft.modelId,
        ) ?? null
      : modelOptions.find((item) => item.modelId === draft.modelId) ?? null
    : null;
  const orphanModelValue =
    draft.modelId && !matchedModel
      ? JSON.stringify([draft.providerId ?? '', draft.modelId])
      : '';
  const modelSelectValue = matchedModel
    ? JSON.stringify([matchedModel.providerId, matchedModel.modelId])
    : orphanModelValue;

  return (
    <div className="space-y-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-4">
      <label className="block space-y-1">
        <span className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.c.subagent.specialistName')}
        </span>
        <input
          value={draft.name}
          onChange={(e) => {
            const name = e.target.value;
            const autoSlug = !slugTouched && draft.isNew ? suggestSubagentSlug(name) : draft.slug;
            onChange({ ...draft, name, slug: autoSlug });
          }}
          aria-label={t('settings.c.subagent.specialistName')}
          placeholder={t('settings.c.subagent.eGCodeReviewer')}
          className={FIELD_INPUT}
        />
      </label>

      <label className="block space-y-1">
        <span className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.c.subagent.roleSummary')}
        </span>
        <input
          value={draft.description}
          onChange={(e) => onChange({ ...draft, description: e.target.value })}
          aria-label={t('settings.c.subagent.roleSummary')}
          placeholder={t('settings.c.subagent.eGReviewChangesEdgeCases')}
          className={FIELD_INPUT}
        />
      </label>

      <label className="block space-y-1">
        <span className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.c.subagent.roleInstructionsOptional')}
        </span>
        <textarea
          rows={4}
          value={draft.systemPrompt}
          onChange={(e) => onChange({ ...draft, systemPrompt: e.target.value })}
          aria-label={t('settings.c.subagent.roleInstructionsOptional')}
          placeholder={t('settings.c.subagent.leaveBlankToGenerateInstructionsFrom')}
          className={FIELD_TEXTAREA}
        />
      </label>

      <div className="grid grid-cols-1 gap-2.5 min-[560px]:grid-cols-2">
        <CollaborationScopePicker value={draft.assetScope ?? { kind: 'global' }} projects={projects}
          onChange={(assetScope) => onChange({ ...draft, assetScope })} />

        <label className="block space-y-1">
          <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.c.subagent.model')}
          </span>
          <SelectMenu
            value={modelSelectValue}
            onValueChange={(raw) => {
              if (!raw) {
                onChange({ ...draft, modelId: null, providerId: null });
                return;
              }
              const row = modelOptions.find(
                (item) => JSON.stringify([item.providerId, item.modelId]) === raw,
              );
              if (row) {
                onChange({ ...draft, modelId: row.modelId, providerId: row.providerId });
              }
            }}
            ariaLabel={t('settings.c.subagent.model')}
            options={[
              { value: '', label: t('settings.c.subagent.useMainSessionModelDefault') },
              ...(orphanModelValue
                ? [{
                  value: orphanModelValue,
                  label: draft.providerId
                    ? `${draft.providerId} · ${draft.modelId}`
                    : (draft.modelId ?? ''),
                }]
                : []),
              ...modelOptions.map((row) => ({
                value: JSON.stringify([row.providerId, row.modelId]),
                label: `${row.providerName} · ${row.modelId}`,
              })),
            ]}
          />
        </label>
      </div>

      <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 p-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">{t('settings.c.subagent.allowFileEdits')}</div>
            <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.c.subagent.whenOffTheSpecialistCanOnly')}
            </div>
          </div>
          <PaneSwitch
            checked={draft.enableWrite}
            label={t('settings.c.subagent.allowFileEdits')}
            onToggle={() => onChange({ ...draft, enableWrite: !draft.enableWrite })}
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">{t('settings.c.subagent.selectAutomatically')}</div>
            <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.c.subagent.whenEnabledTheMainSessionCan')}
            </div>
          </div>
          <PaneSwitch
            checked={draft.autoMatch}
            label={t('settings.c.subagent.selectAutomatically')}
            onToggle={() => onChange({ ...draft, autoMatch: !draft.autoMatch })}
          />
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
            {t('settings.c.subagent.advancedSettings')}
          </span>
          <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {advancedOpen ? t('settings.c.subagent.collapse') : t('settings.c.subagent.identifierWorkspaceModeAndTags')}
          </span>
        </button>

        {advancedOpen ? (
          <div className="space-y-3 border-t border-[var(--border-hairline)] p-3">
            <label className="block space-y-1">
              <span className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                {t('settings.c.subagent.identifierOptional')}
              </span>
              <input
                value={draft.slug}
                onChange={(e) => {
                  setSlugTouched(true);
                  onChange({ ...draft, slug: e.target.value });
                }}
                aria-label={t('settings.c.subagent.identifierOptional')}
                placeholder={t('settings.c.subagent.generatedIfLeftBlankEG')}
                className={`${FIELD_INPUT} font-[family-name:var(--font-mono)]`}
              />
            </label>

            <div className="grid grid-cols-1 gap-2.5 min-[560px]:grid-cols-2">
              <label className="block space-y-1">
                <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  {t('settings.c.subagent.workspaceMode')}
                </span>
                <SelectMenu
                  value={draft.workspaceMode}
                  onValueChange={(next) =>
                    onChange({ ...draft, workspaceMode: next as TeamWorkspaceMode })
                  }
                  ariaLabel={t('settings.c.subagent.workspaceMode')}
                  options={TEAM_WORKSPACE_MODES.map((mode) => ({
                    value: mode,
                    label: SUBAGENT_WORKSPACE_LABELS[mode],
                  }))}
                />
              </label>

              <label className="block space-y-1">
                <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  {t('settings.c.subagent.tagsCommaSeparated')}
                </span>
                <input
                  aria-label={t('settings.c.subagent.tags')}
                  placeholder={t('settings.c.subagent.eGReviewDocumentation')}
                  className={FIELD_INPUT}
                  value={tagsText}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setTagsText(raw);
                    onChange({ ...draft, tags: parseSubagentTagsInput(raw) });
                  }}
                />
              </label>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                  {t('settings.c.subagent.allowMcpTools')}
                </div>
                <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.c.subagent.externalToolsCanModifyDataUse')}
                </div>
              </div>
              <PaneSwitch
                checked={draft.enableMcp}
                label={t('settings.c.subagent.allowMcpTools')}
                onToggle={() => onChange({ ...draft, enableMcp: !draft.enableMcp })}
              />
            </div>

            {availableSkills.length > 0 || (draft.defaultSkills?.length ?? 0) > 0 ? (
              <div className="space-y-1.5 border-t border-[var(--border-hairline)] pt-2.5">
                <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                  {t('settings.c.subagent.defaultSkillsOptional')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {availableSkills.map((skill) => {
                    const selected = (draft.defaultSkills ?? []).includes(skill.slug);
                    return (
                      <button
                        key={skill.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => {
                          const current = draft.defaultSkills ?? [];
                          const next = selected
                            ? current.filter((s) => s !== skill.slug)
                            : [...current, skill.slug];
                          onChange({ ...draft, defaultSkills: next });
                        }}
                        className={[
                          'rounded-[var(--radius-badge)] border px-2 py-0.5 text-[length:var(--fs-xs)] transition-colors cursor-pointer',
                          selected
                            ? 'border-[var(--accent)] bg-[var(--accent)]/12 text-[var(--text-primary)] font-medium'
                            : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]',
                        ].join(' ')}
                      >
                        {getSkillDisplayName(skill)}
                      </button>
                    );
                  })}
                  {(draft.defaultSkills ?? [])
                    .filter((slug) => !availableSkills.some((s) => s.slug === slug))
                    .map((orphanSlug) => (
                      <button
                        key={orphanSlug}
                        type="button"
                        aria-pressed={true}
                        onClick={() =>
                          onChange({
                            ...draft,
                            defaultSkills: (draft.defaultSkills ?? []).filter(
                              (s) => s !== orphanSlug,
                            ),
                          })
                        }
                        className="rounded-[var(--radius-badge)] border border-[var(--accent)] bg-[var(--accent)]/12 px-2 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer"
                      >
                        {orphanSlug} ×
                      </button>
                    ))}
                </div>
              </div>
            ) : null}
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
          onClick={onCancel}
        >
          {t('settings.c.subagent.cancel')}
        </Button>
        <Button
          size="sm"
          variant="primary"
          leftIcon={<Save className="icon-14" aria-hidden="true" />}
          loading={busy}
          onClick={onSave}
        >
          {t('settings.c.subagent.saveSpecialist')}
        </Button>
      </div>
    </div>
  );
};

export interface ProfileRowProps {
  profile: SubagentProfile;
  scopeLabel?: string;
  /** 引用该档案的持久队伍；`teamsKnown=false` 表示这次没读到队伍数据，不能当成「没被引用」。 */
  teamBacklinks: SubagentTeamBacklink[];
  /** 只被已归档队伍引用的数量：空态要区分「真没人用」与「只有退役队伍还在用」。 */
  archivedTeamCount: number;
  teamsKnown: boolean;
  editing: boolean;
  busy: boolean;
  onEdit: () => void;
  onDelete: () => void;
}

export const SubagentProfileCard: React.FC<ProfileRowProps> = ({
  profile,
  scopeLabel,
  teamBacklinks,
  archivedTeamCount,
  teamsKnown,
  editing,
  busy,
  onEdit,
  onDelete,
}) => (
  <div
    data-subagent-slug={profile.slug}
    data-subagent-scope={profile.scope}
    className={[ISLAND_CARD, editing ? 'border-[var(--border-strong)]' : ''].filter(Boolean).join(' ')}
  >
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Bot className="icon-14 shrink-0 text-[var(--status-ask)]" aria-hidden="true" />
          <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            {getSubagentDisplayName(profile)}
          </span>
          <span className={`${BADGE_TAG} font-[family-name:var(--font-mono)]`}>
            @{profile.slug}
          </span>
          <span className={BADGE_TAG}>{profile.enableWrite ? t('settings.c.subagent.canEdit') : t('settings.c.subagent.readOnly')}</span>
          <span className={BADGE_TAG}>{profile.autoMatch ? t('settings.c.subagent.automaticSelection') : t('settings.c.subagent.mentionOnly')}</span>
          {scopeLabel ? <span className={BADGE_TAG}>{scopeLabel}</span> : null}
          {profile.modelId ? (
            <span className={`${BADGE_TAG} font-[family-name:var(--font-mono)]`}>
              {profile.modelId}
            </span>
          ) : null}
          {(profile.tags ?? []).map((tag) => (
            <span key={tag} className={BADGE_TAG} data-subagent-tag={tag}>
              #{tag}
            </span>
          ))}
        </div>
        <div className="mt-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {subagentPresetText(profile.builtin ? profile.slug : null, 1, profile.description)}
        </div>
        {/* 归属反查只读展示：设置页没有跳转到队伍编辑的路由（队伍模板编辑在「团队」分区，
            要按队伍 id 打开还得改 SettingsOverlay 的导航状态），所以这里只给名字，不造假按钮。 */}
        <div
          data-subagent-teams={
            teamsKnown ? (teamBacklinks.length > 0 ? new Intl.ListFormat(getLocale()).format(teamBacklinks.map((team) => team.name)) : 'none') : 'unknown'
          }
          title={
            teamBacklinks.some((team) => team.duties.length > 0)
              ? teamBacklinks
                  .filter((team) => team.duties.length > 0)
                  .map((team) => t('settings.c.subagent.linkedTeamDuties', { name: team.name, duties: team.duties.join(' / ') }))
                  .join('\n')
              : undefined
          }
          className="mt-1 flex flex-wrap items-baseline gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]"
        >
          <span>{t('settings.c.subagent.teams')}</span>
          <span className="text-[var(--text-secondary)]">
            {teamsKnown
              ? teamBacklinks.length > 0
                ? new Intl.ListFormat(getLocale()).format(teamBacklinks.map((team) => team.name))
                : archivedTeamCount > 0
                  ? t('settings.c.subagent.usedByArchivedTeamsAndNo', { count: archivedTeamCount })
                  : t('settings.c.subagent.unused')
              : t('settings.c.subagent.couldNotLoadTeams')}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          size="sm"
          variant={editing ? 'primary' : 'secondary'}
          leftIcon={<Pencil className="icon-14" aria-hidden="true" />}
          disabled={busy}
          onClick={onEdit}
        >
          {profile.builtin ? t('settings.c.subagent.copy') : editing ? t('settings.c.subagent.editing') : t('settings.c.subagent.edit')}
        </Button>
        <Button
          size="sm"
          variant="ghost-danger"
          leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
          disabled={busy || profile.builtin}
          onClick={onDelete}
        >
          {t('settings.c.subagent.delete')}
        </Button>
      </div>
    </div>
  </div>
);

export const SubagentSettingsPane: React.FC<SubagentSettingsPaneProps> = ({
  providers,
  workspaceRoot = null,
  initialProfiles,
  initialEditorDraft = null,
  initialScopeFilter = DEFAULT_SCOPE_FILTER,
}) => {
  useI18n();
  const [profiles, setProfiles] = useState<SubagentProfile[]>(() =>
    initialProfiles ? [...initialProfiles] : [],
  );
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(!initialProfiles);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void getBridgeOrNull()?.listProjects?.().then((list) => { if (active) setProjects(list); }).catch((err: unknown) => {
      if (active) setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => { active = false; };
  }, []);
  /** 与档案同一次 catalog 返回里的队伍模板（含内置预设），用来做「所属团队」反查。 */
  const [teams, setTeams] = useState<TeamTemplate[]>([]);
  /** 队伍数据是否真的读到了：没读到就不能把「未引用」当成事实显示。 */
  const [teamsKnown, setTeamsKnown] = useState(false);

  const [editorDraft, setEditorDraft] = useState<SubagentProfileDraft | null>(() => initialEditorDraft);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SubagentProfile | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(() => {
    const first = (initialProfiles ?? []).find((p) => !p.builtin) ?? (initialProfiles ?? [])[0];
    return first ? (first.assetId ?? `${first.scope}:${first.filePath}:${first.slug}`) : null;
  });
  const [scopeFilter, setScopeFilter] = useState<ScopeFilterValue>(initialScopeFilter);
  const [writeFilter, setWriteFilter] = useState<SubagentWriteModeFilter>('all');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [builtinExpanded, setBuiltinExpanded] = useState<boolean | null>(null);

  const hasWorkspace = Boolean(workspaceRoot && workspaceRoot.trim().length > 0);
  const projectNameById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects],
  );
  const describeScope = useCallback(
    (profile: SubagentProfile): string => {
      if (profile.builtin || !profile.assetScope || profile.assetScope.kind === 'global') {
        return t('settings.c.subagent.availableGlobally');
      }
      const names = profile.assetScope.projectIds
        .map((id) => projectNameById.get(id) ?? id)
        .filter(Boolean);
      return names.length > 0 ? new Intl.ListFormat(getLocale()).format(names) : t('settings.c.subagent.noProjectsSelected');
    },
    [projectNameById],
  );

  const refreshProfiles = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.collaborationCatalog && !bridge?.subagentListProfiles) {
      setLoadError(t('settings.c.subagent.thisVersionCannotManageSavedSpecialist'));
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      if (bridge.collaborationCatalog) {
        const catalog = await bridge.collaborationCatalog({ all: true });
        setProfiles(Array.isArray(catalog.profiles) ? catalog.profiles : []);
        setTeams(Array.isArray(catalog.teams) ? catalog.teams : []);
        // 类型上 teams 必填，但宿主版本可能不同步（老 catalog 不带这个字段）：按运行时值判断，
        // undefined 算「没读到」，不能当成「没有被引用」。
        setTeamsKnown(Array.isArray(catalog.teams));
      } else {
        const list = await bridge.subagentListProfiles!(workspaceRoot ?? null);
        setProfiles(Array.isArray(list) ? list : []);
        // 旧宿主没有 catalog：拿不到队伍模板，宁可显示「未能读取」，也不假装「未被引用」。
        setTeams([]);
        setTeamsKnown(false);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
      setTeamsKnown(false);
    } finally {
      setLoading(false);
    }
  }, [workspaceRoot]);

  useEffect(() => {
    if (initialProfiles) return undefined;
    void refreshProfiles();
    const bridge = getBridgeOrNull();
    const unsub = bridge?.onSubagentEvent?.((event) => {
      if (event.type === 'profile.changed') {
        void refreshProfiles();
      }
    });
    return () => {
      unsub?.();
    };
  }, [initialProfiles, refreshProfiles]);

  const handleSaveProfile = async () => {
    if (!editorDraft) return;
    const validation = validateSubagentProfileDraft(editorDraft, profiles, hasWorkspace);
    if (validation) {
      setEditorError(validation);
      return;
    }
    const bridge = getBridgeOrNull();
    if (!bridge?.subagentSaveProfile) {
      setEditorError(t('settings.c.subagent.thisVersionCannotSaveSpecialists'));
      return;
    }
    setBusy(true);
    setEditorError(null);
    try {
      await bridge.subagentSaveProfile(
        draftToSaveSubagentProfileInput(editorDraft, workspaceRoot, profiles),
      );
      setEditorDraft(null);
      await refreshProfiles();
    } catch (err) {
      setEditorError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.subagentDeleteProfile) {
      setLoadError(t('settings.c.subagent.thisVersionCannotDeleteSpecialists'));
      setDeleteTarget(null);
      return;
    }
    setBusy(true);
    try {
      const input: DeleteSubagentProfileInput = {
        slug: deleteTarget.slug,
        scope: deleteTarget.scope,
        ...(deleteTarget.assetId ? { assetId: deleteTarget.assetId } : {}),
        ...(deleteTarget.scope === 'project' && workspaceRoot ? { workspaceRoot } : {}),
      };
      await bridge.subagentDeleteProfile(input);
      if (
        editorDraft &&
        !editorDraft.isNew &&
        editorDraft.originalSlug === deleteTarget.slug &&
        editorDraft.originalScope === deleteTarget.scope
      ) {
        setEditorDraft(null);
      }
      setDeleteTarget(null);
      await refreshProfiles();
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const grouped = useMemo(() => groupSubagentProfilesByScope(profiles), [profiles]);
  const allProfiles = useMemo(
    () => [...grouped.global, ...grouped.project],
    [grouped.global, grouped.project],
  );
  const availableTags = useMemo(
    () => collectProfileTags(allProfiles).filter((tag) => !WRITE_MODE_REDUNDANT_TAGS.has(tag)),
    [allProfiles],
  );
  const visibleProfiles = useMemo(
    () =>
      filterSubagentProfiles(allProfiles, {
        query: '',
        scopeFilter,
        writeFilter,
        activeTag,
        teams,
        projects,
      }),
    [allProfiles, scopeFilter, writeFilter, activeTag, teams, projects],
  );

  const customProfiles = useMemo(
    () => visibleProfiles.filter((profile) => !profile.builtin),
    [visibleProfiles],
  );
  const builtinProfiles = useMemo(
    () => visibleProfiles.filter((profile) => profile.builtin),
    [visibleProfiles],
  );

  // 列表内搜索由 MasterDetailLayout 负责；范围/读写/标签筛选强制展开内置预设，无自建专员时默认展开但仍允许用户手动折叠。
  const hasSearchOrFilter =
    isScopeFilterActive(scopeFilter) || writeFilter !== 'all' || activeTag !== null;
  const filterForcesBuiltin = hasSearchOrFilter && builtinProfiles.length > 0;
  const showBuiltinExpanded =
    filterForcesBuiltin ||
    (builtinExpanded ?? (customProfiles.length === 0 && builtinProfiles.length > 0));

  const mapProfileToItem = useCallback((profile: SubagentProfile) => {
    const rowKey = profile.assetId ?? `${profile.scope}:${profile.filePath}:${profile.slug}`;
    return {
      id: rowKey,
      label: getSubagentDisplayName(profile),
      description: [
        `@${profile.slug}`,
        profile.enableWrite ? t('settings.c.subagent.canEdit') : t('settings.c.subagent.readOnly'),
        profile.autoMatch ? t('settings.c.subagent.automaticSelection') : t('settings.c.subagent.mentionOnly'),
        describeScope(profile),
        ...(profile.tags ?? []).map((tag) => `#${tag}`),
      ].join(' · '),
      icon: <Bot className="icon-14" aria-hidden="true" />,
      keywords: `${profile.name} ${profile.slug} ${profile.description} ${(profile.tags ?? []).join(' ')}`,
    };
  }, [describeScope]);

  const sections = useMemo(() => {
    const draftItem = editorDraft
      ? [{
        id: '__draft__',
        label: editorDraft.isNew ? t('settings.c.subagent.newSpecialist') : editorDraft.name,
        description: editorDraft.isNew ? '' : t('settings.c.subagent.editSpecialist'),
        icon: <Pencil className="icon-14" aria-hidden="true" />,
        keywords: editorDraft.name,
      }]
      : [];
    return [
      {
        id: 'custom',
        label: `${t('settings.c.subagent.specialistProfiles')} (${customProfiles.length})`,
        items: [...draftItem, ...customProfiles.map(mapProfileToItem)],
        keepWhenEmpty: true,
      },
      ...(builtinProfiles.length > 0
        ? [{
          id: 'builtin',
          label: t('settings.c.subagent.builtInPresetsCount', { count: builtinProfiles.length }),
          items: builtinProfiles.map(mapProfileToItem),
          collapsible: true,
          collapsed: !showBuiltinExpanded,
          collapseLocked: filterForcesBuiltin,
          onToggleCollapsed: (nextCollapsed: boolean) => setBuiltinExpanded(!nextCollapsed),
          keepWhenEmpty: true,
        }]
        : []),
    ];
  }, [editorDraft, customProfiles, builtinProfiles, showBuiltinExpanded, filterForcesBuiltin, mapProfileToItem]);

  const selectedProfileKey = (profile: SubagentProfile): string =>
    profile.assetId ?? `${profile.scope}:${profile.filePath}:${profile.slug}`;

  useEffect(() => {
    if (activeTag && !availableTags.includes(activeTag)) {
      setActiveTag(null);
    }
  }, [activeTag, availableTags]);


  const renderProfileDetail = (id: string) => {
    if (editorDraft) {
      return (
        <section className="space-y-4">
          <div className="flex items-center gap-2 min-h-[36px]">
            <Button
              size="md"
              variant="secondary"
              leftIcon={<ArrowLeft className="icon-16" aria-hidden="true" />}
              onClick={() => {
                setEditorDraft(null);
                setEditorError(null);
                setSelectedProfileId(null);
              }}
              className="min-h-[36px] shrink-0"
            >
              {t('settings.c.subagent.backToSpecialists')}
            </Button>
            <h2 className="m-0 flex-1 min-w-0 text-[length:var(--fs-lg)] font-semibold truncate">
              {editorDraft.isNew ? t('settings.c.subagent.newSpecialist') : t('settings.c.subagent.editSpecialist')}
            </h2>
          </div>

          <SubagentProfileEditor
            draft={editorDraft}
            error={editorError}
            busy={busy}
            hasWorkspace={hasWorkspace}
            workspaceRoot={workspaceRoot}
            providers={providers}
            projects={projects}
            onChange={setEditorDraft}
            onSave={() => void handleSaveProfile()}
            onCancel={() => {
              setEditorDraft(null);
              setEditorError(null);
              setSelectedProfileId(null);
            }}
          />
        </section>
      );
    }
    const profile = visibleProfiles.find((item) => selectedProfileKey(item) === id);
    if (!profile) {
      return (
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.c.subagent.noCustomSpecialists')}
        </p>
      );
    }
    return (
      <SubagentProfileCard
        profile={profile}
        scopeLabel={describeScope(profile)}
        teamBacklinks={teamsReferencingProfile(teams, profile)}
        archivedTeamCount={archivedTeamsReferencingProfile(teams, profile)}
        teamsKnown={teamsKnown}
        editing={false}
        busy={busy}
        onEdit={() => {
          setEditorError(null);
          setSelectedProfileId('__draft__');
          if (profile.builtin) {
            const copy = subagentProfileToDraft(profile);
            setEditorDraft({
              ...copy,
              isNew: true,
              assetId: undefined,
              slug: `${profile.slug}-copy`,
              name: t('settings.c.subagent.copy2', { name: profile.name }),
              scope: 'global',
            });
          } else {
            setEditorDraft(subagentProfileToDraft(profile));
          }
        }}
        onDelete={() => setDeleteTarget(profile)}
      />
    );
  };

  return (
    <section className="space-y-6">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.c.subagent.specialists')}</h2>
      </div>

      {loadError ? (
        <div className="rounded-[var(--radius-panel)] border border-[var(--status-danger)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {loadError}
        </div>
      ) : null}

      <div className="space-y-2.5">
        {!editorDraft ? (
          <>
        <div className="flex flex-wrap items-center gap-2">
          <ScopeFilterDropdown
            value={scopeFilter}
            onChange={setScopeFilter}
            projects={projects}
            ariaLabel={t('settings.c.subagent.filterSpecialistsByAvailability')}
            testId="subagent-scope-filter"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('settings.c.subagent.filterSpecialistsByFilePermissions')}>
          {(
            [
              { id: 'all', label: t('settings.c.subagent.allPermissions') },
              { id: 'readonly', label: t('settings.c.subagent.readOnly') },
              { id: 'writable', label: t('settings.c.subagent.implementation') },
            ] as const
          ).map((opt) => (
            <Button
              key={opt.id}
              size="sm"
              variant={writeFilter === opt.id ? 'primary' : 'ghost'}
              aria-pressed={writeFilter === opt.id}
              onClick={() => setWriteFilter(opt.id)}
            >
              {opt.label}
            </Button>
          ))}
        </div>

        {availableTags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('settings.c.subagent.filterSpecialistsByTag')}>
            <Button
              size="sm"
              variant={activeTag === null ? 'primary' : 'ghost'}
              onClick={() => setActiveTag(null)}
            >
              {t('settings.c.subagent.all')}
            </Button>
            {availableTags.map((tag) => (
              <Button
                key={tag}
                size="sm"
                variant={activeTag === tag ? 'primary' : 'ghost'}
                onClick={() => setActiveTag((prev) => (prev === tag ? null : tag))}
              >
                {tag}
              </Button>
            ))}
          </div>
        ) : null}
          </>
        ) : null}

        <MasterDetailLayout
          listLabel={t('settings.c.subagent.specialistProfiles')}
          searchPlaceholder={t('settings.c.subagent.searchNamesIdentifiersRolesTagsProjects')}
          searchLabel={t('settings.c.subagent.searchSpecialists')}
          loading={loading}
          loadingLabel={t('settings.c.subagent.loadingSpecialistProfiles')}
          items={[]}
          sections={sections}
          selectedId={editorDraft ? '__draft__' : selectedProfileId}
          hideList={Boolean(editorDraft)}
          onSelect={(id) => {
            setSelectedProfileId(id);
            if (id !== '__draft__') {
              setEditorDraft(null);
              setEditorError(null);
            }
          }}
          createAction={{
            label: t('settings.c.subagent.newSpecialist'),
            disabled: busy,
            onClick: () => {
              setEditorError(null);
              setEditorDraft(newSubagentProfileDraft('global'));
              setSelectedProfileId('__draft__');
            },
          }}
          renderDetail={renderProfileDetail}
          emptyDetail={
            <div className={ISLAND_CARD}>
              <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                {t('settings.c.subagent.noCustomSpecialists')}
              </div>
            </div>
          }
        />
      </div>


      <ModalDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={deleteTarget ? t('settings.c.subagent.deleteSpecialist', { name: deleteTarget.name }) : t('settings.c.subagent.deleteSpecialist2')}
        description={t('settings.c.subagent.thisDeletesTheSpecialistProfileFrom')}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(null)} disabled={busy}>
              {t('settings.c.subagent.cancel')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={busy}
              onClick={() => void handleConfirmDelete()}
            >
              {t('settings.c.subagent.confirmDeletion')}
            </Button>
          </>
        }
      >
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {deleteTarget && t('settings.c.subagent.deleteProfileIdentity', { slug: deleteTarget.slug, scope: SUBAGENT_SCOPE_LABELS[deleteTarget.scope] })}
        </div>
      </ModalDialog>
    </section>
  );
};
