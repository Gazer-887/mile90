import { ProviderAccountPool } from '../../core/provider/account-pool.js';
import { EnvCredentialPort } from '../credential-cli.js';
import { t } from '../../shared/i18n/index.js';
import { clearSpilledToolOutputs } from '../../core/tools/tool-output-spill.js';
import crypto from 'node:crypto';
import { approvalDenied, validationError } from '../../core/errors.js';
import {
  FailClosedApprovalPort,
  UnsupportedWorkbenchPort,
  type ApprovalPort,
  type ProviderPort,
  type WorkbenchPort,
} from '../../core/ports.js';
import {
  createGenericMultiProtocolProvider,
  type DeepSeekToolEvent,
  type GenericMultiProtocolProvider,
  type NetworkAuthorizationRequest,
} from '../../core/provider/index.js';
import { SessionService } from '../../core/session-service.js';
import { createWorkbenchFsPort } from '../../core/tools/index.js';
import type {
  ApprovalDecision,
  ApprovalRequest,
  ProviderAuthMode,
  ProviderProtocol,
  ProviderRequestIdentity,
} from '../../shared/contracts.js';
import { parseSessionWorktreeInfo, sessionWorktreeStateKey } from '../../shared/contracts.js';
import { networkGrantKey } from '../../shared/desktop.js';
import type { VerifyProviderModelsInput } from '../../shared/desktop.js';
import { attachProviderExtrasIpc } from '../ipc/provider.js';
import { redactSensitiveText } from '../ipc-schemas.js';
import { PtyHostService } from '../pty-host.js';
import { HostWorkbenchAdapter, type WorkbenchFsPort } from '../workbench-fs-adapter.js';
import type { ProviderHostCapabilities, HostAppRuntimeOptions } from './runtime-options.js';
import type { createRuntimeGate, createRuntimeTools } from './tool-runtime-wiring.js';
import type { openRuntimeStorage } from './runtime-bootstrap.js';
import { type RuntimeBindings } from './runtime-bootstrap.js';
import type { createRegistries } from './ecosystem-runtime-wiring.js';
import { ProviderCatalogService } from './provider-catalog-service.js';
import { ProviderExtrasStore } from './provider-extras-store.js';
import { getOrCreateQuotaService } from './quota-service-registry.js';
import { scheduleStartupUsageRetention } from './usage-retention.js';

/**
 * 工具事件落库前的裁剪。
 *
 * 为什么不是「整段 JSON 截到 12k」：那样长 input 会先吃掉预算，把 output 挤到截断之外，
 * 跨轮回放时模型只看到半截入参、看不到结果。这里把 input/output 分开限流，
 * 各自保留可辨认的开头与结尾，并在文本里显式标注截断（T-21）。
 */
export function formatBoundedToolEventContent(
  payload: unknown,
  maxChars = 12_000,
): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    let head: Record<string, unknown> = { ...record };
    const output = record.output;
    const spillId = 'spillId' in head
      ? head.spillId
      : output && typeof output === 'object' && !Array.isArray(output)
        ? (output as { spillId?: unknown }).spillId
        : null;
    // 回查键放在固定元数据之前，且不参与 input/output 的字段预算。
    if (typeof spillId === 'string' && spillId.trim()) {
      delete head.spillId;
      head = { spillId, ...head };
    }
    const render = (fieldBudget: number, metadataBudget = Number.POSITIVE_INFINITY): string => {
      const bounded = { ...head };
      for (const key of Object.keys(bounded)) {
        if (key === 'input' || key === 'output' || key === 'spillId') continue;
        const budget = key === 'toolName' ? Math.min(256, metadataBudget) : metadataBudget;
        if (Number.isFinite(budget)) bounded[key] = boundValue(bounded[key], budget);
      }
      if ('input' in bounded) bounded.input = boundValue(head.input, fieldBudget);
      if ('output' in bounded) {
        const next = boundValue(head.output, fieldBudget);
        const origOut = head.output && typeof head.output === 'object' && !Array.isArray(head.output)
          ? (head.output as Record<string, unknown>)
          : null;
        if (origOut?.sandboxBlocked === true && typeof next === 'string') {
          bounded.output = {
            summary: next || t('errors.coreTools.toolEventTruncated'),
            sandboxBlocked: true,
            ...(typeof origOut.effectiveCwd === 'string' ? { effectiveCwd: origOut.effectiveCwd } : {}),
          };
        } else {
          bounded.output = typeof next === 'string' && next.length === 0
            ? t('errors.coreTools.toolEventTruncated')
            : next;
        }
      }
      let raw: string;
      try {
        raw = JSON.stringify(bounded);
      } catch {
        raw = JSON.stringify({ ...bounded, input: '', output: '' });
      }
      return redactSensitiveText(raw);
    };
    // 固定元数据也必须有上限；极端 toolName/errorCode 不能把 input/output 和 JSON 尾括号挤出去。
    let metadataBudget = Math.floor(limit / 4);
    let best = render(0, metadataBudget);
    if (best.length > limit) {
      let low = 0;
      let high = metadataBudget;
      while (low <= high) {
        const budget = Math.floor((low + high) / 2);
        const candidate = render(0, budget);
        if (candidate.length <= limit) {
          best = candidate;
          metadataBudget = budget;
          low = budget + 1;
        } else {
          high = budget - 1;
        }
      }
    }
    // 两个字段共用预算；按实际序列化后的长度收敛，避免末尾元数据被整段截断。
    let low = 0;
    let high = Math.floor(limit / 2);
    while (low <= high) {
      const budget = Math.floor((low + high) / 2);
      const candidate = render(budget, metadataBudget);
      if (candidate.length <= limit) {
        best = candidate;
        low = budget + 1;
      } else {
        high = budget - 1;
      }
    }
    if (best.length <= limit) return best;
    return fitJsonRecordWithinLimit(toolEventFallback(head, spillId, limit), limit);
  }
  let raw: string;
  try {
    raw = JSON.stringify(payload);
  } catch {
    raw = String(payload);
  }
  const clean = redactSensitiveText(raw);
  if (clean.length <= limit) {
    return clean;
  }
  return `${clean.slice(0, Math.max(0, limit - 16))}${t('errors.coreTools.toolEventTruncated')}`;
}

function toolEventFallback(head: Record<string, unknown>, spillId: unknown, limit: number): Record<string, unknown> {
  const toolName = typeof head.toolName === 'string'
    ? head.toolName.slice(0, Math.min(256, Math.max(0, Math.floor(limit / 4))))
    : head.toolName;
  const fallback: Record<string, unknown> = {
    phase: head.phase,
    stepIndex: head.stepIndex,
    toolName,
    input: '',
    output: t('errors.coreTools.toolEventTruncated'),
    isError: head.isError,
  };
  if ('errorCode' in head) fallback.errorCode = head.errorCode;
  if (typeof spillId === 'string' && spillId.trim()) fallback.spillId = spillId;
  return fallback;
}

/** 极端元数据超限时仍返回可解析 JSON；先保留回查键，再逐项放弃非必要字段。 */
function fitJsonRecordWithinLimit(record: Record<string, unknown>, limit: number): string {
  const candidate = { ...record };
  for (const key of ['errorCode', 'isError', 'stepIndex', 'phase', 'toolName', 'spillId']) {
    let raw: string;
    try {
      raw = redactSensitiveText(JSON.stringify(candidate));
    } catch {
      delete candidate[key];
      continue;
    }
    if (raw.length <= limit) return raw;
    delete candidate[key];
  }
  return limit >= 2 ? '{}' : '0';
}

/** 单个字段的限额：保留首尾各一半，中间标注省略了多少字符。 */
function boundValue(value: unknown, budget: number): unknown {
  const cap = Math.max(0, Math.floor(budget));
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (typeof text !== 'string' || text.length <= cap) return value;
  if (cap <= 40) return text.slice(0, cap);
  const half = Math.floor((cap - 40) / 2);
  return `${text.slice(0, half)}…[省略 ${text.length - half * 2} 字符]…${text.slice(-half)}`;
}

function createCliWorkbenchPort(fsPort: WorkbenchFsPort): WorkbenchPort {
  const unsupportedPty = new UnsupportedWorkbenchPort();
  return {
    readFile: (input) => fsPort.readFile(input),
    readFileRaw: (input) => fsPort.readFileRaw(input),
    writeFile: (input) => fsPort.writeFile(input),
    readTree: (input) => fsPort.readTree(input),
    getDiff: (input) => fsPort.getDiff(input),
    ptyCreate: (input) => unsupportedPty.ptyCreate(input),
    ptyWrite: (ptyId, data) => unsupportedPty.ptyWrite(ptyId, data),
    ptyResize: (ptyId, cols, rows) => unsupportedPty.ptyResize(ptyId, cols, rows),
    ptyClose: (ptyId) => unsupportedPty.ptyClose(ptyId),
    ptySubscribe: (ptyId, listener) => unsupportedPty.ptySubscribe(ptyId, listener),
  };
}

export function createRuntimeProvider(
  options: HostAppRuntimeOptions,
  bindings: RuntimeBindings,
  base: ReturnType<typeof openRuntimeStorage>,
  gate: ReturnType<typeof createRuntimeGate>,
  tools: ReturnType<typeof createRuntimeTools>,
) {
  const { env, storage, pathPolicy, clock, settingsStore, providerCredentials } = base;
  const { executionGate, fileSnapshots } = gate;
  const { toolExecutor } = tools;
  // 复用凭证库的保留命名空间，避免请求头与供应商 API Key 共用文件。
  const headerSecretId = (key: string) => `plg_provider_headers_${crypto.createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
  const credentials = base.credentialPort;
  const providerExtras = new ProviderExtrasStore(storage, options.credentialPort || options.safeStorage || !base.layout.isTestMode ? {
    getSecret: (key) => credentials.getKey(headerSecretId(key)),
    setSecret: (key, value) => credentials.setKey(headerSecretId(key), value),
    deleteSecret: (key) => credentials.deleteKey(headerSecretId(key)),
  } : null);
  const getProviderConfig = async (providerId: string) => {
    const config = storage.getProviderConfig(providerId);
    if (!config) return null;
    const customHeaders = await providerExtras.getProviderCustomHeaders(providerId);
    return { ...config, customHeaders };
  };
  // Passive quota windows are sniffed from every provider response and cached in app_state.
  // Registry-shared with the usage IPC handlers so the snapshot sees the same in-memory windows.
  const quotaService = getOrCreateQuotaService({
    storage,
    getSettings: () => settingsStore.load(),
    now: () => clock.nowMs(),
  });
  // Retention pruning is off the boot path: it may scan a large usage table.
  scheduleStartupUsageRetention(storage, () => settingsStore.load(), base.layout);

  const ptyHost =
    options.ptyHost ??
    (options.kind === 'desktop' ? new PtyHostService({ envSource: env }) : null);
  const workbenchFsPort =
    options.workbenchFsPort ??
    createWorkbenchFsPort({
      storage,
      gate: executionGate,
      policy: pathPolicy,
      snapshots: fileSnapshots,
      onFileChange: (change) => {
        // 恢复等同一次写入：变更落库失败必须上抛，由 restoreFileChange 返回明确回执；
        // 仅事件持久化与订阅广播的旁路异常已由 recordManualFileChange 内部隔离。
        if (!bindings.serviceRef) {
          throw validationError('SessionService unavailable for recording restored file change');
        }
        bindings.serviceRef.recordManualFileChange(change);
      },
    });
  const workbenchPort: WorkbenchPort = ptyHost
    ? new HostWorkbenchAdapter({
        storage,
        ptyHost,
        fsPort: workbenchFsPort,
      })
    : createCliWorkbenchPort(workbenchFsPort);

  /**
   * 会话 → 终端归属登记簿（B3-2）。
   *
   * 为什么需要它：清理会话的 Worktree 副本前**必须先关掉该会话的终端**（Windows 上
   * 进程占着目录就删不掉，强删会留下半残的工作树登记），而 PtyHostService 只按 ptyId
   * 关闭、不提供「按会话列出」。这里在创建/关闭处记账，清理时按会话反查。
   */
  const sessionPtyIds = new Map<string, Set<string>>();
  /**
   * 副本已清理的会话禁止工作台写入：目录已经不在了，再写只会得到一个悬空的
   * `workspace_root_unreachable`，用户看不出发生了什么。
   */
  const assertWorktreeWritable = (sessionId: string): void => {
    const info = parseSessionWorktreeInfo(storage.getAppState?.(sessionWorktreeStateKey(sessionId)) ?? null);
    if (info?.cleanedAt) {
      throw validationError(
        t('errors.hostStage.worktreeRemoved'),
      );
    }
  };
  const guardedWorkbenchPort: WorkbenchPort = {
    readFile: workbenchPort.readFile.bind(workbenchPort),
    readFileRaw: workbenchPort.readFileRaw.bind(workbenchPort),
    readTree: workbenchPort.readTree.bind(workbenchPort),
    getDiff: workbenchPort.getDiff.bind(workbenchPort),
    ptyWrite: workbenchPort.ptyWrite.bind(workbenchPort),
    ptyResize: workbenchPort.ptyResize.bind(workbenchPort),
    ptySubscribe: workbenchPort.ptySubscribe.bind(workbenchPort),
    ptyStartTakeover: workbenchPort.ptyStartTakeover?.bind(workbenchPort),
    ptyEndTakeover: workbenchPort.ptyEndTakeover?.bind(workbenchPort),
    writeFile: (input) => {
      assertWorktreeWritable(input.sessionId);
      return workbenchPort.writeFile(input);
    },
    ...(workbenchPort.restoreFileChange
      ? {
          restoreFileChange: (input: { sessionId: string; changeId: string }) => {
            assertWorktreeWritable(input.sessionId);
            return workbenchPort.restoreFileChange!(input);
          },
        }
      : {}),
    ptyCreate: async (input) => {
      const info = await workbenchPort.ptyCreate(input);
      const ids = sessionPtyIds.get(input.sessionId) ?? new Set<string>();
      ids.add(info.ptyId);
      sessionPtyIds.set(input.sessionId, ids);
      return info;
    },
    ptyClose: async (ptyId) => {
      for (const [sessionId, ids] of sessionPtyIds) {
        if (ids.delete(ptyId) && ids.size === 0) sessionPtyIds.delete(sessionId);
      }
      await workbenchPort.ptyClose(ptyId);
    },
  };
  /**
   * 关掉某会话的全部终端与命令 shell（删副本前的第一步）。
   *
   * 失败不抛：终端已经退出/进程已死是常态，清理流程不能因为「关一个已经不存在的终端」
   * 而整体失败；真正的删除结果由后续的目录复核判定。
   */
  const closeSessionTerminals = (sessionId: string): void => {
    const ids = sessionPtyIds.get(sessionId);
    if (ids) {
      for (const ptyId of [...ids]) {
        try {
          ptyHost?.close(ptyId);
        } catch {
          // 终端已退出：忽略。
        }
      }
      sessionPtyIds.delete(sessionId);
    }
    try {
      tools.toolExecutor.closeCommandShell?.(sessionId);
    } catch {
      // 命令 shell 已关闭：忽略。
    }
  };
  const approvalPort: ApprovalPort =
    options.approvalPort ??
    (options.kind === 'desktop'
      ? {
          requestApproval(
            request: ApprovalRequest,
            signal: AbortSignal,
          ): Promise<ApprovalDecision> {
            if (!bindings.serviceRef) {
              return new FailClosedApprovalPort(
                'desktop-uninit',
                clock,
              ).requestApproval(request, signal);
            }
            return bindings.serviceRef.registerInteractiveApproval(request, { signal });
          },
        }
      : new FailClosedApprovalPort(`cli_${process.pid}`, clock));
  const authorizeNetwork = async (
    request: NetworkAuthorizationRequest,
    signal: AbortSignal,
  ): Promise<void> => {
    // 模型联网默认自动允许；用户可在设置里关闭改回每次询问。
    if (settingsStore.load().networkAutoApprove !== false) {
      return;
    }

    // 已按「供应商 + 生效面 baseUrl」持久允许：直接放行，不再每次都问（可撤销；端点变更即失效）。
    // 面级 baseUrl 让多协议面各自独立授权；缺省回退默认面。
    const grantBaseUrl =
      request.faceBaseUrl ??
      (storage.getProviderConfig(request.providerId)?.baseUrl ?? null);
    const grantKey = networkGrantKey(request.providerId, grantBaseUrl);
    if (settingsStore.load().networkAllowedProviders.includes(grantKey)) {
      return;
    }

    if (request.networkPreauthorized === true) {
      // 后台压缩不得在轮次结束后弹联网确认；权限已由 SessionRuntimeState 预检。
      throw approvalDenied(
        t('errors.hostStage.networkApprovalMissing'),
      );
    }

    if (request.sessionId !== null) {
      if (!bindings.serviceRef) {
        throw validationError(t('errors.hostStage.networkApprovalNotReady'));
      }
      const activeSession = storage.getSession(request.sessionId);
      const effectiveTurnId =
        request.turnId ?? activeSession?.activeTurnId ?? null;
      if (effectiveTurnId !== null) {
        const effectiveCallId =
          request.callId ?? `call_net_${crypto.randomUUID().slice(0, 8)}`;
        await bindings.serviceRef.requestAndAuditApproval({
          sessionId: request.sessionId,
          turnId: effectiveTurnId,
          callId: effectiveCallId,
          action: {
            toolName: 'network',
            actionType: 'network',
            command: request.endpoint,
          },
          summary: request.summary,
          consequence: request.consequence,
          sendsToModel: request.sendsExternalModelData,
          signal,
        });
        return;
      }
    }

    if (!options.networkApprover) {
      throw approvalDenied(
        t('errors.hostStage.networkApprovalMissing'),
      );
    }

    const decision = await options.networkApprover({
      providerId: request.providerId,
      baseUrl: request.endpoint,
      modelId: request.modelId || null,
      purpose:
        request.operation === 'listModels'
          ? 'list-models'
          : request.operation === 'probeProtocol'
            ? 'probe-protocol'
            : 'test-connection',
    });
    if (!decision.approved) {
      throw approvalDenied(decision.reason ?? t('errors.hostStage.networkDenied'));
    }
    if (decision.remember) {
      const current = settingsStore.load();
      if (!current.networkAllowedProviders.includes(grantKey)) {
        settingsStore.update({
          networkAllowedProviders: [...current.networkAllowedProviders, grantKey],
        });
      }
    }
  };
  const onToolEvent = async (event: DeepSeekToolEvent): Promise<void> => {
    if (!bindings.serviceRef) {
      return;
    }
    // toolCallId 在多轮/多会话 mock 或部分兼容协议中可能复用，主键必须带上 turnId 防止跨轮碰撞。
    const messageId = `msg_tool_${event.turnId}_${event.toolCallId}`;
    const toolInput = event.toolName.startsWith('mcp_')
      ? { parameterNames: Object.keys(event.input ?? {}).map((key) => redactSensitiveText(key)).slice(0, 64) }
      : event.input;
    if (event.type === 'tool-call') {
      bindings.serviceRef.recordToolMessage({
        id: messageId,
        sessionId: event.sessionId,
        turnId: event.turnId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        content: formatBoundedToolEventContent({
          phase: 'call',
          stepIndex: event.stepIndex,
          toolName: event.toolName,
          input: toolInput,
        }),
        status: 'running',
      });
      return;
    }

    bindings.serviceRef.recordToolMessage({
      id: messageId,
      sessionId: event.sessionId,
      turnId: event.turnId,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      content: formatBoundedToolEventContent({
        phase: 'result',
        stepIndex: event.stepIndex,
        toolName: event.toolName,
        input: toolInput,
        output: event.output,
        isError: event.isError,
        errorCode: event.errorCode,
        durationMs: event.durationMs,
      }),
      status: event.isError ? 'failed' : 'completed',
    });
  };
  const accountPool = new ProviderAccountPool(() => clock.nowMs());
  const cliEnv = options.kind === 'cli' && !options.credentialPort ? new EnvCredentialPort(env) : null;
  const accountStore = base.providerAccountStore;
  const genericProvider: GenericMultiProtocolProvider | null =
    options.providerPort
      ? null
      : createGenericMultiProtocolProvider({
          storage,
          getProviderConfig,
          credentials: providerCredentials,
          authorizeNetwork,
          // 传执行器对象而不是裸函数：供应商每轮要通过 getSchemas 重新求值工具清单，
          // 浏览器工具才能按「当前是否有页签」动态出现/消失（裸函数拿不到 getSchemas）。
          tools: {
            executeTool: (name, args, context) =>
              toolExecutor.executeTool(name, args, context),
            getSchemas: (schemaOptions) => toolExecutor.getSchemas(schemaOptions),
          },
          onToolEvent,
          accountPool,
          accountResolver: {
            async listActiveAccounts(id) {
              if (await cliEnv?.hasKey(id)) return [{ id: 'env' }];
              const active = await accountStore.listActiveAccounts(id);
              // 旧版 default 可由宿主映射到 deepseek。仅在没有本实例账号时采用原有解析。
              if (!active.length && (id === 'default' || base.layout.isTestMode) && await providerCredentials.getKey(id)) return [{ id: 'legacy' }];
              return active;
            },
            getAccountKey: (id, accountId) => accountId === 'env'
              ? (cliEnv?.getKey(id) ?? Promise.resolve(null))
              : accountId === 'legacy'
                ? providerCredentials.getKey(id) : accountStore.getAccountKey(id, accountId, true),
            onAccountUsage: event => accountStore.recordAccountUsage(event),
          },
          onResponse: (info) => quotaService.observeHttpResponse(info),
          spillDir: base.layout.storageDir,
          clock,
          fetch: options.fetchImpl,
        });
  bindings.genericProviderRef = genericProvider;
  // 所有供应商统一走四协议适配器（OpenAI / Responses / Anthropic / Gemini），不再维护独立私有分支。
  const providerPort: ProviderPort =
    options.providerPort ?? genericProvider!;
  const providerCapabilities: ProviderHostCapabilities | undefined =
    options.providerCapabilities ??
    (genericProvider
      ? {
          listModels: async (
            providerId?: string,
            face?: {
              protocol: ProviderProtocol;
              baseUrl: string;
              modelsUrl?: string;
              authMode?: ProviderAuthMode | null;
              requestIdentity?: ProviderRequestIdentity | null;
              apiKey?: string;
              persistCache?: boolean;
            },
          ) => {
            const targetId =
              providerId?.trim() ||
              storage.listProviderConfigs()[0]?.id ||
              '';
            if (!targetId) {
              return [];
            }
            return genericProvider.listModels({
              providerId: targetId,
              ...(face
                ? {
                    protocol: face.protocol,
                    baseUrl: face.baseUrl,
                    modelsUrl: face.modelsUrl,
                    authMode: face.authMode ?? undefined,
                    requestIdentity: face.requestIdentity ?? undefined,
                    apiKey: face.apiKey,
                    persistCache: face.persistCache,
                  }
                : {}),
            });
          },
          testConnection: async ({
            providerId,
            protocol,
            baseUrl,
            modelId,
            authMode,
            requestIdentity,
            modelsUrl,
            apiKey,
            customHeaders,
            persistCache,
          }) => {
            const targetId = providerId.trim();
            const cfg = storage.getProviderConfig(targetId);
            const effectiveProtocol = protocol ?? cfg?.protocol;
            if (!effectiveProtocol) {
              return {
                ok: false,
                status: 'failed',
                message: t('errors.provider.probeMissingEndpoint', { provider: targetId }),
                latencyMs: null,
              };
            }
            return genericProvider.testConnection({
              providerId: targetId,
              protocol: effectiveProtocol,
              baseUrl: baseUrl ?? cfg?.baseUrl,
              modelId: modelId ?? cfg?.defaultModelId,
              authMode: authMode !== undefined ? authMode : (effectiveProtocol === cfg?.protocol ? cfg.authMode : undefined),
              requestIdentity: requestIdentity ?? cfg?.requestIdentity,
              modelsUrl,
              apiKey,
              customHeaders,
              persistCache,
            });
          },
          probeProtocols: (input) => genericProvider.probeProtocols(input),
        }
      : undefined);

  return {
    genericProvider, providerPort, approvalPort,
    // 交给内核的是**带守卫**的端口：副本已清理的会话在这里就被拦住，不会走到磁盘。
    workbenchPort: guardedWorkbenchPort,
    ptyHost, providerCapabilities, closeSessionTerminals,
    providerExtras, getProviderConfig, quotaService, accountPool,
    verifyProviderModels: (input: VerifyProviderModelsInput) => ProviderCatalogService.verifyProviderModels(input, {
      getProviderConfig, credentials: providerCredentials, authorizeNetwork, fetchImpl: options.fetchImpl,
    }),
  };
}

export function createRuntimeSession(
  bindings: RuntimeBindings,
  tools: ReturnType<typeof createRuntimeTools>,
  base: ReturnType<typeof openRuntimeStorage>,
  model: ReturnType<typeof createRuntimeProvider>,
  registries: ReturnType<typeof createRegistries>,
  gate: ReturnType<typeof createRuntimeGate>,
) {
  const { toolExecutor } = tools;
  const { executionGate } = gate;
  const { storage, providerCredentials, settingsStore, pathPolicy, clock } = base;
  const { providerPort, approvalPort, workbenchPort } = model;
  const { skillRegistry, ruleRegistry, hookEngine } = registries;

  const service = new SessionService({
    readSettings: () => settingsStore.load(),
    prepareTurnTools: (sessionId, signal) => toolExecutor.prepareMcpTools(sessionId, signal),
    describeTurnTools: (sessionId) => toolExecutor.describeTurnTools?.(sessionId) ?? [],
    storage,
    providerPort,
    approvalPort,
    credentialPort: providerCredentials,
    workbenchPort,
    onProviderConfigDeleted: async (deletedId) => {
      model.accountPool.clearProvider(deletedId);
      bindings.runtimeRef?.clearSyncedModels(deletedId);
      let failure: unknown;
      try {
        await base.providerAccountStore.deleteProviderAccounts(deletedId);
      } catch (error) {
        failure = error;
      }
      try {
        await model.providerExtras.deleteProviderExtras(deletedId);
      } catch (error) {
        failure ??= error;
      }
      if (failure !== undefined) throw failure;
    },
    onMainPermissionModeChanged: (mode) => {
      settingsStore.update({ lastPermissionMode: mode });
    },
    // 附件走与文件工具同一套路径守卫：Vault、应用私有目录与凭证一律拒绝。
    attachmentPolicy: {
      ...pathPolicy,
      get sensitivePaths() { return executionGate.getPathPolicy()?.sensitivePaths; },
      get deniedPaths() { return executionGate.getPathPolicy()?.deniedPaths; },
    },
    onPermanentSessionDeleted: (id, worktreeState) => {
      executionGate.clearSessionGrants(id);
      bindings.runtimeRef?.clearSessionReviews(id);
      clearSpilledToolOutputs(base.layout.storageDir, id);
      /**
       * 会话已永久删除：它的独立 Worktree 副本随之清理（B3-2）。
       *
       * 快照由 `SessionService.deleteSession` 在删行**之前**取好——存储层将来若把
       * `session:worktree:` 键纳入删除清理，这里就再也读不到元数据，副本会变成孤儿目录。
       */
      void bindings.runtimeRef
        ?.purgeSessionWorktree(id, parseSessionWorktreeInfo(worktreeState))
        .catch(() => {
          // 永久删除已经落库；副本清理失败只留磁盘残留，绝不回滚删除。
        });
    },
    skillRegistry,
    ruleRegistry,
    hookEngine,
    clock,
  });
  bindings.serviceRef = service;
  attachProviderExtrasIpc(service, {
    store: model.providerExtras, accountStore: base.providerAccountStore, verifyProviderModels: model.verifyProviderModels,
    healthOverlay: (id, accounts) => model.accountPool.status(id, accounts),
    resetAccountCooldown: (providerId, accountId) => {
      model.accountPool.reset(providerId, accountId);
      bindings.serviceRef?.clearProviderRouteCooldown(providerId);
    },
  });

  return service;
}
