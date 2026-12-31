import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { approvalDenied, CoreError, isCoreError, leaseConflict, notFound, unsupported, validationError } from '../core/errors.js';
import type { CredentialPort, SessionLeaseRecord, StoragePort } from '../core/ports.js';
import type { AppSettings, RetryCommandDirectResult } from '../shared/desktop.js';
import { t } from '../shared/i18n/index.js';
import type { HostAppRuntime } from '../host/app-runtime.js';
import type {
  CreateSessionInput,
  PermissionMode,
  ProviderConfigPublic,
  ResumeSessionInput,
  ResumeSessionResult,
  RunEvent,
  SaveProviderConfigInput,
  SendMessageInput,
  SendMessageResult,
  Session,
  SessionUsageSummary,
  SubmitUserQuestionInput,
  TurnStatus,
} from '../shared/contracts.js';
import { ensureDeepseekProviderPreset } from '../host/app-runtime.js';

/**
 * 统一会话运行适配器：无头（`-p` / 未来 SDK）与交互式（`run`）共用同一条
 * 「建会话 → 选模型 → 订阅事件 → 发送/恢复 → 收尾」链路。
 *
 * 边界只暴露宿主运行时的最小面（service/storage/credentialPort/settings），
 * 后续 1.1 的 `@mile90/sdk` 与 `m90 acp` 可以直接复用这层，不必再碰 Electron
 * 或 CLI 的参数解析。事件已经归一化成协议语义（text/thinking/tool/usage/…），
 * 上层只负责渲染或序列化。
 */

export interface SessionRunnerService {
  readonly processId: string;
  createSession(input: CreateSessionInput): Session;
  getSession(sessionId: string): Session | null;
  setPermissionMode(sessionId: string, mode: PermissionMode): Session;
  subscribe(sessionId: string, listener: (event: RunEvent) => void): () => void;
  send(input: SendMessageInput): Promise<SendMessageResult>;
  resume(input: ResumeSessionInput): Promise<ResumeSessionResult>;
  submitUserQuestion(input: SubmitUserQuestionInput): void;
}

export interface SessionRunnerStorage extends Pick<StoragePort, 'acquireSessionLease' | 'withSessionLease' | 'releaseSessionLease' | 'getSessionLease'> {
  listProviderConfigs(): Array<Omit<ProviderConfigPublic, 'hasApiKey'>>;
  getProviderConfig(providerId: string): Omit<ProviderConfigPublic, 'hasApiKey'> | null;
  saveProviderConfig(input: SaveProviderConfigInput): Omit<ProviderConfigPublic, 'hasApiKey'>;
}

/** 运行时最小面；`HostAppRuntime` 结构兼容，测试可注入替身。 */
export interface SessionRunnerRuntime {
  readonly layout: { baseDataDir: string; defaultWorkspaceDir: string };
  readonly storage: SessionRunnerStorage;
  readonly credentialPort: CredentialPort;
  readonly service: SessionRunnerService;
  getSettings(): AppSettings;
}

export type SessionRunnerEvent =
  | {
      type: 'session.start';
      sessionId: string;
      resumed: boolean;
      permissionMode: PermissionMode;
      workspaceRoot: string;
    }
  | { type: 'turn.start'; sessionId: string; turnId: string | null }
  | { type: 'thinking.delta'; sessionId: string; delta: string }
  | { type: 'text.delta'; sessionId: string; delta: string }
  | {
      type: 'tool.call';
      sessionId: string;
      toolName: string;
      callId: string | null;
      content: string;
    }
  | {
      type: 'tool.result';
      sessionId: string;
      toolName: string;
      callId: string | null;
      status: TurnStatus;
      isError: boolean;
    }
  | {
      type: 'file.changed';
      sessionId: string;
      operation: string;
      path: string;
      addedLines: number | null;
      removedLines: number | null;
    }
  | {
      type: 'turn.end';
      sessionId: string;
      turnId: string | null;
      status: TurnStatus;
      usage: SessionUsageSummary;
    }
  | { type: 'error'; sessionId: string | null; code: string; message: string }
  | { type: 'approval.auto_denied'; sessionId: string; toolName: string; reason: string }
  | { type: 'question.auto_cancelled'; sessionId: string; requestId: string };

export interface SessionRunnerOptions {
  runtime: SessionRunnerRuntime;
  env?: NodeJS.ProcessEnv;
  /** 交互式会话保留人工审批/问答；无头会话按 fail-closed 处理。 */
  interactive: boolean;
  /** 无头模式下模型提问一律自动取消，绝不让进程无限等待。 */
  questionPolicy?: 'auto-cancel' | 'ignore';
  onEvent?: (event: SessionRunnerEvent) => void;
  /** 中断信号已触发时由调用方告知，用于把状态标成 stopped。 */
  isInterrupted?: () => boolean;
}

export interface SessionRunnerInput {
  action?: 'send' | 'resume';
  prompt: string;
  sessionId?: string;
  title?: string;
  workspaceRoot?: string;
  permissionMode?: PermissionMode;
  providerId?: string;
  modelId?: string;
  thinkingMode?: 'enabled' | 'disabled';
  reasoningEffort?: string;
  signal?: AbortSignal;
  /** 建会话/复用会话之后、开始运行之前的宿主策略校验。 */
  validateSession?: (session: Session) => void;
  onSessionReady?: (sessionId: string) => void;
  /** 需要最终助手正文时开启（JSON 汇总输出）。 */
  collectAssistantText?: boolean;
}

export interface SessionRunnerResult {
  sessionId: string;
  turnId: string | null;
  status: TurnStatus;
  usage: SessionUsageSummary;
  assistantText: string;
  recoveredStaleRun: boolean;
  interrupted: boolean;
}

export interface ResolvedSessionTarget {
  providerId: string;
  modelId?: string;
}

function usableProviderId(
  runtime: SessionRunnerRuntime,
  raw: string | null | undefined,
): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  // `default` 只有在库里真的存在该配置时才当真实 id，否则视为「未指定」。
  if (value === 'default' && !runtime.storage.getProviderConfig('default')) {
    return undefined;
  }
  return value;
}

/**
 * 供应商/模型自动解析。
 *
 * 顺序：显式参数 → 设置里的默认值 → 库中第一个供应商 → 环境变量引导 → 'default'。
 * 环境变量引导只处理「SQLite 里一个供应商配置都没有、但凭证端口能读到 DeepSeek Key」
 * 的纯 CLI 场景：补一份内置 DeepSeek 预设，让用户不必先开桌面端也能直接跑通。
 */
export async function resolveSessionTarget(
  runtime: SessionRunnerRuntime,
  env: NodeJS.ProcessEnv | undefined,
  input: { providerId?: string; modelId?: string },
): Promise<ResolvedSessionTarget> {
  const settings = runtime.getSettings();
  let providerId =
    usableProviderId(runtime, input.providerId) ??
    usableProviderId(runtime, settings.defaultProviderId);
  let modelId = input.modelId?.trim() || settings.defaultModelId?.trim() || undefined;

  if (!providerId) {
    const configured = runtime.storage.listProviderConfigs();
    if (configured.length === 0) {
      const envKey =
        typeof env?.DEEPSEEK_API_KEY === 'string' ? env.DEEPSEEK_API_KEY.trim() : '';
      const hasDeepseekKey =
        envKey.length > 0 || (await runtime.credentialPort.hasKey('deepseek'));
      if (hasDeepseekKey) {
        ensureDeepseekProviderPreset(runtime.storage);
        providerId = 'deepseek';
      }
    }
  }

  if (!providerId) {
    const configured = runtime.storage.listProviderConfigs();
    providerId = usableProviderId(runtime, configured[0]?.id);
  }

  if (providerId && (!modelId || modelId === 'default')) {
    const matchedModel = runtime.storage.getProviderConfig(providerId)?.defaultModelId?.trim();
    if (matchedModel) {
      modelId = matchedModel;
    }
  }

  return {
    providerId: providerId ?? 'default',
    ...(modelId ? { modelId } : {}),
  };
}

function friendlyRunnerError(
  err: unknown,
  sessionId: string,
): { code: string; message: string; friendly: unknown } {
  if (isCoreError(err) && err.code === 'LEASE_CONFLICT') {
    const friendly = new CoreError(
      'LEASE_CONFLICT',
      `${err.message}\n提示：会话 ${sessionId} 正由其他进程持有写入租约；可运行 "m90 status --session ${sessionId}" 查看持有者，待其结束后重试。`,
      { recoverable: true, detail: err.detail },
    );
    return { code: friendly.code, message: friendly.message, friendly };
  }
  if (isCoreError(err)) {
    return { code: err.code, message: err.message, friendly: err };
  }
  return {
    code: 'INTERNAL_ERROR',
    message: err instanceof Error ? err.message : String(err),
    friendly: err,
  };
}

function lastAssistantContent(result: ResumeSessionResult): string {
  const latest = [...result.detail.messages].reverse().find((message) => message.role === 'assistant');
  return latest?.content ?? '';
}

type LeasedPermissionChange = {
  sessionId: string;
  processId: string;
  apply: () => void;
  active: boolean;
  applied: boolean;
  conflict?: SessionLeaseRecord;
};

const permissionScopes = new WeakMap<SessionRunnerStorage, AsyncLocalStorage<LeasedPermissionChange>>();

function cliPermissionScope(storage: SessionRunnerStorage): AsyncLocalStorage<LeasedPermissionChange> {
  const installed = permissionScopes.get(storage);
  if (installed) return installed;
  const scope = new AsyncLocalStorage<LeasedPermissionChange>();
  const acquire = storage.acquireSessionLease.bind(storage);
  // 同一个 CLI 运行时的下层持有这个存储实例。用本轮上下文把权限更新绑定到核心申请的租约。
  storage.acquireSessionLease = input => {
    const result = acquire(input);
    const change = scope.getStore();
    if (!change?.active || change.applied || change.sessionId !== input.sessionId || change.processId !== input.holderProcessId) return result;
    if (!result.acquired) {
      change.conflict = result.conflict;
      return result;
    }
    try {
      storage.withSessionLease(input.sessionId, input.leaseToken, change.apply);
      change.applied = true;
      return result;
    } catch (error) {
      storage.releaseSessionLease(input);
      throw error;
    }
  };
  permissionScopes.set(storage, scope);
  return scope;
}

export async function retrySandboxCommand(
  runtime: Pick<HostAppRuntime, 'service' | 'storage'>,
  sessionId: string,
  messageId: string,
  confirm: (command: string, cwd: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<RetryCommandDirectResult> {
  const { service, storage } = runtime;
  const session = storage.getSession(sessionId);
  if (!session || session.deletedAt) throw notFound('Session', sessionId);
  if (session.permissionMode === 'readOnly') throw approvalDenied(t('chat.sandbox.retryReadOnly'));
  const message = storage.listMessages(sessionId).find(row => row.id === messageId);
  if (!message || message.role !== 'tool' || message.toolName !== 'run_command' || !message.turnId) {
    throw validationError(t('chat.sandbox.retryInvalid'));
  }
  let payload: { input?: unknown; output?: { sandboxBlocked?: unknown; effectiveCwd?: unknown } } | null;
  try { payload = JSON.parse(message.content ?? ''); }
  catch { throw validationError(t('chat.sandbox.retryInvalid')); }
  if (payload?.output?.sandboxBlocked !== true) throw validationError(t('chat.sandbox.retryInvalid'));
  const raw = payload.input as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.command !== 'string' ||
      !raw.command.trim() || JSON.stringify(raw).includes('[REDACTED')) {
    throw validationError(t('chat.sandbox.retryIncompleteInput'));
  }
  const effectiveCwd = typeof payload.output.effectiveCwd === 'string' ? payload.output.effectiveCwd.trim() : '';
  const cwd = (typeof raw.cwd === 'string' ? raw.cwd.trim() : '') || effectiveCwd || session.workspaceRoot;
  const input = { ...raw, cwd };
  if (!service.executeCommandDirect) throw unsupported(t('chat.sandbox.retryUnavailable'));
  if (!await confirm(JSON.stringify({ command: raw.command, args: raw.args, shell: raw.shell }), cwd)) {
    throw approvalDenied(t('errors.cliDirectRetryDenied'));
  }
  signal?.throwIfAborted();
  const leaseToken = randomUUID();
  const granted = storage.acquireSessionLease({ sessionId, holderProcessId: service.processId, leaseToken, ttlMs: 30_000 });
  if (!granted.acquired) throw leaseConflict(sessionId, granted.conflict.holderProcessId, granted.conflict.expiresAt);
  const lost = new AbortController();
  const heartbeat = setInterval(() => {
    try {
      if (!storage.heartbeatSessionLease({ sessionId, leaseToken, ttlMs: 30_000 })) {
        lost.abort(leaseConflict(sessionId, granted.lease.holderProcessId, granted.lease.expiresAt));
      }
    } catch (error) {
      lost.abort(error);
    }
  }, 10_000);
  heartbeat.unref();
  try {
    const retrySignal = signal ? AbortSignal.any([signal, lost.signal]) : lost.signal;
    const context = { sessionId, turnId: message.turnId, callId: randomUUID(), signal: retrySignal };
    const value = await service.executeCommandDirect(input, context);
    retrySignal.throwIfAborted();
    const result = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    const stderr = typeof result.stderr === 'string' ? result.stderr
      : typeof result.error === 'string' ? result.error : typeof result.message === 'string' ? result.message : '';
    return {
      ok: result.ok === true,
      output: [stdout, stderr].filter(Boolean).join('\n'),
      exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
      stdout, stderr,
      durationMs: typeof result.durationMs === 'number' ? result.durationMs : 0,
      sandboxed: result.sandboxed === true,
      sandboxMode: result.sandboxMode === 'direct' ? 'direct' : null,
    };
  } finally {
    clearInterval(heartbeat);
    storage.releaseSessionLease({ sessionId, leaseToken });
  }
}

export class SessionRunner {
  private readonly runtime: SessionRunnerRuntime;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly interactive: boolean;
  private readonly questionPolicy: 'auto-cancel' | 'ignore';
  private readonly onEvent: (event: SessionRunnerEvent) => void;
  private readonly isInterrupted: () => boolean;

  constructor(options: SessionRunnerOptions) {
    this.runtime = options.runtime;
    this.env = options.env;
    this.interactive = options.interactive;
    this.questionPolicy = options.questionPolicy ?? (options.interactive ? 'ignore' : 'auto-cancel');
    this.onEvent = options.onEvent ?? (() => undefined);
    this.isInterrupted = options.isInterrupted ?? (() => false);
  }

  async run(input: SessionRunnerInput): Promise<SessionRunnerResult> {
    input.signal?.throwIfAborted();
    const { service } = this.runtime;
    const action = input.action ?? 'send';
    let session: Session;

    if (input.sessionId) {
      const existing = service.getSession(input.sessionId);
      if (!existing) {
        throw notFound('Session', input.sessionId);
      }
      session = existing;
    } else {
      session = service.createSession({
        ...(input.title?.trim() ? { title: input.title.trim() } : {}),
        workspaceRoot: input.workspaceRoot ?? this.runtime.layout.defaultWorkspaceDir,
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      });
    }

    input.validateSession?.(session);
    const requestedMode = input.sessionId && input.permissionMode !== session.permissionMode ? input.permissionMode : undefined;
    let announced = false;
    const announceSession = (permissionMode: PermissionMode) => {
      if (announced) return;
      announced = true;
      this.onEvent({
        type: 'session.start',
        sessionId: session.id,
        resumed: action === 'resume',
        permissionMode,
        workspaceRoot: session.workspaceRoot,
      });
    };
    if (!requestedMode) announceSession(session.permissionMode);
    input.onSessionReady?.(session.id);

    let assistantText = '';
    const unsub = service.subscribe(session.id, (event) => {
      switch (event.type) {
        case 'turn.started':
          if (requestedMode) announceSession(requestedMode);
          this.onEvent({ type: 'turn.start', sessionId: session.id, turnId: event.payload.turn.id });
          break;
        case 'message.delta': {
          if (event.payload.reasoningDelta) {
            this.onEvent({
              type: 'thinking.delta',
              sessionId: session.id,
              delta: event.payload.reasoningDelta,
            });
          }
          if (event.payload.contentDelta) {
            if (event.payload.role === 'tool') {
              this.onEvent({
                type: 'tool.call',
                sessionId: session.id,
                toolName: event.owner.label ?? 'tool',
                callId: event.callId,
                content: event.payload.contentDelta,
              });
            } else {
              if (input.collectAssistantText) {
                assistantText += event.payload.contentDelta;
              }
              this.onEvent({
                type: 'text.delta',
                sessionId: session.id,
                delta: event.payload.contentDelta,
              });
            }
          }
          break;
        }
        case 'message.completed': {
          const message = event.payload.message;
          if (message.role === 'tool') {
            this.onEvent({
              type: 'tool.result',
              sessionId: session.id,
              toolName: message.toolName ?? 'tool',
              callId: message.toolCallId,
              status: message.status,
              isError: message.status === 'failed',
            });
          }
          break;
        }
        case 'file.changed': {
          const change = event.payload.fileChange;
          this.onEvent({
            type: 'file.changed',
            sessionId: session.id,
            operation: change.operation,
            path: change.path,
            addedLines: change.addedLines,
            removedLines: change.removedLines,
          });
          break;
        }
        case 'approval.requested': {
          if (!this.interactive) {
            this.onEvent({
              type: 'approval.auto_denied',
              sessionId: session.id,
              toolName: event.payload.request.action.toolName,
              reason: '非交互终端环境，按 fail-closed 原则默认拒绝',
            });
          }
          break;
        }
        case 'question.requested': {
          if (this.questionPolicy === 'auto-cancel') {
            const request = event.payload.request;
            // `question.requested` 在待问表登记之前就广播了；同步取消会撞 NOT_FOUND。
            // 放进微任务，等 askUserQuestions 完成登记后再结算，既不悬挂也不误伤。
            queueMicrotask(() => {
              try {
                service.submitUserQuestion({
                  sessionId: session.id,
                  requestId: request.id,
                  answers: {},
                  cancelled: true,
                });
                this.onEvent({
                  type: 'question.auto_cancelled',
                  sessionId: session.id,
                  requestId: request.id,
                });
              } catch {
                // 提问可能已被其他路径结算；不让自动取消本身打断轮次。
              }
            });
          }
          break;
        }
        default:
          break;
      }
    });

    try {
      const target = await resolveSessionTarget(this.runtime, this.env, {
        ...(input.providerId ? { providerId: input.providerId } : {}),
        ...(input.modelId ? { modelId: input.modelId } : {}),
      });
      input.signal?.throwIfAborted();

      let status: TurnStatus = 'completed';
      let usage: SessionUsageSummary;
      let turnId: string | null = null;
      let recoveredStaleRun = false;
      let finalText = assistantText;
      const runWithPermission = async <T>(execute: () => Promise<T>): Promise<T> => {
        if (!requestedMode) return execute();
        const { storage } = this.runtime;
        const change: LeasedPermissionChange = {
          sessionId: session.id, processId: service.processId, active: true, applied: false,
          apply: () => {
            service.setPermissionMode(session.id, requestedMode);
          },
        };
        try {
          const result = await cliPermissionScope(storage).run(change, execute);
          if (!change.applied) {
            const holder = change.conflict ?? storage.getSessionLease(session.id);
            throw leaseConflict(session.id, holder?.holderProcessId ?? 'unknown', holder?.expiresAt ?? new Date().toISOString());
          }
          announceSession(requestedMode);
          return result;
        } finally {
          change.active = false;
        }
      };

      if (action === 'resume') {
        const result = await runWithPermission(() => service.resume({
          sessionId: session.id,
          ...(input.prompt.trim() ? { text: input.prompt.trim() } : {}),
          providerId: target.providerId,
          ...(target.modelId ? { modelId: target.modelId } : {}),
          ...(input.thinkingMode ? { thinkingMode: input.thinkingMode } : {}),
          ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        }));
        recoveredStaleRun = result.recoveredStaleRun;
        usage = result.continuedTurn?.usage ?? result.detail.usage;
        const turns = result.detail.turns;
        const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
        status = latestTurn?.status ?? 'completed';
        turnId = latestTurn?.id ?? result.detail.session.activeTurnId;
        finalText =
          result.continuedTurn?.assistantMessage?.content ??
          lastAssistantContent(result) ??
          assistantText;
      } else {
        const result = await runWithPermission(() => service.send({
          sessionId: session.id,
          text: input.prompt,
          providerId: target.providerId,
          ...(target.modelId ? { modelId: target.modelId } : {}),
          ...(input.thinkingMode ? { thinkingMode: input.thinkingMode } : {}),
          ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        }));
        status = result.turn.status;
        usage = result.usage;
        turnId = result.turn.id;
        finalText = result.assistantMessage?.content ?? assistantText;
      }

      this.onEvent({
        type: 'turn.end',
        sessionId: session.id,
        turnId,
        status,
        usage,
      });

      return {
        sessionId: session.id,
        turnId,
        status,
        usage,
        assistantText: finalText,
        recoveredStaleRun,
        interrupted: this.isInterrupted() || status === 'stopped',
      };
    } catch (err) {
      const friendly = friendlyRunnerError(err, session.id);
      this.onEvent({
        type: 'error',
        sessionId: session.id,
        code: friendly.code,
        message: friendly.message,
      });
      throw friendly.friendly;
    } finally {
      unsub();
    }
  }
}
