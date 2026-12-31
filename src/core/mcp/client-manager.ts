import { t, translate } from '../../shared/i18n/index.js';
import { sortJsonForCanonicalKey } from '../canonical-json.js';
import { randomUUID } from 'node:crypto';
import { openSync, closeSync, readSync, fstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CoreError, localizedValidationError, validationError } from '../errors.js';
import type { CredentialPort, StoragePort } from '../ports.js';
import {
  namespacePluginSlug,
  resolvePluginAssetPath,
  type PluginBundleProvider,
} from '../plugins/bundle-bridge.js';
import type {
  JsonObject, JsonValue, McpConfigInput, McpResourceInfo, McpConfigPreview, McpOverviewSnapshot,
  McpProjectTrustFile, McpServerActionInput, McpServerDefinition, McpServerSummary,
  McpSetEnabledInput, McpSetTrustInput,
} from '../../shared/contracts.js';
import type { ToolSchemaDefinition } from '../tools/schemas.js';
import {
  credentialsOf, ENV_REF, hasLiteralSecret, isValidMcpServerName, literalCount, MCP_CONFIG_LIMIT,
  MCP_MANAGED_LIMIT, MCP_SERVER_LIMIT, parseMcpConfig, parseMcpServer, redactMcpText, SECRET_REF, sha256,
} from './config.js';
import { connectMcp, validateMcpUrl } from './transport.js';

const STATE_KEY = 'mcp.config.v1';
const AUTO_TOOL_LIMIT = 15;
const MAX_LISTED_TOOLS = 250;
const SEARCH_NAME = 'mcp_search';
const PROJECT_PATHS = ['.mcp.json', join('.jiushililu', 'mcp.json')];
const CONFIG_ERRORS = new Set(['ENOENT', 'ENOTDIR']);

export interface McpToolTarget {
  readonly identity: string;
  readonly serverId: string;
  readonly serverName: string;
  readonly name: `mcp_${string}`;
  readonly toolName: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly workspaceRoot: string | null;
  readonly sessionId: string;
}

interface ManagerOptions {
  fetchImpl?: typeof globalThis.fetch;
  storage: Required<Pick<StoragePort, 'getAppState' | 'setAppState'>>;
  credentials: CredentialPort;
  dataDir: string;
  getSanitizedEnv(): Record<string, string>;
  killProcessTree(pid: number): boolean;
  isNetworkPreAuthorized?(serverId: string, url: string): boolean;
  timeoutMs?: number;
  pluginBundles?: PluginBundleProvider;
}

type Definitions = Record<string, McpServerDefinition>;
interface Configuration {
  servers: Definitions;
  enabled: Record<string, boolean>;
  trust: Record<string, string>;
}
interface SourceFile {
  path: string;
  hash: string;
  definitions: Definitions;
  trust?: McpProjectTrustFile;
}
interface Server {
  id: string;
  name: string;
  rawName?: string;
  key: string;
  fingerprint: string;
  workspaceRoot: string | null;
  definition: McpServerDefinition | null;
  corrupt?: boolean;
  source: McpServerSummary['source'];
  file?: SourceFile;
  enabled: boolean;
  shadowed: boolean;
}
interface Tool extends ToolSchemaDefinition {
  name: `mcp_${string}`;
  upstreamName: string;
  inputSchema: JsonObject;
}
interface Connection {
  server: Server;
  controller: AbortController;
  client?: Client;
  pending?: Promise<void>;
  error?: () => string;
  tools: Tool[];
  /** 服务器声明的提示词（M6-5：映射为 `/mcp:<服务器>:<提示词>` 斜杠命令）。 */
  prompts: McpPromptInfo[];
  resources: McpResourceInfo[];
  secrets: string[];
}

/** 外部服务器提示词的公开描述（已脱敏、限长）。 */
export interface McpPromptInfo {
  serverName: string;
  name: string;
  description: string;
  arguments: { name: string; description: string; required: boolean }[];
}

const MAX_LISTED_RESOURCES = 150;
const MAX_RESOURCE_TEXT = 32_768;
const MAX_LISTED_PROMPTS = 100;
/** 展开后的提示词上限（按字符计）。 */
const MAX_PROMPT_TEXT = 32_768;
const RESERVED_ARG_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

/** 外部描述进入命令列表与界面：换行、控制字符、零宽与双向覆盖符一律换成空格。 */
function cleanDisplayText(value: string): string {
  // \p{Cf} 覆盖零宽、双向覆盖、标签字符（U+E0000 段）等不可见格式字符；再补行 / 段分隔符
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s{2,}/g, ' ').trim();
}

function canonical(path: string): string {
  const value = resolve(path);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function isWithinRealRoot(path: string, root: string): boolean {
  const rel = relative(canonical(root), canonical(path));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function objectRecord<T>(input: unknown): Record<string, T> {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? Object.fromEntries(Object.entries(input)) as Record<string, T>
    : {};
}

function readConfigBytes(path: string): Buffer {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MCP_CONFIG_LIMIT) throw validationError('服务器配置文件无效或过大');
    const buffer = Buffer.allocUnsafe(MCP_CONFIG_LIMIT + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = readSync(fd, buffer, count, buffer.length - count, null);
      if (!read) break;
      count += read;
    }
    if (count > MCP_CONFIG_LIMIT) throw validationError('服务器配置文件过大');
    return buffer.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}

function safeValue(value: unknown, secrets: readonly string[], depth = 0): JsonValue {
  if (depth > 48) return null;
  if (typeof value === 'string') return redactMcpText(value, secrets);
  if (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item) => safeValue(item, secrets, depth + 1));
  if (!value || typeof value !== 'object') return null;
  return Object.fromEntries(Object.entries(value).map(([key, val]) => [
    redactMcpText(key, secrets), safeValue(val, secrets, depth + 1),
  ]));
}

function toolName(server: string, tool: string): `mcp_${string}` {
  const prefix = `mcp_${server}_${tool}`.replace(/[^A-Za-z0-9_-]/g, '_');
  return (prefix.length <= 64 ? prefix : `${prefix.slice(0, 51)}_${sha256(prefix).slice(0, 12)}`) as `mcp_${string}`;
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CoreError('ABORTED', translate('zh-CN', 'errors.coreEcosystem.mcpCancelled'), {
      recoverable: true, displayMessage: () => t('errors.coreEcosystem.mcpCancelled'),
    });
}

async function waitFor(work: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return work;
  cancelled(signal);
  let listener: () => void = () => {};
  try {
    await Promise.race([work, new Promise<never>((_resolve, reject) => {
      listener = () => reject(new CoreError('ABORTED', translate('zh-CN', 'errors.coreEcosystem.mcpCancelled'), {
      recoverable: true, displayMessage: () => t('errors.coreEcosystem.mcpCancelled'),
    }));
      signal.addEventListener('abort', listener, { once: true });
      if (signal.aborted) listener();
    })]);
  } finally {
    signal.removeEventListener('abort', listener);
  }
}

function serverId(source: Server['source'], name: string, filePath?: string): string {
  return `${source}:${sha256(JSON.stringify([filePath ? canonical(filePath) : undefined, name])).slice(0, 32)}`;
}

function collectSecretIds(servers: Record<string, unknown>): Set<string> {
  const ids = new Set<string>();
  const scan = (value: unknown, depth = 0): void => {
    if (depth > 8 || value == null) return;
    if (typeof value === 'string') {
      for (const match of value.matchAll(SECRET_REF)) {
        if (match[1]) ids.add(match[1]);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) scan(item, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const item of Object.values(value)) scan(item, depth + 1);
    }
  };
  scan(servers);
  return ids;
}

export class McpClientManager {
  private readonly connections = new Map<string, Connection>();
  private readonly activations = new Map<string, Set<string>>();
  private readonly targets = new WeakMap<McpToolTarget, Connection>();
  private readonly timeoutMs: number;
  private saving: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: ManagerOptions) {
    this.timeoutMs = options.timeoutMs ?? 8_000;
  }

  private load(): Configuration {
    const value = this.options.storage.getAppState(STATE_KEY) as Partial<Configuration> | null | undefined;
    return {
      servers: objectRecord<McpServerDefinition>(value?.servers),
      enabled: objectRecord<boolean>(value?.enabled),
      trust: objectRecord<string>(value?.trust),
    };
  }

  private save(config: Configuration): void {
    this.options.storage.setAppState(STATE_KEY, config);
  }

  private discover(workspaceRoot?: string | null) {
    const config = this.load();
    const issues: string[] = [];
    const trustFiles: McpProjectTrustFile[] = [];
    const root = workspaceRoot ? this.realRoot(workspaceRoot) : null;
    const scope = root ? canonical(root) : null;
    const rows: Server[] = [];
    const names = new Set<string>();
    const register = (definitions: Definitions, source: Server['source'], file?: SourceFile): void => {
      for (const [name, definition] of Object.entries(definitions)) {
        const id = serverId(source, name, file?.path);
        const shadowed = names.has(name);
        names.add(name);
        const enabled = (Object.hasOwn(config.enabled, id) ? config.enabled[id] : definition.enabled) !== false;
        rows.push({
          id, name, source, file, definition, enabled, shadowed, workspaceRoot: root,
          key: JSON.stringify([scope, id]),
          fingerprint: sha256(JSON.stringify([id, definition, file?.hash ?? null])),
        });
      }
    };
    const globalPath = join(this.options.dataDir, 'mcp', 'mcp.json');
    const sources = [
      ...(root ? [...PROJECT_PATHS].reverse().map((path) => ({ path: join(root, path), root, project: true })) : []),
      { path: globalPath, root: this.realRoot(this.options.dataDir), project: false },
    ];
    for (const entry of sources) {
      if (!entry.project) {
        // 托管配置逐台解析：不套外来文件的大小上限（见 MCP_MANAGED_LIMIT），一台坏了仍暴露为可删除的损坏行，
        // 不让其余服务器跟着从界面上消失。
        const managed: Definitions = {};
        for (const [rawName, raw] of Object.entries(config.servers).slice(0, MCP_SERVER_LIMIT)) {
          try {
            if (!isValidMcpServerName(rawName)) throw validationError('名称无效');
            managed[rawName] = parseMcpServer(raw);
          } catch {
            const safeName = redactMcpText(rawName).slice(0, 48) || t('errors.coreEcosystem.mcpInvalidDisplayName');
            issues.push(t('errors.coreEcosystem.mcpSavedInvalid', { name: safeName }));
            const id = serverId('managed', rawName);
            rows.push({
              id,
              name: safeName,
              rawName,
              source: 'managed',
              definition: null,
              corrupt: true,
              enabled: false,
              shadowed: false,
              workspaceRoot: root,
              key: JSON.stringify([scope, id]),
              fingerprint: sha256(JSON.stringify([id, 'corrupt', raw])),
            });
          }
        }
        register(managed, 'managed');
      }
      if (!entry.root) continue;
      try {
        const real = realpathSync(entry.path);
        if (!isWithinRealRoot(real, entry.root)) throw validationError('配置文件超出工作区安全边界');
        const buffer = readConfigBytes(real);
        if (canonical(realpathSync(entry.path)) !== canonical(real)) throw validationError('配置文件位置已变更');
        const hash = sha256(buffer);
        const definitions = parseMcpConfig({ json: buffer.toString('utf8') });
        const file: SourceFile = { path: real, hash, definitions };
        if (entry.project) {
          const prior = config.trust[canonical(real)];
          file.trust = {
            path: real, sha256: hash, status: prior === hash ? 'trusted' : prior ? 'changed' : 'untrusted',
            secretCount: literalCount(definitions),
          };
          trustFiles.push(file.trust);
        }
        register(definitions, entry.project ? 'project-file' : 'global-file', file);
      } catch (error) {
        if (!CONFIG_ERRORS.has((error as NodeJS.ErrnoException).code ?? '')) {
          issues.push(entry.project ? t('errors.coreEcosystem.mcpProjectUnreadable') : t('errors.coreEcosystem.mcpGlobalUnreadable'));
        }
      }
    }
    if (this.options.pluginBundles) {
      for (const bundle of this.options.pluginBundles(workspaceRoot ?? null)) {
        if (!bundle.provides.mcpFile) continue;
        const resolved = resolvePluginAssetPath(bundle.dir, bundle.provides.mcpFile);
        if (!resolved) continue;
        try {
          const buffer = readConfigBytes(resolved);
          if (canonical(realpathSync(resolved)) !== canonical(resolved)) {
            throw validationError('配置文件位置已变更');
          }
          const hash = sha256(buffer);
          const rawDefinitions = parseMcpConfig({ json: buffer.toString('utf8') });
          const namespacedDefinitions: Definitions = {};
          for (const [rawServerName, def] of Object.entries(rawDefinitions)) {
            let slug = namespacePluginSlug(bundle.pluginId, rawServerName);
            if (Object.hasOwn(namespacedDefinitions, slug)) {
              const suffix = sha256(`${bundle.pluginId}:${rawServerName}`).slice(0, 6);
              slug = `${slug.slice(0, 57)}-${suffix}`;
            }
            namespacedDefinitions[slug] = def;
          }
          const prior = config.trust[canonical(resolved)];
          const trust: McpProjectTrustFile = {
            path: resolved,
            sha256: hash,
            status: prior === hash ? 'trusted' : prior ? 'changed' : 'untrusted',
            secretCount: literalCount(namespacedDefinitions),
          };
          const file: SourceFile = { path: resolved, hash, definitions: namespacedDefinitions, trust };
          trustFiles.push(trust);
          register(
            namespacedDefinitions,
            bundle.scope === 'project' ? 'project-file' : 'global-file',
            file,
          );
        } catch (error) {
          if (!CONFIG_ERRORS.has((error as NodeJS.ErrnoException).code ?? '')) {
            issues.push(t('errors.coreEcosystem.mcpPluginUnreadable', { name: bundle.pluginName }));
          }
        }
      }
    }
    return { rows, trustFiles, issues, scope };
  }

  private realRoot(path: string): string | null {
    if (!isAbsolute(path)) return null;
    try { return realpathSync(path); } catch { return null; }
  }

  private assertUsable(server: Server): void {
    if (server.corrupt || !server.definition) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpCorrupt'));
    if (!server.enabled || server.shadowed) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpDisabled'));
    if (server.file?.trust && server.file.trust.status !== 'trusted') throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpTrustRequired'));
    if (literalCount({ server: server.definition }) > 0) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpPlaintextReference'));
    if (server.definition.type !== 'stdio' &&
        !this.options.isNetworkPreAuthorized?.(server.id, server.definition.url)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpNetworkDenied'));
    }
  }

  private assertConnection(connection: Connection): void {
    if (this.disposed || this.connections.get(connection.server.key) !== connection || connection.error) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpConnectionExpired'));
    }
    const current = this.discover(connection.server.workspaceRoot).rows.find((row) => row.key === connection.server.key);
    if (!current || current.fingerprint !== connection.server.fingerprint) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpConnectionChanged'));
    }
    this.assertUsable(current);
  }

  disconnectPlugin(pluginDir: string, pluginId?: string): number {
    const realDir = this.realRoot(pluginDir) ?? pluginDir;
    let count = 0;
    for (const [key, connection] of this.connections) {
      const filePath = connection.server.file?.path;
      const matched = filePath
        ? isWithinRealRoot(filePath, realDir)
        : pluginId
          ? connection.server.id.includes(`plugin-${pluginId}-`)
          : false;
      if (matched) {
        this.disconnect(key, connection);
        count += 1;
      }
    }
    return count;
  }

  private invalidate(id: string): void {
    for (const [key, connection] of this.connections) {
      if (connection.server.id === id) this.disconnect(key, connection);
    }
  }

  private disconnect(key: string, connection: Connection): void {
    this.connections.delete(key);
    connection.controller.abort();
    void connection.client?.close().catch(() => {});
    connection.tools = [];
    connection.resources = [];
    connection.prompts = [];
    connection.secrets = [];
  }

  private fail(connection: Connection, message: () => string): void {
    if (this.connections.get(connection.server.key) !== connection || connection.error) return;
    connection.error = message;
    connection.tools = [];
    connection.resources = [];
    connection.prompts = [];
    connection.controller.abort();
    void connection.client?.close().catch(() => {});
  }

  private reconcile(discovered: ReturnType<McpClientManager['discover']>): void {
    const current = new Map(discovered.rows.map((row) => [row.key, row]));
    for (const [key, connection] of this.connections) {
      if ((connection.server.workspaceRoot ? canonical(connection.server.workspaceRoot) : null) !== discovered.scope) continue;
      try {
        const row = current.get(key);
        if (!row || row.fingerprint !== connection.server.fingerprint) throw validationError('配置已变更');
        this.assertUsable(row);
      } catch {
        this.disconnect(key, connection);
      }
    }
  }

  private async resolvePlaceholders(value: string, connection: Connection, disallowNewline: boolean): Promise<string> {
    // 凭证引用可以嵌在值或网址路径/查询参数里，按引用逐个换成真实值并登记到 secrets 以便脱敏。
    let resolved = value;
    for (const match of value.matchAll(SECRET_REF)) {
      const secret = await this.options.credentials.getKey(match[1]!);
      if (secret === null) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpEncryptedCredential'));
      connection.secrets.push(secret);
      resolved = resolved.replace(match[0], () => secret);
    }
    resolved = resolved.replace(ENV_REF, (_ref, variable: string) => {
      const secret = process.env[variable];
      if (secret === undefined) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpEnvMissing'));
      connection.secrets.push(secret);
      return secret;
    });
    if (resolved.includes('\0') || (disallowNewline && /[\r\n]/.test(resolved))) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpCredentialCharacters'));
    }
    return resolved;
  }

  private async resolveCredentials(connection: Connection): Promise<Record<string, string>> {
    if (!connection.server.definition) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpCorrupt'));
    const disallowNewline = connection.server.definition.type !== 'stdio';
    const entries: [string, string][] = [];
    for (const [key, value] of Object.entries(credentialsOf(connection.server.definition))) {
      entries.push([key, await this.resolvePlaceholders(value, connection, disallowNewline)]);
    }
    return Object.fromEntries(entries);
  }

  private async refreshTools(connection: Connection, client: Client, signal: AbortSignal): Promise<void> {
    const tools: Tool[] = [];
    const cursors = new Set<string>();
    let next: string | undefined;
    if (client.getServerCapabilities()?.tools) {
      do {
        cancelled(signal);
        const result = await client.listTools(next ? { cursor: next } : undefined, {
          timeout: this.timeoutMs, signal,
        });
        for (const tool of result.tools) {
          if (tools.length >= MAX_LISTED_TOOLS || !tool.name || tool.name.length > 128 ||
              JSON.stringify(tool.inputSchema).length > 32_768) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpToolCatalogLimit'));
          const schema = sortJsonForCanonicalKey(safeValue(tool.inputSchema, connection.secrets)) as JsonObject;
          if (schema.type !== 'object') throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpToolSchema'));
          tools.push({
            name: toolName(connection.server.name, tool.name), upstreamName: tool.name,
            description: redactMcpText(tool.description ?? '外部服务器工具', connection.secrets).slice(0, 4000),
            parameters: schema, inputSchema: tool.inputSchema as JsonObject, supported: true,
          });
        }
        next = result.nextCursor;
        if (next && (cursors.has(next) || cursors.size >= 32)) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpToolPagination'));
        if (next) cursors.add(next);
      } while (next);
    }
    const [prompts, resources] = await Promise.all([
      this.listServerPrompts(connection, client, signal),
      this.listServerResources(connection, client, signal),
    ]);
    this.assertConnection(connection);
    connection.tools = tools;
    connection.prompts = prompts;
    connection.resources = resources;
  }

  private async listServerResources(connection: Connection, client: Client, signal: AbortSignal): Promise<McpResourceInfo[]> {
    if (!client.getServerCapabilities()?.resources) return [];
    const resources: McpResourceInfo[] = [];
    const seen = new Set<string>();
    const cursors = new Set<string>();
    const clean = (value: string) => cleanDisplayText(redactMcpText(value, connection.secrets));
    let cursor: string | undefined;
    try {
      for (let page = 0; page < 8; page++) {
        cancelled(signal);
        const result = await client.listResources(cursor ? { cursor } : undefined, { timeout: this.timeoutMs, signal });
        for (const item of result.resources) {
          const { uri } = item;
          if (!uri.trim() || uri.length > 1024 || /\p{Cc}/u.test(uri)) continue;
          if (seen.has(uri) || connection.secrets.some((secret) => secret && uri.includes(secret))) continue;
          seen.add(uri);
          resources.push({
            serverName: connection.server.name, uri, name: clean(item.name).slice(0, 128),
            description: clean(item.description ?? '').slice(0, 400),
            mimeType: item.mimeType ? clean(item.mimeType).slice(0, 128) : null,
          });
          if (resources.length === MAX_LISTED_RESOURCES) return resources;
        }
        cursor = result.nextCursor;
        if (!cursor || cursors.has(cursor)) break;
        cursors.add(cursor);
      }
      return resources;
    } catch (error) {
      if (signal.aborted) throw error;
      return [];
    }
  }

  /** 读服务器提示词目录：只在声明了 prompts 能力时读；读失败只影响提示词，不影响工具。 */
  private async listServerPrompts(connection: Connection, client: Client, signal: AbortSignal): Promise<McpPromptInfo[]> {
    if (!client.getServerCapabilities()?.prompts) return [];
    const prompts: McpPromptInfo[] = [];
    const cursors = new Set<string>();
    let next: string | undefined;
    try {
      do {
        cancelled(signal);
        const result = await client.listPrompts(next ? { cursor: next } : undefined, { timeout: this.timeoutMs, signal });
        for (const prompt of result.prompts) {
          if (prompts.length >= MAX_LISTED_PROMPTS) break;
          if (!prompt.name || prompt.name.length > 64 || !/^[A-Za-z0-9_.-]+$/.test(prompt.name)) continue;
          prompts.push({
            serverName: connection.server.name,
            name: prompt.name,
            description: cleanDisplayText(redactMcpText(prompt.description ?? '外部服务器提示词', connection.secrets)).slice(0, 400),
            arguments: (prompt.arguments ?? []).slice(0, 16)
              .filter((arg) => arg.name && /^[A-Za-z0-9_-]{1,48}$/.test(arg.name) && !RESERVED_ARG_NAMES.has(arg.name))
              .map((arg) => ({
                name: arg.name,
                description: cleanDisplayText(redactMcpText(arg.description ?? '', connection.secrets)).slice(0, 200),
                required: arg.required === true,
              })),
          });
        }
        next = result.nextCursor;
        if (next && (cursors.has(next) || cursors.size >= 8 || prompts.length >= MAX_LISTED_PROMPTS)) break;
        if (next) cursors.add(next);
      } while (next);
    } catch (error) {
      if (signal.aborted) throw error;
      return [];
    }
    return prompts;
  }

  private connect(server: Server): Connection {
    this.assertUsable(server);
    if (this.disposed) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpManagerClosed'));
    const existing = this.connections.get(server.key);
    if (existing) return existing;
    const connection: Connection = { server, controller: new AbortController(), tools: [], prompts: [], resources: [], secrets: [] };
    this.connections.set(server.key, connection);
    const signal = connection.controller.signal;
    connection.pending = (async () => {
      try {
        const credentials = await this.resolveCredentials(connection);
        this.assertConnection(connection);
        const base = {
          signal, timeoutMs: this.timeoutMs, beforeSend: () => this.assertConnection(connection),
          onFailure: () => this.fail(connection, () => t('errors.coreEcosystem.mcpConnectionProtocol')),
          onToolsChanged: async () => {
            if (!connection.client || connection.pending || connection.error) return;
            try { await this.refreshTools(connection, connection.client, signal); }
            catch { this.fail(connection, () => t('errors.coreEcosystem.mcpRefreshToolsFailed')); }
          },
        };
        const config = server.definition;
        if (!config) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpCorrupt'));
        let resolvedUrl: string | undefined;
        if (config.type !== 'stdio') {
          resolvedUrl = await this.resolvePlaceholders(config.url, connection, true);
          const placeholderSafeUrl = config.url.replace(SECRET_REF, 'placeholder').replace(ENV_REF, 'placeholder');
          const validatedResolved = validateMcpUrl(resolvedUrl);
          const validatedTemplate = validateMcpUrl(placeholderSafeUrl);
          if (validatedResolved.origin !== validatedTemplate.origin) {
            throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpUrlOriginChanged'));
          }
          resolvedUrl = validatedResolved.href;
        }
        const client = await connectMcp(config.type === 'stdio' ? {
          ...base, type: 'stdio', command: config.command, args: config.args ?? [],
          cwd: server.workspaceRoot ?? tmpdir(), env: this.childEnv(credentials),
          killProcessTree: this.options.killProcessTree,
        } : { ...base, type: config.type, url: resolvedUrl!, headers: credentials, fetchImpl: this.options.fetchImpl });
        connection.client = client;
        if (signal.aborted) {
          await client.close();
          return;
        }
        await this.refreshTools(connection, client, signal);
      } catch (error) {
        this.fail(connection, error instanceof CoreError
          ? () => redactMcpText(error.displayMessage?.() ?? error.message, connection.secrets)
          : () => t('errors.coreEcosystem.mcpConnectFailed'));
      } finally {
        connection.pending = undefined;
      }
    })();
    return connection;
  }

  private childEnv(overrides: Record<string, string>): Record<string, string> {
    const base = this.options.getSanitizedEnv();
    if (process.platform !== 'win32') return { ...base, ...overrides };
    return Object.fromEntries([...Object.entries(base), ...Object.entries(overrides)]
      .map(([key, value]) => [key.toUpperCase(), value]));
  }

  async prepare(workspaceRoot?: string | null, signal?: AbortSignal): Promise<void> {
    cancelled(signal);
    const discovered = this.discover(workspaceRoot);
    this.reconcile(discovered);
    const work = discovered.rows.flatMap((row) => {
      try { return [this.connect(row).pending ?? Promise.resolve()]; } catch { return []; }
    });
    await waitFor(Promise.all(work).then(() => {}), signal);
  }

  private toolCatalog(rows: Server[]) {
    const candidates = rows.flatMap((row) => {
      const c = this.connections.get(row.key);
      return c?.client && !c.error && !c.pending ? c.tools.map((tool) => ({ row, connection: c, tool })) : [];
    });
    const names = new Map<string, number>();
    for (const { tool } of candidates) names.set(tool.name, (names.get(tool.name) ?? 0) + 1);
    return candidates.filter(({ tool, connection }) => names.get(tool.name) === 1 &&
      !connection.secrets.some((secret) => secret.length >= 4 && tool.name.includes(secret)) &&
      redactMcpText(tool.name) === tool.name);
  }

  private catalog(workspaceRoot: string | null) {
    const discovered = this.discover(workspaceRoot);
    this.reconcile(discovered);
    const tools = this.toolCatalog(discovered.rows);
    return { ...discovered, tools, autoDeferred: tools.length > AUTO_TOOL_LIMIT };
  }

  private isDeferred(row: Server, autoDeferred: boolean): boolean {
    return row.definition?.loading === 'always-deferred' ||
      (row.definition?.loading !== 'always-full' && autoDeferred);
  }

  private activationKey(sessionId: string, scope: string | null): string {
    return JSON.stringify([sessionId, scope]);
  }

  private activationId(entry: ReturnType<McpClientManager['toolCatalog']>[number]): string {
    return sha256(JSON.stringify([entry.row.fingerprint, entry.tool.name, entry.tool.inputSchema]));
  }

  getSchemas(workspaceRoot: string | null, sessionId: string): ToolSchemaDefinition[] {
    const { tools, autoDeferred, scope } = this.catalog(workspaceRoot);
    const active = this.activations.get(this.activationKey(sessionId, scope));
    const deferred = tools.filter((entry) => this.isDeferred(entry.row, autoDeferred) && !active?.has(this.activationId(entry)));
    const hidden = new Set(deferred.map(({ tool }) => tool.name));
    const schemas = tools.filter(({ tool }) => !hidden.has(tool.name)).map(({ tool }) => ({
      name: tool.name, description: tool.description, parameters: tool.parameters, supported: true,
    } as ToolSchemaDefinition));
    if (deferred.length) {
      const index = deferred.map(({ tool }) => tool.name).join('、');
      schemas.push({
        name: SEARCH_NAME as ToolSchemaDefinition['name'], supported: true,
        description: `查找并启用外部工具，下一步可按完整参数定义调用。支持按名称和用途搜索。待展开：${index.slice(0, 1800)}`,
        parameters: {
          type: 'object', additionalProperties: false, required: ['query'],
          properties: { query: { type: 'string', minLength: 1, maxLength: 240 } },
        },
      });
    }
    return schemas;
  }

  search(workspaceRoot: string | null, sessionId: string, query: string) {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) throw validationError('请输入要查找的外部工具');
    const { tools, autoDeferred, scope } = this.catalog(workspaceRoot);
    const matches = tools.filter(({ row, tool }) => this.isDeferred(row, autoDeferred) &&
      terms.every((term) => `${tool.name} ${tool.description}`.toLowerCase().includes(term))).slice(0, 8);
    const key = this.activationKey(sessionId, scope);
    const activated = this.activations.get(key) ?? new Set<string>();
    for (const entry of matches) activated.add(this.activationId(entry));
    this.activations.delete(key);
    if (this.activations.size >= 512) this.activations.delete(this.activations.keys().next().value!);
    this.activations.set(key, activated);
    return matches.map(({ tool }) => ({ name: tool.name, description: tool.description.slice(0, 240) }));
  }

  resolveTool(name: string, workspaceRoot: string | null, sessionId: string): McpToolTarget | null {
    const { tools, autoDeferred, scope } = this.catalog(workspaceRoot);
    const entry = tools.find(({ tool }) => tool.name === name);
    if (!entry || (this.isDeferred(entry.row, autoDeferred) &&
        !this.activations.get(this.activationKey(sessionId, scope))?.has(this.activationId(entry)))) return null;
    const { row, tool, connection } = entry;
    const target: McpToolTarget = {
      identity: this.activationId(entry), serverId: row.id, serverName: row.name,
      name: tool.name, toolName: tool.upstreamName, description: tool.description, inputSchema: tool.inputSchema,
      workspaceRoot: row.workspaceRoot, sessionId,
    };
    this.targets.set(target, connection);
    return target;
  }

  assertCurrent(target: McpToolTarget): void {
    const expected = this.targets.get(target);
    const current = this.resolveTool(target.name, target.workspaceRoot, target.sessionId);
    if (!expected || !current || this.targets.get(current) !== expected || current.identity !== target.identity) {
      throw validationError('外部工具或服务器权限已变化，请刷新后重试');
    }
    this.assertConnection(expected);
  }

  async callTool(target: McpToolTarget, args: Record<string, unknown>, signal?: AbortSignal): Promise<JsonValue> {
    cancelled(signal);
    this.assertCurrent(target);
    const connection = this.targets.get(target)!;
    const options = {
      timeout: this.timeoutMs,
      signal: signal ? AbortSignal.any([signal, connection.controller.signal]) : connection.controller.signal,
    };
    try {
      const result = await connection.client!.callTool({ name: target.toolName, arguments: args }, undefined, options);
      cancelled(signal);
      this.assertCurrent(target);
      return safeValue(result, connection.secrets);
    } catch (error) {
      if (signal?.aborted) {
        if (this.connections.get(connection.server.key) === connection) this.disconnect(connection.server.key, connection);
        cancelled(signal);
      }
      if (error instanceof CoreError) throw error;
      this.fail(connection, () => t('errors.coreEcosystem.mcpCallConnectionFailed'));
      throw new CoreError('INTERNAL_ERROR', '外部服务器调用失败，可在设置中重新连接', { recoverable: true });
    }
  }

  listResources(workspaceRoot: string | null): McpResourceInfo[] {
    return this.catalog(workspaceRoot).rows.flatMap((row) => {
      const connection = this.connections.get(row.key);
      if (!connection?.client || connection.error || connection.pending) return [];
      try { this.assertUsable(row); } catch { return []; }
      return connection.resources.map((item) => ({ ...item }));
    });
  }

  async readResource(
    input: { workspaceRoot: string | null; serverName: string; uri: string },
    signal?: AbortSignal,
  ): Promise<{ text: string; truncated: boolean; mimeType: string | null }> {
    cancelled(signal);
    const rows = this.catalog(input.workspaceRoot).rows.filter((row) => !row.shadowed);
    const row = rows.find((s) => s.name === input.serverName)
      ?? rows.find((s) => s.name.toLowerCase() === input.serverName.toLowerCase());
    const connection = row && this.connections.get(row.key);
    const resource = connection?.resources.find((item) => item.uri === input.uri);
    if (!connection?.client || connection.pending || connection.error || !resource) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpResourceMissing'));
    }
    const combined = signal ? AbortSignal.any([signal, connection.controller.signal]) : connection.controller.signal;
    this.assertConnection(connection);
    let result: Awaited<ReturnType<Client['readResource']>>;
    try {
      result = await connection.client.readResource({ uri: input.uri }, { timeout: this.timeoutMs, signal: combined });
    } catch {
      cancelled(combined);
      throw new CoreError('INTERNAL_ERROR', translate('zh-CN', 'errors.coreEcosystem.mcpResourceNotReturned'), {
        recoverable: true, displayMessage: () => t('errors.coreEcosystem.mcpResourceNotReturned'),
      });
    }
    cancelled(combined);
    this.assertConnection(connection);
    const binary = (mime?: string | null) =>
      /^(?:(?:image|audio|video|font)\/|application\/(?:octet-stream|pdf|zip|gzip|bzip2?|xz|zstd|7z|rar|epub\+zip|wasm|cbor|msgpack|protobuf|parquet|arrow|x-|vnd\.(?:ms-|openxmlformats-|oasis\.opendocument\.|apple\.|android\.package-archive|sqlite3|google\.protobuf|rar)|msword|java-archive))/i.test(mime?.trim() ?? '');
    if (binary(resource.mimeType) || result.contents.some((item) => ('blob' in item && typeof item.blob === 'string') || binary(item.mimeType))) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpResourceBinary'));
    }
    const text = redactMcpText(result.contents.map((item) => 'text' in item ? item.text : '').join('\n'), connection.secrets);
    if (!text.trim()) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpResourceEmpty'));
    const truncated = text.length > MAX_RESOURCE_TEXT;
    const suffix = '\n[资源内容已截断]';
    return {
      text: truncated ? text.slice(0, MAX_RESOURCE_TEXT - suffix.length) + suffix : text,
      truncated, mimeType: result.contents[0]?.mimeType ?? resource.mimeType,
    };
  }

  /** 当前范围内可用服务器的提示词（只列已连接、信任与授权都通过、未被同名遮蔽的服务器）。 */
  listPrompts(workspaceRoot: string | null): McpPromptInfo[] {
    const { rows } = this.catalog(workspaceRoot);
    const out: McpPromptInfo[] = [];
    for (const row of rows) {
      const connection = this.connections.get(row.key);
      if (!connection?.client || connection.error || connection.pending || row.shadowed || !row.enabled) continue;
      try { this.assertUsable(row); } catch { continue; }
      out.push(...connection.prompts);
    }
    return out;
  }

  /**
   * 取一条提示词并展开为文本（用户亲手输入斜杠命令触发，视为同意，不另弹审批）。
   * 与工具调用同一道闸：取之前复核信任、明文凭证、联网授权与配置指纹；结果脱敏、限长。
   */
  async getPrompt(
    input: { workspaceRoot: string | null; serverName: string; promptName: string; args: Record<string, string> },
    signal?: AbortSignal,
  ): Promise<string> {
    cancelled(signal);
    const { rows } = this.catalog(input.workspaceRoot);
    // 先按原名精确找，找不到再忽略大小写（命令名统一小写）：避免大小写不同的两台服务器互相顶替
    const row = rows.find((candidate) => candidate.name === input.serverName && !candidate.shadowed)
      ?? rows.find((candidate) => candidate.name.toLowerCase() === input.serverName.toLowerCase() && !candidate.shadowed
        && this.connections.get(candidate.key)?.client);
    const connection = row ? this.connections.get(row.key) : undefined;
    const prompt = connection?.prompts.find((item) => item.name === input.promptName)
      ?? connection?.prompts.find((item) => item.name.toLowerCase() === input.promptName.toLowerCase());
    if (!row || !connection?.client || !prompt) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpPromptMissing'));
    this.assertConnection(connection);
    const missing = prompt.arguments.filter((arg) => arg.required && !input.args[arg.name]?.trim()).map((arg) => arg.name);
    if (missing.length) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpPromptArgumentsMissing', { names: missing.join(locale === 'zh-CN' ? '、' : ', ') }));
    const allowed = new Set(prompt.arguments.map((arg) => arg.name));
    const args = Object.fromEntries(Object.entries(input.args).filter(([key]) => allowed.has(key)));
    let result: Awaited<ReturnType<Client['getPrompt']>>;
    try {
      result = await connection.client.getPrompt({ name: prompt.name, arguments: args }, {
        timeout: this.timeoutMs,
        signal: signal ? AbortSignal.any([signal, connection.controller.signal]) : connection.controller.signal,
      });
    } catch (error) {
      cancelled(signal);
      if (error instanceof CoreError) throw error;
      throw new CoreError('INTERNAL_ERROR', translate('zh-CN', 'errors.coreEcosystem.mcpPromptNotReturned'), {
      recoverable: true, displayMessage: () => t('errors.coreEcosystem.mcpPromptNotReturned'),
    });
    }
    this.assertConnection(connection);
    // 兼容不规范外部服务器：messages 可能非数组，单条消息可能缺 content 或 content.type
    const messages = Array.isArray(result?.messages) ? result.messages : [];
    const text = messages
      .map((message) => {
        const content = (message as { content?: unknown } | null | undefined)?.content as
          | { type?: unknown; text?: unknown }
          | null
          | undefined;
        if (!content || typeof content !== 'object' || typeof content.type !== 'string') {
          return '[空消息已省略]';
        }
        return content.type === 'text' && typeof content.text === 'string'
          ? content.text
          : `[${content.type} 内容已省略]`;
      })
      .join('\n\n');
    const clean = redactMcpText(text, connection.secrets);
    if (!clean.trim()) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpPromptEmpty'));
    return clean.length > MAX_PROMPT_TEXT ? `${clean.slice(0, MAX_PROMPT_TEXT)}\n[...外部提示词过长，已截断]` : clean;
  }

  listOverview(workspaceRoot: string | null = null): McpOverviewSnapshot {
    const { rows, trustFiles, issues, tools, autoDeferred } = this.catalog(workspaceRoot);
    return {
      trustFiles, issues, toolCount: tools.length, autoDeferred,
      servers: rows.map((row) => {
        if (row.corrupt || !row.definition) {
          return {
            id: row.id, name: row.name, source: row.source,
            type: 'stdio', enabled: false, loading: 'auto',
            status: 'failed', error: t('errors.coreEcosystem.mcpOverviewCorrupt'),
            tools: [], definition: null, sourcePath: null, corrupt: true,
            resources: false, prompts: false,
          };
        }
        const connection = this.connections.get(row.key);
        const capabilities = connection?.client?.getServerCapabilities();
        let error = connection?.error?.() ?? null;
        let status: McpServerSummary['status'] = 'disconnected';
        if (!row.enabled || row.shadowed) status = 'disabled';
        else if (row.file?.trust && row.file.trust.status !== 'trusted') status = 'untrusted';
        else if (connection?.error) status = 'failed';
        else if (connection?.pending) status = 'connecting';
        else if (connection?.client) status = 'connected';
        if (row.shadowed) error = t('errors.coreEcosystem.mcpOverviewShadowed');
        if (!error && row.enabled && !row.shadowed && status !== 'untrusted') {
          try { this.assertUsable(row); } catch (e) {
            error = e instanceof CoreError ? e.displayMessage?.() ?? e.message : t('errors.coreEcosystem.mcpOverviewUnreachable');
          }
        }
        return {
          id: row.id, name: redactMcpText(row.name, connection?.secrets), source: row.source,
          type: row.definition.type, enabled: row.enabled, loading: row.definition.loading ?? 'auto',
          status, error,
          tools: tools.filter((entry) => entry.row.key === row.key).map(({ tool }) => ({
            name: tool.name, description: tool.description, deferred: this.isDeferred(row, autoDeferred),
          })),
          definition: row.source === 'managed' ? row.definition : null,
          sourcePath: row.file?.path ?? null,
          resources: Boolean(capabilities?.resources), prompts: Boolean(capabilities?.prompts),
        };
      }),
    };
  }

  previewConfig(input: McpConfigInput): McpConfigPreview {
    const parsed = parseMcpConfig(input);
    const current = this.load();
    const servers = Object.keys(parsed);
    const projectNames = new Set(
      this.discover(input.workspaceRoot ?? null).rows
        .filter((row) => row.source === 'project-file')
        .map((row) => row.name),
    );
    return {
      servers,
      secretCount: literalCount(parsed),
      conflicts: servers.filter((name) => Object.hasOwn(current.servers, name)),
      shadowedConflicts: servers.filter((name) => projectNames.has(name)),
    };
  }

  saveConfig(input: McpConfigInput): Promise<McpOverviewSnapshot> {
    const operation = this.saving.then(async () => {
      const parsed = parseMcpConfig(input);
      if (Object.keys(parsed).length === 0) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpImportEmpty'));
      const preview = this.previewConfig(input);
      if (preview.conflicts.length && !input.replace) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpImportConflict'));
      if (preview.secretCount && !input.secureSecrets) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpImportCredential'));
      const storedIds: string[] = [];
      try {
        for (const definition of Object.values(parsed)) {
          const record = credentialsOf(definition);
          for (const [key, value] of Object.entries(record)) {
            if (!hasLiteralSecret(key, value)) continue;
            // 认证头常见的「Bearer / Basic」前缀保留在配置里，只加密后面的凭证本体。
            const scheme = /^(Bearer|Basic)\s+(.+)$/i.exec(value);
            const id = `mcp-secret-${randomUUID()}`;
            storedIds.push(id);
            await this.options.credentials.setKey(id, scheme ? scheme[2]! : value);
            record[key] = scheme ? `${scheme[1]} \${SECRET:${id}}` : `\${SECRET:${id}}`;
          }
        }
        if (this.disposed) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpManagerClosed'));
        const config = this.load();
        const servers = { ...config.servers, ...parsed };
        // 只核对本次写入的服务器：旧版本存下的明文由 assertUsable 单台拦截，不能连累新配置无法保存。
        if (Object.keys(servers).length > MCP_SERVER_LIMIT || literalCount(parsed) > 0) {
          throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpSavedServerLimit'));
        }
        if (Buffer.byteLength(JSON.stringify(servers)) > MCP_MANAGED_LIMIT) {
          throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpSavedConfigSize'));
        }
        const before = this.discover(input.workspaceRoot).rows;
        const beforeIds = collectSecretIds(config.servers);
        const afterIds = collectSecretIds(servers);
        const enabled = { ...config.enabled };
        for (const name of Object.keys(parsed)) {
          delete enabled[serverId('managed', name)];
        }
        this.save({ ...config, servers, enabled });
        for (const row of before) {
          if (row.source === 'managed' && Object.hasOwn(parsed, row.name)) this.invalidate(row.id);
        }
        const orphanIds = [...beforeIds].filter((id) => !afterIds.has(id));
        if (orphanIds.length) {
          await Promise.allSettled(orphanIds.map((id) => this.options.credentials.deleteKey(id)));
        }
      } catch (error) {
        await Promise.allSettled(storedIds.map((id) => this.options.credentials.deleteKey(id)));
        if (error instanceof CoreError) throw error;
        throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpSaveFailed'));
      }
      return this.listOverview(input.workspaceRoot ?? null);
    });
    this.saving = operation.catch(() => {});
    return operation;
  }

  private findServer(input: McpServerActionInput): Server {
    const discovered = this.discover(input.workspaceRoot);
    this.reconcile(discovered);
    const server = discovered.rows.find((row) => row.id === input.id);
    if (!server) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpServerMissing'));
    return server;
  }

  probeIdentity(input: McpServerActionInput): string {
    const server = this.findServer(input);
    this.assertUsable(server);
    return server.fingerprint;
  }

  async probe(input: McpServerActionInput, signal?: AbortSignal, expected?: string): Promise<McpOverviewSnapshot> {
    cancelled(signal);
    const server = this.findServer(input);
    this.assertUsable(server);
    if (expected && server.fingerprint !== expected) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpProbeChanged'));
    const existing = this.connections.get(server.key);
    if (existing && !existing.pending) this.disconnect(server.key, existing);
    const connected = this.connect(server);
    await waitFor(connected.pending ?? Promise.resolve(), signal);
    return this.listOverview(input.workspaceRoot ?? null);
  }

  setEnabled(input: McpSetEnabledInput): McpOverviewSnapshot {
    const server = this.findServer(input);
    if (server.corrupt || !server.definition) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpCorrupt'));
    const config = this.load();
    config.enabled[server.id] = input.enabled;
    this.save(config);
    if (!input.enabled) this.invalidate(server.id);
    return this.listOverview(input.workspaceRoot ?? null);
  }

  deleteServer(input: McpServerActionInput): McpOverviewSnapshot {
    const server = this.findServer(input);
    if (server.source !== 'managed') throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpDeleteSource'));
    const config = this.load();
    const beforeIds = collectSecretIds(config.servers);
    delete config.servers[server.rawName ?? server.name];
    delete config.enabled[server.id];
    this.save(config);
    this.invalidate(server.id);
    const afterIds = collectSecretIds(config.servers);
    const orphanIds = [...beforeIds].filter((id) => !afterIds.has(id));
    if (orphanIds.length) {
      void Promise.allSettled(orphanIds.map((id) => this.options.credentials.deleteKey(id)));
    }
    return this.listOverview(input.workspaceRoot ?? null);
  }

  setProjectTrust(input: McpSetTrustInput): McpOverviewSnapshot {
    const discovered = this.discover(input.workspaceRoot);
    const file = discovered.trustFiles.find((row) => canonical(row.path) === canonical(input.path));
    if (!file || file.sha256 !== input.sha256.toLowerCase()) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpTrustChanged'));
    const key = canonical(file.path);
    const config = this.load();
    if (input.trusted) config.trust[key] = file.sha256;
    else delete config.trust[key];
    this.save(config);
    for (const row of discovered.rows) {
      if (!input.trusted && row.file?.path === file.path) this.invalidate(row.id);
    }
    return this.listOverview(input.workspaceRoot);
  }

  dispose(): void {
    this.disposed = true;
    for (const [key, connection] of this.connections) this.disconnect(key, connection);
    this.activations.clear();
  }
}
