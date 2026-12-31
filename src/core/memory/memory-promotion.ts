/**
 * 复盘自生长（M6-5 · 独创原语 ②）：把有成效证据或用户确认的经验，升格为技能 / 条件规则 / 防复发钩子。
 *
 * 设计约束（M6-5 设计说明 §3 与「3 补充」，2026-11-24）：
 * - 候选只来自 playbook（正向剧本）与 negative（避坑）两层的有效记忆；
 *   门槛：有效至少两次或用户确认，且无有害、纠正或上游撤回记录。
 * - **草稿按记忆原文确定性生成，不调用模型**：可测、可复现，不把模型幻觉写成长期规则；
 *   用户确认前能看到完整草稿，生成后也能在对应设置页继续改。
 * - **升格出的钩子只生成 prompt 语义检查型**，不生成可执行命令：AI 生成物不在用户机器上跑命令（K-008）。
 * - 每条候选最多提醒一次；升格或「不再提醒」后不再出现。状态存 app_state，不改记忆表结构。
 * - 写盘全部复用各注册表现有接口（无 BOM、原子写、越界与符号链接拒绝），生效走各自现有扫描。
 */
import { isEffectivenessPromotionReady, MemoryEffectivenessStore, readAceReliabilityMode } from './ace-effectiveness.js';
import type { MemoryEffectivenessRecord } from '../../shared/contracts.js';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { LinkedArtifact } from '../../shared/contracts.js';
import type {
  MemoryEntry,
  MemoryPromotionCandidate,
  MemoryPromotionDraft,
  MemoryPromotionKind,
  MemoryPromotionResult,
  PromoteMemoryInput,
} from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import { notFound, validationError } from '../errors.js';
import type { HookEngine } from '../hooks/hook-engine.js';
import type { RuleRegistry } from '../skills/rule-registry.js';
import type { SkillRegistry } from '../skills/skill-registry.js';
import { redactCredentialUrls, redactSensitiveText } from '../security/index.js';

export const PROMOTION_STATE_KEY = 'memory.promotion.v1';
export const PROMOTION_MIN_HITS = 3;
export const PROMOTION_MIN_MERGED = 3;
/** 升格出的防复发钩子只匹配有副作用的工具（执行命令、写改删文件）。 */
export const PROMOTED_HOOK_MATCHER = 'run_command|write_file|edit_file|delete_file';
const MAX_NAME = 48;
const MAX_HANDLED = 2_000;

type HandledAction = MemoryPromotionKind | 'dismissed';

interface PromotionState {
  handled: Record<string, {
    action: HandledAction; at: string; target: string | null; contentSha256?: string;
    artifactId?: string; artifactName?: string; scope?: MemoryEntry['scope']; workspaceRoot?: string | null;
  }>;
  notified: string[];
}

interface PromotionStorage {
  getAppState(key: string): unknown;
  setAppState(key: string, value: unknown): void;
  getMemoryEntry(id: string): MemoryEntry | null;
  listAllMemoryEntries(filter?: { status?: 'active'; layer?: 'playbook' | 'negative' }): MemoryEntry[];
  /** 项目经验升格时按记忆所属项目找到工作区（界面不必知道路径）。 */
  getProject?(projectId: string): { rootPath: string } | null;
}

export interface MemoryPromotionDeps {
  storage: PromotionStorage;
  skillRegistry?: SkillRegistry | null;
  ruleRegistry?: RuleRegistry | null;
  hookEngine?: HookEngine | null;
  clock: ClockPort;
}

export const isPromotionEligible = isEffectivenessPromotionReady;

function legacyEligible(entry: MemoryEntry): boolean {
  if (entry.status !== 'active') return false;
  if (entry.layer !== 'playbook' && entry.layer !== 'negative') return false;
  return entry.hitCount >= PROMOTION_MIN_HITS || entry.mergedFromIds.length >= PROMOTION_MIN_MERGED;
}

function clipName(value: string): string {
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return [...trimmed].length > MAX_NAME ? `${[...trimmed].slice(0, MAX_NAME - 1).join('')}…` : trimmed;
}

/** 涉及文件 → 条件规则的匹配范围：取所在目录的通配，单文件在根目录时就匹配它自己。 */
export function globsFromTouchedFiles(files: readonly string[]): string[] {
  const globs = new Set<string>();
  for (const raw of files) {
    const file = raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!file || file.startsWith('/') || /^[A-Za-z]:/.test(file) || file.split('/').includes('..')) continue;
    const slash = file.lastIndexOf('/');
    globs.add(slash > 0 ? `${file.slice(0, slash)}/**` : file);
    if (globs.size >= 8) break;
  }
  return [...globs];
}

function sourceNote(entry: MemoryEntry, effectiveness?: MemoryEffectivenessRecord): string {
  const reason = (effectiveness?.userConfirmed ? '用户已确认，' : '') +
    `已验证有效 ${effectiveness?.effective ?? 0} 次，召回 ${entry.hitCount} 次，归并 ${entry.mergedFromIds.length} 条`;
  return `> 由九十里路复盘记忆升格（记忆 ${entry.id}，${reason}）。可在对应设置页停用，或直接编辑这个文件。`;
}

/** 按记忆原文确定性生成三类草稿；不适用的类型不给（如没有涉及文件就不给条件规则）。 */
export function buildPromotionDrafts(entry: MemoryEntry, effectiveness?: MemoryEffectivenessRecord): MemoryPromotionDraft[] {
  // 记忆正文可能带着对话里出现过的令牌：写进长期文件前统一脱敏（升格后的文件会被每轮注入、也可能被提交进仓库）。
  const clean = (value: string) => redactSensitiveText(redactCredentialUrls(value), { redactEnvAssignments: true }).text;
  // 名称会写进规则文件开头的属性块：去掉引号与反斜杠，避免写回读出后变形。
  const title = clipName(clean(entry.title || entry.summary || '复盘经验').replace(/["\\]/g, ''));
  const trigger = entry.triggerCondition?.trim() ? clean(entry.triggerCondition.trim()) : null;
  const summary = clean(entry.summary.trim());
  const body = clean(entry.body.trim()) || summary;
  const relativeFiles = entry.touchedFiles
    .map((file) => file.replace(/\\/g, '/').trim())
    .filter((file) => file && !file.startsWith('/') && !/^[A-Za-z]:/.test(file) && !file.split('/').includes('..'));
  const sections = [
    sourceNote(entry, effectiveness),
    '',
    `## ${entry.layer === 'negative' ? '要避开的坑' : '做法'}`,
    summary,
    ...(trigger ? ['', '## 什么时候用', trigger] : []),
    ...(body && body !== summary ? ['', '## 细节', body] : []),
    // 只写工作区内的相对路径：绝对路径可能带出用户名等隐私（复核回看 P2）。
    ...(relativeFiles.length ? ['', '## 涉及文件', ...relativeFiles.slice(0, 12).map((file) => `- ${file}`)] : []),
  ];
  const drafts: MemoryPromotionDraft[] = [{
    kind: 'skill',
    name: title,
    description: trigger ?? summary.slice(0, 200),
    body: sections.join('\n'),
    globs: [],
    hookEvent: null,
  }];
  const globs = globsFromTouchedFiles(entry.touchedFiles);
  if (globs.length > 0) {
    drafts.push({
      kind: 'rule',
      name: title,
      description: `编辑 ${globs.join('、')} 时自动带上这条经验`,
      body: sections.join('\n'),
      globs,
      hookEvent: null,
    });
  }
  if (entry.layer === 'negative') {
    drafts.push({
      kind: 'hook',
      name: `防复发：${title}`,
      description: `执行命令或写改文件前，按这条避坑经验做一次语义检查（不运行任何命令；每次匹配会多一次模型判断，最长约 10 秒）`,
      body: [
        '你是工具调用前的安全检查员。下面是一条已经踩过的坑，请判断本次工具调用是否会重蹈覆辙。',
        '如果会，请拒绝并用一句中文说明原因和正确做法；如果不会，放行。',
        '',
        `已知问题：${summary}`,
        ...(trigger ? [`触发条件：${trigger}`] : []),
        ...(body && body !== summary ? [`教训：${body.slice(0, 1200)}`] : []),
      ].join('\n'),
      globs: [],
      hookEvent: 'PreToolUse',
      hookMatcher: PROMOTED_HOOK_MATCHER,
    });
  }
  return drafts;
}

function summarize(record?: MemoryEffectivenessRecord) {
  if (!record) return undefined;
  const { effective, harmful, recalled, userConfirmed } = record;
  return { effective, harmful, recalled, userConfirmed };
}

const revokedLinks = 'memory.revokedLinks.v1';
const digest = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

export class MemoryPromotionService {
  constructor(private readonly deps: MemoryPromotionDeps) {}

  private gate() {
    const { storage } = this.deps;
    const records = new MemoryEffectivenessStore(storage).read();
    const legacy = readAceReliabilityMode(storage) === 'legacy';
    const eligible = (entry: MemoryEntry) => {
      const seen = new Set<string>();
      const stack = [...entry.mergedFromIds];
      while (stack.length) {
        const id = stack.pop()!;
        if (seen.has(id)) continue;
        seen.add(id);
        const upstream = storage.getMemoryEntry(id);
        if (upstream?.status === 'revoked') return false;
        if (upstream) stack.push(...upstream.mergedFromIds);
      }
      return legacy ? legacyEligible(entry) : isPromotionEligible(entry, records.get(entry.id));
    };
    return { eligible, records };
  }

  invalidateRevoked(memoryIds: readonly string[]): void {
    const ids = new Set(memoryIds);
    const state = this.readState();
    const notified = state.notified.filter(id => !ids.has(id));
    if (notified.length !== state.notified.length) {
      this.deps.storage.setAppState(PROMOTION_STATE_KEY, { ...state, notified });
    }
  }

  private readState(): PromotionState {
    const raw = this.deps.storage.getAppState(PROMOTION_STATE_KEY) as Partial<PromotionState> | null | undefined;
    const handled: PromotionState['handled'] = {};
    if (raw?.handled && typeof raw.handled === 'object') {
      for (const [id, value] of Object.entries(raw.handled)) {
        if (value && typeof value === 'object' && typeof (value as { action?: unknown }).action === 'string') {
          handled[id] = value as PromotionState['handled'][string];
        }
      }
    }
    const notified = Array.isArray(raw?.notified) ? raw.notified.filter((id): id is string => typeof id === 'string') : [];
    return { handled, notified };
  }

  private writeState(state: PromotionState): void {
    const ids = Object.keys(state.handled);
    if (ids.length > MAX_HANDLED) {
      for (const id of ids.slice(0, ids.length - MAX_HANDLED)) delete state.handled[id];
    }
    this.deps.storage.setAppState(PROMOTION_STATE_KEY, {
      handled: state.handled,
      notified: [...new Set(state.notified)].slice(-MAX_HANDLED),
    });
  }

  /**
   * 当前可升格的候选（已处理的不列）：
   * - projectId 未传（undefined）：全部范围（全局 + 所有项目）
   * - projectId 为 null：仅全局（entry.scope === 'global'）
   * - projectId 为字符串：该项目 + 全局
   */
  listCandidates(input: { projectId?: string | null } = {}): MemoryPromotionCandidate[] {
    const state = this.readState();
    const { eligible, records } = this.gate();
    const entries = [
      ...this.deps.storage.listAllMemoryEntries({ status: 'active', layer: 'playbook' }),
      ...this.deps.storage.listAllMemoryEntries({ status: 'active', layer: 'negative' }),
    ];
    return entries
      .filter((entry) => eligible(entry) && !state.handled[entry.id])
      .filter((entry) => {
        if (input.projectId === undefined) return true;
        if (input.projectId === null) return entry.scope === 'global';
        return entry.scope === 'global' || entry.projectId === input.projectId;
      })
      .sort((a, b) => (b.hitCount + b.mergedFromIds.length) - (a.hitCount + a.mergedFromIds.length))
      .slice(0, 50)
      .map((entry) => ({
        memoryId: entry.id,
        layer: entry.layer as 'playbook' | 'negative',
        scope: entry.scope,
        projectId: entry.projectId,
        title: entry.title,
        summary: entry.summary,
        hitCount: entry.hitCount,
        mergedCount: entry.mergedFromIds.length,
        effectiveness: summarize(records.get(entry.id)),
        drafts: buildPromotionDrafts(entry, records.get(entry.id)),
      }));
  }

  /**
   * 对话里的一次性轻提示：返回「还没提醒过」的候选数，并把它们记为已提醒。
   * 同一条候选只会被提醒一次；用户随时可以去记忆设置页处理。
   */
  takeNewNotice(input: { projectId?: string | null } = {}): { newCount: number; totalCount: number } {
    const candidates = this.listCandidates(input);
    const state = this.readState();
    const notified = new Set(state.notified);
    const fresh = candidates.filter((candidate) => !notified.has(candidate.memoryId));
    if (fresh.length > 0) {
      state.notified.push(...fresh.map((candidate) => candidate.memoryId));
      this.writeState(state);
    }
    return { newCount: fresh.length, totalCount: candidates.length };
  }

  dismiss(memoryId: string): { dismissed: true } {
    if (!this.deps.storage.getMemoryEntry(memoryId)) throw notFound('Memory', memoryId);
    const state = this.readState();
    if (state.handled[memoryId]) return { dismissed: true };
    state.handled[memoryId] = { action: 'dismissed', at: this.deps.clock.nowIso(), target: null };
    this.writeState(state);
    return { dismissed: true };
  }

  promote(input: PromoteMemoryInput): MemoryPromotionResult {
    const entry = this.deps.storage.getMemoryEntry(input.memoryId);
    if (!entry) throw notFound('Memory', input.memoryId);
    const { eligible, records } = this.gate();
    if (!eligible(entry)) throw validationError('这条经验还没达到升格门槛，或已不再有效');
    const state = this.readState();
    if (state.handled[entry.id]) throw validationError('这条经验已经处理过了');
    const draft = buildPromotionDrafts(entry, records.get(entry.id)).find((item) => item.kind === input.kind);
    if (!draft) throw validationError('这条经验不适合升格为这一类');
    const scope: 'project' | 'global' = entry.scope === 'project' ? 'project' : 'global';
    const workspaceRoot = input.workspaceRoot
      ?? (entry.projectId ? this.deps.storage.getProject?.(entry.projectId)?.rootPath ?? null : null);
    if (scope === 'project' && !workspaceRoot) throw validationError('找不到这条项目经验所属项目的工作区，无法升格');

    let result: MemoryPromotionResult;
    if (input.kind === 'skill') {
      const registry = this.requireRegistry(this.deps.skillRegistry, '技能');
      // 重名防撞：slug 由注册表按已有目录自动去重；中文名称不变，由目录名区分。
      // 目录名固定用记忆 id，不按中文名生成：避免与已有同名技能（含全局、内置）重名或顶替，也避开 Windows 保留名。
      // 已存在同名目录（如处理记录被裁剪后重新升格）时加序号，不覆盖用户可能改过的文件。
      const slug = `memory-${entry.id.replace(/[^a-z0-9_-]/gi, '').toLowerCase().slice(-16) || crypto.randomUUID().slice(0, 8)}`;
      const existing = new Set(registry.listOverview(workspaceRoot).skills.map((skill) => skill.id));
      let finalSlug = slug;
      for (let n = 2; existing.has(`${scope}:${finalSlug}`) && n < 100; n += 1) finalSlug = `${slug}-${n}`;
      const saved = registry.saveSkill({
        slug: finalSlug, name: draft.name, description: draft.description, body: draft.body, scope, workspaceRoot,
        tags: ['复盘升格'],
      });
      result = { kind: 'skill', name: saved.name, filePath: saved.filePath, id: saved.id, trustStatus: null };
    } else if (input.kind === 'rule') {
      const registry = this.requireRegistry(this.deps.ruleRegistry, '规则');
      const saved = registry.saveRule({
        name: draft.name, globs: draft.globs, body: draft.body, scope, workspaceRoot,
        fileStem: `memory-${entry.id.replace(/[^A-Za-z0-9_-]/g, '').slice(-16) || crypto.randomUUID().slice(0, 8)}`,
      });
      result = { kind: 'rule', name: saved.name, filePath: saved.filePath, id: saved.id, trustStatus: null };
    } else {
      const engine = this.requireRegistry(this.deps.hookEngine, '钩子');
      const existing = new Set(engine.listOverview(workspaceRoot).hooks.map((hook) => hook.name));
      let name = draft.name;
      for (let n = 2; existing.has(name) && n < 100; n += 1) name = `${draft.name}（${n}）`;
      const saved = engine.saveHook({
        name, description: draft.description, event: 'PreToolUse', kind: 'prompt', prompt: draft.body,
        // 只在有副作用的工具前检查：读文件、搜索等不触发，控制额外的模型调用。
        matcher: PROMOTED_HOOK_MATCHER, scope, workspaceRoot, enabled: true,
      });
      result = { kind: 'hook', name: saved.name, filePath: saved.filePath, id: saved.id, trustStatus: saved.trustStatus };
    }
    if (!result.filePath) throw validationError('升格产物缺少文件路径');
    state.handled[entry.id] = {
      action: input.kind, at: this.deps.clock.nowIso(), target: result.filePath,
      artifactId: result.id, artifactName: result.name, scope, workspaceRoot,
      contentSha256: digest(input.kind === 'hook' ? draft.body.trim() : readFileSync(result.filePath, 'utf8')),
    };
    this.writeState(state);
    return result;
  }

  private artifacts(kind: MemoryPromotionKind, workspaceRoot: string | null) {
    const { skillRegistry, ruleRegistry, hookEngine } = this.deps;
    if (kind === 'hook') return (hookEngine?.listOverview(workspaceRoot).hooks ?? [])
      .map(h => ({ ...h, body: h.prompt ?? '' }));
    if (kind === 'rule') return (ruleRegistry?.listRulesWithBodies({
      workspaceRoot, disabledRuleIds: skillRegistry?.getConfig().disabledRuleIds,
    }) ?? []).map(r => ({ ...r.entry, body: r.body }));
    return (skillRegistry?.listOverview(workspaceRoot).skills ?? []).map(s => ({ ...s, body: '' }));
  }

  previewRevokeArtifacts(memoryIds: string[]): LinkedArtifact[] {
    const { handled } = this.readState();
    // 反馈损坏时仍允许用户撤回。缺少证据时不重建旧稿作自动停用依据。
    const records = new MemoryEffectivenessStore(this.deps.storage).readForRecall();
    const result: LinkedArtifact[] = [];
    for (const memoryId of memoryIds) {
      const record = handled[memoryId];
      if (!record?.target || record.action === 'dismissed') continue;
      const entry = this.deps.storage.getMemoryEntry(memoryId);
      if (!entry) continue;
      const kind = record.action;
      const workspaceRoot = record.workspaceRoot ?? (entry.projectId
        ? this.deps.storage.getProject?.(entry.projectId)?.rootPath ?? null : null);
      const draft = records && buildPromotionDrafts(entry, records.get(entry.id)).find(d => d.kind === kind);
      const current = this.artifacts(kind, workspaceRoot).find(a => record.artifactId
        ? a.id === record.artifactId
        : a.filePath === record.target && (kind !== 'hook' || a.name === draft?.name));
      let status: LinkedArtifact['status'] = 'missing';
      if (current) {
        try {
          const body = kind === 'hook' ? current.body : record.contentSha256
            ? readFileSync(record.target, 'utf8') : kind === 'rule' ? current.body
              : this.deps.skillRegistry?.readSkillContent(current.id, workspaceRoot)?.body;
          if (body !== undefined) {
            const same = record.contentSha256 ? digest(body) === record.contentSha256
              : draft && digest(body.trim()) === digest(draft.body.trim());
            status = same ? 'unmodified' : 'userModified';
          }
        } catch { status = 'missing'; }
      }
      result.push({ artifactId: current?.id ?? record.artifactId ?? '', kind, memoryId, workspaceRoot,
        name: current?.name ?? record.artifactName ?? draft?.name ?? entry.title,
        scope: record.scope ?? entry.scope, filePath: record.target, enabled: current?.enabled ?? false, status });
    }
    return result;
  }

  private links(): LinkedArtifact[] {
    const value = this.deps.storage.getAppState(revokedLinks);
    return Array.isArray(value) ? value : [];
  }

  listRestoreLinkedArtifacts(id: string) {
    const link = this.links().find(item => item.memoryId === id);
    return link ? this.previewRevokeArtifacts([id]).filter(a => a.artifactId === link.artifactId && !a.enabled) : [];
  }

  private toggle(item: LinkedArtifact, enable: boolean) {
    const { kind, workspaceRoot, artifactId } = item;
    if (item.status === 'missing' || item.enabled === enable) return;
    // 仅生效中的同名产物构成冲突；已停用的同名项不妨碍按需启用。
    if (enable && this.artifacts(kind, workspaceRoot).some(a =>
      a.enabled && a.id !== artifactId && a.name.toLowerCase() === item.name.toLowerCase())) return;
    const update = (ids: string[]) => enable ? ids.filter(id => id !== artifactId) : [...new Set([...ids, artifactId])];
    if (kind === 'hook') {
      if (!this.deps.hookEngine) return;
      this.deps.hookEngine.updateConfig({ disabledHookIds: update(this.deps.hookEngine.getConfig().disabledHookIds), workspaceRoot });
    } else {
      if (!this.deps.skillRegistry) return;
      const key = kind === 'rule' ? 'disabledRuleIds' : 'disabledSkillIds';
      this.deps.skillRegistry.updateConfig({ [key]: update(this.deps.skillRegistry.getConfig()[key]) }, workspaceRoot);
    }
    const links = this.links().filter(a => a.memoryId !== item.memoryId);
    if (!enable) links.push({ ...item, enabled: false });
    this.deps.storage.setAppState(revokedLinks, links.slice(-500));
  }

  disableArtifacts(items: LinkedArtifact[]) {
    for (const item of items) this.toggle(item, false);
  }

  enableArtifacts(items: LinkedArtifact[]) {
    for (const item of items) this.toggle(item, true);
  }

  private requireRegistry<T>(value: T | null | undefined, label: string): T {
    if (!value) throw validationError(`当前环境没有接入${label}管理，无法升格`);
    return value;
  }
}
