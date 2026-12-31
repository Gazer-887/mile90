import { t } from '../i18n/index.js';

/**
 * 「从其他 AI 搬家」导入解析（R-07）。
 *
 * 全部是纯函数：解析、去重、预览都不碰存储，宿主只负责读文件与落库。
 * 这样「绝不静默覆盖既有记忆」这条契约可以脱离宿主单独验证。
 *
 * 支持三种来源：
 * - ChatGPT 导出（`conversations.json`：mapping 树）
 * - Claude 导出（`conversations.json`：chat_messages 数组）
 * - 通用文本（`.txt` / `.md`：按空行分段）
 */

/** 主进程读取上限：导入文件是一次性用户操作，2 MiB 足够装几千条对话。 */
export const IMPORT_MAX_BYTES = 2 * 1024 * 1024;
/** 允许的扩展名：其余一律拒（不给二进制/压缩包一个「也许能解析」的机会）。 */
export const IMPORT_ALLOWED_EXTENSIONS = ['.txt', '.md', '.json'] as const;

export type ImportSourceKind = 'chatgpt' | 'claude' | 'generic';

export const IMPORT_TARGET_CATEGORIES = ['profile', 'fact', 'playbook', 'episode'] as const;
/** 宿主 `memorySaveProfile` 的画像取值上限（`ipc-schemas` 的 `value.max(8_000)`）：超出必须显式拦截，不能让整批导入被入参校验打断。 */
export const IMPORT_PROFILE_VALUE_MAX_CHARS = 8_000;
export type ImportTargetCategory = (typeof IMPORT_TARGET_CATEGORIES)[number];
export type ImportTargetScope = 'global' | 'project';
export type ImportProfileSubcategory = 'identity' | 'tone' | 'workflow' | 'taboo';

export interface ImportedMemoryCandidate {
  /** 稳定 id：同一份文件重复导入时用它去重（不是落库 id）。 */
  key: string;
  title: string;
  summary: string;
  body: string;
  /** 导入来源，落到 tags 里让人能看出「这条是从哪来的」。 */
  source: ImportSourceKind;
}

export interface OfflineClassificationResult {
  category: ImportTargetCategory;
  profileCategory?: ImportProfileSubcategory;
  reason: string;
}

const PROFILE_TABOO_RE = /(不要用|禁止|千万别|忌讳|讨厌|避讳|don't use|never use|do not use|taboo|avoid using)/i;
const PROFILE_IDENTITY_RE = /(称呼我|叫我|我是|我的名字|昵称|call me|my name is|i am a |i'm a )/i;
const PROFILE_TONE_RE = /(语气|风格|偏好|喜欢|请用中文|回复简短|直给|大白话|prefer |tone|concise|brief|always reply|reply in )/i;
const PLAYBOOK_RE = /(步骤|规范|红线|避坑|教训| checklist|workflow|best practice|踩坑|必须先|每次.*先|规则|原则|铁律|SOP|playbook|always check|never skip)/i;
const EPISODE_RE = /(今天|昨天|上周|上次|完成了|上线了|复盘|会议|故障|事故|202\d[-/.]\d{1,2}|yesterday|last week|meeting|incident|retrospective|shipped)/i;

/**
 * 100% 离线零 Token 规则快分器：
 * - `profile`（个人偏好/画像）落库必须走 `memorySaveProfile`（MEMORY_LAYERS 无 preference 层）；
 * - 其余归入真实存在的 `fact` / `playbook` / `episode` 三层。
 */
export function classifyImportCandidateOffline(
  candidate: Pick<ImportedMemoryCandidate, 'title' | 'body'>,
): OfflineClassificationResult {
  const sample = `${candidate.title}\n${candidate.body.slice(0, 400)}`;
  if (PROFILE_IDENTITY_RE.test(sample)) {
    return { category: 'profile', profileCategory: 'identity', reason: 'identity_rule' };
  }
  if (PROFILE_TABOO_RE.test(sample) && !PLAYBOOK_RE.test(sample)) {
    return { category: 'profile', profileCategory: 'taboo', reason: 'taboo_rule' };
  }
  if (PROFILE_TONE_RE.test(sample)) {
    return { category: 'profile', profileCategory: 'tone', reason: 'preference_rule' };
  }
  if (PLAYBOOK_RE.test(sample)) {
    return { category: 'playbook', reason: 'playbook_rule' };
  }
  if (EPISODE_RE.test(sample)) {
    return { category: 'episode', reason: 'episode_rule' };
  }
  return { category: 'fact', reason: 'default_fact' };
}

export interface ImportParseResult {
  source: ImportSourceKind;
  candidates: ImportedMemoryCandidate[];
  /** 被丢弃的条数（空段、只有标点的段）。 */
  skipped: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanText(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').trim() : '';
}

/** 标题取首行前 60 字：太长就不是标题，是正文。 */
function deriveTitle(text: string): string {
  const firstLine = text.split('\n').find((line) => line.trim().length > 0) ?? '';
  const trimmed = firstLine.trim();
  return trimmed.length > 60 ? `${trimmed.slice(0, 60)}…` : trimmed;
}

/** 摘要取正文前 140 字：够人判断「这条要不要」，又不把整段塞进列表。 */
function deriveSummary(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 140 ? `${flat.slice(0, 140)}…` : flat;
}

/** 稳定 key：内容归一化后的哈希，避免同一段话因空白差异被当成两条。 */
export function candidateKey(source: ImportSourceKind, text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim().toLowerCase();
  // FNV-1a：够短、够稳，不引入加密库。
  let hash = 0x811c9dc5;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${source}:${(hash >>> 0).toString(16)}`;
}

export function buildImportedMemoryCandidate(source: ImportSourceKind, body: string): ImportedMemoryCandidate {
  return { key: candidateKey(source, body), title: deriveTitle(body), summary: deriveSummary(body), body, source };
}

function pushCandidate(
  source: ImportSourceKind,
  text: string,
  out: ImportedMemoryCandidate[],
): boolean {
  const body = text.trim();
  // 只有标点或空白的段落没有信息量，不该占一条记忆。
  if (body.length === 0 || !/[\p{L}\p{N}]/u.test(body)) return false;
  out.push(buildImportedMemoryCandidate(source, body));
  return true;
}

/** 通用文本：按空行分段，一段一条。 */
export function parseGenericText(raw: string): ImportParseResult {
  const out: ImportedMemoryCandidate[] = [];
  let skipped = 0;
  for (const block of raw.replace(/\r\n/g, '\n').split(/\n\s*\n/)) {
    if (!pushCandidate('generic', block, out)) skipped += 1;
  }
  return { source: 'generic', candidates: out, skipped };
}

/** ChatGPT 导出：`conversations.json` 的 mapping 树里取每条消息的 content.parts。 */
export function parseChatGptExport(raw: string): ImportParseResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: ImportedMemoryCandidate[] = [];
  let skipped = 0;
  for (const conversation of parsed) {
    if (!isRecord(conversation) || !isRecord(conversation.mapping)) continue;
    for (const node of Object.values(conversation.mapping)) {
      if (!isRecord(node) || !isRecord(node.message)) continue;
      const message = node.message;
      const content = message.content;
      if (!isRecord(content)) continue;
      const parts = Array.isArray(content.parts) ? content.parts : [];
      const text = parts.map((part) => (typeof part === 'string' ? part : '')).join('\n');
      if (!pushCandidate('chatgpt', text, out)) skipped += 1;
    }
  }
  if (out.length === 0) return null;
  return { source: 'chatgpt', candidates: out, skipped };
}

/** Claude 导出：`conversations.json` 的 chat_messages 数组。 */
export function parseClaudeExport(raw: string): ImportParseResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: ImportedMemoryCandidate[] = [];
  let skipped = 0;
  for (const conversation of parsed) {
    if (!isRecord(conversation) || !Array.isArray(conversation.chat_messages)) continue;
    for (const message of conversation.chat_messages) {
      if (!isRecord(message)) continue;
      const text = cleanText(message.text) || cleanText(message.content);
      if (!pushCandidate('claude', text, out)) skipped += 1;
    }
  }
  if (out.length === 0) return null;
  return { source: 'claude', candidates: out, skipped };
}

/**
 * 按扩展名与内容猜来源：先试两种结构化格式，都认不出就退回通用分段。
 *
 * 顺序有讲究：结构化格式认不出时**必须**返回 null（而不是当通用文本解析），
 * 否则一份 JSON 导出会被切成满屏的花括号片段。
 */
export function parseImportFile(fileName: string, raw: string): ImportParseResult {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.json')) {
    return parseChatGptExport(raw) ?? parseClaudeExport(raw) ?? { source: 'generic', candidates: [], skipped: 0 };
  }
  return parseGenericText(raw);
}

export interface ImportPreviewItem {
  candidate: ImportedMemoryCandidate;
  /** 与现有记忆重复：默认**不勾选**，让用户自己决定要不要留。 */
  duplicate: boolean;
  /** 命中重复的现有记忆标题（给人看「它跟谁重了」）。 */
  duplicateOf: string | null;
  /** 离线规则（或用户显式触发的模型归类）给出的建议分类。 */
  suggestedCategory: ImportTargetCategory;
  /** 当 suggestedCategory === 'profile' 时的默认画像子类别。 */
  suggestedProfileCategory?: ImportProfileSubcategory;
  /** 默认建议作用域。 */
  suggestedScope: ImportTargetScope;
}

export interface ImportPreview {
  items: ImportPreviewItem[];
  duplicateCount: number;
}

export interface BuildImportPreviewOptions {
  defaultScope?: ImportTargetScope;
  defaultProjectId?: string | null;
  existingProfiles?: readonly {
    label: string;
    value: string;
    scope?: ImportTargetScope;
    projectId?: string | null;
  }[];
}

function scopeKey(scope?: ImportTargetScope | null, projectId?: string | null): string {
  return scope === 'project' ? `project:${projectId ?? ''}` : 'global';
}

/**
 * 与现有记忆去重并生成预览（附带离线零 Token 预分类）。
 *
 * 重复判定用「作用域 + 项目 + 归一化标题与正文开头」，同时比对既有用户画像，
 * 避免跨项目误判重复，也避免同一偏好反复导入进画像表。
 * **默认不勾选重复项**——宁可漏导入一条，也不要悄悄写进一条重复的。
 */
export function buildImportPreview(
  candidates: readonly ImportedMemoryCandidate[],
  existing: readonly { title: string; body: string; scope?: ImportTargetScope; projectId?: string | null }[],
  options: BuildImportPreviewOptions = {},
): ImportPreview {
  const defaultScope: ImportTargetScope = options.defaultScope ?? 'global';
  const defaultProjectId = defaultScope === 'project' ? (options.defaultProjectId ?? null) : null;
  const targetScopeKey = scopeKey(defaultScope, defaultProjectId);

  const existingKeys = new Map<string, string>();
  const existingGlobalFallback = new Map<string, string>();
  for (const entry of existing) {
    const contentHash = candidateKey('generic', `${entry.title}\n${entry.body.slice(0, 200)}`);
    if (entry.scope) {
      existingKeys.set(`${scopeKey(entry.scope, entry.projectId)}::${contentHash}`, entry.title);
    } else {
      existingGlobalFallback.set(contentHash, entry.title);
    }
  }
  const existingProfileKeys = new Map<string, string>();
  for (const profile of options.existingProfiles ?? []) {
    const contentHash = candidateKey('generic', `${profile.label}\n${profile.value.slice(0, 200)}`);
    const bodyOnlyHash = candidateKey('generic', profile.value.slice(0, 200));
    const pScope = scopeKey(profile.scope ?? 'global', profile.projectId ?? null);
    existingProfileKeys.set(`${pScope}::${contentHash}`, profile.label);
    existingProfileKeys.set(`${pScope}::${bodyOnlyHash}`, profile.label);
  }

  const seen = new Set<string>();
  const items: ImportPreviewItem[] = [];
  let duplicateCount = 0;
  for (const candidate of candidates) {
    const classified = classifyImportCandidateOffline(candidate);
    // 文件内部的自重复也算重复。
    if (seen.has(candidate.key)) {
      items.push({
        candidate,
        duplicate: true,
        duplicateOf: t('common.memoryImport.duplicateInFile'),
        suggestedCategory: classified.category,
        ...(classified.profileCategory ? { suggestedProfileCategory: classified.profileCategory } : {}),
        suggestedScope: defaultScope,
      });
      duplicateCount += 1;
      continue;
    }
    seen.add(candidate.key);
    const lookupHash = candidateKey('generic', `${candidate.title}\n${candidate.body.slice(0, 200)}`);
    const bodyHash = candidateKey('generic', candidate.body.slice(0, 200));
    const duplicateOf =
      existingKeys.get(`${targetScopeKey}::${lookupHash}`) ??
      existingGlobalFallback.get(lookupHash) ??
      existingProfileKeys.get(`${targetScopeKey}::${lookupHash}`) ??
      existingProfileKeys.get(`${targetScopeKey}::${bodyHash}`) ??
      null;
    if (duplicateOf !== null) duplicateCount += 1;
    items.push({
      candidate,
      duplicate: duplicateOf !== null,
      duplicateOf,
      suggestedCategory: classified.category,
      ...(classified.profileCategory ? { suggestedProfileCategory: classified.profileCategory } : {}),
      suggestedScope: defaultScope,
    });
  }
  return { items, duplicateCount };
}

export interface ImportItemOverride {
  category?: ImportTargetCategory;
  profileCategory?: ImportProfileSubcategory;
  scope?: ImportTargetScope;
  projectId?: string | null;
}

export interface ImportProfileSaveInput {
  category: ImportProfileSubcategory;
  scope: ImportTargetScope;
  projectId: string | null;
  label: string;
  value: string;
  changedBy: 'user';
  reason: string;
}

export interface ImportEntrySaveInput {
  layer: 'fact' | 'playbook' | 'episode';
  scope: ImportTargetScope;
  projectId: string | null;
  title: string;
  summary: string;
  body: string;
  tags: string[];
  extractorVersion: string;
}

export interface ImportSavePlan {
  profiles: Array<{ key: string; input: ImportProfileSaveInput }>;
  entries: Array<{ key: string; input: ImportEntrySaveInput }>;
}

/**
 * 构建分流落库计划：
 * - `profile`（个人偏好/画像）走 `memorySaveProfile`（因为 MEMORY_LAYERS 没有 preference 层）；
 * - `fact` / `playbook` / `episode` 走 `memorySaveEntry`；
 * - 严格拦截 `scope === 'project' && !projectId` 的非法组合，拒绝静默降级。
 */
export function buildImportSavePlan(
  items: readonly ImportPreviewItem[],
  selectedKeys: readonly string[],
  overrides: Readonly<Record<string, ImportItemOverride>> = {},
): ImportSavePlan {
  const selected = new Set(selectedKeys);
  const profiles: ImportSavePlan['profiles'] = [];
  const entries: ImportSavePlan['entries'] = [];
  for (const item of items) {
    if (!selected.delete(item.candidate.key)) continue;
    const patch = overrides[item.candidate.key];
    const category = patch?.category ?? item.suggestedCategory ?? 'fact';
    const scope: ImportTargetScope = patch?.scope ?? item.suggestedScope ?? 'global';
    const projectId = scope === 'project' ? (patch?.projectId?.trim() || null) : null;
    if (scope === 'project' && !projectId) {
      throw new Error(t('common.memoryImport.projectScopeRequiresProject', { title: item.candidate.title }));
    }
    if (category === 'profile') {
      // 画像取值比记忆正文短得多：超长内容如实报错并指路，绝不静默截断或悄悄降级成事实。
      if (item.candidate.body.length > IMPORT_PROFILE_VALUE_MAX_CHARS) {
        throw new Error(t('common.memoryImport.profileValueTooLong', {
          title: item.candidate.title,
          max: IMPORT_PROFILE_VALUE_MAX_CHARS,
        }));
      }
      const profileCategory: ImportProfileSubcategory =
        patch?.profileCategory ?? item.suggestedProfileCategory ?? 'workflow';
      profiles.push({
        key: item.candidate.key,
        input: {
          category: profileCategory,
          scope,
          projectId,
          label: item.candidate.title,
          value: item.candidate.body,
          changedBy: 'user',
          reason: `import-${item.candidate.source}`,
        },
      });
    } else {
      entries.push({
        key: item.candidate.key,
        input: {
          layer: category,
          scope,
          projectId,
          title: item.candidate.title,
          summary: item.candidate.summary,
          body: item.candidate.body,
          tags: [`import:${item.candidate.source}`],
          extractorVersion: `import-${item.candidate.source}`,
        },
      });
    }
  }
  return { profiles, entries };
}

/**
 * 兼容旧入口：逐条转成 `SaveMemoryEntryInput` 数组（默认回落到非 profile 层，profile 项请走 `buildImportSavePlan`）。
 */
export function toSaveMemoryInputs(
  items: readonly ImportPreviewItem[],
  selectedKeys: readonly string[],
  overrides: Readonly<Record<string, ImportItemOverride>> = {},
): ImportEntrySaveInput[] {
  const selected = new Set(selectedKeys);
  return items
    .filter((item) => selected.delete(item.candidate.key))
    .map((item) => {
      const patch = overrides[item.candidate.key];
      const rawCat = patch?.category ?? item.suggestedCategory ?? 'fact';
      const layer: 'fact' | 'playbook' | 'episode' = rawCat === 'profile' ? 'fact' : rawCat;
      const scope: ImportTargetScope = patch?.scope ?? item.suggestedScope ?? 'global';
      const projectId = scope === 'project' ? (patch?.projectId?.trim() || null) : null;
      if (scope === 'project' && !projectId) {
        throw new Error(t('common.memoryImport.projectScopeRequiresProject', { title: item.candidate.title }));
      }
      return {
        layer,
        scope,
        projectId,
        title: item.candidate.title,
        summary: item.candidate.summary,
        body: item.candidate.body,
        tags: [`import:${item.candidate.source}`],
        extractorVersion: `import-${item.candidate.source}`,
      };
    });
}

/**
 * 导入读取的三道闸门（单一真源，主进程与测试共用）。
 *
 * 为什么抽出来而不是留在 `app-runtime.ts` 的方法里：这三道判定是**契约**
 * （扩展名白名单 / 2 MiB / UTF-8），测试要验的就是它们本身。
 * 在测试里复刻一份逻辑，测的就是复刻品——改坏主进程那份，测试照样绿。
 *
 * 抛错文案都写人话：用户看到的是「文件不是 UTF-8 文本：请先另存为 UTF-8 再导入」。
 */
export interface ImportFileGuardDeps {
  statSync(target: string): { isFile(): boolean; size: number };
  readFileSync(target: string): Uint8Array;
}

export function readGuardedImportFile(
  resolvedPath: string,
  fileName: string,
  deps: ImportFileGuardDeps,
): { fileName: string; content: string } {
  const dot = fileName.lastIndexOf('.');
  const extension = dot < 0 ? '' : fileName.slice(dot).toLowerCase();
  if (!(IMPORT_ALLOWED_EXTENSIONS as readonly string[]).includes(extension)) {
    throw new Error(
      t('common.memoryImport.unsupportedExtension', {
        extension: extension || t('common.memoryImport.noExtension'),
        allowed: IMPORT_ALLOWED_EXTENSIONS.join(' / '),
      }),
    );
  }
  const stat = deps.statSync(resolvedPath);
  if (!stat.isFile()) throw new Error(t('common.memoryImport.notFile'));
  if (stat.size > IMPORT_MAX_BYTES) {
    throw new Error(
      t('common.memoryImport.tooLargeWithSize', {
        size: (stat.size / 1024 / 1024).toFixed(1),
        limit: IMPORT_MAX_BYTES / 1024 / 1024,
      }),
    );
  }
  const bytes = deps.readFileSync(resolvedPath);
  if (bytes.byteLength > IMPORT_MAX_BYTES) throw new Error(t('common.memoryImport.tooLarge'));
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(t('common.memoryImport.invalidUtf8'));
  }
  return { fileName, content };
}
