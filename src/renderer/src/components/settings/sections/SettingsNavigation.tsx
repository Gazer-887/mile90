import { translate } from '@shared/i18n/index.js';
import { SETTINGS_SECTIONS, type SettingsGroupId, type SettingsSectionId } from '@shared/settings-sections';
import { useI18n } from '@renderer/i18n';
import type { FC, ReactNode, RefObject } from 'react';
import {
  Activity,
  Archive,
  Bot,
  Box,
  Brain,
  Database,
  FolderOpen,
  Gauge,
  Globe,
  Keyboard,
  Monitor,
  Palette,
  Plug,
  Puzzle,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  TerminalSquare,
  UserRound,
  Users,
  Webhook,
  Wrench,
} from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { SlidingIndicator } from '@renderer/components/ui/SlidingIndicator';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';

export type { SettingsGroupId, SettingsSectionId } from '@shared/settings-sections';

const NAV_GROUP_LABELS = {
  basics: 'settings.a.nav.group.basics',
  models: 'settings.a.nav.group.models',
  agent: 'settings.a.nav.group.agent',
  data: 'settings.a.nav.group.data',
} as const satisfies Record<SettingsGroupId, string>;

const NAV_ICONS = {
  'general': <SlidersHorizontal className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'appearance': <Palette className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'shortcuts': <Keyboard className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'models': <Box className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'tools': <Wrench className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-personal': <UserRound className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-behavior': <SlidersHorizontal className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-browser': <Globe className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-desktop': <Monitor className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-external-cli': <TerminalSquare className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-memory': <Brain className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-subagents': <Bot className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-team': <Users className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-plugins': <Puzzle className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-mcp': <Plug className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-skills': <Sparkles className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-commands': <Terminal className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'agents-hooks': <Webhook className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'data': <Database className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'data-stats': <Gauge className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'data-projects': <FolderOpen className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'ecosystem-doctor': <Activity className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'data-vault': <ShieldCheck className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  'data-archive': <Archive className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
} satisfies Record<SettingsSectionId, ReactNode>;

const NAV_ENTRIES = SETTINGS_SECTIONS.map(({ id, group }) => ({
  id,
  group,
  label: `settings.a.nav.${id}` as const,
  keywords: `settings.a.nav.keywords.${id}` as const,
  icon: NAV_ICONS[id],
}));

export function isSettingsSectionId(value: unknown): value is SettingsSectionId {
  return SETTINGS_SECTIONS.some(({ id }) => id === value);
}

const NAV_GROUPS = [...new Set(SETTINGS_SECTIONS.map(({ group }) => group))];

interface SearchQuickEntry {
  label: `settings.a.nav.${string}`;
  section: SettingsSectionId;
  keywords: `settings.a.nav.${string}`;
}

const SEARCH_ENTRIES = [
  { label: 'settings.a.nav.quick.general.1', section: 'general', keywords: 'settings.a.nav.quickKeywords.general.1' },
  { label: 'settings.a.nav.quick.general.2', section: 'general', keywords: 'settings.a.nav.quickKeywords.general.2' },
  { label: 'settings.a.nav.quick.general.3', section: 'general', keywords: 'settings.a.nav.quickKeywords.general.3' },
  { label: 'settings.a.nav.quick.appearance.1', section: 'appearance', keywords: 'settings.a.nav.quickKeywords.appearance.1' },
  { label: 'settings.a.nav.quick.appearance.2', section: 'appearance', keywords: 'settings.a.nav.quickKeywords.appearance.2' },
  { label: 'settings.a.nav.quick.appearance.3', section: 'appearance', keywords: 'settings.a.nav.quickKeywords.appearance.3' },
  {
    label: 'settings.a.nav.quick.appearance.4', section: 'appearance',
    keywords: 'settings.a.nav.quickKeywords.appearance.4',
  },
  {
    label: 'settings.a.nav.quick.appearance.5', section: 'appearance',
    keywords: 'settings.a.nav.quickKeywords.appearance.5',
  },
  {
    label: 'settings.a.nav.quick.shortcuts.1', section: 'shortcuts',
    keywords: 'settings.a.nav.quickKeywords.shortcuts.1',
  },
  { label: 'settings.a.nav.quick.models.1', section: 'models', keywords: 'settings.a.nav.quickKeywords.models.1' },
  {
    label: 'settings.a.nav.quick.tools.1', section: 'tools',
    keywords: 'settings.a.nav.quickKeywords.tools.1',
  },
  { label: 'settings.a.nav.quick.agents-personal.1', section: 'agents-personal', keywords: 'settings.a.nav.quickKeywords.agents-personal.1' },
  {
    label: 'settings.a.nav.quick.agents-behavior.1', section: 'agents-behavior',
    keywords: 'settings.a.nav.quickKeywords.agents-behavior.1',
  },
  {
    label: 'settings.a.nav.quick.agents-browser.1', section: 'agents-browser',
    keywords: 'settings.a.nav.quickKeywords.agents-browser.1',
  },
  {
    label: 'settings.a.nav.quick.agents-desktop.1', section: 'agents-desktop',
    keywords: 'settings.a.nav.quickKeywords.agents-desktop.1',
  },
  {
    label: 'settings.a.nav.quick.agents-external-cli.1', section: 'agents-external-cli',
    keywords: 'settings.a.nav.quickKeywords.agents-external-cli.1',
  },
  {
    label: 'settings.a.nav.quick.agents-memory.1', section: 'agents-memory',
    keywords: 'settings.a.nav.quickKeywords.agents-memory.1',
  },
  {
    label: 'settings.a.nav.quick.agents-subagents.1', section: 'agents-subagents',
    keywords: 'settings.a.nav.quickKeywords.agents-subagents.1',
  },
  {
    label: 'settings.a.nav.quick.agents-team.1', section: 'agents-team',
    keywords: 'settings.a.nav.quickKeywords.agents-team.1',
  },
  {
    label: 'settings.a.nav.quick.agents-plugins.1', section: 'agents-plugins',
    keywords: 'settings.a.nav.quickKeywords.agents-plugins.1',
  },
  {
    label: 'settings.a.nav.quick.agents-mcp.1', section: 'agents-mcp',
    keywords: 'settings.a.nav.quickKeywords.agents-mcp.1',
  },
  {
    label: 'settings.a.nav.quick.agents-skills.1', section: 'agents-skills',
    keywords: 'settings.a.nav.quickKeywords.agents-skills.1',
  },
  { label: 'settings.a.nav.quick.agents-commands.1', section: 'agents-commands', keywords: 'settings.a.nav.quickKeywords.agents-commands.1' },
  { label: 'settings.a.nav.quick.agents-hooks.1', section: 'agents-hooks', keywords: 'settings.a.nav.quickKeywords.agents-hooks.1' },
  { label: 'settings.a.nav.quick.data.1', section: 'data', keywords: 'settings.a.nav.quickKeywords.data.1' },
  { label: 'settings.a.nav.quick.data-stats.1', section: 'data-stats', keywords: 'settings.a.nav.quickKeywords.data-stats.1' },
  { label: 'settings.a.nav.quick.data-projects.1', section: 'data-projects', keywords: 'settings.a.nav.quickKeywords.data-projects.1' },
  { label: 'settings.a.nav.quick.data-vault.1', section: 'data-vault', keywords: 'settings.a.nav.quickKeywords.data-vault.1' },
  { label: 'settings.a.nav.quick.data-archive.1', section: 'data-archive', keywords: 'settings.a.nav.quickKeywords.data-archive.1' },
] as const satisfies readonly SearchQuickEntry[];

interface SettingsNavigationProps {
  activeSection: SettingsSectionId;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  onSelectSection: (section: SettingsSectionId) => void;
}

export const SettingsNavigation: FC<SettingsNavigationProps> = ({
  activeSection,
  searchInputRef,
  searchQuery,
  onSearchChange,
  onSelectSection,
}) => {
  const { t } = useI18n();
  const query = searchQuery.trim().toLowerCase();
  type SearchEntry = (typeof NAV_ENTRIES)[number] | (typeof SEARCH_ENTRIES)[number];
  const matches = ({ label, keywords }: SearchEntry) =>
    [translate('zh-CN', label), translate('en-US', label),
      translate('zh-CN', keywords), translate('en-US', keywords)].some(
      (text) => text.toLowerCase().includes(query),
    );
  const filteredNav = query ? NAV_ENTRIES.filter(matches) : NAV_ENTRIES;
  const quickHits = query ? SEARCH_ENTRIES.filter(matches) : [];

  return (
    <>
      <div className="relative shrink-0">
        <Search
          className="icon-14 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
          aria-hidden="true"
        />
        <input
          ref={searchInputRef}
          type="search"
          value={searchQuery}
          onChange={(event) => onSearchChange(event.currentTarget.value)}
          placeholder={t('settings.a.nav.searchPlaceholder')}
          aria-label={t('settings.a.nav.search')}
          className="w-full pl-8 pr-2.5 py-1.5 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-sm)] focus:border-[var(--border-strong)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
        />
      </div>

      {quickHits.length > 0 ? (
        <div className="space-y-1 shrink-0">
          <div className="px-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {t('settings.a.nav.matches')}
          </div>
          <div className="flex min-w-0 gap-1 overflow-x-auto no-scrollbar-x sm:max-h-[32vh] sm:flex-wrap sm:overflow-y-auto thin-scrollbar" onWheel={handleHorizontalWheel}>
            {quickHits.map((hit) => (
              <button
                key={`${hit.section}:${hit.label}`}
                type="button"
                onClick={() => onSelectSection(hit.section)}
                title={t(hit.label)}
                className="shrink-0 sm:w-full sm:min-w-0 sm:truncate whitespace-nowrap px-2 py-1 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer"
              >
                {t(hit.label)}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {filteredNav.length === 0 && quickHits.length === 0 ? (
        <div className="flex flex-wrap items-center gap-1 px-1">
          <span role="status" className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.a.nav.noMatches')}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onSearchChange('');
              searchInputRef.current?.focus();
            }}
          >
            {t('settings.a.nav.clear')}
          </Button>
        </div>
      ) : null}

      <nav
        aria-label={t('settings.a.nav.categories')}
        onWheel={handleHorizontalWheel}
        className="relative isolate flex shrink-0 sm:shrink sm:flex-col gap-3 overflow-x-auto sm:overflow-y-auto no-scrollbar-x sm-thin-scrollbar min-h-0"
      >
        <SlidingIndicator className="forced-colors:hidden" />
        {NAV_GROUPS.map((group) => {
          const items = filteredNav.filter((item) => item.group === group);
          if (items.length === 0) return null;
          return (
            <div key={group} className="flex sm:w-full sm:min-w-0 sm:flex-col gap-1 shrink-0">
              <div className="relative z-10 hidden sm:block px-2.5 py-1 text-[length:var(--fs-count)] font-medium text-[var(--text-muted)] select-none">
                {t(NAV_GROUP_LABELS[group])}
              </div>
              {items.map((entry) => {
                const selected = activeSection === entry.id;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => onSelectSection(entry.id)}
                    aria-current={selected ? 'page' : undefined}
                    data-sliding-active={selected ? 'true' : undefined}
                    className={[
                      'relative z-10 flex items-center gap-2.5 sm:w-full sm:min-w-0 px-3 py-2 rounded-[var(--radius-control)] text-[length:var(--fs-sm)] whitespace-nowrap cursor-pointer',
                      'transition-[background-color,color] duration-[var(--duration-micro)]',
                      selected
                        ? 'text-[var(--text-primary)] font-medium forced-colors:not-focus-visible:[outline:1px_solid_Highlight] forced-colors:-outline-offset-1'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                    ].join(' ')}
                  >
                    <span className="shrink-0">{entry.icon}</span>
                    <span className="min-w-0 sm:whitespace-normal sm:break-words">{t(entry.label)}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>
    </>
  );
};
