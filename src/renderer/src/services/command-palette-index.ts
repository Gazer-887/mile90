import { t } from '@shared/i18n/index.js';
import type { WorkbenchTreeNode } from '@shared/contracts';
import type { ShortcutId } from '@shared/shortcuts';

export const PALETTE_CATEGORIES = [
  { id: 'all', get label() { return t('workbench.paletteCategoryAll'); } },
  { id: 'session', get label() { return t('workbench.paletteCategorySession'); } },
  { id: 'file', get label() { return t('workbench.paletteCategoryFile'); } },
  { id: 'action', get label() { return t('workbench.paletteCategoryAction'); } },
  { id: 'model', get label() { return t('workbench.paletteCategoryModel'); } },
] as const;
export type PaletteCategory = typeof PALETTE_CATEGORIES[number]['id'];

export const PALETTE_GROUPS = {
  get navigation() { return t('workbench.paletteGroupNavigation'); },
  get session() { return t('workbench.paletteGroupSession'); },
  get file() { return t('workbench.paletteGroupFile'); },
  get action() { return t('workbench.paletteGroupAction'); },
  get model() { return t('workbench.paletteGroupModel'); },
  get collaboration() { return t('workbench.paletteGroupCollaboration'); },
  get extension() { return t('workbench.paletteGroupExtension'); },
} as const;
type PaletteGroup = keyof typeof PALETTE_GROUPS;

export interface PaletteEntry {
  id: string;
  group: PaletteGroup;
  label: string;
  detail?: string;
  keywords?: string[];
  shortcutId?: ShortcutId;
  featured?: boolean;
  run: () => void | Promise<void>;
}

export interface PaletteSection { id: string; label: string; entries: PaletteEntry[] }
const MRU_KEY = 'jsll-command-palette-recent';
const MRU_LIMIT = 4;
const FILE_LIMIT = 12;

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim();
}

function matchScore(value: string, term: string): number {
  if (value === term) return 100;
  if (value.startsWith(term)) return 80;
  const index = value.indexOf(term);
  if (index >= 0) return 65 - Math.min(index, 20);
  let previous = -1;
  let gaps = 0;
  for (const letter of term) {
    const next = value.indexOf(letter, previous + 1);
    if (next < 0) return 0;
    if (previous >= 0) gaps += next - previous - 1;
    previous = next;
  }
  return 30 - Math.min(gaps, 25);
}

function matchesCategory(group: PaletteGroup, category: PaletteCategory): boolean {
  if (category === 'all') return true;
  if (category === 'action') return group !== 'session' && group !== 'file' && group !== 'model';
  return group === category;
}

export function searchPalette(entries: readonly PaletteEntry[], query: string, category: PaletteCategory, recent: readonly string[]): PaletteSection[] {
  const normalized = normalize(query);
  const available = entries.filter(entry => matchesCategory(entry.group, category));
  if (!normalized && category === 'all') {
    const byId = new Map(available.map(entry => [entry.id, entry]));
    const used = recent.slice(0, MRU_LIMIT).flatMap(id => byId.get(id) ?? []);
    const common = available.filter(entry => entry.featured && !used.includes(entry));
    return [
      { id: 'recent', label: t('workbench.paletteRecent'), entries: used },
      { id: 'common', label: t('workbench.paletteFeatured'), entries: common },
    ].filter(section => section.entries.length > 0);
  }

  const terms = normalized ? normalized.split(/\s+/) : [];
  const ranked = available.flatMap(entry => {
    const label = normalize(entry.label);
    const aliases = [entry.detail ?? '', ...(entry.keywords ?? [])].filter(Boolean).map(normalize);
    const scores = terms.map(term => Math.max(matchScore(label, term), ...aliases.map(value => matchScore(value, term) * 0.85)));
    return scores.some(score => score === 0) ? [] : [{ entry, score: scores.reduce((a, b) => a + b, 0) }];
  }).sort((a, b) => b.score - a.score);
  const sections = new Map<PaletteGroup, PaletteSection>();
  for (const { entry } of ranked) {
    let section = sections.get(entry.group);
    if (!section) {
      section = { id: entry.group, label: PALETTE_GROUPS[entry.group], entries: [] };
      sections.set(entry.group, section);
    }
    if (entry.group !== 'file' || section.entries.length < FILE_LIMIT) section.entries.push(entry);
  }
  return [...sections.values()];
}

export function readPaletteRecent(): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(MRU_KEY) ?? '[]');
    return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string'))].slice(0, MRU_LIMIT) : [];
  } catch {
    return [];
  }
}

export function rememberPaletteEntry(recent: readonly string[], id: string): string[] {
  const next = [id, ...recent.filter(other => other !== id)].slice(0, MRU_LIMIT);
  try { window.localStorage.setItem(MRU_KEY, JSON.stringify(next)); } catch { /* 当前窗口仍可保留最近使用。 */ }
  return next;
}

export function indexPaletteFiles(nodes: readonly WorkbenchTreeNode[], sessionId: string, openFile: (path: string) => void): PaletteEntry[] {
  const entries: PaletteEntry[] = [];
  const collect = (children: readonly WorkbenchTreeNode[], prefix: string) => {
    for (const node of children) {
      if (node.kind === 'directory') {
        collect(node.children, `${prefix}${node.name}/`);
      } else {
        const detail = `${prefix}${node.name}`;
        entries.push({ id: `file:${sessionId}:${detail}`, group: 'file', label: node.name, detail, run: () => openFile(node.path) });
      }
    }
  };
  collect(nodes, '');
  return entries;
}
