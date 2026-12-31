import { approvalDenied, validationError } from '../../core/errors.js';
import fs from 'node:fs';
import path from 'node:path';
import { createGenericMultiProtocolProvider, type NetworkAuthorizationRequest } from '../../core/provider/index.js';
import type { StoredProviderConfig } from '../../core/provider/types.js';
import { CodeReviewService, createReviewToolFilter, type ReviewProviderFactory } from '../../core/review/review-service.js';
import { createToolExecutor } from '../../core/tools/executor.js';
import { disabledToolNames, resolveToolCapabilityPrefs } from '../../shared/tool-capabilities.js';
import { networkGrantKey } from '../../shared/desktop.js';
import { t } from '../../shared/i18n/index.js';
import { attachReviewIpcToService, type DesktopReviewActions } from '../ipc/service-attachments.js';
import { collectReviewGitDiff, getReviewGitContext } from '../review-git.js';
import type { HostAppRuntimeOptions } from './runtime-options.js';
import type { openRuntimeStorage } from './runtime-bootstrap.js';
import type { RuntimeBindings } from './runtime-bootstrap.js';
import type { createRuntimeTools } from './tool-runtime-wiring.js';

export interface ReviewRuntime {
  reviewService: CodeReviewService;
  reviewIpc: DesktopReviewActions;
}

/**
 * 审查拥有独立 provider 与工具适配器；不接主会话事件、审批卡或轮次租约。
 * 唯一共享边界是持久化报告、辅助用量与既有设置/网络授权。
 */
export function createReviewRuntime(
  options: HostAppRuntimeOptions,
  bindings: RuntimeBindings,
  base: ReturnType<typeof openRuntimeStorage>,
  tools: ReturnType<typeof createRuntimeTools>,
  providerConfigReader?: { getProviderConfig?: (providerId: string) => Promise<StoredProviderConfig | null> },
): ReviewRuntime {
  const { storage, settingsStore, providerCredentials, clock, layout } = base;
  const authorizeNetwork = async (request: NetworkAuthorizationRequest, signal: AbortSignal): Promise<void> => {
    if (signal.aborted) throw new DOMException('Review cancelled', 'AbortError');
    const settings = settingsStore.load();
    if (settings.networkAutoApprove !== false) return;
    const grantBaseUrl = request.faceBaseUrl ?? storage.getProviderConfig(request.providerId)?.baseUrl ?? null;
    if (settings.networkAllowedProviders.includes(networkGrantKey(request.providerId, grantBaseUrl))) return;
    if (!options.networkApprover) {
      throw approvalDenied(t('errors.hostStage.networkApprovalMissing'));
    }
    const decision = await options.networkApprover({
      providerId: request.providerId,
      baseUrl: request.endpoint,
      modelId: request.modelId || null,
      purpose: 'test-connection',
    });
    if (signal.aborted) throw new DOMException('Review cancelled', 'AbortError');
    if (!decision.approved) throw approvalDenied(decision.reason ?? t('errors.hostStage.networkDenied'));
    if (decision.remember) {
      const current = settingsStore.load();
      if (!current.networkAllowedProviders.includes(networkGrantKey(request.providerId, grantBaseUrl))) {
        settingsStore.update({
          networkAllowedProviders: [...current.networkAllowedProviders, networkGrantKey(request.providerId, grantBaseUrl)],
        });
      }
    }
  };

  const providerFactory: ReviewProviderFactory = {
    create: ({ workspaceRoot }) => {
      if (options.providerPort) return options.providerPort;
      return {
        name: 'code-review',
        async *streamTurn(request, signal) {
          signal.throwIfAborted();
          const spillDir = fs.mkdtempSync(path.join(layout.storageDir, 'review-output-'));
          try {
            const readExecutor = createToolExecutor({
              spillDir,
              clock,
              policy: tools.toolExecutor.gate.getPathPolicy(),
              omitTools: () => disabledToolNames(resolveToolCapabilityPrefs(settingsStore.load().toolCapabilities)),
              service: {
                storage: {
                  getSession: (id) => {
                    const session = id === request.sessionId ? storage.getSession(id) : null;
                    return session && !session.deletedAt && session.workspaceRoot === workspaceRoot
                      ? { ...session, permissionMode: 'readOnly' } : null;
                  },
                  listFileChanges: () => [],
                },
                requestAndAuditApproval: async () => { throw validationError('The review path is not an ordinary workspace path.'); },
                recordFileChange: () => { throw validationError('Code review cannot write files.'); },
              },
            });
            const provider = createGenericMultiProtocolProvider({
              storage, credentials: providerCredentials, authorizeNetwork, clock, fetch: options.fetchImpl, spillDir,
              getProviderConfig: providerConfigReader?.getProviderConfig,
              tools: createReviewToolFilter(readExecutor, workspaceRoot),
            });
            yield* provider.streamTurn(request, signal);
          } finally {
            fs.rmSync(spillDir, { recursive: true, force: true });
          }
        },
      };
    },
  };

  const reviewService = new CodeReviewService({
    storage: {
      getAppState: (key) => storage.getAppState(key),
      setAppState: (key, value) => storage.setAppState(key, value),
    },
    diffCollector: { collect: collectReviewGitDiff },
    providerFactory,
    recordAuxiliaryUsage: (raw) => {
      bindings.serviceRef?.recordAuxiliaryUsage(raw);
    },
    clock,
  });

  const reviewIpc: DesktopReviewActions = {
    service: reviewService,
    getSession: (sessionId) => bindings.serviceRef?.getSession(sessionId) ?? storage.getSession(sessionId),
    getSettings: () => settingsStore.load(),
    getGitContext: getReviewGitContext,
    collectGitDiff: collectReviewGitDiff,
  };
  if (bindings.serviceRef) attachReviewIpcToService(bindings.serviceRef, reviewIpc);
  return { reviewService, reviewIpc };
}
