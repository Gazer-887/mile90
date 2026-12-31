import type { JsonValue, ProviderConfigPublic } from '../../shared/contracts.js';
import type { CompleteOnceRequest, ProviderTurnRequest } from '../ports.js';
import type { ToolName, ToolSchemaDefinition } from '../tools/schemas.js';

export type LoopContinuation = 'continue' | 'unlimited' | 'stop';

export interface LoopTurnRequest extends ProviderTurnRequest {
  maxToolSteps?: number;
  toolStepBudget?: { completed: number; pauseAt?: number };
  confirmLoopContinue?: (reason: string) => Promise<LoopContinuation>;
  prunedToolOutputs?: Map<string, string>;
  toolOutputSteps?: Map<string, { step: number; signature?: string }>;
  checkpointTools?: Array<{
    index: number;
    id: string;
    name: string;
    step: number;
    signature?: string;
  }>;
}

export const TOOL_LOOP_PAUSED = 'tool-loop-paused';
export const DEEPSEEK_DEFAULT_MAX_TOOL_OUTPUT_CHARS = 65_536;
export const DEEPSEEK_DEFAULT_LIST_MODELS_TIMEOUT_MS = 30_000;

export type DeepSeekToolName = ToolName;

export type DeepSeekToolSchemaDefinition = ToolSchemaDefinition;

export interface NetworkAuthorizationRequest {
  sessionId: string | null;
  turnId: string | null;
  callId: string | null;
  providerId: string;
  modelId: string;
  endpoint: string;
  /** 生效协议面的 baseUrl：多面供应商按面独立授权（同面内共享，不跨面放行）。 */
  faceBaseUrl?: string;
  operation:
    | 'streamTurn'
    | 'listModels'
    | 'probeProtocol'
    | NonNullable<CompleteOnceRequest['operation']>;
  sendsExternalModelData: boolean;
  messageCount: number;
  workspaceRoot: string;
  summary: string;
  consequence: string;
  /** 调用方已按持久授权边界预检；宿主只放行当前仍有效的授权，严禁弹确认框。 */
  networkPreauthorized?: boolean;
}

export type NetworkAuthorizer = (
  request: NetworkAuthorizationRequest,
  signal: AbortSignal,
) => Promise<void>;

export interface ToolExecutorContext {
  sessionId: string;
  turnId: string;
  callId: string;
  signal: AbortSignal;
}

export type ToolExecutorFn = (
  name: DeepSeekToolName,
  args: Record<string, unknown>,
  context: ToolExecutorContext,
) => Promise<unknown>;

export interface ToolExecutorLike {
  executeTool: (
    name: DeepSeekToolName,
    args: Record<string, unknown>,
    context: {
      sessionId: string;
      turnId: string;
      callId: string;
      signal?: AbortSignal;
    },
  ) => Promise<JsonValue>;
  /**
   * 本轮工具清单。
   *
   * **必须能把 sessionId 传下去**：宿主的工具执行器是全应用共享的一个实例，而
   * 「这份清单是给谁的」只有调用方知道。团队工具的角色裁剪（协调员全量 / 执行员受限 /
   * 复核员只读 / 叙述者只读板）与成员写地板都按 sessionId 解析成员身份，
   * 不传就等于永远拿不到团队工具、也剥不掉只读角色的写工具——一层防线直接失效。
   */
  getSchemas?: (options?: {
    includeUnsupported?: boolean;
    sessionId?: string | null;
  }) => readonly ToolSchemaDefinition[];
}

export type ToolExecutorInput = ToolExecutorFn | ToolExecutorLike;

export type DeepSeekToolEvent =
  | {
      type: 'tool-call';
      sessionId: string;
      turnId: string;
      callId: string;
      stepIndex: number;
      toolCallId: string;
      toolName: DeepSeekToolName | (string & {});
      input: Record<string, unknown>;
    }
  | {
      type: 'tool-result';
      sessionId: string;
      turnId: string;
      callId: string;
      stepIndex: number;
      toolCallId: string;
      toolName: DeepSeekToolName | (string & {});
      input: Record<string, unknown>;
      output: unknown;
      isError: boolean;
      errorCode: string | null;
      durationMs: number;
    };

export type StoredProviderConfig = Omit<ProviderConfigPublic, 'hasApiKey'>;

export type ProviderAccountUsageEvent = {
  providerId: string;
  accountId: string;
  status: 'completed' | 'failed' | 'stopped';
  totalTokens: number;
  createdAt: string;
};

export interface ProviderAccountResolver {
  listActiveAccounts(providerId: string): Promise<Array<{ id: string; label?: string; priority?: number }>>;
  getAccountKey(providerId: string, accountId: string): Promise<string | null>;
  onAccountUsage?(event: ProviderAccountUsageEvent): void;
}

export type ProviderResponseObserver = (info: {
  accountId?: string | null;
  providerId: string;
  modelId: string;
  status: number;
  headers: Headers;
  nowMs: number;
}) => void;
