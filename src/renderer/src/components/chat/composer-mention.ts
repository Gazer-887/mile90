import { t, translate } from '@shared/i18n';
import { formatFileMention, formatMcpResourceMention } from '@shared/composer-mentions';
import type { McpResourceInfo, WorkbenchTreeNode, SubagentProfile, SubagentScope } from '@shared/contracts';

export interface AtMentionMatch {
  query: string;
  matchLength: number;
}

export interface AtMentionRange {
  query: string;
  from: number;
  to: number;
}

export interface MentionFileCandidate {
  relPath: string;
  name: string;
  kind: 'file' | 'folder';
}

export interface MentionExtras {
  files?: readonly MentionFileCandidate[];
  resources?: readonly McpResourceInfo[];
}

export function flattenFileTreeForMention(nodes: readonly WorkbenchTreeNode[], workspaceRoot?: string | null) {
  const files: MentionFileCandidate[] = [];
  const root = (workspaceRoot ?? '').replaceAll('\\', '/').replace(/\/+$/, '') + '/';
  function visit(entries: readonly WorkbenchTreeNode[]) {
    for (const entry of entries) {
      const path = entry.path.replaceAll('\\', '/');
      const relPath = workspaceRoot && path.toLowerCase().startsWith(root.toLowerCase())
        ? path.slice(root.length) : path.replace(/^\.\//, '');
      if (!relPath || /^(?:\/|[a-z]:)/i.test(relPath) ||
        /(?:^|\/)(?:\.\.|\.git|node_modules|\.cache|dist|coverage)(?:\/|$)/i.test(relPath)) continue;
      files.push({ relPath, name: entry.name, kind: entry.kind === 'directory' ? 'folder' : 'file' });
      if (entry.children?.length) visit(entry.children);
    }
  }
  visit(nodes);
  return files;
}

export type ComposerMentionOption =
  | {
      kind: 'file' | 'folder' | 'mcp_resource';
      id: string;
      label: string;
      description: string;
      insertText: string;
    }
  | {
      kind: 'profile';
      id: string;
      slug: string;
      name: string;
      description: string;
      scope: SubagentScope;
      insertText: string;
    }
  | {
      kind: 'ephemeral';
      id: '__ephemeral__';
      label: string;
      description: string;
      insertText: string;
    }
  | {
      kind: 'create';
      id: '__create__';
      label: string;
      description: string;
    };

const AT_MENTION_RE = /(?:^|\s)@([^\s@]*)$/;

export function detectAtMention(textBeforeCursor: string): AtMentionMatch | null {
  if (!textBeforeCursor) return null;
  const match = AT_MENTION_RE.exec(textBeforeCursor);
  if (!match) return null;
  const query = match[1] ?? '';
  if (/^(?:file|dir|mcp):/.test(query)) return null;
  return {
    query,
    matchLength: query.length + 1,
  };
}

export function buildComposerMentionOptions(
  profiles: readonly SubagentProfile[],
  query: string,
  extras?: MentionExtras,
): ComposerMentionOption[] {
  const normalized = query.trim().toLowerCase();
  const options: ComposerMentionOption[] = [];

  for (const file of extras?.files ?? []) {
    if (options.length >= 24) break;
    if (!`${file.name} ${file.relPath}`.toLowerCase().includes(normalized)) continue;
    options.push({
      kind: file.kind, id: file.kind + ':' + file.relPath, label: file.name, description: file.relPath,
      insertText: formatFileMention(file.relPath, file.kind === 'file' ? 'file' : 'dir'),
    });
  }
  const resourceLimit = options.length + 20;
  for (const resource of extras?.resources ?? []) {
    if (options.length >= resourceLimit) break;
    const { name, uri, serverName, description } = resource;
    if (!`${serverName} ${uri} ${name} ${description}`.toLowerCase().includes(normalized)) continue;
    options.push({
      kind: 'mcp_resource', id: 'mcp:' + serverName + ':' + uri, label: name,
      description: serverName + ' · ' + uri, insertText: formatMcpResourceMention(serverName, uri),
    });
  }

  for (const profile of profiles) {
    if (normalized) {
      const hay = `${profile.name} ${profile.slug} ${profile.description}`.toLowerCase();
      if (!hay.includes(normalized)) continue;
    }
    options.push({
      kind: 'profile',
      id: `${profile.scope}:${profile.slug}`,
      slug: profile.slug,
      name: profile.name,
      description: profile.description,
      scope: profile.scope,
      insertText: `@${profile.slug} `,
    });
  }

  const ephemeralMatches =
    !normalized ||
    `${translate('zh-CN', 'chat.slashMentionTemporary')} 临时子代理 临时子智能体 子代理 ephemeral temp temporary subagent`.toLowerCase().includes(normalized) ||
    t('chat.slashMentionTemporary').toLowerCase().includes(normalized);
  if (ephemeralMatches) {
    options.push({
      kind: 'ephemeral',
      id: '__ephemeral__',
      label: t('chat.slashMentionTemporary'),
      description: t('chat.slashMentionTemporaryDetail'),
      insertText: '@临时子代理 ',
    });
  }

  const createMatches =
    !normalized ||
    options.length === 0 ||
    `${translate('zh-CN', 'chat.slashMentionCreate')} 创建子代理 创建子智能体 新建子代理 新建子智能体 create new subagent`.toLowerCase().includes(normalized) ||
    t('chat.slashMentionCreate').toLowerCase().includes(normalized);
  if (createMatches) {
    options.push({
      kind: 'create',
      id: '__create__',
      label: t('chat.slashMentionCreate'),
      description: t('chat.slashMentionCreateDetail'),
    });
  }

  return options;
}

export function stepMentionIndex(current: number, delta: 1 | -1, total: number): number {
  if (total <= 0) return 0;
  const safe = current >= 0 && current < total ? current : 0;
  return (safe + delta + total) % total;
}

export function handleMentionKey(
  event: KeyboardEvent, options: readonly ComposerMentionOption[], index: number,
  highlight: (index: number) => void, select: (option: ComposerMentionOption) => void, close: () => void,
): boolean {
  const active = options[index];
  if (!active) return false;
  const { key, shiftKey, ctrlKey, metaKey, altKey } = event;
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    highlight(stepMentionIndex(index, key === 'ArrowDown' ? 1 : -1, options.length));
  } else if ((key === 'Tab' || key === 'Enter') && !shiftKey && !ctrlKey && !metaKey && !altKey) {
    select(active);
  } else if (key === 'Escape') {
    event.stopPropagation();
    close();
  } else return false;
  event.preventDefault();
  return true;
}
