import crypto from 'node:crypto';
import fs from 'node:fs';
import type { JsonValue, Session } from '../../shared/contracts.js';
import { CoreError, notFound, validationError } from '../errors.js';
import type { ExecutionGate } from '../security/index.js';
import type { SkillRegistry } from '../skills/skill-registry.js';
import type { ToolExecutionContext } from './file-tools.js';

export type ActivateSkillAction = 'activate' | 'list' | 'search';

export interface ActivateSkillArgs {
  action: ActivateSkillAction;
  name?: string;
  query?: string;
}

export interface ManageSkillArgs {
  action: 'save';
  name: string;
  description: string;
  body: string;
  scope?: 'project' | 'global';
  slug?: string;
  tags?: string[];
}

function asObject(raw: unknown, toolName: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw validationError(`${toolName} 参数必须为对象`);
  }
  return raw as Record<string, unknown>;
}

export function validateActivateSkillArgs(raw: unknown): ActivateSkillArgs {
  const obj = asObject(raw, 'activate_skill');
  const action = obj.action;
  if (action !== 'activate' && action !== 'list' && action !== 'search') {
    throw validationError('activate_skill.action 必须为 activate / list / search');
  }
  const name = typeof obj.name === 'string' ? obj.name.trim() : undefined;
  const query = typeof obj.query === 'string' ? obj.query.trim() : undefined;

  if (action === 'activate' && !name) {
    throw validationError('activate_skill(action="activate") 必须提供 name（技能 slug 或名称）');
  }
  if (action === 'search' && !query) {
    throw validationError('activate_skill(action="search") 必须提供 query 检索关键词');
  }

  return { action, name, query };
}

export function validateManageSkillArgs(raw: unknown): ManageSkillArgs {
  const obj = asObject(raw, 'manage_skill');
  if (obj.action !== 'save') {
    throw validationError('manage_skill.action 当前仅支持 save');
  }
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name) {
    throw validationError('manage_skill 必须提供非空 name');
  }
  const description = typeof obj.description === 'string' ? obj.description.trim() : '';
  if (!description) {
    throw validationError('manage_skill 必须提供非空 description（触发说明）');
  }
  const body = typeof obj.body === 'string' ? obj.body.trim() : '';
  if (!body) {
    throw validationError('manage_skill 必须提供非空 body（技能正文）');
  }
  const scope = obj.scope === 'global' ? 'global' : 'project';
  const slug = typeof obj.slug === 'string' && obj.slug.trim() ? obj.slug.trim() : undefined;
  const tags = Array.isArray(obj.tags)
    ? obj.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : undefined;

  return { action: 'save', name, description, body, scope, slug, tags };
}

export async function runActivateSkillTool(
  registry: SkillRegistry | null | undefined,
  rawArgs: unknown,
  workspaceRoot: string | null | undefined,
): Promise<JsonValue> {
  if (!registry) {
    throw new CoreError('UNSUPPORTED', '当前宿主未接入技能注册表（SkillRegistry）', {
      recoverable: true,
      detail: 'skill_registry_missing',
    });
  }
  const args = validateActivateSkillArgs(rawArgs);

  if (args.action === 'list') {
    const items = registry.listAvailableSkills(workspaceRoot).map((s) => ({
      id: s.id,
      slug: s.slug,
      name: s.name,
      description: s.description,
      category: s.category,
      source: s.source,
      exposedInPrompt: s.exposedInPrompt,
      hasExecutableScripts: s.hasExecutableScripts,
      tags: s.tags,
    }));
    return {
      ok: true,
      count: items.length,
      skills: items,
    };
  }

  if (args.action === 'search') {
    const matches = registry.searchSkills(args.query ?? '', workspaceRoot).map((s) => ({
      id: s.id,
      slug: s.slug,
      name: s.name,
      description: s.description,
      category: s.category,
      source: s.source,
      exposedInPrompt: s.exposedInPrompt,
      hasExecutableScripts: s.hasExecutableScripts,
      tags: s.tags,
    }));
    return {
      ok: true,
      query: args.query ?? '',
      count: matches.length,
      skills: matches,
    };
  }

  const target = args.name!;
  const detail = registry.activateSkill(target, workspaceRoot);
  if (!detail) {
    const available = registry.listAvailableSkills(workspaceRoot);
    const byName = available.find(
      (s) => s.name.toLowerCase() === target.toLowerCase(),
    );
    const resolved = byName ? registry.activateSkill(byName.slug, workspaceRoot) : null;
    if (!resolved) {
      throw notFound('Skill', target);
    }
    return {
      ok: true,
      skill: {
        id: resolved.entry.id,
        slug: resolved.entry.slug,
        name: resolved.entry.name,
        description: resolved.entry.description,
        category: resolved.entry.category,
        source: resolved.entry.source,
        filePath: resolved.entry.filePath,
        hasExecutableScripts: resolved.entry.hasExecutableScripts,
        resourceFiles: resolved.resourceFiles,
        body: resolved.body,
      },
    };
  }

  return {
    ok: true,
    skill: {
      id: detail.entry.id,
      slug: detail.entry.slug,
      name: detail.entry.name,
      description: detail.entry.description,
      category: detail.entry.category,
      source: detail.entry.source,
      filePath: detail.entry.filePath,
      hasExecutableScripts: detail.entry.hasExecutableScripts,
      resourceFiles: detail.resourceFiles,
      body: detail.body,
    },
  };
}

export async function runManageSkillTool(
  registry: SkillRegistry | null | undefined,
  gate: ExecutionGate,
  rawArgs: unknown,
  context: ToolExecutionContext,
  session: Session | null,
): Promise<JsonValue> {
  if (!registry) {
    throw new CoreError('UNSUPPORTED', '当前宿主未接入技能注册表（SkillRegistry）', {
      recoverable: true,
      detail: 'skill_registry_missing',
    });
  }
  if (!session || session.kind !== 'main') {
    throw new CoreError(
      'APPROVAL_DENIED',
      'manage_skill 仅允许在主会话中调用，子会话/团队成员/子代理禁止写入技能',
      { recoverable: false, detail: 'manage_skill_main_only' },
    );
  }
  if (session.permissionMode === 'readOnly') {
    throw new CoreError(
      'APPROVAL_DENIED',
      '当前会话处于只读权限模式（readOnly），禁止写入技能',
      { recoverable: false, detail: 'manage_skill_readonly' },
    );
  }

  const args = validateManageSkillArgs(rawArgs);
  const scope = args.scope ?? 'project';
  const saveInput = {
    name: args.name,
    description: args.description,
    body: args.body,
    scope,
    workspaceRoot: session.workspaceRoot,
    ...(args.slug ? { slug: args.slug } : {}),
    ...(args.tags ? { tags: args.tags } : {}),
  };
  const preview = registry.previewSaveSkill(saveInput);

  let beforeHash: string | null = null;
  let currentSizeBytes: number | null = null;
  if (fs.existsSync(preview.filePath)) {
    try {
      const existing = fs.readFileSync(preview.filePath);
      beforeHash = crypto.createHash('sha256').update(existing).digest('hex');
      currentSizeBytes = existing.byteLength;
    } catch {
      // ignore stat error
    }
  }
  const encodedContent = Buffer.from(preview.content, 'utf8');
  const afterHash = crypto.createHash('sha256').update(encodedContent).digest('hex');

  await gate.authorizeWrite({
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    toolName: 'write_file',
    rawPath: preview.filePath,
    beforeContentHash: beforeHash,
    afterContentHash: afterHash,
    newSizeBytes: encodedContent.byteLength,
    currentSizeBytes,
    summary: `保存${scope === 'project' ? '项目' : '全局'}技能：${args.name}`,
    consequence: `将在 ${scope === 'project' ? '项目 .jiushililu/skills' : '全局技能目录'} 写入 ${preview.slug}/SKILL.md`,
    signal: context.signal,
  });

  const saved = registry.saveSkill({
    ...saveInput,
    slug: preview.slug,
  });

  return {
    ok: true,
    skill: saved as unknown as JsonValue,
  };
}
