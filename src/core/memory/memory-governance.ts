import { createHash, randomUUID } from 'node:crypto';
import type { MaintenanceCluster, MaintenanceReceipt, MemoryEntry, ProjectOverride } from '../../shared/contracts.js';
import type { SqliteStorage } from '../sqlite-storage.js';
import type { ClockPort } from '../clock.js';
import { validationError } from '../errors.js';
import { isProtectedEvidence, MemoryEffectivenessStore, validMemoryTimestamp } from './ace-effectiveness.js';
import { clusterSimilarEntries } from './memory-dreamer.js';
import { tokenizeForRecall } from './memory-recall.js';

const overrides = 'memory.projectOverrides.v1';
const receipts = 'memory.maintenanceReceipts.v1';
const unique = (values: string[]) => [...new Set(values.filter(Boolean))];
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');

// 召回次数和时间变化不会令预览失效。项目、内容、来源或约束变化必须使其失效。
function revisionFields(e: MemoryEntry) {
  return [e.id, e.scope, e.projectId, e.layer, e.title, e.summary, e.body, e.triggerCondition, e.tags,
    e.touchedFiles, e.sourceSessionId, e.sourceTurnId, e.extractorVersion, e.mergedFromIds,
    e.emotion, e.intensity, e.quoteAnchor, e.occurredOn, e.sourceMissing];
}

function cluster(kind: MaintenanceCluster['kind'], entries: MemoryEntry[]): MaintenanceCluster {
  const first = entries[0]!;
  const { scope, projectId, layer, title } = first;
  const revision = entries.map(revisionFields);
  const id = createHash('sha256').update(JSON.stringify([kind, scope, projectId, layer, revision])).digest('hex');
  return { id, kind, scope, projectId, layer, entries, recommendedTitle: title,
    recommendedSummary: unique(entries.map(e => e.summary)).join('\n') };
}

function polarity(text: string) {
  const normalized = text
    .replace(/不得不/g, '必须')
    .replace(/(?:不能|不可|无须|无需)\s*(?:禁止|避免)/g, '')
    .replace(/(?:默认|必须|始终|强制)\s*(?=禁止|避免|不要|严禁|不得|切勿)/g, '')
    .replace(/必须\s*不/g, '禁止')
    .replace(/(不要|禁止|避免|严禁)\s*采用/g, '$1')
    .replace(/\b(?:must|should)\s+(?:not|avoid)\b/gi, 'avoid')
    .replace(/\b(?:do\s+not|don'?t|cannot)\b/gi, 'avoid');
  return {
    positive: /必须|始终|默认|采用|\bmust\b/i.test(normalized),
    negative: /不要|禁止|避免|严禁|不得|切勿|\b(never|avoid)\b/i.test(normalized),
  };
}

function stanceOfField(text: string): 'must' | 'avoid' | 'both' | null {
  const { positive, negative } = polarity(text);
  if (positive && negative) return 'both';
  if (positive) return 'must';
  if (negative) return 'avoid';
  return null;
}

// 摘要与标题是规则陈述主体；正文举例和触发条件常含相反语气词，仅在主体无明确极性时参与判断。
function resolveStance(e: MemoryEntry): 'must' | 'avoid' | null {
  const summary = stanceOfField(e.summary ?? '');
  if (summary === 'must' || summary === 'avoid') return summary;
  const title = stanceOfField(e.title ?? '');
  if (title === 'must' || title === 'avoid') return title;
  if (summary === 'both' || title === 'both') {
    const tp = polarity(e.title ?? '');
    if (tp.negative && !tp.positive) return 'avoid';
    if (tp.positive && !tp.negative) return 'must';
    return e.layer === 'negative' ? 'avoid' : 'must';
  }
  const body = stanceOfField(e.body ?? '');
  if (body === 'must' || body === 'avoid') return body;
  const trigger = stanceOfField(e.triggerCondition ?? '');
  if (trigger === 'must' || trigger === 'avoid') return trigger;
  if (body === 'both' || trigger === 'both') return e.layer === 'negative' ? 'avoid' : 'must';
  return null;
}

function features(e: MemoryEntry) {
  const text = [e.title, e.summary, e.body, e.triggerCondition].join(' ');
  return { e, tokens: tokenizeForRecall(text), title: normalize(e.title), tags: e.tags.map(normalize).filter(Boolean),
    stance: resolveStance(e) };
}

// 预览要列出所有冲突对，召回只需知道受影响条目。每条只归入一个语气极性桶，避免同一句「必须…避免…」自相对立。
export function memoryConflicts(entries: MemoryEntry[], onPair?: (a: MemoryEntry, b: MemoryEntry) => void) {
  type ListRef = { rows: Row[]; open: number };
  type Row = ReturnType<typeof features> & { order: number; lists: ListRef[]; marked: boolean };
  type Bucket = { byTitle: Map<string, ListRef>; byTag: Map<string, ListRef>; byToken: Map<string, ListRef> };
  const groups = new Map<string, Bucket>();
  const conflicts = new Set<string>();
  const bucketKey = (entry: MemoryEntry, kind: string) => JSON.stringify([entry.scope, entry.projectId, kind]);
  const bucketOf = (key: string): Bucket => {
    let b = groups.get(key);
    if (!b) { b = { byTitle: new Map(), byTag: new Map(), byToken: new Map() }; groups.set(key, b); }
    return b;
  };
  const matches = (prev: Row, row: Row) => {
    if ((!!row.title && row.title === prev.title) || row.tags.some(tag => prev.tags.includes(tag))) return true;
    let count = 0;
    for (const token of row.tokens) {
      if (prev.tokens.has(token) && ++count === 2) return true;
    }
    return false;
  };
  const markConflict = (target: Row) => {
    conflicts.add(target.e.id);
    if (target.marked) return;
    target.marked = true;
    for (const list of target.lists) list.open -= 1;
  };
  let order = 0;
  for (const entry of entries) {
    const row: Row = { ...features(entry), order: order++, lists: [], marked: false };
    const ownKinds: string[] = [];
    const queryKinds: string[] = [];
    if (entry.layer === 'playbook') { ownKinds.push('playbook'); queryKinds.push('negative'); }
    if (entry.layer === 'negative') { ownKinds.push('negative'); queryKinds.push('playbook'); }
    if (row.stance) { ownKinds.push(row.stance); queryKinds.push(row.stance === 'must' ? 'avoid' : 'must'); }

    // ownKinds 与 queryKinds 始终不相交，先入桶再查不会自匹配，且行的列表反向引用在标记冲突前已齐备。
    for (const kind of ownKinds) {
      const b = bucketOf(bucketKey(entry, kind));
      const pushTo = (map: Map<string, ListRef>, key: string) => {
        let list = map.get(key);
        if (!list) { list = { rows: [], open: 0 }; map.set(key, list); }
        list.rows.push(row);
        list.open += 1;
        row.lists.push(list);
      };
      if (row.title) pushTo(b.byTitle, row.title);
      for (const tag of new Set(row.tags)) pushTo(b.byTag, tag);
      for (const token of row.tokens) pushTo(b.byToken, token);
    }

    if (onPair) {
      const candidates: Row[] = [];
      for (const opposite of queryKinds) {
        const b = groups.get(bucketKey(entry, opposite));
        if (!b) continue;
        const pushList = (list: ListRef | undefined) => { if (list) for (const prev of list.rows) candidates.push(prev); };
        if (row.title) pushList(b.byTitle.get(row.title));
        for (const tag of new Set(row.tags)) pushList(b.byTag.get(tag));
        for (const token of row.tokens) pushList(b.byToken.get(token));
      }
      candidates.sort((a, b) => a.order - b.order);
      const seen = new Set<Row>();
      for (const prev of candidates) {
        if (seen.has(prev)) continue;
        seen.add(prev);
        if (!matches(prev, row)) continue;
        markConflict(prev);
        markConflict(row);
        onPair(prev.e, entry);
      }
      continue;
    }

    // 召回只用 Set.has 判断成员关系：直接扫列表并用未冲突行计数跳过已满标列表，不构造大候选数组或排序。
    const seen = new Set<Row>();
    const scanList = (list: ListRef | undefined) => {
      if (!list || (list.open === 0 && conflicts.has(entry.id))) return;
      for (const prev of list.rows) {
        if (list.open === 0 && conflicts.has(entry.id)) return;
        if (seen.has(prev)) continue;
        seen.add(prev);
        if (conflicts.has(prev.e.id) && conflicts.has(entry.id)) continue;
        if (matches(prev, row)) {
          markConflict(prev);
          markConflict(row);
        }
      }
    };
    for (const opposite of queryKinds) {
      const b = groups.get(bucketKey(entry, opposite));
      if (!b) continue;
      if (row.title) scanList(b.byTitle.get(row.title));
      for (const tag of new Set(row.tags)) scanList(b.byTag.get(tag));
      for (const token of row.tokens) scanList(b.byToken.get(token));
    }
  }
  return conflicts;
}

function belongsToProject(receipt: MaintenanceReceipt, projectId: string | null) {
  if (receipt.projectId !== undefined) return receipt.projectId === projectId;
  const local = receipt.priorSnapshots.filter(e => e.scope === 'project');
  return local.length ? !!projectId && local.every(e => e.projectId === projectId)
    : projectId === null && receipt.priorSnapshots.length > 0;
}

// 对齐 IPC 的非空 ID 及版本上限。旧版没有 revision，仅使用合法的更新时间。
function validOverrideKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
}

function validOverrides(raw: unknown): raw is ProjectOverride[] {
  if (!Array.isArray(raw)) return false;
  const seen = new Set<string>();
  for (const item of raw) {
    if (!validOverrideKey(item?.projectId) || !validOverrideKey(item.entryId) ||
        !validMemoryTimestamp(item.updatedAt) ||
        (item.revision !== undefined && !validOverrideKey(item.revision))) return false;
    const key = JSON.stringify([item.projectId, item.entryId]);
    if (seen.has(key)) return false;
    seen.add(key);
    if (item.mode === 'disabled') continue;
    if (item.mode !== 'override' || typeof (item.summary ?? '') !== 'string' ||
        typeof (item.body ?? '') !== 'string' || !(item.summary?.trim() || item.body?.trim())) return false;
  }
  return true;
}

export abstract class MemoryGovernance {
  constructor(protected readonly storage: SqliteStorage, protected readonly clock: ClockPort) {}
  protected abstract governanceChanged(ids: string[]): void;

  protected projectOverridesUnavailable() {
    try {
      const raw = this.storage.getAppState(overrides);
      return raw !== undefined && !validOverrides(raw);
    } catch {
      return true;
    }
  }

  private read<T>(key: string): T[] {
    let value: unknown;
    try {
      value = this.storage.getAppState(key);
    } catch (error) {
      if (key !== overrides) throw error;
      throw validationError('记忆项目例外损坏或无法读取，无法核实停用范围。请保留原始数据，核对备份后恢复。');
    }
    if (key === overrides && value !== undefined && !validOverrides(value)) {
      throw validationError('记忆项目例外已损坏，无法核实停用范围。请保留原始数据，核对备份后恢复。');
    }
    return Array.isArray(value) ? value : [];
  }

  listProjectOverrides({ projectId }: { projectId: string }) {
    return this.read<ProjectOverride>(overrides).filter(item => item.projectId === projectId);
  }

  private replace(input: Pick<ProjectOverride, 'projectId' | 'entryId'> & { expectedVersion?: string | null }, next?: ProjectOverride) {
    // 同一宿主同步完成读取、比对和写入。旧版没有 revision，首次变更以原时间戳比对。
    const items = this.read<ProjectOverride>(overrides);
    const index = items.findIndex(item => item.entryId === input.entryId && item.projectId === input.projectId);
    const current = items[index];
    const expected = input.expectedVersion ?? null;
    const matches = current
      ? expected !== null && expected === (current.revision ?? current.updatedAt)
      : expected === null && next !== undefined;
    if (!matches) {
      throw validationError('项目例外已变化，请刷新后重试');
    }
    if (index >= 0) items.splice(index, 1);
    if (next) items.push(next);
    // 用户明确设置的禁用与覆盖不能按时间淘汰。超出容量由存储层拒写并保持旧值。
    this.storage.setAppState(overrides, items);
    this.governanceChanged([input.entryId]);
  }

  setProjectOverride(input: Omit<ProjectOverride, 'updatedAt' | 'revision'> & { expectedVersion?: string | null }) {
    const entry = this.storage.getMemoryEntry(input.entryId);
    if (!input.projectId.trim() || !this.storage.getProject(input.projectId) ||
      !entry || entry.status !== 'active' || entry.scope !== 'global' ||
      (input.mode === 'override' && !input.summary?.trim() && !input.body?.trim())) {
      throw validationError('请选择有效项目、全局记忆并填写例外内容');
    }
    const isOverride = input.mode === 'override';
    const next: ProjectOverride = {
      projectId: input.projectId, entryId: input.entryId, mode: input.mode,
      summary: isOverride ? input.summary?.trim() || undefined : undefined,
      body: isOverride ? input.body?.trim() || undefined : undefined,
      updatedAt: this.clock.nowIso(), revision: randomUUID(),
    };
    this.replace(input, next);
    return next;
  }

  clearProjectOverride(input: Pick<ProjectOverride, 'projectId' | 'entryId'> & { expectedVersion: string }) {
    this.replace(input);
  }

  // 历史版本可能已经给带例外的原件生成了新 ID。沿替代链追到末端，不拆解或猜测混合摘要。
  private derivedIds(ids: Iterable<string>, all: MemoryEntry[]) {
    const next = new Map(all.filter(e => e.supersededById).map(e => [e.id, e.supersededById!]));
    const derived = new Set<string>();
    for (const id of ids) {
      let child = next.get(id);
      while (child && !derived.has(child)) {
        derived.add(child);
        child = next.get(child);
      }
    }
    return derived;
  }

  protected mergeProtection(all: MemoryEntry[]) {
    const ids = new Set(this.read<ProjectOverride>(overrides).map(item => item.entryId));
    for (const r of new MemoryEffectivenessStore(this.storage).read().values()) {
      if (isProtectedEvidence(r)) ids.add(r.entryId);
    }
    if (ids.size) for (const id of this.derivedIds(ids, all)) ids.add(id);
    return ids;
  }

  protected projectedEntries(projectId: string | null) {
    let items: ProjectOverride[];
    try {
      items = this.read<ProjectOverride>(overrides).filter(item => item.projectId === projectId);
    } catch {
      // 作用域未知时不注入，保留用户主动管理、恢复和继续对话的入口。
      return null;
    }
    const map = new Map(items.map(item => [item.entryId, item]));
    const entries = this.storage.listAllMemoryEntries({ status: 'active', projectId: projectId ?? undefined });
    if (!map.size) return entries;
    const hidden = entries.some(e => e.mergedFromIds.length)
      ? this.derivedIds(map.keys(), this.storage.listAllMemoryEntries({ status: 'all', projectId }))
      : new Set<string>();
    return entries.flatMap(e => {
      if (hidden.has(e.id)) return [];
      const local = map.get(e.id);
      if (!local) return [e];
      return local.mode === 'disabled' ? [] : [{ ...e, summary: local.summary || local.body!, body: local.body || local.summary! }];
    });
  }

  private mergeCandidates(entries: MemoryEntry[], protectedIds: Set<string>,
    onConflict?: (a: MemoryEntry, b: MemoryEntry) => void) {
    const conflicts = memoryConflicts(entries, onConflict);
    const groups: MaintenanceCluster[] = [];
    for (const group of clusterSimilarEntries(entries)) {
      if (group.some(e => conflicts.has(e.id) || protectedIds.has(e.id) || e.layer !== group[0]!.layer)) continue;
      groups.push(cluster('duplicate', group));
    }
    return groups;
  }

  protected prepareDream(projectId?: string | null) {
    // 每次请求前只比较内容及保护集合，避免在写事务和多组等待期间反复做两两聚类。
    const snapshot = () => {
      const all = this.storage.listAllMemoryEntries({ status: 'all', projectId });
      const entries = all.filter(e => e.status === 'active').sort((a, b) => a.id.localeCompare(b.id));
      const protectedIds = this.mergeProtection(all);
      const version = createHash('sha256');
      for (const entry of entries) {
        version.update(JSON.stringify(revisionFields(entry)));
        version.update(protectedIds.has(entry.id) ? '1' : '0');
      }
      return { entries, protectedIds, revision: version.digest('hex') };
    };
    const initial = snapshot();
    return {
      groups: this.mergeCandidates(initial.entries, initial.protectedIds),
      stillCurrent: () => snapshot().revision === initial.revision,
    };
  }

  previewMaintenance({ projectId = null }: { projectId?: string | null } = {}) {
    if (projectId !== null && !this.storage.getProject(projectId)) throw validationError('请选择有效项目');
    const all = this.storage.listAllMemoryEntries({ status: 'all' });
    const superseded = new Map(all.filter(e => e.status === 'superseded').map(e => [e.id, e.supersededById]));
    const entries = all.filter(e => e.status === 'active')
      .filter(e => e.scope === 'global' || (!!projectId && e.projectId === projectId))
      .sort((a, b) => a.id.localeCompare(b.id));
    // 合并会换 ID，有项目例外时先保留原条，避免被停用的内容重新注入。
    const protectedIds = this.mergeProtection(all);
    const clusters: MaintenanceCluster[] = [];
    const duplicates = this.mergeCandidates(entries, protectedIds, (a, b) => clusters.push(cluster('conflict', [a, b])));
    for (const c of duplicates) clusters.push(c);
    const active = new Set(entries.map(e => e.id));
    const undoable = this.read<MaintenanceReceipt>(receipts)
      .filter(r => !r.undone && belongsToProject(r, projectId) && r.mergedIds.length > 0 &&
        r.mergedIds.every(id => active.has(id) && !protectedIds.has(id)) &&
        r.supersededIds.every(id => r.mergedIds.includes(superseded.get(id) ?? '')))
      .reverse().map(({ id, createdAt }) => ({ id, createdAt }));
    return { clusters, undoable };
  }

  applyMaintenanceBatch(input: { clusterIds: string[]; projectId?: string | null }) {
    const receipt = this.storage.runMemoryMaintenanceTransaction(() => this.merge(input));
    this.governanceChanged([...receipt.mergedIds, ...receipt.supersededIds]);
    return { receipt };
  }

  private merge(input: { clusterIds: string[]; projectId?: string | null }) {
    const selected = new Set(input.clusterIds);
    const preview = this.previewMaintenance(input).clusters;
    const known = new Set(preview.map(c => c.id));
    const groups = preview.filter(c => selected.has(c.id) && c.kind === 'duplicate');
    // 任一簇已过期/伪造/越出当前范围即整批拒绝；预览内的冲突簇显式跳过不合并，避免静默部分执行。
    if (!selected.size || !groups.length || [...selected].some(id => !known.has(id))) {
      throw validationError('所选整理项已变化或不可合并，请刷新预览');
    }
    const snapshots = groups.flatMap(c => c.entries);
    const receipt: MaintenanceReceipt = { id: randomUUID(), createdAt: this.clock.nowIso(), undone: false, projectId: input.projectId ?? null,
      mergedIds: groups.map(() => 'mem_' + randomUUID()), supersededIds: snapshots.map(e => e.id), priorSnapshots: snapshots };
    const history = [...this.read<MaintenanceReceipt>(receipts), receipt];
    while (history.length > 30 || Buffer.byteLength(JSON.stringify(history)) > 1_048_576) {
      const idx = history.findIndex(r => r.undone === true);
      if (idx < 0) throw validationError('整理回执容量不足，请减少本次选择或先撤销旧批次');
      history.splice(idx, 1);
    }
    for (const [index, c] of groups.entries()) {
      const { entries } = c;
      const merged = this.storage.saveMemoryEntryRecord({
        id: receipt.mergedIds[index], layer: c.layer, scope: c.scope, projectId: c.projectId, title: c.recommendedTitle,
        summary: c.recommendedSummary, body: unique(entries.map(e => e.body)).join('\n'),
        tags: unique(entries.flatMap(e => e.tags)), touchedFiles: unique(entries.flatMap(e => e.touchedFiles)),
        triggerCondition: unique(entries.map(e => e.triggerCondition ?? '')).join('\n') || null,
        mergedFromIds: entries.map(e => e.id), extractorVersion: 'maintenance-v1',
      });
      for (const e of entries) this.storage.updateMemoryEntryFields(e.id, {
        status: 'superseded', supersededById: merged.id,
      });
    }
    this.storage.setAppState(receipts, history);
    return receipt;
  }

  private reverse(receipt: MaintenanceReceipt) {
    for (const id of receipt.supersededIds) {
      const e = this.storage.getMemoryEntry(id);
      if (e?.status !== 'superseded' || !receipt.mergedIds.includes(e.supersededById ?? '')) {
        throw validationError('原始记忆已变更，请刷新预览');
      }
      this.storage.updateMemoryEntryFields(id, { status: 'active', supersededById: null });
    }
    for (const id of receipt.mergedIds) {
      this.storage.updateMemoryEntryFields(id, { status: 'revoked', revokedAt: this.clock.nowIso(), revokedReason: 'maintenance_undo' });
    }
  }

  undoMaintenanceBatch({ receiptId, projectId = null }: { receiptId: string; projectId?: string | null }) {
    let changed = false;
    const receipt = this.storage.runMemoryMaintenanceTransaction(() => {
      const history = this.read<MaintenanceReceipt>(receipts);
      const current = history.find(r => r.id === receiptId);
      if (!current || !belongsToProject(current, projectId) || (projectId && !this.storage.getProject(projectId))) {
        throw validationError('整理回执已失效');
      }
      if (current.undone) return current;
      if (current.mergedIds.some(id => this.storage.getMemoryEntry(id)?.status === 'superseded')) {
        throw validationError('请先撤销后续整理');
      }
      const protectedIds = this.mergeProtection(this.storage.listAllMemoryEntries({ status: 'all' }));
      if (!current.mergedIds.length || current.mergedIds.some(id => this.storage.getMemoryEntry(id)?.status !== 'active') ||
          current.mergedIds.some(id => protectedIds.has(id))) {
        throw validationError('整理结果已变更，请刷新预览');
      }
      this.reverse(current);
      current.undone = true;
      this.storage.setAppState(receipts, history);
      changed = true;
      return current;
    });
    if (changed) this.governanceChanged([...receipt.mergedIds, ...receipt.supersededIds]);
    return { receipt };
  }
}
