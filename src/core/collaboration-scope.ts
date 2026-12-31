import type { CollaborationScope, SubagentScope } from '../shared/contracts.js';

export interface CollaborationProfileRecord {
  id: string;
  slug: string;
  sourceScope: SubagentScope;
  workspaceRoot: string | null;
  scope: CollaborationScope;
  tags: string[];
  providerId: string | null;
}

export function scopeIncludes(scope: CollaborationScope | undefined, projectId: string | null): boolean {
  return scope === undefined || scope.kind === 'global' ||
    (projectId !== null && scope.projectIds.includes(projectId));
}

export function scopeCovers(memberScope: CollaborationScope, teamScope: CollaborationScope): boolean {
  return memberScope.kind === 'global' ||
    (teamScope.kind === 'projects' && teamScope.projectIds.every((id) => memberScope.projectIds.includes(id)));
}

export function parseCollaborationScope(value: unknown): CollaborationScope {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value;
    if (typeof parsed === 'object' && parsed !== null && 'kind' in parsed) {
      if (parsed.kind === 'global') return { kind: 'global' };
      if (parsed.kind === 'projects' && 'projectIds' in parsed && Array.isArray(parsed.projectIds)) {
        return { kind: 'projects', projectIds: [...new Set(parsed.projectIds.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        ))] };
      }
    }
  } catch {
    return { kind: 'projects', projectIds: [] };
  }
  return { kind: 'projects', projectIds: [] };
}
