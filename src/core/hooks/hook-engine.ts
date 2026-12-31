import { t, translate } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type {
  DeleteHookInput,
  HookDecision,
  HookEntry,
  HookEventName,
  HookExecutionStatus,
  HookKind,
  HookProjectFileTrustInfo,
  HookRunLogEntry,
  HooksConfig,
  HooksOverviewSnapshot,
  HookSourceKind,
  HookTemplate,
  HookTrustStatus,
  SaveHookInput,
  SetHookProjectTrustInput,
  TestHookInput,
  TestHookResult,
  UpdateHooksConfigInput,
} from '../../shared/contracts.js';
import { HOOK_EVENTS } from '../../shared/contracts.js';
import { localizedValidationError } from '../errors.js';
import { isPathSameOrInside } from '../paths.js';
import {
  namespacePluginId,
  resolvePluginAssetPath,
  type PluginBundleProvider,
} from '../plugins/bundle-bridge.js';
import { redactSensitiveText } from '../security/index.js';
import { BUILTIN_HOOK_TEMPLATES } from './builtin-templates.js';

export const HOOKS_CONFIG_APP_STATE_KEY = 'hooks.config.v1';

/** 读取文件元信息而不跟随符号链接，用于捕获悬空链接且避免多处重复 try/catch。 */
function lstatOrNull(filePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch {
    return null;
  }
}
export const HOOKS_LOGS_APP_STATE_KEY = 'hooks.logs.v1';
export const MAX_HOOK_RUN_LOGS = 100;
export const MAX_HOOK_FILE_BYTES = 256 * 1024;
export const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
const MIN_HOOK_TIMEOUT_MS = 500;
const MAX_HOOK_TIMEOUT_MS = 60_000;

export interface HookEngineStoragePort {
  getAppState?(key: string): unknown;
  setAppState?(key: string, value: unknown): void;
}

export type PromptHookEvaluator = (input: {
  prompt: string;
  event: HookEventName;
  payload: Record<string, unknown>;
  workspaceRoot?: string | null;
  sessionId?: string | null;
  signal: AbortSignal;
}) => Promise<{
  decision?: HookDecision | null;
  reason?: string | null;
  additionalContext?: string | null;
  continue?: boolean;
} | null>;

export interface HookEngineOptions {
  storage: HookEngineStoragePort;
  dataDir: string;
  getSanitizedEnv?: () => Record<string, string>;
  killProcessTree?: (pid: number) => boolean;
  evaluatePromptHook?: PromptHookEvaluator;
  nowIso?: () => string;
  pluginBundles?: PluginBundleProvider;
}

export interface HookTriggerInput {
  event: HookEventName;
  target?: string | null;
  workspaceRoot?: string | null;
  sessionId?: string | null;
  payload?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface HookTriggerResult {
  blocked: boolean;
  decision: HookDecision | null;
  reason: string | null;
  updatedInput: Record<string, unknown> | null;
  additionalContext: string | null;
  executedCount: number;
  skippedUntrustedCount: number;
}

interface StoredHookRecord {
  id: string;
  name: string;
  description?: string;
  event: HookEventName;
  kind: HookKind;
  matcher?: string | null;
  command?: string | null;
  prompt?: string | null;
  timeoutMs?: number;
  onError?: HookEntry['onError'];
  enabled?: boolean;
  templateId?: string | null;
}

interface CandidateProjectFile {
  filePath: string;
  displayPath: string;
  source: 'project' | 'project-external';
  canonicalPath: string;
  sha256: string;
  trustStatus: HookTrustStatus;
  trustedAt: string | null;
  rootReal?: string;
}

const VALID_HOOK_EVENT_SET = new Set<string>(HOOK_EVENTS);
const VALID_HOOK_DECISION_SET = new Set<string>(['allow', 'deny', 'block', 'ask']);
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function redactText(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  return redactSensitiveText(raw, { redactEnvAssignments: true }).text;
}

function redactSummary(raw: string): string {
  return redactSensitiveText(raw, { redactEnvAssignments: true }).text;
}

function defaultSanitizedEnv(): Record<string, string> {
  const allow = new Set([
    'PATH',
    'PATHEXT',
    'COMSPEC',
    'SYSTEMROOT',
    'SYSTEMDRIVE',
    'WINDIR',
    'OS',
    'TEMP',
    'TMP',
    'TMPDIR',
    'USERPROFILE',
    'HOME',
    'HOMEDRIVE',
    'HOMEPATH',
    'LANG',
    'LC_ALL',
  ]);
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (typeof val === 'string' && val.length > 0 && allow.has(key.toUpperCase())) {
      out[key] = val;
    }
  }
  return out;
}

function defaultKillProcessTree(pid: number): boolean {
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

function clampTimeoutMs(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_HOOK_TIMEOUT_MS;
  }
  return Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(MIN_HOOK_TIMEOUT_MS, Math.round(raw)));
}

function normalizeCanonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinRealRoot(targetReal: string, rootReal: string): boolean {
  const normTarget = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  if (normTarget === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normTarget.startsWith(prefix);
}

function safeResolveRealFileWithinRoot(
  filePath: string,
  rootReal: string,
): { realPath: string; buffer: Buffer; sha256: string } | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const realPath = fs.realpathSync(filePath);
    if (!isWithinRealRoot(realPath, rootReal)) {
      return null;
    }
    const stat = fs.statSync(realPath);
    if (!stat.isFile() || stat.size > MAX_HOOK_FILE_BYTES) {
      return null;
    }
    const buffer = fs.readFileSync(realPath);
    if (buffer.byteLength > MAX_HOOK_FILE_BYTES) {
      return null;
    }
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    return { realPath, buffer, sha256 };
  } catch {
    return null;
  }
}

function sanitizePlainRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function hasNestedQuantifiers(pattern: string): boolean {
  // 拒绝明显指数回溯风险的嵌套量词：(...+)+ / (...*)* / (...{m,n})+
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern)) return true;
  if (/\([^)]*\{[^}]+\}[^)]*\)\s*[+*{]/.test(pattern)) return true;
  if (/[+*]\s*[+*?]/.test(pattern)) return true;
  return false;
}

function wildcardToRegExp(segment: string): RegExp | null {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexBody = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  try {
    return new RegExp(`^${regexBody}$`, 'i');
  } catch {
    return null;
  }
}

/**
 * 匹配钩子 matcher：
 * - 空或 `*` 全匹配
 * - `/regex/flags`（长度 <= 200 且拒绝嵌套量词）
 * - `a|b` 多分支，每支支持 `*` / `?` 通配
 */
export function matchesHookMatcher(
  matcher: string | null | undefined,
  target: string | null | undefined,
): boolean {
  const trimmed = typeof matcher === 'string' ? matcher.trim() : '';
  if (!trimmed || trimmed === '*') {
    return true;
  }
  const subject = typeof target === 'string' ? target.trim() : '';
  if (!subject) {
    return false;
  }

  if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
    if (trimmed.length > 200) {
      return false;
    }
    const lastSlash = trimmed.lastIndexOf('/');
    const body = trimmed.slice(1, lastSlash);
    const rawFlags = trimmed.slice(lastSlash + 1);
    if (!body || hasNestedQuantifiers(body)) {
      return false;
    }
    const safeFlags = rawFlags.replace(/[^imus]/g, '');
    try {
      const re = new RegExp(body, safeFlags);
      return re.test(subject);
    } catch {
      return false;
    }
  }

  const branches = trimmed
    .split('|')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (branches.length === 0) {
    return true;
  }
  for (const branch of branches) {
    if (branch === '*') return true;
    const re = wildcardToRegExp(branch);
    if (re && re.test(subject)) {
      return true;
    }
  }
  return false;
}

function parseJsonBufferNoBom(buffer: Buffer): unknown {
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  return JSON.parse(text);
}

function atomicWriteJsonNoBom(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.tmp-hooks-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const content = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tempPath, content, { encoding: 'utf8' });
  fs.renameSync(tempPath, filePath);
}

function parseHookErrorPolicy(value: unknown): HookEntry['onError'] {
  return value === 'fail-closed' || value === 'fail-open' ? value : undefined;
}

function normalizeStoredHooksArray(raw: unknown): StoredHookRecord[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (raw && typeof raw === 'object' && Array.isArray((raw as { hooks?: unknown }).hooks)) {
    arr = (raw as { hooks: unknown[] }).hooks;
  }
  const out: StoredHookRecord[] = [];
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const event = typeof obj.event === 'string' && VALID_HOOK_EVENT_SET.has(obj.event) ? (obj.event as HookEventName) : null;
    const kind = obj.kind === 'command' || obj.kind === 'prompt' ? obj.kind : null;
    if (!event || !kind) continue;
    const command = typeof obj.command === 'string' && obj.command.trim() ? obj.command.trim() : null;
    const prompt = typeof obj.prompt === 'string' && obj.prompt.trim() ? obj.prompt.trim() : null;
    if (kind === 'command' && !command) continue;
    if (kind === 'prompt' && !prompt) continue;
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `hook_${i + 1}`;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id;
    out.push({
      id,
      name,
      description: typeof obj.description === 'string' ? obj.description : '',
      event,
      kind,
      matcher: typeof obj.matcher === 'string' && obj.matcher.trim() ? obj.matcher.trim() : null,
      command,
      prompt,
      timeoutMs: clampTimeoutMs(typeof obj.timeoutMs === 'number' ? obj.timeoutMs : undefined),
      onError: parseHookErrorPolicy(obj.onError),
      enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
      templateId: typeof obj.templateId === 'string' ? obj.templateId : null,
    });
  }
  return out;
}

function parseClaudeSettingsHooks(
  raw: unknown,
  filePath: string,
  sourceLabel: string,
  trustStatus: HookTrustStatus,
  sha256: string,
  disabledSet: Set<string>,
): HookEntry[] {
  if (!raw || typeof raw !== 'object') return [];
  const hooksField = (raw as { hooks?: unknown }).hooks;
  if (!hooksField) return [];

  const entries: HookEntry[] = [];
  const fileKey = crypto.createHash('sha1').update(normalizeCanonicalPath(filePath)).digest('hex').slice(0, 8);

  if (Array.isArray(hooksField)) {
    const normalized = normalizeStoredHooksArray(hooksField);
    for (let idx = 0; idx < normalized.length; idx += 1) {
      const item = normalized[idx]!;
      const id = `ext:${fileKey}:${item.id}:${idx}`;
      entries.push({
        id,
        name: item.name,
        description: item.description ?? '',
        event: item.event,
        kind: item.kind,
        matcher: item.matcher ?? null,
        command: item.command ?? null,
        prompt: item.prompt ?? null,
        timeoutMs: clampTimeoutMs(item.timeoutMs),
        onError: item.onError,
        source: 'project-external',
        sourceLabel,
        filePath,
        enabled: item.enabled !== false && !disabledSet.has(id),
        readonly: true,
        trustStatus,
        fileHash: sha256,
        templateId: item.templateId ?? null,
      });
    }
    return entries;
  }

  if (typeof hooksField === 'object') {
    const byEvent = hooksField as Record<string, unknown>;
    for (const [eventKey, groupList] of Object.entries(byEvent)) {
      if (!VALID_HOOK_EVENT_SET.has(eventKey) || !Array.isArray(groupList)) {
        continue;
      }
      const event = eventKey as HookEventName;
      for (let gIdx = 0; gIdx < groupList.length; gIdx += 1) {
        const group = groupList[gIdx];
        if (!group || typeof group !== 'object') continue;
        const gObj = group as Record<string, unknown>;
        const matcher = typeof gObj.matcher === 'string' && gObj.matcher.trim() ? gObj.matcher.trim() : null;
        const innerHooks = Array.isArray(gObj.hooks) ? gObj.hooks : [gObj];
        for (let hIdx = 0; hIdx < innerHooks.length; hIdx += 1) {
          const h = innerHooks[hIdx];
          if (!h || typeof h !== 'object') continue;
          const hObj = h as Record<string, unknown>;
          const rawType = typeof hObj.type === 'string' ? hObj.type : typeof hObj.kind === 'string' ? hObj.kind : '';
          const kind: HookKind | null =
            rawType === 'command' ? 'command' : rawType === 'prompt' ? 'prompt' : null;
          if (!kind) continue;
          const command = typeof hObj.command === 'string' && hObj.command.trim() ? hObj.command.trim() : null;
          const prompt = typeof hObj.prompt === 'string' && hObj.prompt.trim() ? hObj.prompt.trim() : null;
          if (kind === 'command' && !command) continue;
          if (kind === 'prompt' && !prompt) continue;
          const rawTimeout = typeof hObj.timeoutMs === 'number'
            ? hObj.timeoutMs
            : typeof hObj.timeout === 'number'
              ? hObj.timeout * (hObj.timeout <= 120 ? 1000 : 1)
              : undefined;
          const id = `ext:${fileKey}:${event}:${gIdx}:${hIdx}`;
          const name =
            typeof hObj.name === 'string' && hObj.name.trim()
              ? hObj.name.trim()
              : `${event} 外部钩子 #${gIdx + 1}.${hIdx + 1}`;
          entries.push({
            id,
            name,
            description: typeof hObj.description === 'string' ? hObj.description : t('errors.coreEcosystem.hookFromClaude'),
            event,
            kind,
            matcher,
            command,
            prompt,
            timeoutMs: clampTimeoutMs(rawTimeout),
            onError: parseHookErrorPolicy(hObj.onError),
            source: 'project-external',
            sourceLabel,
            filePath,
            enabled: !disabledSet.has(id),
            readonly: true,
            trustStatus,
            fileHash: sha256,
            templateId: null,
          });
        }
      }
    }
  }
  return entries;
}

function tryParseHookJsonOutput(stdout: string): {
  parsed: Record<string, unknown> | null;
  hadNonEmptyInvalidJson: boolean;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { parsed: null, hadNonEmptyInvalidJson: false };
  }
  try {
    const whole = JSON.parse(trimmed);
    const plain = sanitizePlainRecord(whole);
    if (plain) return { parsed: plain, hadNonEmptyInvalidJson: false };
    return { parsed: null, hadNonEmptyInvalidJson: true };
  } catch {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const lastLine = lines[lines.length - 1];
    if (lastLine && lastLine.startsWith('{') && lastLine.endsWith('}')) {
      try {
        const last = JSON.parse(lastLine);
        const plain = sanitizePlainRecord(last);
        if (plain) return { parsed: plain, hadNonEmptyInvalidJson: false };
      } catch {
        // fall through
      }
    }
    return { parsed: null, hadNonEmptyInvalidJson: true };
  }
}

export class HookEngine {
  private readonly storage: HookEngineStoragePort;
  private readonly dataDir: string;
  private readonly getSanitizedEnv: () => Record<string, string>;
  private readonly killProcessTree: (pid: number) => boolean;
  private readonly evaluatePromptHook?: PromptHookEvaluator;
  private readonly nowIso: () => string;
  private readonly pluginBundles?: PluginBundleProvider;
  private readonly activeHookControllers = new Map<string, Set<AbortController>>();

  constructor(options: HookEngineOptions) {
    this.storage = options.storage;
    this.dataDir = options.dataDir;
    this.getSanitizedEnv = options.getSanitizedEnv ?? defaultSanitizedEnv;
    this.killProcessTree = options.killProcessTree ?? defaultKillProcessTree;
    this.evaluatePromptHook = options.evaluatePromptHook;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.pluginBundles = options.pluginBundles;
  }

  getTemplates(): HookTemplate[] {
    return BUILTIN_HOOK_TEMPLATES.map((t) => ({ ...t }));
  }

  getConfig(): HooksConfig {
    const raw = this.storage.getAppState?.(HOOKS_CONFIG_APP_STATE_KEY);
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const disabledHookIds = Array.isArray(obj.disabledHookIds)
      ? obj.disabledHookIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    const autoObj =
      obj.autoDiscoverExternal && typeof obj.autoDiscoverExternal === 'object'
        ? (obj.autoDiscoverExternal as Record<string, unknown>)
        : {};
    const trustedObj =
      obj.trustedProjectFiles && typeof obj.trustedProjectFiles === 'object'
        ? (obj.trustedProjectFiles as Record<string, unknown>)
        : {};
    const trustedProjectFiles: HooksConfig['trustedProjectFiles'] = {};
    for (const [k, v] of Object.entries(trustedObj)) {
      if (!v || typeof v !== 'object') continue;
      const rec = v as Record<string, unknown>;
      if (typeof rec.sha256 === 'string' && typeof rec.trustedAt === 'string') {
        trustedProjectFiles[k] = { sha256: rec.sha256, trustedAt: rec.trustedAt };
      }
    }
    return {
      disabledHookIds: [...new Set(disabledHookIds)],
      autoDiscoverExternal: {
        projectClaudeHooks:
          typeof autoObj.projectClaudeHooks === 'boolean' ? autoObj.projectClaudeHooks : false,
      },
      trustedProjectFiles,
    };
  }

  private saveConfig(config: HooksConfig): void {
    this.storage.setAppState?.(HOOKS_CONFIG_APP_STATE_KEY, config);
  }

  getRecentLogs(): HookRunLogEntry[] {
    const raw = this.storage.getAppState?.(HOOKS_LOGS_APP_STATE_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, MAX_HOOK_RUN_LOGS) as HookRunLogEntry[];
  }

  private appendRunLog(entry: HookRunLogEntry): void {
    const existing = this.getRecentLogs();
    const next = [entry, ...existing].slice(0, MAX_HOOK_RUN_LOGS);
    this.storage.setAppState?.(HOOKS_LOGS_APP_STATE_KEY, next);
  }

  clearLogs(workspaceRoot?: string | null): HooksOverviewSnapshot {
    this.storage.setAppState?.(HOOKS_LOGS_APP_STATE_KEY, []);
    return this.listOverview(workspaceRoot);
  }

  updateConfig(patch: UpdateHooksConfigInput): HooksOverviewSnapshot {
    const current = this.getConfig();
    const nextDisabled =
      patch.disabledHookIds !== undefined
        ? [...new Set(patch.disabledHookIds)]
        : current.disabledHookIds;
    const nextDisabledSet = new Set(nextDisabled);
    const reEnabledIds = current.disabledHookIds.filter((id) => !nextDisabledSet.has(id));

    const next: HooksConfig = {
      disabledHookIds: nextDisabled,
      autoDiscoverExternal: {
        projectClaudeHooks:
          patch.autoDiscoverExternal?.projectClaudeHooks !== undefined
            ? patch.autoDiscoverExternal.projectClaudeHooks
            : current.autoDiscoverExternal.projectClaudeHooks,
      },
      trustedProjectFiles: { ...current.trustedProjectFiles },
    };

    if (reEnabledIds.length > 0) {
      const reEnabledSet = new Set(reEnabledIds);
      this.syncEnabledFlagInFile(this.getGlobalHooksFilePath(), reEnabledSet, false, next);
      if (patch.workspaceRoot && patch.workspaceRoot.trim()) {
        try {
          if (fs.existsSync(patch.workspaceRoot)) {
            const rootReal = fs.realpathSync(patch.workspaceRoot);
            const projectFile = this.getProjectHooksFilePath(rootReal);
            this.syncEnabledFlagInFile(projectFile, reEnabledSet, true, next, rootReal);
          }
        } catch {
          // 忽略不可用工作区
        }
      }
    }

    this.saveConfig(next);
    return this.listOverview(patch.workspaceRoot ?? null);
  }

  private syncEnabledFlagInFile(
    filePath: string,
    reEnabledSet: Set<string>,
    isProjectFile: boolean,
    config: HooksConfig,
    rootReal?: string,
  ): void {
    if (!fs.existsSync(filePath)) return;
    try {
      const realPath = fs.realpathSync(filePath);
      if (isProjectFile && rootReal && !isWithinRealRoot(realPath, rootReal)) {
        return;
      }
      const records = normalizeStoredHooksArray(parseJsonBufferNoBom(fs.readFileSync(realPath)));
      let changed = false;
      const updated = records.map((r) => {
        if (reEnabledSet.has(r.id) && r.enabled === false) {
          changed = true;
          return { ...r, enabled: true };
        }
        return r;
      });
      if (!changed) return;
      // 同 saveHook：重新启用一条钩子，不能顺手把未信任文件里的其它钩子一起变成「已信任」（2026-11-24 复核回看 P1）。
      const keepTrust = !isProjectFile || this.projectFileTrustContinues(realPath, records, config);
      atomicWriteJsonNoBom(realPath, { version: 1, hooks: updated });
      if (isProjectFile && keepTrust) {
        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(realPath)).digest('hex');
        config.trustedProjectFiles[normalizeCanonicalPath(realPath)] = {
          sha256,
          trustedAt: this.nowIso(),
        };
      }
    } catch {
      // ignore sync errors
    }
  }

  private getGlobalHooksFilePath(): string {
    return path.join(this.dataDir, 'hooks', 'hooks.json');
  }

  private getProjectHooksFilePath(workspaceRoot: string): string {
    return path.join(workspaceRoot, '.jiushililu', 'hooks.json');
  }

  private resolveProjectTrustStatus(
    canonicalPath: string,
    sha256: string,
    config: HooksConfig,
  ): { trustStatus: HookTrustStatus; trustedAt: string | null } {
    const rec = config.trustedProjectFiles[canonicalPath];
    if (!rec) {
      return { trustStatus: 'untrusted', trustedAt: null };
    }
    if (rec.sha256.toLowerCase() !== sha256.toLowerCase()) {
      return { trustStatus: 'changed', trustedAt: rec.trustedAt };
    }
    return { trustStatus: 'trusted', trustedAt: rec.trustedAt };
  }

  private collectGlobalHooks(config: HooksConfig): HookEntry[] {
    const filePath = this.getGlobalHooksFilePath();
    if (!fs.existsSync(filePath)) return [];
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size > MAX_HOOK_FILE_BYTES) return [];
      const buf = fs.readFileSync(filePath);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const parsed = parseJsonBufferNoBom(buf);
      const records = normalizeStoredHooksArray(parsed);
      const disabledSet = new Set(config.disabledHookIds);
      return records.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description ?? '',
        event: r.event,
        kind: r.kind,
        matcher: r.matcher ?? null,
        command: r.command ?? null,
        prompt: r.prompt ?? null,
        timeoutMs: clampTimeoutMs(r.timeoutMs),
        onError: r.onError,
        source: 'global' as HookSourceKind,
        sourceLabel: t('errors.coreEcosystem.hookGlobalConfig'),
        filePath,
        enabled: r.enabled !== false && !disabledSet.has(r.id),
        readonly: false,
        trustStatus: 'trusted' as HookTrustStatus,
        fileHash: sha256,
        templateId: r.templateId ?? null,
      }));
    } catch {
      return [];
    }
  }

  private collectProjectHooks(
    workspaceRoot: string | null | undefined,
    config: HooksConfig,
  ): {
    hooks: HookEntry[];
    trustFiles: HookProjectFileTrustInfo[];
    candidates: CandidateProjectFile[];
  } {
    const disabledSet = new Set(config.disabledHookIds);
    const hooks: HookEntry[] = [];
    const trustFiles: HookProjectFileTrustInfo[] = [];
    const candidates: CandidateProjectFile[] = [];

    let rootReal: string | null = null;
    if (workspaceRoot && workspaceRoot.trim()) {
      try {
        if (fs.existsSync(workspaceRoot)) {
          rootReal = fs.realpathSync(workspaceRoot);
        }
      } catch {
        rootReal = null;
      }
    }

    if (rootReal) {
      const candidateSpecs: Array<{
        relPath: string;
        source: 'project' | 'project-external';
        sourceLabel: string;
      }> = [
        { relPath: path.join('.jiushililu', 'hooks.json'), source: 'project', sourceLabel: t('errors.coreEcosystem.hookProjectConfig') },
        ...(config.autoDiscoverExternal.projectClaudeHooks
          ? [
              {
                relPath: path.join('.claude', 'settings.json'),
                source: 'project-external' as const,
                sourceLabel: t('errors.coreEcosystem.hookExternalProject'),
              },
              {
                relPath: path.join('.claude', 'settings.local.json'),
                source: 'project-external' as const,
                sourceLabel: t('errors.coreEcosystem.hookExternalProject'),
              },
            ]
          : []),
      ];

      for (const spec of candidateSpecs) {
        const fullPath = path.join(rootReal, spec.relPath);
        const resolved = safeResolveRealFileWithinRoot(fullPath, rootReal);
        if (!resolved) continue;
        const canonicalPath = normalizeCanonicalPath(resolved.realPath);
        const { trustStatus, trustedAt } = this.resolveProjectTrustStatus(
          canonicalPath,
          resolved.sha256,
          config,
        );
        candidates.push({
          filePath: resolved.realPath,
          displayPath: spec.relPath.replace(/\\/g, '/'),
          source: spec.source,
          canonicalPath,
          sha256: resolved.sha256,
          trustStatus,
          trustedAt,
          rootReal,
        });

        let fileHooks: HookEntry[];
        try {
          const parsed = parseJsonBufferNoBom(resolved.buffer);
          if (spec.source === 'project') {
            const records = normalizeStoredHooksArray(parsed);
            fileHooks = records.map((r) => ({
              id: r.id,
              name: r.name,
              description: r.description ?? '',
              event: r.event,
              kind: r.kind,
              matcher: r.matcher ?? null,
              command: r.command ?? null,
              prompt: r.prompt ?? null,
              timeoutMs: clampTimeoutMs(r.timeoutMs),
              onError: r.onError,
              source: 'project' as HookSourceKind,
              sourceLabel: spec.sourceLabel,
              filePath: resolved.realPath,
              enabled: r.enabled !== false && !disabledSet.has(r.id),
              readonly: false,
              trustStatus,
              fileHash: resolved.sha256,
              templateId: r.templateId ?? null,
            }));
          } else {
            fileHooks = parseClaudeSettingsHooks(
              parsed,
              resolved.realPath,
              spec.sourceLabel,
              trustStatus,
              resolved.sha256,
              disabledSet,
            );
          }
        } catch {
          fileHooks = [];
        }

        if (spec.source === 'project' || fileHooks.length > 0) {
          hooks.push(...fileHooks);
          trustFiles.push({
            filePath: resolved.realPath,
            displayPath: spec.relPath.replace(/\\/g, '/'),
            source: spec.source,
            sha256: resolved.sha256,
            trustStatus,
            hookCount: fileHooks.length,
            trustedAt,
          });
        }
      }
    }

    if (this.pluginBundles) {
      for (const bundle of this.pluginBundles(workspaceRoot ?? null)) {
        if (!bundle.provides.hooksFile) continue;
        const resolvedAsset = resolvePluginAssetPath(bundle.dir, bundle.provides.hooksFile);
        if (!resolvedAsset) continue;
        let pluginRootReal: string;
        try {
          pluginRootReal = fs.realpathSync(bundle.dir);
        } catch {
          continue;
        }
        const resolved = safeResolveRealFileWithinRoot(resolvedAsset, pluginRootReal);
        if (!resolved) continue;
        const canonicalPath = normalizeCanonicalPath(resolved.realPath);
        const { trustStatus, trustedAt } = this.resolveProjectTrustStatus(
          canonicalPath,
          resolved.sha256,
          config,
        );
        const displayPath = `${bundle.pluginId}/${bundle.provides.hooksFile.replace(/\\/g, '/')}`;
        candidates.push({
          filePath: resolved.realPath,
          displayPath,
          source: 'project-external',
          canonicalPath,
          sha256: resolved.sha256,
          trustStatus,
          trustedAt,
          rootReal: pluginRootReal,
        });

        let fileHooks: HookEntry[];
        try {
          const parsed = parseJsonBufferNoBom(resolved.buffer);
          const records = normalizeStoredHooksArray(parsed);
          fileHooks = records.map((r) => {
            const id = namespacePluginId(bundle.pluginId, r.id);
            return {
              id,
              name: r.name,
              description: r.description ?? '',
              event: r.event,
              kind: r.kind,
              matcher: r.matcher ?? null,
              command: r.command ?? null,
              prompt: r.prompt ?? null,
              timeoutMs: clampTimeoutMs(r.timeoutMs),
              onError: r.onError,
              source: 'project-external' as HookSourceKind,
              sourceLabel: t('errors.coreEcosystem.sourcePlugin', { name: bundle.pluginName }),
              filePath: resolved.realPath,
              enabled: r.enabled !== false && !disabledSet.has(id),
              readonly: true,
              trustStatus,
              fileHash: resolved.sha256,
              templateId: r.templateId ?? null,
            };
          });
        } catch {
          fileHooks = [];
        }

        if (fileHooks.length > 0) {
          hooks.push(...fileHooks);
          trustFiles.push({
            filePath: resolved.realPath,
            displayPath,
            source: 'project-external',
            sha256: resolved.sha256,
            trustStatus,
            hookCount: fileHooks.length,
            trustedAt,
          });
        }
      }
    }

    return { hooks, trustFiles, candidates };
  }

  listOverview(workspaceRoot?: string | null): HooksOverviewSnapshot {
    const config = this.getConfig();
    const globalHooks = this.collectGlobalHooks(config);
    const project = this.collectProjectHooks(workspaceRoot, config);
    const hooks = [...project.hooks, ...globalHooks];
    const enabledHookCount = hooks.filter((h) => h.enabled && h.trustStatus === 'trusted').length;
    const untrustedHookCount = hooks.filter((h) => h.enabled && h.trustStatus !== 'trusted').length;

    return {
      hooks,
      templates: this.getTemplates(),
      projectTrustFiles: project.trustFiles,
      recentLogs: this.getRecentLogs(),
      config,
      workspaceRoot: workspaceRoot ?? null,
      enabledHookCount,
      untrustedHookCount,
    };
  }

  saveHook(input: SaveHookInput): HookEntry {
    const name = input.name.trim();
    if (!name) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookNameRequired'));
    }
    const kind = input.kind;
    const command = kind === 'command' ? (input.command ?? '').trim() : null;
    const prompt = kind === 'prompt' ? (input.prompt ?? '').trim() : null;
    if (kind === 'command' && !command) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookCommandRequired'));
    }
    if (kind === 'prompt' && !prompt) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookPromptRequired'));
    }

    let targetFile: string;
    if (input.scope === 'project') {
      if (!input.workspaceRoot || !input.workspaceRoot.trim()) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookSaveWorkspace'));
      }
      const rootReal = fs.realpathSync(input.workspaceRoot);
      const dirPath = path.join(rootReal, '.jiushililu');
      fs.mkdirSync(dirPath, { recursive: true });
      const dirReal = fs.realpathSync(dirPath);
      if (!isWithinRealRoot(dirReal, rootReal)) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookDirectoryOutside'));
      }
      targetFile = this.getProjectHooksFilePath(rootReal);
    } else {
      targetFile = this.getGlobalHooksFilePath();
    }

    // 读写前先用 lstatSync 拦截符号链接（含悬空链接），防止覆盖或读取工作区外文件
    if (lstatOrNull(targetFile)?.isSymbolicLink()) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookFileSymlink'));
    }

    let existingRecords: StoredHookRecord[];
    if (fs.existsSync(targetFile)) {
      try {
        const buf = fs.readFileSync(targetFile);
        existingRecords = normalizeStoredHooksArray(parseJsonBufferNoBom(buf));
      } catch {
        existingRecords = [];
      }
    } else {
      existingRecords = [];
    }
    // 写前记下项目钩子文件原本是否可信：只有原本可信（或原本没有任何钩子）时，写后才续写信任。
    // 否则保存一条钩子会顺手把文件里别人放的、未经确认的命令型钩子一起「信任」掉（2026-11-24 复核阻塞项）。
    const keepTrust = input.scope !== 'project' || this.projectFileTrustContinues(targetFile, existingRecords);

    const inputId = input.id?.trim();
    const templateId = input.templateId?.trim() || null;
    const matchingTemplate = !inputId && templateId
      ? existingRecords.find((record) => record.templateId?.trim() === templateId)
      : undefined;
    const hookId = inputId || matchingTemplate?.id || `hook_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const idx = existingRecords.findIndex((r) => r.id === hookId);
    const nextRecord: StoredHookRecord = matchingTemplate ? { ...matchingTemplate, enabled: true } : {
      id: hookId,
      name,
      description: input.description?.trim() ?? '',
      event: input.event,
      kind,
      matcher: input.matcher?.trim() || null,
      command,
      prompt,
      timeoutMs: clampTimeoutMs(input.timeoutMs),
      onError: input.onError ?? existingRecords[idx]?.onError,
      enabled: input.enabled ?? true,
      templateId,
    };

    if (idx >= 0) {
      existingRecords[idx] = nextRecord;
    } else {
      existingRecords.push(nextRecord);
    }

    atomicWriteJsonNoBom(targetFile, { version: 1, hooks: existingRecords });

    const buf = fs.readFileSync(targetFile);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

    const config = this.getConfig();
    if (nextRecord.enabled !== false && config.disabledHookIds.includes(hookId)) {
      config.disabledHookIds = config.disabledHookIds.filter((id) => id !== hookId);
    } else if (nextRecord.enabled === false && !config.disabledHookIds.includes(hookId)) {
      config.disabledHookIds = [...config.disabledHookIds, hookId];
    }

    if (input.scope === 'project' && keepTrust) {
      const realTarget = fs.realpathSync(targetFile);
      config.trustedProjectFiles[normalizeCanonicalPath(realTarget)] = {
        sha256,
        trustedAt: this.nowIso(),
      };
    }
    this.saveConfig(config);

    return {
      id: nextRecord.id,
      name: nextRecord.name,
      description: nextRecord.description ?? '',
      event: nextRecord.event,
      kind: nextRecord.kind,
      matcher: nextRecord.matcher ?? null,
      command: nextRecord.command ?? null,
      prompt: nextRecord.prompt ?? null,
      timeoutMs: clampTimeoutMs(nextRecord.timeoutMs),
      onError: nextRecord.onError,
      source: input.scope,
      sourceLabel: input.scope === 'project' ? t('errors.coreEcosystem.hookProjectConfig') : t('errors.coreEcosystem.hookGlobalConfig'),
      filePath: input.scope === 'project' ? fs.realpathSync(targetFile) : targetFile,
      enabled: nextRecord.enabled !== false,
      readonly: false,
      trustStatus: keepTrust ? 'trusted' : config.trustedProjectFiles[normalizeCanonicalPath(fs.realpathSync(targetFile))] ? 'changed' : 'untrusted',
      fileHash: sha256,
      templateId: nextRecord.templateId ?? null,
    };
  }

  /**
   * 项目钩子文件在本次写入前是否「可以续写信任」：文件不存在或没有任何钩子，或者当前字节与已信任的哈希一致。
   * 未信任或已被改动过的文件，写入后保持未信任，需要用户在钩子设置页重新确认。
   */
  private projectFileTrustContinues(
    targetFile: string,
    existingRecords: readonly StoredHookRecord[],
    config: HooksConfig = this.getConfig(),
  ): boolean {
    if (!fs.existsSync(targetFile) || existingRecords.length === 0) return true;
    try {
      const realTarget = fs.realpathSync(targetFile);
      const current = crypto.createHash('sha256').update(fs.readFileSync(realTarget)).digest('hex');
      const record = config.trustedProjectFiles[normalizeCanonicalPath(realTarget)];
      return Boolean(record && record.sha256.toLowerCase() === current.toLowerCase());
    } catch {
      return false;
    }
  }

  deleteHook(input: DeleteHookInput): { deleted: boolean } {
    if (input.id.startsWith('ext:') || input.id.startsWith('plugin:')) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookDeleteReadOnly'));
    }
    let targetFile: string;
    if (input.scope === 'project') {
      if (!input.workspaceRoot || !input.workspaceRoot.trim()) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookDeleteWorkspace'));
      }
      const rootReal = fs.realpathSync(input.workspaceRoot);
      targetFile = this.getProjectHooksFilePath(rootReal);
    } else {
      targetFile = this.getGlobalHooksFilePath();
    }

    // 读写前先用 lstatSync 拦截符号链接（含悬空链接），防止通过删改操作穿透到工作区外
    if (lstatOrNull(targetFile)?.isSymbolicLink()) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookFileSymlink'));
    }

    if (!fs.existsSync(targetFile)) {
      return { deleted: false };
    }
    let existingRecords: StoredHookRecord[];
    try {
      existingRecords = normalizeStoredHooksArray(parseJsonBufferNoBom(fs.readFileSync(targetFile)));
    } catch {
      return { deleted: false };
    }
    const filtered = existingRecords.filter((r) => r.id !== input.id);
    if (filtered.length === existingRecords.length) {
      return { deleted: false };
    }
    // 同 saveHook：删一条不能顺手把未信任文件里剩下的钩子变成「已信任」。
    const keepTrust = input.scope !== 'project' || this.projectFileTrustContinues(targetFile, existingRecords);

    atomicWriteJsonNoBom(targetFile, { version: 1, hooks: filtered });
    const buf = fs.readFileSync(targetFile);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

    const config = this.getConfig();
    config.disabledHookIds = config.disabledHookIds.filter((id) => id !== input.id);
    if (input.scope === 'project' && keepTrust) {
      const realTarget = fs.realpathSync(targetFile);
      config.trustedProjectFiles[normalizeCanonicalPath(realTarget)] = {
        sha256,
        trustedAt: this.nowIso(),
      };
    }
    this.saveConfig(config);
    return { deleted: true };
  }

  setProjectTrust(input: SetHookProjectTrustInput): HooksOverviewSnapshot {
    const config = this.getConfig();
    const project = this.collectProjectHooks(input.workspaceRoot ?? null, config);
    const targetNorm = normalizeCanonicalPath(input.filePath);
    const matched = project.candidates.find(
      (c) => c.canonicalPath === targetNorm || c.filePath === input.filePath,
    );
    if (!matched) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookTargetUnavailable'));
    }

    if (input.trusted) {
      // 防 TOCTOU：实时重读磁盘校验 SHA-256
      const recheckRoot =
        matched.rootReal ??
        (input.workspaceRoot && input.workspaceRoot.trim()
          ? fs.realpathSync(input.workspaceRoot)
          : path.dirname(matched.filePath));
      const recheck = safeResolveRealFileWithinRoot(matched.filePath, recheckRoot);
      if (!recheck) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookProjectFileUnavailable'));
      }
      if (recheck.sha256.toLowerCase() !== input.sha256.trim().toLowerCase()) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookTrustChanged'));
      }
      config.trustedProjectFiles[matched.canonicalPath] = {
        sha256: recheck.sha256,
        trustedAt: this.nowIso(),
      };
    } else {
      delete config.trustedProjectFiles[matched.canonicalPath];
    }

    this.saveConfig(config);
    return this.listOverview(input.workspaceRoot ?? null);
  }

  async testHook(input: TestHookInput): Promise<TestHookResult> {
    let entry: HookEntry | null;
    if (input.draft) {
      entry = {
        id: input.hookId ?? 'draft_test',
        name: input.draft.name,
        description: '',
        event: input.draft.event,
        kind: input.draft.kind,
        matcher: input.draft.matcher ?? null,
        command: input.draft.command ?? null,
        prompt: input.draft.prompt ?? null,
        timeoutMs: clampTimeoutMs(input.draft.timeoutMs),
        onError: input.draft.onError,
        source: 'global',
        sourceLabel: t('errors.coreEcosystem.hookDraftRun'),
        filePath: null,
        enabled: true,
        readonly: false,
        trustStatus: 'trusted',
        fileHash: null,
      };
    } else if (input.hookId) {
      const { hookId } = input;
      const overview = this.listOverview(input.workspaceRoot);
      entry = overview.hooks.find((h) => h.id === input.hookId) ?? null;
      if (!entry) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookMissing', { hookId }));
      }
      if (entry.trustStatus !== 'trusted') {
        return {
          status: 'skipped_untrusted',
          blocked: false,
          decision: null,
          reason: t('errors.coreEcosystem.hookTestTrustRequired'),
          updatedInput: null,
          additionalContext: null,
          durationMs: 0,
          stdoutPreview: null,
          stderrPreview: null,
        };
      }
    } else {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.hookTestInput'));
    }

    const payload: Record<string, unknown> = {
      event: entry.event,
      dryRun: true,
      ...(input.sampleToolName ? { toolName: input.sampleToolName } : {}),
      ...(input.sampleArgs ? { toolArgs: input.sampleArgs } : {}),
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
    };

    const outcome = await this.executeSingleHook(entry, {
      event: entry.event,
      workspaceRoot: input.workspaceRoot ?? null,
      sessionId: 'dry-run',
      payload,
      dryRun: true,
    });

    return {
      status: outcome.status,
      blocked: outcome.blocked,
      decision: outcome.decision,
      reason: outcome.reason,
      updatedInput: outcome.updatedInput,
      additionalContext: outcome.additionalContext,
      durationMs: outcome.durationMs,
      stdoutPreview: outcome.stdoutPreview,
      stderrPreview: outcome.stderrPreview,
    };
  }

  revokePluginHooks(pluginDir: string): number {
    const absDir = path.resolve(pluginDir);
    let realDir = absDir;
    try {
      realDir = fs.realpathSync.native(absDir);
    } catch {
      // use absDir
    }
    let aborted = 0;
    for (const [filePath, controllers] of this.activeHookControllers.entries()) {
      let realFile = filePath;
      try {
        realFile = fs.realpathSync.native(filePath);
      } catch {
        // use filePath
      }
      if (isPathSameOrInside(realFile, realDir) || isPathSameOrInside(filePath, absDir)) {
        for (const ctrl of controllers) {
          ctrl.abort();
          aborted += 1;
        }
        this.activeHookControllers.delete(filePath);
      }
    }
    return aborted;
  }

  async trigger(input: HookTriggerInput): Promise<HookTriggerResult> {
    const overview = this.listOverview(input.workspaceRoot);
    // 带有用户消息的轮次入口在落盘和调用模型之前经过提交钩子。
    const submitting = input.event === 'TurnStart' && typeof input.payload?.userText === 'string';
    const matching = overview.hooks.filter((hook) => hook.enabled && matchesHookMatcher(hook.matcher, input.target) &&
      (hook.event === input.event || (submitting && hook.event === 'UserPromptSubmit')));
    if (submitting) matching.sort((a, b) => Number(b.event === 'UserPromptSubmit') - Number(a.event === 'UserPromptSubmit'));

    if (matching.length === 0) {
      return {
        blocked: false,
        decision: null,
        reason: null,
        updatedInput: null,
        additionalContext: null,
        executedCount: 0,
        skippedUntrustedCount: 0,
      };
    }

    let blocked = false;
    let finalDecision: HookDecision | null = null;
    let finalReason: string | null = null;
    let mergedInput: Record<string, unknown> | null = null;
    const contexts: string[] = [];
    let executedCount = 0;
    let skippedUntrustedCount = 0;

    for (const hook of matching) {
      if (input.signal?.aborted) break;

      // P1-04: 每次实际执行排队中的钩子前复核最新信任/启用状态，防止吊销或停用后仍执行旧快照
      let currentHook = hook;
      if (hook.filePath) {
        const latestOverview = this.listOverview(input.workspaceRoot);
        const latest = latestOverview.hooks.find((h) => h.id === hook.id);
        if (!latest || !latest.enabled) {
          skippedUntrustedCount += 1;
          continue;
        }
        currentHook = latest;
      }

      if (currentHook.trustStatus !== 'trusted') {
        skippedUntrustedCount += 1;
        this.appendRunLog({
          id: `hlog_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          hookId: currentHook.id,
          hookName: currentHook.name,
          event: currentHook.event,
          kind: currentHook.kind,
          status: 'skipped_untrusted',
          decision: null,
          durationMs: 0,
          dryRun: false,
          summary: redactSummary(t('errors.coreEcosystem.hookSummaryUntrusted', { status: currentHook.trustStatus })),
          stdoutPreview: null,
          stderrPreview: null,
          createdAt: this.nowIso(),
        });
        continue;
      }

      executedCount += 1;
      const hookAbort = new AbortController();
      const onExternalAbort = () => hookAbort.abort();
      if (input.signal) {
        if (input.signal.aborted) {
          hookAbort.abort();
        } else {
          input.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      if (currentHook.filePath) {
        let set = this.activeHookControllers.get(currentHook.filePath);
        if (!set) {
          set = new Set();
          this.activeHookControllers.set(currentHook.filePath, set);
        }
        set.add(hookAbort);
      }
      let outcome: Awaited<ReturnType<HookEngine['executeSingleHook']>>;
      try {
        outcome = await this.executeSingleHook(currentHook, {
          event: currentHook.event,
          workspaceRoot: input.workspaceRoot ?? null,
          sessionId: input.sessionId ?? null,
          payload: {
            event: currentHook.event,
            ...(input.target ? { target: input.target } : {}),
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
            ...(input.payload ?? {}),
          },
          dryRun: false,
          signal: hookAbort.signal,
        });
      } finally {
        input.signal?.removeEventListener('abort', onExternalAbort);
        if (currentHook.filePath) {
          const set = this.activeHookControllers.get(currentHook.filePath);
          set?.delete(hookAbort);
          if (set && set.size === 0) {
            this.activeHookControllers.delete(currentHook.filePath);
          }
        }
      }

      if (outcome.updatedInput) {
        mergedInput = { ...(mergedInput ?? {}), ...outcome.updatedInput };
      }
      if (outcome.additionalContext) {
        contexts.push(outcome.additionalContext);
      }
      if (outcome.decision && !finalDecision) {
        finalDecision = outcome.decision;
      }
      if (outcome.blocked) {
        blocked = true;
        finalDecision = outcome.decision ?? 'block';
        finalReason = outcome.reason ?? finalReason ?? `钩子「${hook.name}」拦截了本次操作`;
        break;
      }
    }

    return {
      blocked,
      decision: finalDecision,
      reason: finalReason,
      updatedInput: mergedInput,
      additionalContext: contexts.length > 0 ? contexts.join('\n') : null,
      executedCount,
      skippedUntrustedCount,
    };
  }

  private async executeSingleHook(
    hook: HookEntry,
    ctx: {
      event: HookEventName;
      workspaceRoot: string | null;
      sessionId: string | null;
      payload: Record<string, unknown>;
      dryRun: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{
    status: HookExecutionStatus;
    blocked: boolean;
    decision: HookDecision | null;
    reason: string | null;
    updatedInput: Record<string, unknown> | null;
    additionalContext: string | null;
    durationMs: number;
    stdoutPreview: string | null;
    stderrPreview: string | null;
  }> {
    const startMs = Date.now();
    let result: {
      status: HookExecutionStatus;
      blocked: boolean;
      decision: HookDecision | null;
      reason: string | null;
      updatedInput: Record<string, unknown> | null;
      additionalContext: string | null;
      stdoutPreview: string | null;
      stderrPreview: string | null;
      summary: string;
    };

    if (hook.kind === 'command') {
      result = await this.executeCommandHook(hook, ctx);
    } else {
      result = await this.executePromptHook(hook, ctx);
    }

    const durationMs = Math.max(0, Date.now() - startMs);
    const safeReason = redactText(result.reason);
    const safeStdout = redactText(result.stdoutPreview);
    const safeStderr = redactText(result.stderrPreview);
    const safeSummary = redactSummary(result.summary);

    this.appendRunLog({
      id: `hlog_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      hookId: hook.id,
      hookName: hook.name,
      event: ctx.event,
      kind: hook.kind,
      status: result.status,
      decision: result.decision,
      durationMs,
      dryRun: ctx.dryRun,
      summary: safeSummary,
      stdoutPreview: safeStdout,
      stderrPreview: safeStderr,
      createdAt: this.nowIso(),
    });

    return {
      status: result.status,
      blocked: result.blocked,
      decision: result.decision,
      reason: safeReason,
      updatedInput: result.updatedInput,
      additionalContext: redactText(result.additionalContext),
      durationMs,
      stdoutPreview: safeStdout,
      stderrPreview: safeStderr,
    };
  }

  private async executeCommandHook(
    hook: HookEntry,
    ctx: {
      event: HookEventName;
      workspaceRoot: string | null;
      sessionId: string | null;
      payload: Record<string, unknown>;
      signal?: AbortSignal;
    },
  ): Promise<{
    status: HookExecutionStatus;
    blocked: boolean;
    decision: HookDecision | null;
    reason: string | null;
    updatedInput: Record<string, unknown> | null;
    additionalContext: string | null;
    stdoutPreview: string | null;
    stderrPreview: string | null;
    summary: string;
  }> {
    const command = hook.command?.trim() ?? '';
    if (!command) {
      return {
        status: 'error',
        blocked: false,
        decision: null,
        reason: null,
        updatedInput: null,
        additionalContext: null,
        stdoutPreview: null,
        stderrPreview: '命令为空',
        summary: t('errors.coreEcosystem.hookSummaryEmpty'),
      };
    }

    const timeoutMs = clampTimeoutMs(hook.timeoutMs);
    const env: Record<string, string> = {
      ...this.getSanitizedEnv(),
      HOOK_EVENT: ctx.event,
      ...(ctx.workspaceRoot ? { HOOK_WORKSPACE_ROOT: ctx.workspaceRoot } : {}),
      ...(ctx.sessionId ? { HOOK_SESSION_ID: ctx.sessionId } : {}),
    };

    const cwd =
      ctx.workspaceRoot && fs.existsSync(ctx.workspaceRoot)
        ? ctx.workspaceRoot
        : process.cwd();

    const rawPayloadJson = JSON.stringify(ctx.payload);
    const safeStdinJson = redactSummary(rawPayloadJson);

    return await new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;

      const child = spawn(command, [], {
        cwd,
        env,
        shell: true,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const killChild = (): void => {
        if (child.pid) {
          this.killProcessTree(child.pid);
        }
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);

      const onAbort = (): void => {
        killChild();
      };
      if (ctx.signal) {
        if (ctx.signal.aborted) {
          killChild();
        } else {
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes < MAX_HOOK_OUTPUT_BYTES) {
          const remaining = MAX_HOOK_OUTPUT_BYTES - stdoutBytes;
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += Math.min(chunk.length, remaining);
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBytes < MAX_HOOK_OUTPUT_BYTES) {
          const remaining = MAX_HOOK_OUTPUT_BYTES - stderrBytes;
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes += Math.min(chunk.length, remaining);
        }
      });

      try {
        child.stdin?.on('error', () => {
          // ignore EPIPE
        });
        child.stdin?.end(safeStdinJson);
      } catch {
        // ignore stdin errors
      }

      const finish = (code: number | null, errMsg?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', onAbort);

        const stdoutStr = Buffer.concat(stdoutChunks).toString('utf8').trim();
        const stderrStr = Buffer.concat(stderrChunks).toString('utf8').trim();
        const stdoutPreview = stdoutStr ? stdoutStr.slice(0, 1000) : null;
        const stderrPreview = stderrStr ? stderrStr.slice(0, 1000) : errMsg ?? null;

        if (timedOut) {
          resolve({
            status: 'timeout',
            blocked: false,
            decision: null,
            reason: `钩子执行超时（>${timeoutMs}ms）`,
            updatedInput: null,
            additionalContext: null,
            stdoutPreview,
            stderrPreview,
            summary: t('errors.coreEcosystem.hookSummaryTimeout', { timeoutMs }),
          });
          return;
        }

        if (errMsg && code === null) {
          resolve({
            status: 'error',
            blocked: false,
            decision: null,
            reason: null,
            updatedInput: null,
            additionalContext: null,
            stdoutPreview,
            stderrPreview,
            summary: t('errors.coreEcosystem.hookSummaryLaunch', { error: errMsg }),
          });
          return;
        }

        if (code === 2) {
          const reason = stderrStr || stdoutStr || `钩子「${hook.name}」返回 exit 2 阻断`;
          resolve({
            status: 'blocked',
            blocked: true,
            decision: 'block',
            reason,
            updatedInput: null,
            additionalContext: null,
            stdoutPreview,
            stderrPreview,
            summary: t('errors.coreEcosystem.hookSummaryExitTwo', { reason: reason.slice(0, 160) }),
          });
          return;
        }

        if (code !== 0) {
          resolve({
            status: 'error',
            blocked: false,
            decision: null,
            reason: null,
            updatedInput: null,
            additionalContext: null,
            stdoutPreview,
            stderrPreview,
            summary: t('errors.coreEcosystem.hookSummaryNonzero', { code: String(code) }),
          });
          return;
        }

        const { parsed, hadNonEmptyInvalidJson } = tryParseHookJsonOutput(stdoutStr);
        if (hadNonEmptyInvalidJson && !parsed) {
          resolve({
            status: 'invalid_json_ignored',
            blocked: false,
            decision: null,
            reason: null,
            updatedInput: null,
            additionalContext: null,
            stdoutPreview,
            stderrPreview,
            summary: t('errors.coreEcosystem.hookSummaryNonObject'),
          });
          return;
        }

        if (!parsed) {
          resolve({
            status: 'ok',
            blocked: false,
            decision: null,
            reason: null,
            updatedInput: null,
            additionalContext: null,
            stdoutPreview,
            stderrPreview,
            summary: t('errors.coreEcosystem.hookSummaryOk'),
          });
          return;
        }

        const rawDecision = typeof parsed.decision === 'string' && VALID_HOOK_DECISION_SET.has(parsed.decision)
          ? (parsed.decision as HookDecision)
          : null;
        const stopRequested = parsed.continue === false || rawDecision === 'deny' || rawDecision === 'block';
        const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : null;
        const updatedInput = sanitizePlainRecord(parsed.updatedInput);
        const additionalContext =
          typeof parsed.additionalContext === 'string' && parsed.additionalContext.trim()
            ? parsed.additionalContext.trim()
            : null;

        resolve({
          status: stopRequested ? 'blocked' : 'ok',
          blocked: stopRequested,
          decision: stopRequested ? (rawDecision ?? 'block') : rawDecision,
          reason,
          updatedInput,
          additionalContext,
          stdoutPreview,
          stderrPreview,
          summary: stopRequested
            ? `已拦截（${rawDecision ?? 'block'}）：${reason ?? '未说明原因'}`
            : additionalContext || updatedInput
              ? t('errors.coreEcosystem.hookSummaryUpdated')
              : t('errors.coreEcosystem.hookSummaryOk'),
        });
      };

      child.on('error', (err) => finish(null, err.message));
      child.on('close', (code) => finish(code));
    });
  }

  private async executePromptHook(
    hook: HookEntry,
    ctx: {
      event: HookEventName;
      workspaceRoot: string | null;
      sessionId: string | null;
      payload: Record<string, unknown>;
      signal?: AbortSignal;
    },
  ): Promise<{
    status: HookExecutionStatus;
    blocked: boolean;
    decision: HookDecision | null;
    reason: string | null;
    updatedInput: Record<string, unknown> | null;
    additionalContext: string | null;
    stdoutPreview: string | null;
    stderrPreview: string | null;
    summary: string;
  }> {
    const failClosed = hook.onError === 'fail-closed' || (hook.onError === undefined &&
      (ctx.event === 'PreToolUse' || ctx.event === 'PermissionRequest' || ctx.event === 'UserPromptSubmit'));
    const failure = (status: HookExecutionStatus, message: string, detail = message) => ({
      status,
      blocked: failClosed,
      decision: failClosed ? 'block' as const : null,
      reason: failClosed ? message : null,
      updatedInput: null,
      additionalContext: null,
      stdoutPreview: null,
      stderrPreview: detail,
      summary: `${message}，${failClosed ? '已拦截' : '已放行'}`,
    });
    const evaluate = this.evaluatePromptHook;
    if (!evaluate) return failure('error', '未接入语义评估器');
    const promptText = hook.prompt?.trim() ?? '';
    if (!promptText) return failure('error', '语义提示词为空');
    if (ctx.signal?.aborted) return failure('error', '语义评估已取消');

    const timeoutMs = clampTimeoutMs(hook.timeoutMs);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const onAbort = (): void => controller.abort();
    if (ctx.signal) {
      if (ctx.signal.aborted) controller.abort();
      else ctx.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const aborted = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(controller.signal.reason);
        else controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      });
      const evalRes = await Promise.race([aborted, Promise.resolve().then(() => evaluate({
        prompt: promptText,
        event: ctx.event,
        payload: ctx.payload,
        workspaceRoot: ctx.workspaceRoot,
        sessionId: ctx.sessionId,
        signal: controller.signal,
      }))]);
      if (!evalRes) return failure(failClosed ? 'error' : 'invalid_json_ignored', '语义评估没有可用结果');

      const rawDecision =
        evalRes.decision && VALID_HOOK_DECISION_SET.has(evalRes.decision)
          ? evalRes.decision
          : null;
      if (failClosed && !rawDecision && typeof evalRes.continue !== 'boolean') {
        return failure('error', '语义评估没有给出有效结论');
      }
      const blocked =
        evalRes.continue === false || rawDecision === 'deny' || rawDecision === 'block';
      const reason =
        typeof evalRes.reason === 'string' && evalRes.reason.trim()
          ? evalRes.reason.trim()
          : null;
      const additionalContext =
        typeof evalRes.additionalContext === 'string' && evalRes.additionalContext.trim()
          ? evalRes.additionalContext.trim()
          : null;

      return {
        status: blocked ? 'blocked' : 'ok',
        blocked,
        decision: blocked ? (rawDecision ?? 'block') : rawDecision,
        reason,
        updatedInput: null,
        additionalContext,
        stdoutPreview: JSON.stringify({
          decision: rawDecision,
          ...(reason ? { reason } : {}),
          ...(additionalContext ? { additionalContext } : {}),
        }),
        stderrPreview: null,
        summary: blocked
          ? `语义拦截（${rawDecision ?? 'block'}）：${reason ?? '高危操作'}`
          : t('errors.coreEcosystem.hookSummarySemanticOk'),
      };
    } catch (err) {
      if (ctx.signal?.aborted) return failure('error', '语义评估已取消');
      return failure(timedOut ? 'timeout' : 'error',
        timedOut ? `语义评估超时（>${timeoutMs}ms）` : '语义评估异常',
        err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
      controller.abort();
    }
  }
}
