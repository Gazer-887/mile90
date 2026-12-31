import { z } from 'zod';
import type { JsonObject, JsonValue, SubagentProfile } from '../../shared/contracts.js';
import { SUBAGENT_RELATION_MODES, SUBAGENT_SCOPES, TEAM_WORKSPACE_MODES } from '../../shared/contracts.js';
import type { ToolProfileSnapshot } from '../collaboration-library.js';
import { unsupported, validationError } from '../errors.js';
import { redactCredentialUrls, redactSensitiveText } from '../security/redactor.js';
import { SUBAGENT_SLUG_REGEX } from '../subagent/agent-profile-store.js';
import type { ToolProfileChange, ToolProfileChangeInput } from '../subagent/subagent-service.js';
import type { ToolExecutionContext, ToolServiceDeps } from './file-tools.js';

export const SUBAGENT_PROFILE_READ_ACTIONS = ['list', 'get', 'preview'] as const;
export const SUBAGENT_PROFILE_OPERATIONS = ['create', 'update', 'delete'] as const;

export function isSubagentProfileReadAction(action: unknown): boolean {
  return SUBAGENT_PROFILE_READ_ACTIONS.some((candidate) => candidate === action);
}

const text = (max: number) => z.string().trim().min(1).max(max);
const identifier = text(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const draftSchema = z.object({
  id_or_slug: identifier.optional(),
  expected_revision: revision.optional(),
  slug: text(64).regex(SUBAGENT_SLUG_REGEX).optional(),
  name: text(80).optional(),
  description: text(500).optional(),
  systemPrompt: text(64_000).optional(),
  scope: z.enum(SUBAGENT_SCOPES).optional(),
  tags: z.array(text(30)).max(20).optional(),
  enableWrite: z.boolean().optional(),
  enableMcp: z.boolean().optional(),
  workspaceMode: z.enum(TEAM_WORKSPACE_MODES).optional(),
  modelId: text(128).nullable().optional(),
  providerId: text(200).nullable().optional(),
  autoMatch: z.boolean().optional(),
  relationMode: z.enum(SUBAGENT_RELATION_MODES).optional(),
  defaultSkills: z.array(text(64).regex(/^[^,]+$/)).max(50).optional(),
}).strict();

const getSchema = z.object({ action: z.literal('get'), id_or_slug: identifier }).strict();
const changeSchema = z.object({
  action: z.enum(['preview', 'apply']),
  operation: z.enum(SUBAGENT_PROFILE_OPERATIONS),
  id_or_slug: identifier.optional(),
  expected_revision: revision.optional(),
  draft: draftSchema,
}).strict();

export const SUBAGENT_PROFILE_DRAFT_PROPERTIES = z.toJSONSchema(draftSchema, { target: 'draft-7' }).properties as JsonObject;

export interface SubagentProfileToolPorts {
  getToolProfile?(sessionId: string, idOrSlug: string): ToolProfileSnapshot;
  prepareToolProfileChange?(sessionId: string, input: ToolProfileChangeInput): ToolProfileChange;
  commitToolProfileChange?(sessionId: string, change: ToolProfileChange): ToolProfileSnapshot | null;
}

export interface SubagentProfileToolRuntime {
  askUserQuestions?: ToolServiceDeps['askUserQuestions'];
  assertCanApply?(): string;
}

function readChange(raw: unknown): ToolProfileChangeInput {
  const parsed = changeSchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join('.');
    throw validationError(field ? `专员变更参数无效，请检查 ${field}。` : '专员变更参数无效，请检查操作、草案和多余字段。');
  }
  const { action, operation, draft: { id_or_slug, expected_revision, ...draft } } = parsed.data;
  const idOrSlug = id_or_slug ?? parsed.data.id_or_slug;
  const expectedRevision = expected_revision ?? parsed.data.expected_revision;
  if ((id_or_slug && parsed.data.id_or_slug && id_or_slug !== parsed.data.id_or_slug) ||
      (expected_revision && parsed.data.expected_revision && expected_revision !== parsed.data.expected_revision)) {
    throw validationError('重复提供的档案 ID 或修订号不一致。');
  }
  if (operation === 'create' && (idOrSlug || expectedRevision)) {
    throw validationError('新建档案无需指定现有档案 ID 或修订号。');
  }
  if (operation !== 'create' && !idOrSlug) throw validationError('更新或删除档案须提供 id_or_slug。');
  if (operation === 'delete' && Object.keys(draft).length > 0) throw validationError('删除草案只接受档案 ID 和修订号。');
  if (action === 'apply' && operation !== 'create' && !expectedRevision) {
    throw validationError('更新或删除档案前请先 get 或 preview，并传入 expected_revision。', 'subagent_revision_required');
  }
  return { operation, idOrSlug, expectedRevision, draft };
}

function redact(text: string): string {
  return redactCredentialUrls(redactSensitiveText(text, { redactEnvAssignments: true }).text);
}

export function summarizeSubagentProfile(profile: SubagentProfile): JsonObject {
  return {
    id: profile.assetId ?? profile.slug,
    slug: profile.slug,
    name: redact(profile.name),
    scope: profile.scope,
    description: redact(profile.description),
    tags: (profile.tags ?? []).map(redact),
    enableWrite: profile.enableWrite,
    enableMcp: profile.enableMcp,
    workspaceMode: profile.workspaceMode,
    modelId: profile.modelId === null ? null : redact(profile.modelId),
  };
}

function profileResult(snapshot: ToolProfileSnapshot): JsonObject {
  const { profile, revision } = snapshot;
  const values = Object.fromEntries(Object.entries(profile).filter(([key]) => key !== 'filePath'));
  return {
    id: profile.assetId ?? profile.slug,
    revision,
    profile: JSON.parse(JSON.stringify(values, (_key, value: unknown) => typeof value === 'string' ? redact(value) : value)) as JsonObject,
  };
}

const fieldLabels = {
  slug: '标识', name: '名称', description: '职责', systemPrompt: '系统指令', tags: '标签',
  enableWrite: '写入权限', enableMcp: '外部工具（MCP）', workspaceMode: '工作区模式',
  modelId: '模型', providerId: '模型供应商', autoMatch: '自动匹配', relationMode: '协作形态', defaultSkills: '默认技能',
} as const;

type ChangeField = keyof typeof fieldLabels;

function diffValue(field: ChangeField, value: string | boolean | string[] | null): JsonValue {
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value !== 'string') return value;
  const safe = redact(value);
  return field === 'systemPrompt' && safe.length > 160 ? `${safe.slice(0, 160)}…（${safe.length} 字）` : safe;
}

function describeValue(value: JsonValue): string {
  if (value === null) return '无';
  if (typeof value === 'boolean') return value ? '开启' : '关闭';
  const text = Array.isArray(value) ? value.join('、') : String(value);
  return text.replace(/\s+/g, ' ').trim() || '无';
}

function describeChange(operation: ToolProfileChangeInput['operation'], change: ToolProfileChange) {
  const before = change.before?.profile;
  const { after } = change;
  const name = describeValue(redact((after ?? before)!.name));
  const changes = (Object.keys(fieldLabels) as ChangeField[]).flatMap((field) => {
    const oldValue = before?.[field] ?? null;
    const newValue = after?.[field] ?? null;
    const equal = Array.isArray(oldValue) || Array.isArray(newValue)
      ? JSON.stringify(oldValue ?? []) === JSON.stringify(newValue ?? []) : oldValue === newValue;
    return equal ? [] : [{ field, label: fieldLabels[field], before: diffValue(field, oldValue), after: diffValue(field, newValue) }];
  });
  const warnings = [
    ...(after?.enableWrite && !before?.enableWrite ? ['授予写入权限，专员可在授权范围内改动文件。'] : []),
    ...(after?.enableMcp && !before?.enableMcp ? ['启用外部工具，专员可使用获授权的 MCP 服务。'] : []),
  ];
  const operationLabel = { create: '新建', update: '更新', delete: '删除' }[operation];
  const summary = [
    `${operationLabel}专员「${name}」`,
    `档案标识：${redact((before ?? after)!.slug)}`,
    `档案来源：${change.sourceScope === 'global' ? '全局档案' : '项目档案'}。生效范围：${change.assetScope.kind === 'global' ? '全局' : '仅本项目'}。`,
    ...changes.map((field) => `${field.label}：${describeValue(field.before)} → ${describeValue(field.after)}`),
    ...warnings,
  ].join('\n');
  return {
    id: before?.assetId ?? null, revision: change.before?.revision ?? null,
    operation, sourceScope: change.sourceScope, scope: change.assetScope, changes, warnings, summary,
    question: `确认${operationLabel}专员「${name}」吗？`,
  };
}

export async function runSubagentProfileTool(
  action: 'get' | 'preview' | 'apply',
  ports: SubagentProfileToolPorts,
  raw: unknown,
  context: ToolExecutionContext,
  runtime: SubagentProfileToolRuntime,
): Promise<JsonValue> {
  const { sessionId } = context;
  if (action === 'get') {
    const parsed = getSchema.safeParse(raw);
    if (!parsed.success) throw validationError('请提供 list 中的档案 ID 或标识（id_or_slug）。');
    if (!ports.getToolProfile) throw unsupported('专员档案详情');
    return { ok: true, ...profileResult(ports.getToolProfile(sessionId, parsed.data.id_or_slug)) };
  }
  if (!ports.prepareToolProfileChange) throw unsupported('专员档案预览');
  const input = readChange(raw);
  if (action === 'apply' && (!runtime.assertCanApply || !ports.commitToolProfileChange)) throw unsupported('专员档案写入');
  const authorization = action === 'apply' ? runtime.assertCanApply!() : null;
  const change = ports.prepareToolProfileChange(sessionId, input);
  const { question, ...preview } = describeChange(input.operation, change);
  if (action === 'preview') return { ok: true, ...preview };
  if (preview.changes.length === 0) return { ok: true, applied: false, reason: 'unchanged', ...preview };
  if (!runtime.askUserQuestions) {
    return { ok: false, applied: false, reason: 'confirmation_unavailable', message: '当前宿主无法发起确认，档案未改动。', ...preview };
  }

  const approve = input.operation === 'delete' ? '确认删除' : '确认保存';
  const answer = await runtime.askUserQuestions({ ...context, questions: [{
    header: '专员档案变更', question, choiceOnly: true,
    options: [{ label: approve, preview: preview.summary }, { label: '取消变更' }],
  }] });
  const cancelled = answer.cancelled || context.signal?.aborted === true;
  if (cancelled || answer.answers[question] !== approve) {
    return {
      ok: false, applied: false, cancelled, reason: cancelled ? 'cancelled' : 'rejected',
      message: cancelled ? '本次确认已取消，档案未改动。' : '用户未批准本次变更，档案未改动。',
    };
  }

  if (runtime.assertCanApply!() !== authorization) {
    throw validationError('确认期间会话的工作区或权限已变更，请重新预览。', 'subagent_profile_context_changed');
  }
  // 用确认时的稳定 ID 和修订号重读，不能让同名档案接替已经消失的目标。
  const refreshed = ports.prepareToolProfileChange(sessionId, {
    ...input, idOrSlug: change.before?.profile.assetId, expectedRevision: change.before?.revision,
  });
  if (JSON.stringify(refreshed.after) !== JSON.stringify(change.after) || refreshed.workspaceRoot !== change.workspaceRoot) {
    throw validationError('确认期间档案的范围或内容已变更，请重新预览。', 'subagent_revision_conflict');
  }
  const saved = ports.commitToolProfileChange!(sessionId, refreshed);
  return saved
    ? { ok: true, applied: true, operation: input.operation, ...profileResult(saved) }
    : { ok: true, applied: true, operation: input.operation, deleted: true, id: preview.id, profile: null, revision: null };
}
