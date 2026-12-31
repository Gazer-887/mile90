import type { VaultToolPorts } from '../../core/tools/vault-tools.js';
import { t } from '../../shared/i18n/index.js';
import type { ClockPort } from '../../core/clock.js';
import type { ApprovalPort, CredentialPort, ProviderPort } from '../../core/ports.js';
import type { BrowserPort } from '../../core/browser-port.js';
import type { ExternalCliToolPorts } from '../../core/tools/external-cli-tools.js';
import type { DesktopToolPorts } from '../../core/tools/desktop-tools.js';
import type { HarnessActionPort } from '../../core/tools/harness-action-tools.js';
import type { ScheduleWakeLock } from '../../core/scheduler/personal-schedule-service.js';
import type { ProviderAuthMode, ProviderProtocol, ProviderRequestIdentity } from '../../shared/contracts.js';
import type {
  CommandExecutionAvailability,
  ModelMetadata,
  ProbeProviderProtocolsInput,
  ProbeProviderProtocolsResult,
  TestProviderConnectionResult,
} from '../../shared/desktop.js';
import type { SafeStorageLike } from '../credential-desktop.js';
import type { HostDataLayout } from '../data-dir.js';
import type { PtyHostService } from '../pty-host.js';
import type { WorkbenchFsPort } from '../workbench-fs-adapter.js';

export function getDesktopCredentialBoundaryNote(): string {
  return t('errors.hostStage.desktopCredentialBoundary');
}

export function getUnisolatedCommandAvailability(): CommandExecutionAvailability {
  return {
    available: true,
    isolated: false,
    reason: t('errors.hostStage.commandBoundary'),
    capabilities: {
      processTreeTermination: true,
      blocksCrossDriveFs: false,
      blocksNetwork: false,
    },
  };
}

/**
 * 受保护 Vault 路径的**默认值：空**。
 *
 * 为什么默认必须为空：开源仓库不该把某个具体机器的私有目录写进产品默认值——
 * 那既是隐私泄漏（暴露了作者自己的目录布局），也让别的用户装上就多一条
 * 自己根本不存在的受保护路径。需要保护的用户通过 `JIUSHILILU_VAULT_PATHS`
 * 环境变量或显式参数配置，两条覆写通道都保留。
 */
export const DEFAULT_PROTECTED_VAULT_PATHS = [] as const;

export interface NetworkConnectionApprovalRequest {
  providerId: string;
  baseUrl: string | null;
  modelId: string | null;
  purpose: 'test-connection' | 'list-models' | 'probe-protocol';
}

export type NetworkConnectionApprover = (
  request: NetworkConnectionApprovalRequest,
) => Promise<{ approved: boolean; reason?: string; remember?: boolean }>;

export interface ProviderHostCapabilities {
  listModels(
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
  ): Promise<ModelMetadata[]>;
  testConnection(input: {
    providerId: string;
    protocol?: ProviderProtocol;
    baseUrl?: string;
    modelId?: string;
    authMode?: ProviderAuthMode | null;
    requestIdentity?: ProviderRequestIdentity | null;
    modelsUrl?: string;
    apiKey?: string;
    customHeaders?: Record<string, string>;
    persistCache?: boolean;
  }): Promise<{
    ok: boolean;
    status?: TestProviderConnectionResult['status'];
    message: string;
    latencyMs: number | null;
    models?: ModelMetadata[];
  }>;
  probeProtocols(
    input: ProbeProviderProtocolsInput,
  ): Promise<ProbeProviderProtocolsResult>;
}

export interface HostAppRuntimeOptions {
  kind: 'desktop' | 'cli';
  appVersion?: string;
  electronVersion?: string | null;
  chromeVersion?: string | null;
  explicitDataDir?: string;
  /** S04：由调用方（如 CLI）预先单次解析好的数据目录布局，避免与写租约检查二次解析发生漂移。 */
  preResolvedLayout?: HostDataLayout;
  /**
   * 内置插件根目录（随产品分发，默认不预装）。
   */
  builtinPluginsDir?: string | null;
  /**
   * 官方可选装插件根目录（随安装包 `resources/official-plugins` 分发，或开发态仓库 `plugins/`）。
   */
  officialPluginsDir?: string | null;
  /** 宿主注入的系统回收站能力（Electron shell.trashItem）；CLI 环境可不传。 */
  trashPath?: (absPath: string) => Promise<void>;
  /**
   * 宿主不可触碰的受保护根（应用数据、存储、数据库、凭证、日志、配置等）。
   * 桌面端由 `desktop-lifecycle` 从解析后的布局注入，供高危内置插件扫描/清理时跳过。
   */
  protectedRoots?: string[];
  localConfigPath?: string;
  env?: NodeJS.ProcessEnv;
  testMode?: boolean;
  workspaceRoots?: readonly string[];
  vaultPaths?: readonly string[];
  safeStorage?: SafeStorageLike;
  credentialPort?: CredentialPort;
  providerPort?: ProviderPort;
  providerCapabilities?: ProviderHostCapabilities;
  fetchImpl?: typeof globalThis.fetch;
  scheduleWakeLock?: ScheduleWakeLock;
  approvalPort?: ApprovalPort;
  allowAutoEdit?: boolean;
  networkApprover?: NetworkConnectionApprover;
  workbenchFsPort?: WorkbenchFsPort;
  ptyHost?: PtyHostService;
  /**
   * 内置浏览器端口（桌面主进程注入 BrowserService）。CLI 与测试不传，浏览器工具不暴露。
   * 传工厂是为了让宿主运行时在工具执行器之后才创建浏览器服务时仍能晚绑定。
   */
  browserPort?: BrowserPort | (() => BrowserPort);
  externalCliPort?: ExternalCliToolPorts | (() => ExternalCliToolPorts | null);
  vaultPort?: VaultToolPorts | (() => VaultToolPorts | null);
  desktopAutomationPort?: DesktopToolPorts | (() => DesktopToolPorts | null);
  /** 桌面内联层 Harness V2 受控呈现与广播端口（晚绑定工厂，CLI 缺省时安全降级 desktop_only）。 */
  harnessPort?: HarnessActionPort | (() => HarnessActionPort | null);
  clock?: ClockPort;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：local-config 内核钉住后、首写目录/开库前触发以验证并发改名阻塞。 */
  testOnPinnedLocalConfigBeforeWrite?: () => void;
}

/** S29：复用 SQLite v21 现有 app_state 键值表镜像持久化新会话草稿，不改动数据库 schema。 */
export const NEW_SESSION_DRAFT_STATE_KEY = 'ui:newSessionDraft';
