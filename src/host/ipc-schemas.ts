import { MAX_MARKDOWN_IMAGE_BYTES, MAX_PTY_WRITE_BYTES } from '../shared/contracts/workbench.js';
import { z } from 'zod';
import { CoreError, isCoreError, toErrorInfo } from '../core/errors.js';
import { validateCustomHeaders } from '../core/provider/config.js';
import { PROVIDER_ICON_MAX_BYTES, validateCustomIcon } from './runtime/provider-extras-store.js';
import { redactSensitiveText as redactCoreSensitiveText } from '../core/security/redactor.js';
import type { ErrorInfo } from '../shared/contracts.js';
import { t } from '../shared/i18n/index.js';
import { isDesktopSessionId } from '../shared/desktop-session-action.js';
import {
  AUTOMATIC_TEAM_TITLE,
  HANDOFF_STATES,
  HOOK_EVENTS,
  MEMORY_LAYERS,
  MEMORY_STATUSES,
  PERMISSION_MODES,
  SCRATCHPAD_COLORS,
  POLISH_ACTIONS,
  SESSION_KINDS,
  SUBAGENT_RELATION_MODES,
  SUBAGENT_SCOPES,
  TEAM_MEMBER_ROLES,
  TEAM_MESSAGE_TEXT_MAX,
  TEAM_WORKSPACE_MODES,
  USER_PROFILE_CATEGORIES,
  WORK_MODES,
} from '../shared/contracts.js';
import { appSettingsPatchSchema, localQuotaRuleSchema, usageRetentionDaysSchema } from './app-settings-schema.js';
import { WORKBENCH_TAB_KINDS } from '../shared/workbench-window.js';
import { isAllowedProviderEndpointUrl } from '../shared/provider-identity.js';

const subagentSlugSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,63}$/,
    { error: () => t('errors.ipc.subagentSlug') },
  );
const ID_MAX = 128;
const PATH_MAX = 4096;
const TEXT_MAX = 200_000;
const KEY_MAX = 4096;
const PTY_WRITE_MAX = MAX_PTY_WRITE_BYTES;
export const CLIPBOARD_TEXT_MAX = 1_048_576;

export const nonEmptyIdSchema = z
  .string()
  .trim()
  .min(1, { error: () => t('errors.ipc.requiredId') })
  .max(ID_MAX, { error: () => t('errors.ipc.idLength', { limit: ID_MAX }) });

export const boundedPathSchema = z
  .string()
  .trim()
  .min(1, { error: () => t('errors.ipc.requiredPath') })
  .max(PATH_MAX, { error: () => t('errors.ipc.pathLength', { limit: PATH_MAX }) })
  .refine((v) => !v.includes('\0'), { error: () => t('errors.ipc.pathNull') });

export const permissionModeSchema = z.enum(PERMISSION_MODES);

export { isAllowedProviderEndpointUrl };

export const safeProviderUrlSchema = z
  .string()
  .trim()
  .min(1, { error: () => t('errors.ipc.requiredEndpoint') })
  .max(1024, { error: () => t('errors.ipc.endpointLength') })
  .refine(
    isAllowedProviderEndpointUrl,
    { error: () => t('errors.ipc.endpointScheme') },
  );

/** 协议面地址：在通用安全校验上再拒绝查询参数与 # 片段（拼接请求路径会失效）。 */
export const providerFaceUrlSchema = safeProviderUrlSchema.refine((value) => {
  try {
    const parsed = new URL(value.trim());
    return parsed.search === '' && parsed.hash === '';
  } catch {
    return false;
  }
}, { error: () => t('errors.ipc.endpointQuery') });

export const providerConfigIdSchema = nonEmptyIdSchema.regex(
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
  { error: () => t('errors.ipc.providerId') },
);

export const providerProtocolSchema = z.enum([
  'openai-compatible',
  'openai-responses',
  'anthropic',
  'gemini',
]);

export const providerAuthModeSchema = z.enum(['bearer', 'x-api-key', 'x-goog-api-key']);

type ProviderAuthInput = {
  protocol?: z.infer<typeof providerProtocolSchema>;
  authMode?: z.infer<typeof providerAuthModeSchema> | null;
};

function refineProviderAuth({ protocol, authMode }: ProviderAuthInput, ctx: z.RefinementCtx): void {
  if (!protocol || !authMode || authMode === 'bearer') return;
  if (protocol === 'anthropic' && authMode === 'x-api-key') return;
  if (protocol === 'gemini' && authMode === 'x-goog-api-key') return;
  ctx.addIssue({
    code: 'custom',
    path: ['authMode'],
    message: protocol === 'openai-compatible' || protocol === 'openai-responses'
      ? t('errors.ipc.providerBearer', { protocol })
      : protocol === 'gemini'
        ? t('settings.providerPreset.error.geminiAuthOnly')
        : t('settings.providerPreset.error.anthropicAuth'),
  });
}

const providerFaceFields = z
  .object({
    protocol: providerProtocolSchema,
    baseUrl: providerFaceUrlSchema,
    modelsUrl: providerFaceUrlSchema.nullable().optional(),
    authMode: providerAuthModeSchema.nullable().optional(),
    pathMode: z.enum(['versioned', 'as-is']).nullable().optional(),
  })
  .strict();

export const providerFaceSchema = providerFaceFields.superRefine(refineProviderAuth);

export const modelProtocolAssignmentSchema = z
  .object({
    defaultProtocol: providerProtocolSchema,
    alsoProtocols: z.array(providerProtocolSchema).max(4).optional(),
  })
  .strict();

export const providerRequestIdentitySchema = z.enum([
  'default',
  'self-ua',
  'opencode-v1',
]);

const modelOptionPositiveIntSchema = z
  .number()
  .int({ error: () => t('errors.ipc.integer') })
  .positive({ error: () => t('errors.ipc.positive') })
  .max(Number.MAX_SAFE_INTEGER, { error: () => t('errors.ipc.safeInteger') });

export const modelOptionOverridesSchema = z
  .object({
    contextWindow: modelOptionPositiveIntSchema.nullable().optional(),
    maxOutputTokens: modelOptionPositiveIntSchema.nullable().optional(),
    inputModalities: z
      .array(z.enum(['text', 'image', 'video', 'audio', 'pdf']))
      .max(5)
      .nullable()
      .optional(),
    capabilities: z
      .object({
        toolCall: z.boolean().optional(),
        jsonSchemaOutput: z.boolean().optional(),
        nativeWebSearch: z.boolean().optional(),
        midConversationSystem: z.boolean().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    reasoningLevels: z
      .array(z.string().trim().min(1, { error: () => t('errors.ipc.requiredEffort') }).max(128, { error: () => t('errors.ipc.effortLength') }))
      .max(64, { error: () => t('errors.ipc.effortCount') })
      .nullable()
      .optional()
      .refine(
        (levels) => levels == null || new Set(levels).size === levels.length,
        { error: () => t('errors.ipc.effortDuplicate') },
      ),
    // A 批仅做长度/结构校验；CEL 语义校验（受限语法、可求值）在高级配置 UI 保存前
    // 与核心注入时由运行库真实执行，非法映射会被拒绝并报错，不会静默落盘生效。
    reasoningMap: z.string().max(16384, { error: () => t('errors.ipc.expressionLength') }).nullable().optional(),
    maxOutputTokensMap: z.string().max(16384, { error: () => t('errors.ipc.expressionLength') }).nullable().optional(),
  })
  .strict();

export const modelOptionConfigSchema = z
  .object({
    smart: z.boolean(),
    overrides: modelOptionOverridesSchema,
  })
  .strict();

export const modelOptionsSchema = z
  .record(z.string().trim().min(1).max(128), modelOptionConfigSchema)
  .refine((options) => Object.keys(options).length <= 200, { error: () => t('errors.ipc.modelOptionsCount') });

export const createProjectInputSchema = z
  .object({
    name: z.string().trim().min(1, { error: () => t('errors.ipc.requiredProject') }).max(128),
    rootPath: boundedPathSchema,
  })
  .strict();

export const selectProjectInputSchema = z
  .object({
    projectId: nonEmptyIdSchema.nullable(),
  })
  .strict();

export const listSessionsInputSchema = z
  .object({
    projectId: nonEmptyIdSchema.nullable().optional(),
  })
  .strict()
  .optional();

export const sessionKindSchema = z.enum(SESSION_KINDS);

/**
 * 桌面端可主动创建的会话类型。
 *
 * 为什么把 `member` 挡在外面（verifier P2-b）：成员会话由团队内核
 * （`TeamService.addMember`）连同花名册、brief、副本路径一起建，绕开这条路直接建 member
 * 只会得到一个没有队籍、没人管、也不会被巡检收敛的孤儿会话。IPC 是渲染层入口，
 * 不该成为内核不变量的绕过口。
 */
const creatableSessionKindSchema = z.enum(['main', 'side']);

export const createSessionInputSchema = z
  .object({
    projectId: nonEmptyIdSchema.nullable().optional(),
    title: z.string().trim().max(256).optional(),
    workspaceRoot: boundedPathSchema,
    permissionMode: permissionModeSchema.optional(),
    // 新建会话页选中的工作模式随创建落库（D3）；旧调用方不传时按 chat。
    workMode: z.enum(WORK_MODES).optional(),
    kind: creatableSessionKindSchema.optional(),
    parentSessionId: nonEmptyIdSchema.nullable().optional(),
    providerId: z.string().trim().min(1).max(64).nullable().optional(),
    modelId: z.string().trim().min(1).max(128).nullable().optional(),
    routeGroupId: nonEmptyIdSchema.nullable().optional(),
    orchestratorEnabled: z.boolean().optional(),
    orchestratorPhase: z.enum(['plan', 'execute']).optional(),
  })
  .strict()
  .refine(
    (input) => (input.kind === 'side') === (input.parentSessionId != null),
    { error: () => t('errors.ipc.sideSessionParent') },
  )
  .refine(
    (input) => input.orchestratorPhase === undefined || input.orchestratorEnabled === true,
    { error: () => t('errors.ipc.initialPhase') },
  );

/** /btw 派生自主会话的已完成前缀。 */
export const createSideSessionInputSchema = z
  .object({
    parentSessionId: nonEmptyIdSchema,
    title: z.string().trim().max(256).optional(),
    atMessageId: nonEmptyIdSchema.optional(),
    question: z.string().trim().min(1).max(200_000).optional(),
    routeGroupId: nonEmptyIdSchema.nullable().optional(),
    providerId: nonEmptyIdSchema.nullable().optional(),
    modelId: z.string().trim().min(1).max(256).nullable().optional(),
  })
  .strict();

export const listSideSessionsInputSchema = z
  .object({
    parentSessionId: nonEmptyIdSchema,
  })
  .strict();

export const sessionIdInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
  })
  .strict();

export const retryCommandDirectInputSchema = z.object({
  sessionId: nonEmptyIdSchema,
  messageId: nonEmptyIdSchema,
}).strict();

/** 透视镜屏蔽开关：键名只允许可屏蔽的三类，细节由内核 CONTEXT_BLOCKABLE_KEY 再校验一次。 */
export const setContextBlockInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    key: z.string().min(1).max(260).regex(/^(?:memory\.static|memory\.tail|rule\.dynamic:\P{Cc}{1,240})$/u, { error: () => t('errors.ipc.blockedContext') }),
    blocked: z.boolean(),
  })
  .strict();

// ---------------------------------------------------------------- 会话组织（v14）

export const renameSessionInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    title: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredSessionTitle') })
      .max(200, { error: () => t('errors.ipc.sessionTitleLength') }),
  })
  .strict();

export const setSessionArchivedInputSchema = z
  .object({ sessionId: nonEmptyIdSchema, archived: z.boolean() })
  .strict();

export const batchSetSessionArchivedInputSchema = z
  .object({
    sessionIds: z.array(nonEmptyIdSchema).min(1).max(200),
    archived: z.boolean(),
    skipPinned: z.boolean().optional(),
    undoToken: z.string().min(1).max(128).optional(),
  })
  .strict();

export const setSessionPinnedInputSchema = z
  .object({ sessionId: nonEmptyIdSchema, pinned: z.boolean() })
  .strict();

export const setSessionStarredInputSchema = z
  .object({ sessionId: nonEmptyIdSchema, starred: z.boolean() })
  .strict();

export const moveSessionToSectionInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    sectionId: nonEmptyIdSchema.nullable(),
  })
  .strict();

export const deleteSessionInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    // 默认软删；只有明确 true 才永久删除（级联子表）
    permanent: z.boolean().optional(),
  })
  .strict();

export const batchSoftDeleteSessionsInputSchema = z
  .object({
    sessionIds: z.array(nonEmptyIdSchema).min(1).max(200),
  })
  .strict();

export const batchRestoreSessionsInputSchema = z
  .object({
    sessionIds: z.array(nonEmptyIdSchema).min(1).max(200),
    undoToken: z.string().min(1).max(128).optional(),
  })
  .strict();

export const batchPurgeSessionsInputSchema = z
  .object({
    sessionIds: z.array(nonEmptyIdSchema).min(1).max(200),
  })
  .strict();

export const restoreSessionInputSchema = z
  .object({ sessionId: nonEmptyIdSchema })
  .strict();

export const listArchivedSessionsInputSchema = z
  .object({ projectId: nonEmptyIdSchema.nullable().optional() })
  .strict()
  .optional();

/** 已删除列表与归档列表输入形状一致：都只是可选的 projectId 过滤。 */
export const listDeletedSessionsInputSchema = listArchivedSessionsInputSchema;

export const createSessionSectionInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredGroupName') })
      .max(40, { error: () => t('errors.ipc.groupNameLength') }),
    projectId: nonEmptyIdSchema.nullable().optional(),
  })
  .strict();

export const renameSessionSectionInputSchema = z
  .object({
    sectionId: nonEmptyIdSchema,
    name: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredGroupName') })
      .max(40, { error: () => t('errors.ipc.groupNameLength') }),
  })
  .strict();

export const deleteSessionSectionInputSchema = z
  .object({ sectionId: nonEmptyIdSchema })
  .strict();

export const renameProjectInputSchema = z
  .object({
    projectId: nonEmptyIdSchema,
    name: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredProjectName') })
      .max(100, { error: () => t('errors.ipc.projectNameLength') }),
  })
  .strict();

export const removeProjectInputSchema = z
  .object({ projectId: nonEmptyIdSchema })
  .strict();

export const setPermissionModeInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    mode: permissionModeSchema,
  })
  .strict();

/** 记住会话当前选中的模型（侧边对话可单独切换，不影响父会话）。 */
export const setSessionModelInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    providerId: z.string().trim().min(1).max(64).nullable(),
    modelId: z.string().trim().min(1).max(128).nullable(),
    routeGroupId: nonEmptyIdSchema.nullable().optional(),
    disableOrchestration: z.boolean().optional(),
  })
  .strict();

export const modelRouteStatusInputSchema = z.object({
  groupId: nonEmptyIdSchema,
  reset: z.boolean().optional(),
}).strict();

/** 附件声明：路径限长、只允许 image/text 两类；哈希由核心复核，这里只做形状校验。 */
export const attachmentInputSchema = z
  .object({
    id: z.string().trim().min(1).max(ID_MAX).optional(),
    path: boundedPathSchema,
    // 渲染层声明的类型只是提示；核心按魔数复核并以内容为准。
    kind: z.enum(['image', 'text', 'pdf', 'video']),
    name: z.string().trim().min(1).max(512).optional(),
    sha256: z
      .string()
      .trim()
      .regex(/^[0-9a-fA-F]{64}$/, { error: () => t('errors.ipc.attachmentSha') })
      .optional(),
  })
  .strict();

export const saveDraftInputSchema = z.union([
  z.object({
    sessionId: nonEmptyIdSchema,
    text: z.string().max(TEXT_MAX, { error: () => t('errors.ipc.draftLength', { limit: TEXT_MAX }) }),
    attachments: z.array(attachmentInputSchema).max(8).optional(),
  }).strict(),
  z.object({
    sessionId: nonEmptyIdSchema,
    attachments: z.array(attachmentInputSchema).max(8),
  }).strict(),
]);

const GOAL_OBJECTIVE_MAX = 4000;

export const sendMessageInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    // 有附件时允许空正文（图片/文本附件本身就是内容）；最终由核心统一校验。
    text: z.string().trim().max(TEXT_MAX, { error: () => t('errors.ipc.messageLength', { limit: TEXT_MAX }) }),
    routeGroupId: nonEmptyIdSchema.nullable().optional(),
    providerId: nonEmptyIdSchema.optional(),
    modelId: z.string().trim().min(1).max(128).optional(),
    thinkingMode: z.enum(['enabled', 'disabled']).optional(),
    clearDraft: z.boolean().optional(),
    reasoningEffort: z.string().trim().min(1).max(64).nullable().optional(),
    maxOutputTokens: modelOptionPositiveIntSchema.nullable().optional(),
    attachments: z.array(attachmentInputSchema).max(8, { error: () => t('errors.ipc.attachmentCount') }).optional(),
    /** queue = 会话运行中先入队，本轮结束后自动发出。 */
    sendMode: z.enum(['queue', 'inject']).optional(),
    planForTurn: z.literal(true).optional(),
    goalAfterPlan: z.literal(true).optional(),
    modeIntent: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('plan'), objective: z.string().trim().min(1).max(GOAL_OBJECTIVE_MAX).optional() }).strict(),
      z.object({ mode: z.literal('goal'), objective: z.string().trim().min(1).max(GOAL_OBJECTIVE_MAX) }).strict(),
    ]).optional(),
    /** 首发请求标识：与组队共用同一个，发送已受理但回执丢失时重试不会重复发送。 */
    requestId: z.string().trim().min(1).max(128).optional(),
    /** 界面动作合成的内部输入：模型可见，界面不呈现为用户消息。 */
    internal: z.boolean().optional(),
    includeBtwParentProgress: z.boolean().optional(),
    forcedSkillSlugs: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
    takeoverSummary: z
      .object({
        startedAt: z.string().trim().min(1).max(64),
        endedAt: z.string().trim().min(1).max(64),
        inputs: z.array(z.string().max(1000)).max(200),
        outputTail: z.string().max(20_000),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict()
  .refine((input) => !input.goalAfterPlan || input.planForTurn)
  .refine((input) => !input.modeIntent || !input.planForTurn)
  .refine(
    (input) => input.text.length > 0 || (input.attachments?.length ?? 0) > 0,
    { error: () => t('errors.ipc.requiredMessageOrAttachment') },
  );

export const setSessionOrchestratorInputSchema = z.object({
  sessionId: nonEmptyIdSchema,
  enabled: z.boolean().optional(),
  phase: z.enum(['plan', 'execute']).optional(),
}).strict().refine(input => input.enabled !== undefined || input.phase !== undefined, { error: () => t('errors.ipc.requiredOrchestratorChange') });

export const setWorkModeInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    mode: z.enum(WORK_MODES),
  })
  .strict();

export const setSessionGoalInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    objective: z.string().trim().min(1).max(GOAL_OBJECTIVE_MAX).nullable(),
    status: z.enum(['active', 'paused', 'done']).optional(),
    // 自动续行开关与上限：不开放这两个字段，界面就永远开不了续行。
    continuation: z.boolean().optional(),
    maxRounds: z.number().int().min(1).max(100).optional(),
  })
  .strict();

/** 撤销一条排队消息：只按会话 + 消息 id 定位，不接收内容。 */
export const removeQueuedMessageInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    messageId: nonEmptyIdSchema,
  })
  .strict();

/** 取回预读：可选 claim 认领该条目，防取回期间被自动调度抢先发出。 */
export const peekQueuedMessageInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    messageId: nonEmptyIdSchema,
    claim: z.boolean().optional(),
  })
  .strict();

const MAX_IPC_JSON_BYTES = 1_048_576;
// 五分钟 16 kHz 的语音插件 PCM 数组仍可传输，其他三个入口只接收 1 MB。
const MAX_PLUGIN_ARGS_BYTES = 128 * MAX_IPC_JSON_BYTES;

function fitsIpcJson(maxBytes: number): (value: unknown) => boolean {
  return (value) => {
    let remaining = maxBytes;
    function visit(item: unknown, depth: number): boolean {
      if (remaining < 0 || depth > 32) return false;
      if (Array.isArray(item)) {
        remaining -= item.length + 2;
        return remaining >= 0 && item.every((entry) => visit(entry, depth + 1));
      }
      if (item !== null && typeof item === 'object') {
        const prototype: unknown = Object.getPrototypeOf(item);
        if (prototype !== Object.prototype && prototype !== null) return false;
        remaining -= 2;
        let keys = 0;
        for (const key in item) {
          if (!Object.hasOwn(item, key)) continue;
          remaining -= 2;
          if (++keys > 1024 || !visit(key, depth + 1) || !visit((item as Record<string, unknown>)[key], depth + 1)) return false;
        }
        return remaining >= 0;
      }
      if (typeof item === 'string') {
        if (item.length > remaining) return false;
        remaining -= Buffer.byteLength(JSON.stringify(item));
      } else {
        if (typeof item === 'bigint' || typeof item === 'symbol' || typeof item === 'function') return false;
        remaining -= typeof item === 'number' ? 26 : 5;
      }
      return remaining >= 0;
    }
    return visit(value, 0) && remaining >= 0;
  };
}

const ipcJsonLimitMessage = () => t('errors.ipc.jsonLimit');
const fitsSmallIpcJson = fitsIpcJson(MAX_IPC_JSON_BYTES);
const fitsAudioIpcJson = fitsIpcJson(MAX_PLUGIN_ARGS_BYTES);

/** GenUI 面板状态写入：只存开/关与交互态，内容由消息重放重建。 */
export const saveGenuiPanelInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    panelId: z.string().trim().min(1).max(200),
    open: z.boolean(),
    interaction: z.unknown().refine(fitsSmallIpcJson, { error: ipcJsonLimitMessage }).optional(),
  })
  .strict();

export const inspectAttachmentInputSchema = z  .object({
    sessionId: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredSessionId') })
      .max(ID_MAX)
      .nullable(),
    /**
     * 有会话时以会话自身工作区为准（核心层不采信渲染端），此处允许空串；
     * 草稿态（sessionId=null）必须给出非空工作区，否则没有路径守卫基准。
     */
    workspaceRoot: z
      .string()
      .trim()
      .max(PATH_MAX, { error: () => t('errors.ipc.pathLength', { limit: PATH_MAX }) })
      .refine((v) => !v.includes('\0'), { error: () => t('errors.ipc.pathNull') })
      .default(''),
    path: boundedPathSchema,
  })
  .strict()
  .refine(
    (input) => Boolean(input.sessionId) || input.workspaceRoot.length > 0,
    { error: () => t('main.ipcDraftAttachmentWorkspace'), path: ['workspaceRoot'] },
  );

export const polishTextInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema.nullable().optional(),
    text: z.string().trim().min(1, { error: () => t('errors.ipc.requiredPolishText') }).max(TEXT_MAX),
    action: z.enum(POLISH_ACTIONS),
    providerId: nonEmptyIdSchema.optional(),
    modelId: z.string().trim().min(1).max(128).optional(),
    requestId: nonEmptyIdSchema.optional(),
  })
  .strict();

export const cancelPolishInputSchema = z
  .object({
    requestId: nonEmptyIdSchema,
  })
  .strict();

export const pluginListInputSchema = z
  .object({
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict()
  .optional();

/** 插件启停：id 只允许小写字母/数字/连字符，并强制携带实例身份以防切换项目误操作同 ID 实例（S20）。 */
export const pluginSetEnabledInputSchema = z
  .object({
    pluginId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: () => t('errors.ipc.pluginId') }),
    enabled: z.boolean(),
    expectedScope: z.enum(['builtin', 'global', 'project']),
    expectedWorkspaceRoot: boundedPathSchema.nullable().optional(),
    expectedDir: boundedPathSchema,
  })
  .strict()
  .superRefine((input, ctx) => {
    if (
      input.expectedScope === 'project' &&
      (typeof input.expectedWorkspaceRoot !== 'string' ||
        input.expectedWorkspaceRoot.trim().length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: t('errors.ipc.pluginWorkspace'),
        path: ['expectedWorkspaceRoot'],
      });
    }
  });

/**
 * 插件能力调用。方法名只允许标识符形态；参数走 JSON 值。
 * 语音 PCM 用数字数组传（Float32 会被 JSON 抹成普通数组，接收侧再转回）。
 */
export const pluginInvokeInputSchema = z
  .object({
    pluginId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: () => t('errors.ipc.pluginId') }),
    method: z.string().trim().regex(/^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/, { error: () => t('errors.ipc.pluginMethod') }),
    args: z.unknown().optional(),
  })
  .strict()
  .refine(({ method, args }) => (method === 'transcribePcm' ? fitsAudioIpcJson : fitsSmallIpcJson)(args), {
    path: ['args'], error: ipcJsonLimitMessage,
  });

export const pluginSetTrustInputSchema = z
  .object({
    pluginId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: () => t('errors.ipc.pluginId') }),
    contentSha256: z.string().trim().regex(/^[0-9a-f]{64}$/i, { error: () => t('errors.ipc.sha256') }),
    trusted: z.boolean(),
  })
  .strict();

export const pluginGetConfigInputSchema = z
  .object({
    pluginId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: () => t('errors.ipc.pluginId') }),
  })
  .strict();

export const pluginSaveConfigInputSchema = z
  .object({
    pluginId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: () => t('errors.ipc.pluginId') }),
    values: z.unknown().refine(fitsSmallIpcJson, { error: ipcJsonLimitMessage }).pipe(z.record(z.string().min(1).max(64), z.unknown())),
  })
  .strict();

export const pluginSetRevokedInputSchema = z
  .object({
    sha256: z.string().trim().regex(/^[0-9a-f]{64}$/i, { error: () => t('errors.ipc.sha256') }).or(z.literal('')),
    pluginId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: () => t('errors.ipc.pluginId') }).optional(),
    scope: z.enum(['version', 'plugin']).optional(),
    reason: z.string().trim().max(240).optional(),
    revoked: z.boolean(),
  })
  .strict()
  .refine(
    (v) => (v.scope === 'plugin' ? Boolean(v.pluginId) : /^[0-9a-f]{64}$/i.test(v.sha256)),
    { error: () => t('errors.ipc.pluginRevocation') },
  );

export const pluginPackExportInputSchema = z
  .object({
    pluginId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: () => t('errors.ipc.pluginId') }),
    outputPath: boundedPathSchema,
    sign: z.boolean().optional(),
  })
  .strict();

export const pluginPackInspectInputSchema = z
  .object({
    packPath: boundedPathSchema,
  })
  .strict();

/** S01（P0-01）：强制一次性消费 previewToken 绑定快照，禁止仅凭 packPath 重读磁盘安装。 */
export const pluginPackInstallInputSchema = z
  .object({
    packPath: boundedPathSchema.optional(),
    previewToken: z.string().trim().min(16, { error: () => t('errors.ipc.pluginPreviewToken') }).max(128),
    trustCapability: z.boolean().optional(),
    trustBundleHooksMcp: z.boolean().optional(),
    enableAfterInstall: z.boolean().optional(),
  })
  .strict();

export const pluginUninstallInputSchema = z
  .object({
    pluginId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: () => t('errors.ipc.pluginId') }),
    removeData: z.boolean().optional(),
  })
  .strict();

export const pluginSigningTrustSignerInputSchema = z
  .object({
    publicKeyPem: z.string().trim().min(1).max(4096).optional(),
    keyId: z.string().trim().regex(/^[0-9a-f]{16}$/i, { error: () => t('errors.ipc.keyId') }).optional(),
    label: z.string().trim().min(1).max(80).optional(),
    trusted: z.boolean(),
  })
  .strict();

export const pluginMarketAddSourceInputSchema = z
  .object({
    dirPath: boundedPathSchema,
    name: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export const pluginMarketRemoveSourceInputSchema = z
  .object({
    sourceId: nonEmptyIdSchema,
  })
  .strict();

export const pluginPickExportPathInputSchema = z
  .object({
    defaultFileName: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .optional();

export const resumeSessionInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    text: z.string().max(TEXT_MAX).optional(),
    providerId: nonEmptyIdSchema.optional(),
    modelId: z.string().trim().min(1).max(128).optional(),
    thinkingMode: z.enum(['enabled', 'disabled']).optional(),
    reasoningEffort: z.string().trim().min(1).max(64).nullable().optional(),
    maxOutputTokens: modelOptionPositiveIntSchema.nullable().optional(),
  })
  .strict();

export const submitApprovalInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    approvalId: nonEmptyIdSchema,
    decision: z.enum(['approved', 'denied']),
    reason: z.string().max(1024).nullable().optional(),
    grantScope: z.enum(['once', 'session', 'permanent']).optional(),
  })
  .strict();

const sessionGrantPathSchema = z.string().min(1).max(4096);

export const sessionGrantInputSchema = z.object({
  sessionId: nonEmptyIdSchema,
  targetPath: sessionGrantPathSchema,
  access: z.enum(['ro', 'rw']),
}).strict();

export const sessionRevokeGrantInputSchema = z.object({
  sessionId: nonEmptyIdSchema,
  root: sessionGrantPathSchema,
  inheritedFrom: nonEmptyIdSchema.nullish(),
  commandPrefix: z.enum(['git', 'npm test']).optional(),
}).strict();

export const inspectExternalPathsInputSchema = z.object({
  sessionId: nonEmptyIdSchema,
  paths: z.array(sessionGrantPathSchema).max(5),
}).strict();

const customHeadersSchema = z.record(z.string(), z.string()).refine((headers) => {
  try {
    validateCustomHeaders(headers);
    return true;
  } catch {
    return false;
  }
}, 'Invalid custom provider headers');

const customIconSchema = z.object({
  kind: z.enum(['builtin', 'data-url', 'favicon']),
  value: z.string().max(PROVIDER_ICON_MAX_BYTES),
}).strict().refine((icon) => {
  try {
    validateCustomIcon(icon);
    return true;
  } catch {
    return false;
  }
}, 'Invalid provider icon');

export const saveProviderConfigInputSchema = z
  .object({
    createNew: z.boolean().optional(),
    id: providerConfigIdSchema,
    name: z.string().trim().min(1, { error: () => t('errors.ipc.requiredProviderName') }).max(128),
    protocol: providerProtocolSchema,
    baseUrl: safeProviderUrlSchema,
    faces: z.array(providerFaceSchema).min(1, { error: () => t('errors.ipc.requiredProviderFace') }).max(8).optional(),
    defaultModelId: z.string().trim().min(1, { error: () => t('errors.ipc.requiredDefaultModel') }).max(128),
    authMode: providerAuthModeSchema.nullable().optional(),
    requestIdentity: providerRequestIdentitySchema.nullable().optional(),
    presetId: z.string().trim().min(1).max(64).nullable().optional(),
    models: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
    modelProtocols: z
      .record(z.string().trim().min(1).max(128), modelProtocolAssignmentSchema)
      .optional(),
    modelOptions: modelOptionsSchema.optional(),
    customHeaders: customHeadersSchema.optional(),
    customIcon: customIconSchema.nullish(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.faces) {
      const protocols = val.faces.map((face) => face.protocol);
      if (new Set(protocols).size !== protocols.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['faces'],
          message: t('errors.ipc.providerFaceDuplicate'),
        });
      }
      const first = val.faces[0];
      const norm = (u: string) => u.trim().replace(/\/+$/, '');
      if (first && (first.protocol !== val.protocol || norm(first.baseUrl) !== norm(val.baseUrl))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['faces'],
          message: t('errors.ipc.providerFaceDefault'),
        });
      }
    }
    refineProviderAuth(val, ctx);
  });

export const providerAccountIdSchema = z.string().min(1).max(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);
const accountProviderId = providerAccountIdSchema.refine(id =>
  !id.includes('..') && !/^(?:plg_|plgsig_|firecrawl_api_key$|web_firecrawl$)/i.test(id));
const accountKey = z.string().trim().min(1).max(KEY_MAX);
export const providerAccountListInputSchema = z.object({ providerId: accountProviderId }).strict();
export const resetProviderAccountCooldownInputSchema = providerAccountListInputSchema.extend({
  accountId: providerAccountIdSchema.optional(),
}).strict();
export const saveProviderAccountInputSchema = resetProviderAccountCooldownInputSchema.extend({
  label: z.string().trim().min(1).max(64),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(999).optional(),
  apiKey: accountKey.optional(),
}).strict();
export const deleteProviderAccountInputSchema = providerAccountListInputSchema.extend({
  accountId: providerAccountIdSchema,
}).strict();
export const setProviderAccountKeyInputSchema = deleteProviderAccountInputSchema.extend({
  apiKey: accountKey,
}).strict();

export const providerIdInputSchema = z
  .object({
    providerId: nonEmptyIdSchema,
  })
  .strict();

export const optionalProviderIdInputSchema = z
  .object({
    providerId: nonEmptyIdSchema.optional(),
  })
  .strict()
  .optional();

export const setProviderKeyInputSchema = z
  .object({
    providerId: nonEmptyIdSchema,
    apiKey: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredApiKey') })
      .max(KEY_MAX, { error: () => t('errors.ipc.apiKeyLength', { limit: KEY_MAX }) }),
  })
  .strict();

export const testProviderConnectionInputSchema = z.union([
  nonEmptyIdSchema.transform((providerId) => ({ providerId })),
  z
    .object({
      providerId: nonEmptyIdSchema,
      protocol: providerProtocolSchema.optional(),
      baseUrl: safeProviderUrlSchema.optional(),
      modelId: z.string().trim().min(1).max(128).optional(),
      authMode: providerAuthModeSchema.nullable().optional(),
      requestIdentity: providerRequestIdentitySchema.nullable().optional(),
      modelsUrl: safeProviderUrlSchema.optional(),
      apiKey: z.string().trim().min(1).max(KEY_MAX).optional(),
      faces: z.array(providerFaceSchema).min(1).max(8).optional(),
      persistCache: z.boolean().optional(),
      customHeaders: customHeadersSchema.optional(),
    })
    .strict()
    .superRefine((val, ctx) => refineProviderAuth({ ...val, protocol: val.protocol ?? val.faces?.[0]?.protocol }, ctx)),
]);

export const probeProviderProtocolsInputSchema = z
  .object({
    providerId: nonEmptyIdSchema.optional(),
    baseUrl: providerFaceUrlSchema.optional(),
    modelsUrl: providerFaceUrlSchema.nullable().optional(),
    authMode: providerAuthModeSchema.nullable().optional(),
    requestIdentity: providerRequestIdentitySchema.nullable().optional(),
    apiKey: z.string().trim().min(1).max(KEY_MAX).optional(),
    modelId: z.string().trim().min(1).max(128).optional(),
    trialModelId: z.string().trim().min(1).max(128).optional(),
    customHeaders: customHeadersSchema.optional(),
    presetId: z.string().trim().min(1).max(64).nullable().optional(),
    faces: z.array(providerFaceSchema).min(1).max(8).optional(),
  })
  .strict()
  .superRefine((val, ctx) => refineProviderAuth({ ...val, protocol: val.faces?.[0]?.protocol }, ctx));

const verifyModelIdSchema = z.string().trim().min(1).max(128);
const verifyProviderDraftSchema = providerFaceFields.extend({
  apiKey: z.string().trim().min(1).max(KEY_MAX).optional(),
  requestIdentity: providerRequestIdentitySchema.nullish(),
  customHeaders: customHeadersSchema.optional(),
  faces: z.array(providerFaceSchema).min(1).max(8).optional(),
  modelProtocols: z.record(verifyModelIdSchema, modelProtocolAssignmentSchema).optional(),
}).strict().superRefine(refineProviderAuth);

export const verifyProviderModelsInputSchema = z.object({
  providerId: providerConfigIdSchema.optional(),
  draft: verifyProviderDraftSchema.optional(),
  modelIds: z.array(verifyModelIdSchema).min(1).max(200),
}).strict().refine((val) => val.providerId !== undefined || val.draft !== undefined, {
  error: () => t('errors.ipc.requiredId'),
});

export const fetchProviderFaviconInputSchema = z.object({
  baseUrl: z.string().trim().min(1).max(1024),
}).strict();

export const pricingCatalogEmptyInputSchema = z.object({}).strict().optional();
export const refreshPricingCatalogInputSchema = z.object({ url: z.string().trim().min(1).max(2048) }).strict();

export const listModelPricingInputSchema = z.object({}).strict().optional();

const unitPriceSchema = z.number().nonnegative().nullable();
export const saveModelPricingInputSchema = z.object({
  providerId: providerConfigIdSchema,
  modelId: verifyModelIdSchema,
  override: z.object({
    currency: z.enum(['USD', 'CNY']),
    inputPerMillion: unitPriceSchema,
    cacheHitInputPerMillion: unitPriceSchema,
    cacheWriteInputPerMillion: unitPriceSchema.optional(),
    billingMode: z.enum(['pay-as-you-go', 'subscription-included']).nullish(),
    outputPerMillion: unitPriceSchema,
    catalogAlias: verifyModelIdSchema.nullish(),
    updatedAt: z.iso.datetime({ offset: true }),
  }).strict().nullable(),
}).strict();

export const pickDirectoryInputSchema = z
  .object({
    title: z.string().trim().min(1).max(128).optional(),
    defaultPath: boundedPathSchema.optional(),
  })
  .strict()
  .optional();

/** 附件选择器：默认允许图片与文本/代码；不传时按默认过滤。 */
export const pickAttachmentFilesInputSchema = z
  .object({
    title: z.string().trim().min(1).max(128).optional(),
    defaultPath: boundedPathSchema.optional(),
  })
  .strict()
  .optional();

/**
 * 粘贴的图片：渲染层只能给 data URL（拿不到临时文件路径），
 * 主进程落到应用私有临时目录后返回真实路径，之后走统一的附件校验链。
 */
export const savePastedImageInputSchema = z
  .object({
    dataUrl: z
      .string()
      .trim()
      .max(24 * 1024 * 1024, { error: () => t('errors.ipc.clipboardImageLength') })
      .regex(
        /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i,
        { error: () => t('errors.ipc.clipboardImageFormat') },
      ),
    suggestedName: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const copyTextInputSchema = z
  .object({
    text: z
      .string()
      .min(1, { error: () => t('errors.ipc.requiredClipboardText') })
      .max(CLIPBOARD_TEXT_MAX, { error: () => t('errors.ipc.clipboardTextLength', { limit: CLIPBOARD_TEXT_MAX }) }),
  })
  .strict();

/** 复制截图：只传路径，主进程再校验它确实位于应用截图目录内。 */
export const copyImageInputSchema = z
  .object({
    path: z.string().trim().min(1, { error: () => t('errors.ipc.requiredScreenshotPath') }).max(4096),
  })
  .strict();

/**
 * 外部链接：只放行 http / https / mailto。
 * 渲染层已经过 safeHref，这里再做一次——主进程是最终边界，不信任渲染层结论。
 */
export const openExternalInputSchema = z
  .object({
    url: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredLink') })
      .max(4096)
      .refine((value) => {
        try {
          const parsed = new URL(value);
          return (
            parsed.protocol === 'http:' ||
            parsed.protocol === 'https:' ||
            parsed.protocol === 'mailto:'
          );
        } catch {
          return false;
        }
      }, { error: () => t('errors.ipc.linkScheme') }),
  })
  .strict();

export const updateSettingsInputSchema = appSettingsPatchSchema;

export const workbenchReadFileInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    path: boundedPathSchema,
  })
  .strict();

export const workbenchPasteMarkdownImageInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    markdownPath: boundedPathSchema,
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
    bytes: z.instanceof(Uint8Array).refine(value =>
      value.byteLength > 0 && value.byteLength <= MAX_MARKDOWN_IMAGE_BYTES),
  })
  .strict();

export const workbenchWriteFileInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    path: boundedPathSchema,
    // 编辑器正文上限与读取上限对齐（2 MiB 文本）。
    content: z.string().max(2 * 1024 * 1024),
    expectedBeforeHash: z.string().trim().min(1).max(128),
  })
  .strict();

export const workbenchReadTreeInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    rootPath: boundedPathSchema.optional(),
    maxDepth: z.number().int().min(1).max(10).optional(),
  })
  .strict();

export const workbenchDiffInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    turnId: nonEmptyIdSchema.optional(),
    path: boundedPathSchema.optional(),
  })
  .strict();

export const workbenchRestoreChangeInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    changeId: nonEmptyIdSchema,
  })
  .strict();

/** 单级文件/文件夹名称校验：禁止包含路径分隔符、控制字符、Windows 非法字符以及 . / .. */
export const workbenchEntryNameSchema = z
  .string()
  .trim()
  .min(1, { error: () => t('errors.ipc.requiredName') })
  .max(255, { error: () => t('errors.ipc.nameLength') })
  .refine(
    (v) =>
      v !== '.' &&
      v !== '..' &&
      !v.includes('\0') &&
      !/[<>:"/\\|?*]/.test(v) &&
      !v.endsWith('.') &&
      !v.endsWith(' '),
    { error: () => t('errors.ipc.nameCharacters') },
  );

export const workbenchCreateFileInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    dirPath: boundedPathSchema,
    name: workbenchEntryNameSchema,
  })
  .strict();

export const workbenchCreateDirInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    dirPath: boundedPathSchema,
    name: workbenchEntryNameSchema,
  })
  .strict();

export const workbenchRenamePathInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    targetPath: boundedPathSchema,
    newName: workbenchEntryNameSchema,
  })
  .strict();

export const workbenchTargetPathInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    targetPath: boundedPathSchema,
  })
  .strict();

export const workbenchServeHtmlInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    targetPath: boundedPathSchema,
    tabId: nonEmptyIdSchema.optional(),
  })
  .strict();

export const workbenchSqlitePreviewInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    targetPath: boundedPathSchema,
    table: z.string().trim().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).max(10_000_000).optional(),
  })
  .strict();

export const workbenchArchiveExtractInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    targetPath: boundedPathSchema,
    mode: z.enum(['here', 'subfolder']),
  })
  .strict();

export const workbenchArchiveCompressInputSchema = workbenchTargetPathInputSchema;

/** 一次最多导入 64 个拖入项；每项的体积与文件数上限在宿主侧再卡一道。 */
export const WORKBENCH_IMPORT_MAX_SOURCES = 64;

export const workbenchStartDragInputSchema = z.object({
  sessionId: z.string().refine(isDesktopSessionId, { error: () => t('errors.ipc.invalidSessionId') }),
  path: boundedPathSchema,
}).strict();

export const workbenchImportCancelInputSchema = z.object({ requestId: z.uuid() }).strict();

export const workbenchImportPathsInputSchema = z
  .object({
    requestId: z.uuid(),
    sessionId: nonEmptyIdSchema,
    targetDir: boundedPathSchema,
    sourcePaths: z
      .array(boundedPathSchema)
      .min(1, { error: () => t('errors.ipc.requiredImportFiles') })
      .max(WORKBENCH_IMPORT_MAX_SOURCES, { error: () => t('errors.ipc.importCount', { limit: WORKBENCH_IMPORT_MAX_SOURCES }) }),
  })
  .strict();

export const workbenchPtyCreateInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    cwd: boundedPathSchema.optional(),
    shell: z.enum(['powershell', 'git-bash']).optional(),
    cols: z.number().int().min(10).max(500).optional(),
    rows: z.number().int().min(5).max(200).optional(),
  })
  .strict();

export const workbenchPtyWriteInputSchema = z
  .object({
    ptyId: nonEmptyIdSchema,
    data: z.string().max(PTY_WRITE_MAX, { error: () => t('errors.ipc.terminalInputLength', { limit: PTY_WRITE_MAX }) }),
  })
  .strict();

export const workbenchPtyResizeInputSchema = z
  .object({
    ptyId: nonEmptyIdSchema,
    cols: z.number().int().min(10).max(500),
    rows: z.number().int().min(5).max(200),
  })
  .strict();

export const ptySubscriptionInputSchema = z
  .object({
    ptyId: nonEmptyIdSchema,
    subscriptionId: nonEmptyIdSchema.optional(),
  })
  .strict();

export const ptyIdInputSchema = z
  .object({
    ptyId: nonEmptyIdSchema,
  })
  .strict();

// ---- 工作台多窗布局 ----
// 页签 id / 窗口 id 只接受渲染层生成的安全字符集；标题与路径按长度收敛。
// 布局本身是主进程唯一状态源，这里只校验「请求」的形状，不让任意字段穿透。

const TAB_ID_PATTERN = /^[A-Za-z0-9_-]{1,96}$/;
const WINDOW_ID_PATTERN = /^(main|win_[A-Za-z0-9_-]{4,64})$/;

export const workbenchTabIdSchema = z
  .string()
  .trim()
  .regex(TAB_ID_PATTERN, { error: () => t('errors.ipc.tabId') });

export const workbenchWindowIdSchema = z
  .string()
  .trim()
  .regex(WINDOW_ID_PATTERN, { error: () => t('errors.ipc.windowId') });

// 页签类型必须从共享真源派生：手写枚举曾漏掉 browser，导致界面能点、IPC 直接拒。
const tabKindSchema = z.enum(WORKBENCH_TAB_KINDS);
const paneSchema = z.enum(['primary', 'secondary']);

const tabTitleSchema = z.string().trim().min(1, { error: () => t('errors.ipc.requiredTabTitle') }).max(160);
const tabPathSchema = z.string().trim().max(PATH_MAX).nullable();

export const workbenchMainPatchInputSchema = z
  .object({
    sessionId: z.string().trim().max(ID_MAX).nullable().optional(),
    open: z.boolean().optional(),
    fullscreen: z.boolean().optional(),
    split: z.boolean().optional(),
    activePrimaryTabId: workbenchTabIdSchema.nullable().optional(),
    activeSecondaryTabId: workbenchTabIdSchema.nullable().optional(),
  })
  .strict();

export const workbenchAddTabInputSchema = z
  .object({
    kind: tabKindSchema,
    pane: paneSchema,
    title: tabTitleSchema,
    selectedFilePath: tabPathSchema.optional(),
    selectedChangeId: workbenchTabIdSchema.nullable().optional(),
    selectedTurnId: workbenchTabIdSchema.nullable().optional(),
    selectedSubagentRunId: workbenchTabIdSchema.nullable().optional(),
    selectedSubagentSessionId: z.string().trim().max(ID_MAX).nullable().optional(),
    selectedExternalCliTaskId: z.string().trim().max(ID_MAX).nullable().optional(),
    selectedPluginId: z.string().trim().max(128).nullable().optional(),
    selectedSlotId: z.string().trim().max(128).nullable().optional(),
    // 页签归属会话：空/null = 跟随主会话；侧边对话的页签带自己的会话 id。
    sessionId: z.string().trim().max(ID_MAX).nullable().optional(),
    replaceTabId: workbenchTabIdSchema.nullable().optional(),
    reuse: z.enum(['path', 'kind']).nullable().optional(),
    open: z.boolean().optional(),
    initialUrl: z
      .string()
      .trim()
      .max(4096)
      .refine((value) => {
        try {
          const parsed = new URL(value);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      }, { error: () => t('errors.ipc.browserUrlScheme') })
      .nullable()
      .optional(),
  })
  .strict();

export const workbenchCloseTabInputSchema = z
  .object({
    tabId: workbenchTabIdSchema,
  })
  .strict();

export const workbenchSelectTabInputSchema = z
  .object({
    tabId: workbenchTabIdSchema,
    pane: paneSchema,
  })
  .strict();

export const workbenchSetTabDirtyInputSchema = z
  .object({
    tabId: workbenchTabIdSchema,
    dirty: z.boolean(),
  })
  .strict();

export const workbenchSetTabPtyInputSchema = z
  .object({
    tabId: workbenchTabIdSchema,
    ptyId: z.string().trim().max(ID_MAX).nullable(),
  })
  .strict();

export const workbenchSetTabFileInputSchema = z
  .object({
    tabId: workbenchTabIdSchema,
    filePath: boundedPathSchema.nullable(),
    title: z.string().trim().max(160).nullable().optional(),
  })
  .strict();

export const updaterApplyInputSchema = z
  .object({
    force: z.boolean().optional(),
  })
  .strict()
  .optional();

const windowBoundsSchema = z
  .object({
    x: z.number().int().min(-20000).max(20000),
    y: z.number().int().min(-20000).max(20000),
    width: z.number().int().min(320).max(12000),
    height: z.number().int().min(240).max(12000),
  })
  .strict();

export const workbenchDetachTabInputSchema = z
  .object({
    tabId: workbenchTabIdSchema,
    sessionId: nonEmptyIdSchema,
    bounds: windowBoundsSchema.nullable().optional(),
  })
  .strict();

export const workbenchReattachInputSchema = z
  .object({
    windowId: workbenchWindowIdSchema,
    closeOnly: z.literal(true).optional(),
  })
  .strict();

export const workbenchDetachConversationInputSchema = workbenchDetachTabInputSchema.omit({ tabId: true });

export const workbenchFocusWindowInputSchema = z
  .object({
    windowId: workbenchWindowIdSchema,
  })
  .strict();

const SECRET_REDACTION_PATTERNS: Array<[RegExp, string]> = [
  [/("(?:api[_-]?key|x-api-key|x-goog-api-key|token|secret|password|authorization)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[REDACTED_CREDENTIAL]"'],
  [/\bsk-[a-zA-Z0-9_-]{8,}\b/g, 'sk-***'],
  [/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, 'Bearer ***'],
  [
    /\b(?:api[_-]?key|x-api-key|x-goog-api-key|token|secret|password|authorization)\s*[:=]\s*['"]?[^\s'",;]{4,}['"]?/gi,
    '[REDACTED_CREDENTIAL]',
  ],
];

export function redactSensitiveText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_REDACTION_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return redactCoreSensitiveText(out, { redactEnvAssignments: true }).text;
}

// 这三类 CoreError 在既有 IPC 与测试中有精确回执契约（deepEqual），且渲染层已有按 code 的专属文案与建议，不追加可选字段。
const EXACT_RECEIPT_CODES = new Set(['NOT_FOUND', 'VALIDATION_ERROR', 'APPROVAL_DENIED']);

function safeProjection(info: ErrorInfo) {
  if (EXACT_RECEIPT_CODES.has(info.code)) return {};
  return {
    ...(info.category ? { category: info.category } : {}),
    ...(info.displayMessage ? { displayMessage: redactSensitiveText(info.displayMessage) } : {}),
    ...(info.actionHint ? { actionHint: redactSensitiveText(info.actionHint) } : {}),
  };
}

export function serializeSafeError(err: unknown): ErrorInfo {
  if (isCoreError(err)) {
    const info = err.toErrorInfo();
    return {
      code: info.code,
      ...safeProjection(info),
      message: redactSensitiveText(err.displayMessage ? info.displayMessage ?? info.message : info.message),
      recoverable: info.recoverable,
      detail: info.detail ? redactSensitiveText(info.detail) : null,
      ...(typeof info.retryAfterMs === 'number' ? { retryAfterMs: info.retryAfterMs } : {}),
      ...(info.providerId ? { providerId: info.providerId } : {}),
      ...(info.modelId ? { modelId: info.modelId } : {}),
    };
  }

  if (err instanceof z.ZodError) {
    const msg = err.issues
      .slice(0, 4)
      .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
      .join('; ');
    const info = new CoreError('VALIDATION_ERROR', t('main.ipcInvalidInput', { detail: redactSensitiveText(msg) }), {
      recoverable: true,
    }).toErrorInfo();
    return {
      code: info.code,
      ...safeProjection(info),
      message: redactSensitiveText(info.message),
      recoverable: info.recoverable,
      detail: info.detail,
    };
  }

  const info = toErrorInfo(err);
  const fallback = err instanceof Error ? t('main.ipcInternalError') : t('main.ipcUnknownError');
  return {
    code: info.code,
    ...safeProjection(info),
    message: redactSensitiveText(info.message || fallback),
    recoverable: info.recoverable,
    detail: info.detail !== null ? redactSensitiveText(info.detail) : null,
  };
}

export const submitUserQuestionInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    requestId: nonEmptyIdSchema,
    answers: z.record(z.string().max(200), z.string().max(2000)),
    cancelled: z.boolean().optional(),
  })
  .strict();

export const setMessageFeedbackInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    messageId: nonEmptyIdSchema,
    feedback: z.enum(['like', 'dislike']).nullable(),
  })
  .strict();

const timeTravelShape = { sessionId: nonEmptyIdSchema, messageId: nonEmptyIdSchema,
  mode: z.enum(['files_only', 'files_and_branch', 'branch_only']).optional() };
export const previewTimeTravelInputSchema = z.object(timeTravelShape).strict();
export const applyTimeTravelInputSchema = z.object({
  ...timeTravelShape,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export const forkSessionInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    atMessageId: nonEmptyIdSchema,
  })
  .strict();

// ---------------------------------------------------------------- 会话独立 Worktree（B3-2）

/**
 * 分支名入参形状。
 *
 * **只做形状与长度**：斜杠必须原样保留（`feat/foo` 是合法分支名，schema 层绝不能把它
 * 压成 `feat-foo` 或拆成数组）；真正的合法性由宿主用 `git check-ref-format --branch`
 * 判定——那是 git 自己的口径，我们不另造一套正则去和 git 打架。
 */
const worktreeBranchSchema = z
  .string()
  .trim()
  .min(1, { error: () => t('errors.ipc.requiredBranch') })
  .max(200, { error: () => t('errors.ipc.branchLength') })
  .refine((value) => !value.includes('\0'), { error: () => t('errors.ipc.branchNull') })
  .refine((value) => !/[\r\n]/.test(value), { error: () => t('errors.ipc.branchNewline') });

export const projectInspectGitInputSchema = z
  .object({
    projectId: nonEmptyIdSchema,
  })
  .strict();

export const createSessionInWorktreeInputSchema = z
  .object({
    projectId: nonEmptyIdSchema,
    branch: worktreeBranchSchema,
    title: z.string().trim().max(256).optional(),
    permissionMode: permissionModeSchema.optional(),
    workMode: z.enum(WORK_MODES).optional(),
  })
  .strict();

export const cleanupSessionWorktreeInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    /** false = 有未提交改动就报错要求确认（fail-closed）；true = 用户已确认放弃。 */
    force: z.boolean(),
  })
  .strict();

export const getSessionWorktreeInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
  })
  .strict();

/** 读会话定时唤醒（M12-1 倒计时条）：只收会话 id。 */
export const listSessionTimersInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
  })
  .strict();

/** 取消 / 立即唤醒一个定时器：只收定时器 id。 */
export const sessionTimerIdInputSchema = z
  .object({
    timerId: nonEmptyIdSchema,
  })
  .strict();

/** 读便签：archived 决定看桌面还是归档箱。 */
export const scratchpadListInputSchema = z
  .object({
    archived: z.boolean(),
  })
  .strict();

/** 新建或更新便签：颜色与置顶都有默认，id 缺省即新建。 */
export const scratchpadSaveInputSchema = z
  .object({
    id: nonEmptyIdSchema.optional(),
    content: z.string().max(20_000),
    color: z.enum(SCRATCHPAD_COLORS).optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(1_000_000).optional(),
    projectId: nonEmptyIdSchema.nullable().optional(),
    sessionId: nonEmptyIdSchema.nullable().optional(),
  })
  .strict();

/** 永久删除便签。 */
export const scratchpadDeleteInputSchema = z
  .object({
    noteId: nonEmptyIdSchema,
  })
  .strict();

/**
 * 跨会话全文搜索（E-13）。
 *
 * `query` 给上限：搜索词是用户输入，不设上限等于让一条 IPC 传任意长度字符串。
 * 时间范围用 ISO 字符串而不是时间戳：与库里 `created_at` 的存法一致，少一次换算。
 */
export const searchMessagesInputSchema = z
  .object({
    query: z.string().min(1).max(200),
    projectId: nonEmptyIdSchema.nullable().optional(),
    since: z.string().max(40).nullable().optional(),
    until: z.string().max(40).nullable().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

// ---------------------------------------------------------------- 团队（M4）

/**
 * 团队 IPC 的通用形状约定：
 * - `teamId`/`memberId` 用 `nonEmptyIdSchema`（应用生成 id，不是用户输入）；
 * - 团队 id 与成员 id 不在这里做存在性校验——那是 TeamService 的职责（它会报 NOT_FOUND），
 *   schema 只负责「形状与长度」，两层不混。
 */
const teamIdSchema = nonEmptyIdSchema;

/**
 * 调用方会话（可选的施动者身份）。
 *
 * 为什么把「谁在调」放进入参而不是信任渲染层自报身份：成员名决定私聊可见性与「只能管自己
 * 拉的帮手」，让渲染层直接传 `sender`/`spawnedByMemberId` 等于把身份判据交给调用方。
 * 这里只收一个**会话 id**，由宿主反查花名册得出真实身份；查不到就按用户/协调员处理（fail-closed）。
 */
const teamActorSessionIdSchema = nonEmptyIdSchema.optional();

/** 成员名：与 TeamService 同口径（禁空白/@/#，否则会被 @mention 解析误伤）。上限 64。 */
const teamMemberNameSchema = z
  .string()
  .trim()
  .min(1, { error: () => t('errors.ipc.requiredMemberName') })
  .max(64, { error: () => t('errors.ipc.memberNameLength') })
  .refine(
    (value) => !/[\s@#]/.test(value),
    { error: () => t('errors.ipc.memberNameCharacters') },
  );

/** 频道名：不吃空白与 @#（与 @#频道 寻址同口径）。 */
const teamChannelNameSchema = z
  .string()
  .trim()
  .min(1, { error: () => t('errors.ipc.requiredChannelName') })
  .max(60, { error: () => t('errors.ipc.channelNameLength') })
  .refine((value) => !/[\s@#]/.test(value), { error: () => t('errors.ipc.channelNameCharacters') });

const teamWorkspaceModeSchema = z.enum(TEAM_WORKSPACE_MODES);
const teamMemberRoleSchema = z.enum(TEAM_MEMBER_ROLES);

export const teamCreateInputSchema = z
  .object({
    coordinatorSessionId: nonEmptyIdSchema,
    title: z.string().trim().min(1, { error: () => t('errors.ipc.requiredTeamName') }).max(200, { error: () => t('errors.ipc.teamNameLength') }),
    teamReadonly: z.boolean().optional(),
    templateId: nonEmptyIdSchema.nullable().optional(),
  })
  .strict();

export const teamGetBySessionInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    /** 施动者会话：有值时只能查「自己」（自己会话或本队成员会话），防跨队探测。 */
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

export const teamIdInputSchema = z
  .object({
    teamId: teamIdSchema,
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

/**
 * 历史团队列表。
 *
 * `includeArchived` 缺省 false（只看活跃队）。设置页的「历史团队」需要 true——
 * 那正是这个通道存在的理由：一次调用拿全，替代「扫最近 40 个主会话再逐个反查」。
 * 成员会话不能列全局队列表（那等于给成员一份「系统里有哪些队」的地图）。
 */
export const teamListInputSchema = z
  .object({
    includeArchived: z.boolean().optional(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict()
  .optional();

export const teamSetReadonlyInputSchema = z
  .object({
    teamId: teamIdSchema,
    readonly: z.boolean(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

/**
 * 系统成员开关（叙述者/监哨）。
 *
 * 为什么合并成一个通道而不是两个：两者的语义完全同形（角色 + 开关），
 * 合成一对参数就少一套 schema/handler/bridge，界面也只需要一个 switch 组件。
 * `teamId` 必须带：开关是**队级**运行态（不同队可以一个有叙述者一个没有）。
 */
export const teamSetSystemMemberInputSchema = z
  .object({
    teamId: teamIdSchema,
    role: z.enum(['narrator', 'monitor']),
    enabled: z.boolean(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

const collaborationScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('global') }).strict(),
  z.object({ kind: z.literal('projects'), projectIds: z.array(nonEmptyIdSchema).max(250) }).strict(),
]);
const modelTargetSchema = z.object({ providerId: nonEmptyIdSchema, modelId: nonEmptyIdSchema }).strict();
const collaborationModelSchema = z.union([
  modelTargetSchema,
  z.object({ preference: z.literal('fast-affordable') }).strict(),
]);

export const teamAddMemberInputSchema = z
  .object({
    teamId: teamIdSchema,
    name: teamMemberNameSchema,
    brief: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredMemberBrief') })
      .max(TEAM_MESSAGE_TEXT_MAX, { error: () => t('errors.ipc.memberBriefLength', { limit: TEAM_MESSAGE_TEXT_MAX }) }),
    role: teamMemberRoleSchema.optional(),
    modelId: z.string().trim().min(1).max(ID_MAX).nullable().optional(),
    providerId: nonEmptyIdSchema.nullable().optional(),
    profileId: nonEmptyIdSchema.nullable().optional(),
    duty: z.string().trim().max(500).nullable().optional(),
    model: collaborationModelSchema.optional(),
    /** 从某成员的会话历史分叉（血缘）；服务层校验同队。 */
    forkMemberId: nonEmptyIdSchema.nullable().optional(),
    workspaceMode: teamWorkspaceModeSchema.optional(),
    enableWrite: z.boolean().optional(),
    enableMcp: z.boolean().optional(),
    enableSubagent: z.boolean().optional(),
    channels: z.array(teamChannelNameSchema).max(32).optional(),
    /** 同名副本数（与 tasks 二选一；服务层逐条建，单条失败不整批回滚）。 */
    n: z.number().int().min(1).max(50).optional(),
    /** 分片任务清单：每项一名成员，各带自己的 brief。 */
    tasks: z.array(z.string().trim().min(1).max(TEAM_MESSAGE_TEXT_MAX)).min(1).max(50).optional(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict()
  .refine(
    (input) => input.n === undefined || input.tasks === undefined,
    { error: () => t('errors.ipc.memberTasksExclusive') },
  );

export const teamSetMemberModelInputSchema = z
  .object({
    teamId: teamIdSchema,
    memberId: nonEmptyIdSchema,
    /** null = 回到继承协调会话/应用默认。 */
    modelId: z.string().trim().min(1).max(ID_MAX).nullable(),
    providerId: nonEmptyIdSchema.nullable().optional(),
    model: collaborationModelSchema.optional(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

export const teamMemberActionInputSchema = z
  .object({
    teamId: teamIdSchema,
    memberId: nonEmptyIdSchema,
    /** 施动者会话：宿主据此判「只能管自己拉的帮手」，缺省按用户（协调员）权限。 */
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

/**
 * 队内席位升格：取草稿。
 *
 * 只要 memberId：草稿里的团队、作用域、默认权限都由服务层从席位与会话推导，
 * 渲染层不该也不能替服务决定「这个席位属于哪个项目」。
 */
export const teamMemberPromoteDraftInputSchema = z
  .object({
    memberId: nonEmptyIdSchema,
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

/** 队内席位升格：确认落地。字段与 TeamMemberPromoteDraft 一一对应，不做隐式默认。 */
export const teamMemberPromoteInputSchema = z
  .object({
    memberId: nonEmptyIdSchema,
    teamId: teamIdSchema,
    slug: subagentSlugSchema,
    name: z.string().trim().min(1, { error: () => t('errors.ipc.requiredSpecialistName') }).max(80),
    description: z.string().trim().min(1, { error: () => t('errors.ipc.requiredRoleDescription') }).max(240),
    systemPrompt: z.string().trim().min(1, { error: () => t('errors.ipc.requiredInstructions') }).max(8000),
    scope: z.enum(['project', 'global']),
    workspaceRoot: z.string().trim().min(1).max(1024).nullable(),
    enableWrite: z.boolean(),
    enableMcp: z.boolean(),
    workspaceMode: teamWorkspaceModeSchema,
    autoMatch: z.boolean(),
    tags: z.array(z.string().trim().min(1).max(32)).max(16),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict()
  .refine(
    (input) => input.scope === 'global' || (input.workspaceRoot !== null && input.workspaceRoot.length > 0),
    { error: () => t('errors.ipc.requiredSpecialistWorkspace'), path: ['workspaceRoot'] },
  );

/**
 * kill 确认缝后半段：显式清理成员副本。
 * `force` 必填且必须显式给 true/false——「用户确认放弃未提交改动」是一个
 * 明确的决定，不给默认值，防止渲染层漏传时被当成已确认。
 */
export const teamReleaseWorkspaceInputSchema = z
  .object({
    teamId: teamIdSchema,
    memberId: nonEmptyIdSchema,
    force: z.boolean(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

export const teamTemplateMemberSchema = z
  .object({
    name: teamMemberNameSchema,
    role: teamMemberRoleSchema,
    modelId: z.string().trim().min(1).max(ID_MAX).nullable(),
    providerId: nonEmptyIdSchema.nullable().optional(),
    profileId: nonEmptyIdSchema.nullable().optional(),
    duty: z.string().trim().max(500).nullable().optional(),
    enableWrite: z.boolean(),
    enableMcp: z.boolean(),
    enableSubagent: z.boolean(),
    workspaceMode: teamWorkspaceModeSchema,
    brief: z.string().max(TEAM_MESSAGE_TEXT_MAX).nullable(),
    defaultSkills: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  })
  .strict();

export const teamTemplateSaveInputSchema = z
  .object({
    id: nonEmptyIdSchema.optional(),
    name: z.string().trim().min(1, { error: () => t('errors.ipc.requiredTemplateName') }).max(200, { error: () => t('errors.ipc.templateNameLength') }),
    members: z.array(teamTemplateMemberSchema).max(64),
    defaultReadonly: z.boolean().optional(),
    scope: collaborationScopeSchema.optional(),
    /**
     * 更新既有队伍时必须带上「我看到的修订号」。
     *
     * 这一条必须在关卡里放行：契约（SaveTeamTemplateInput）与存储层（CAS）都靠它，
     * 关卡拒收会让乐观锁在真实入口上 100% 失效——保存永远失败，冲突恢复分支永远是死代码。
     */
    expectedRevision: z.number().int().positive().optional(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

export const teamTemplateArchiveInputSchema = z
  .object({
    templateId: nonEmptyIdSchema,
    archived: z.boolean().optional(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

export const teamTemplateListInputSchema = z
  .object({
    includeArchived: z.boolean().optional(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict()
  .optional();

export const collaborationCatalogSchema = z.object({
  projectId: nonEmptyIdSchema.nullable().optional(),
  all: z.boolean().optional(),
}).strict().optional();

const collaborationTeamSelectionSchema = z.union([
  z.object({
    kind: z.literal('team'),
    mode: z.literal('auto'),
    title: z.literal(AUTOMATIC_TEAM_TITLE),
    model: collaborationModelSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('team'),
    title: z.string().trim().min(1).max(200),
    templateId: nonEmptyIdSchema.optional(),
    members: z.array(teamTemplateMemberSchema).max(64).optional(),
    model: collaborationModelSchema.optional(),
  }).strict(),
]);

export const setPendingPlanTeamInputSchema = z.object({
  sessionId: nonEmptyIdSchema,
  draft: z.object({
    requestId: nonEmptyIdSchema,
    selection: collaborationTeamSelectionSchema,
    coordinatorModel: modelTargetSchema.optional(),
  }).strict().nullable(),
}).strict();

export const collaborationStartSchema = z.object({
  requestId: nonEmptyIdSchema,
  sessionId: nonEmptyIdSchema.optional(),
  createSession: createSessionInputSchema.optional(),
  coordinatorModel: modelTargetSchema.optional(),
  selection: collaborationTeamSelectionSchema,
}).strict();

export const collaborationRunSchema = z.object({
  parentSessionId: nonEmptyIdSchema,
  task: z.string().trim().min(1).max(128_000),
  profileId: nonEmptyIdSchema.optional(),
  model: collaborationModelSchema.optional(),
  coordinatorModel: modelTargetSchema.optional(),
}).strict();

export const collaborationSubagentModelSchema = z.object({
  runId: nonEmptyIdSchema, model: collaborationModelSchema.nullable(),
}).strict();

export const teamTemplateDeleteSchema = z
  .object({
    templateId: nonEmptyIdSchema,
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

export const teamPostInputSchema = z
  .object({
    teamId: teamIdSchema,
    text: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredTeamMessage') })
      .max(TEAM_MESSAGE_TEXT_MAX, { error: () => t('errors.ipc.teamMessageLength', { limit: TEAM_MESSAGE_TEXT_MAX }) }),
    channel: teamChannelNameSchema.optional(),
    /** 私聊收件成员名；给了即 kind='dm'。 */
    dmTo: teamMemberNameSchema.nullable().optional(),
    /**
     * 发帖者名称：**只是声明，不是权限**。
     *
     * `TeamPostMessageInput.sender` 是冻结契约里的必填字段（渲染层必须传），
     * 但真实身份由宿主按 `actorSessionId` 反查花名册得出——两者不一致就拒绝，
     * 免得「显式传了 bob、实际是 carol 在发」这种脏数据静默落库。
     */
    sender: z.string().trim().min(1).max(64),
    /**
     * 施动者会话：宿主据此把 sender 校正成真实成员名。
     * 缺省 = 用户（协调员）在界面上发帖，此时 `sender` 必须是 'coordinator'/'user'。
     */
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

export const teamReadInputSchema = z
  .object({
    teamId: teamIdSchema,
    since: z.number().int().min(0).optional(),
    seqs: z.array(z.number().int().min(1)).max(200).optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    channel: teamChannelNameSchema.optional(),
    /** true = 返回花名册状态而非留言。 */
    status: z.boolean().optional(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

export const teamCreateChannelInputSchema = z
  .object({
    teamId: teamIdSchema,
    name: teamChannelNameSchema,
    /** 可见成员名单；空/缺省=全队可见。 */
    members: z.array(teamMemberNameSchema).max(64).optional(),
    actorSessionId: teamActorSessionIdSchema,
  })
  .strict();

// ---------------------------------------------------------------- Subagents（G4）


const subagentScopeSchema = z.enum(SUBAGENT_SCOPES);
const subagentRelationModeSchema = z.enum(SUBAGENT_RELATION_MODES);

export const subagentListProfilesInputSchema = z
  .object({
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict()
  .optional();

export const subagentSaveProfileInputSchema = z
  .object({
    slug: subagentSlugSchema,
    name: z.string().trim().min(1, { error: () => t('errors.ipc.requiredSubagentName') }).max(80),
    description: z.string().trim().min(1, { error: () => t('errors.ipc.requiredRoleDescription') }).max(500),
    systemPrompt: z.string().trim().min(1, { error: () => t('errors.ipc.requiredSystemPrompt') }).max(64_000),
    scope: subagentScopeSchema,
    workspaceRoot: boundedPathSchema.nullable().optional(),
    modelId: z.string().trim().min(1).max(128).nullable().optional(),
    enableWrite: z.boolean().optional(),
    enableMcp: z.boolean().optional(),
    workspaceMode: teamWorkspaceModeSchema.optional(),
    autoMatch: z.boolean().optional(),
    relationMode: subagentRelationModeSchema.optional(),
    assetId: nonEmptyIdSchema.optional(),
    assetScope: collaborationScopeSchema.optional(),
    providerId: nonEmptyIdSchema.nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(30)).max(20).optional(),
    defaultSkills: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  })
  .strict();

export const subagentDeleteProfileInputSchema = z
  .object({
    slug: subagentSlugSchema,
    scope: subagentScopeSchema,
    workspaceRoot: boundedPathSchema.nullable().optional(),
    assetId: nonEmptyIdSchema.optional(),
  })
  .strict();

export const subagentParentSessionInputSchema = z
  .object({
    parentSessionId: nonEmptyIdSchema,
  })
  .strict();

export const subagentRunIdInputSchema = z
  .object({
    runId: nonEmptyIdSchema,
  })
  .strict();

export const subagentPromoteRunInputSchema = z
  .object({
    runId: nonEmptyIdSchema,
    slug: subagentSlugSchema,
    name: z.string().trim().min(1, { error: () => t('errors.ipc.requiredSubagentName') }).max(80),
    description: z.string().trim().min(1, { error: () => t('errors.ipc.requiredRoleDescription') }).max(500),
    systemPrompt: z.string().trim().min(1, { error: () => t('errors.ipc.requiredSystemPrompt') }).max(64_000),
    scope: subagentScopeSchema,
    enableWrite: z.boolean(),
    enableMcp: z.boolean(),
    autoMatch: z.boolean(),
    relationMode: subagentRelationModeSchema,
  })
  .strict();

export const subagentMergeToTeamInputSchema = z
  .object({
    parentSessionId: nonEmptyIdSchema,
    title: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

// ---------------------------------------------------------------- Memory / M5

const memoryProfileCategorySchema = z.enum(USER_PROFILE_CATEGORIES);
const memoryScopeSchema = z.enum(['global', 'project']);
const memoryLayerSchema = z.enum(MEMORY_LAYERS);
const memoryStatusSchema = z.enum(MEMORY_STATUSES);
const handoffStateSchema = z.enum(HANDOFF_STATES);

export const memoryOptionalProjectInputSchema = z
  .object({
    projectId: nonEmptyIdSchema.nullable().optional(),
  })
  .strict()
  .optional();

/** 复盘升格（M6-5）：界面不传路径，工作区由内核按记忆所属项目解析。 */
export const memoryPromoteInputSchema = z
  .object({
    memoryId: nonEmptyIdSchema,
    kind: z.enum(['skill', 'rule', 'hook']),
  })
  .strict();

export const memoryDismissPromotionInputSchema = z
  .object({
    memoryId: nonEmptyIdSchema,
  })
  .strict();

export const memoryUpdateConfigInputSchema = z
  .object({
    dreamEnabled: z.boolean().optional(),
    dreamIdleMinutes: z.number().int().min(1).max(240).optional(),
    autoExtractProfileEnabled: z.boolean().optional(),
    autoReflectEnabled: z.boolean().optional(),
  })
  .strict();

export const memoryListProfilesInputSchema = z
  .object({
    category: z.union([memoryProfileCategorySchema, z.literal('all')]).optional(),
    scope: z.union([memoryScopeSchema, z.literal('all')]).optional(),
    projectId: nonEmptyIdSchema.nullable().optional(),
    query: z.string().max(256).optional(),
    includeRevoked: z.boolean().optional(),
    page: z.number().int().min(1).max(10_000).optional(),
    pageSize: z.number().int().min(1).max(200).optional(),
  })
  .strict()
  .optional();

export const memorySaveProfileInputSchema = z
  .object({
    id: nonEmptyIdSchema.optional(),
    category: memoryProfileCategorySchema,
    scope: memoryScopeSchema.optional(),
    projectId: nonEmptyIdSchema.nullable().optional(),
    key: z.string().trim().min(1).max(128).optional(),
    label: z.string().trim().min(1, { error: () => t('errors.ipc.requiredProfileLabel') }).max(120),
    value: z.string().trim().min(1, { error: () => t('errors.ipc.requiredProfileValue') }).max(8_000),
    enabled: z.boolean().optional(),
    sourceSessionId: nonEmptyIdSchema.nullable().optional(),
    sourceTurnId: nonEmptyIdSchema.nullable().optional(),
    sourceSnippet: z.string().max(1_000).nullable().optional(),
    changedBy: z.enum(['user', 'agent']).optional(),
    reason: z.string().max(500).nullable().optional(),
  })
  .strict();

export const memoryToggleProfileInputSchema = z
  .object({
    id: nonEmptyIdSchema,
    enabled: z.boolean(),
  })
  .strict();

export const memoryRollbackProfileInputSchema = z
  .object({
    id: nonEmptyIdSchema,
    targetVersion: z.number().int().min(1).max(10_000).optional(),
    changedBy: z.enum(['user', 'agent']).optional(),
  })
  .strict();

export const memoryIdInputSchema = z
  .object({
    id: nonEmptyIdSchema,
  })
  .strict();

export const memoryListEntriesInputSchema = z
  .object({
    layer: z
      .union([memoryLayerSchema, z.literal('all'), z.literal('facts_and_experience')])
      .optional(),
    status: z.union([memoryStatusSchema, z.literal('all')]).optional(),
    scope: z.union([memoryScopeSchema, z.literal('all')]).optional(),
    projectId: nonEmptyIdSchema.nullable().optional(),
    query: z.string().max(256).optional(),
    sourceSessionId: nonEmptyIdSchema.nullable().optional(),
    page: z.number().int().min(1).max(10_000).optional(),
    pageSize: z.number().int().min(1).max(200).optional(),
  })
  .strict()
  .optional();

export const memorySaveEntryInputSchema = z
  .object({
    id: nonEmptyIdSchema.optional(),
    projectId: nonEmptyIdSchema.nullable().optional(),
    scope: memoryScopeSchema.optional(),
    layer: memoryLayerSchema,
    title: z.string().trim().min(1, { error: () => t('errors.ipc.requiredMemoryTitle') }).max(200),
    summary: z.string().trim().min(1, { error: () => t('errors.ipc.requiredMemorySummary') }).max(4_000),
    body: z.string().max(32_000).optional(),
    triggerCondition: z.string().max(1_000).nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    touchedFiles: z.array(z.string().trim().min(1).max(512)).max(64).optional(),
    emotion: z.string().trim().max(64).nullable().optional(),
    intensity: z.number().int().min(1).max(5).nullable().optional(),
    quoteAnchor: z.string().max(1_000).nullable().optional(),
    occurredOn: z.string().max(32).nullable().optional(),
    sourceSessionId: nonEmptyIdSchema.nullable().optional(),
    sourceTurnId: nonEmptyIdSchema.nullable().optional(),
    sourceSnippet: z.string().max(1_000).nullable().optional(),
    extractorVersion: z.string().max(64).optional(),
  })
  .strict();

export const memoryGetTurnActivityInputSchema = z.object({ sessionId: nonEmptyIdSchema }).strict();
export const memoryMarkTurnActivityReadInputSchema = z.object({
  sessionId: nonEmptyIdSchema, turnId: nonEmptyIdSchema,
  seenSavedIds: z.array(nonEmptyIdSchema).max(1_000).optional(),
}).strict();

export const memoryUpdateEntryInputSchema = z
  .object({
    id: nonEmptyIdSchema,
    title: z.string().trim().min(1).max(200).optional(),
    summary: z.string().trim().min(1).max(4_000).optional(),
    body: z.string().max(32_000).optional(),
    triggerCondition: z.string().max(1_000).nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    emotion: z.string().trim().max(64).nullable().optional(),
    intensity: z.number().int().min(1).max(5).nullable().optional(),
    quoteAnchor: z.string().max(1_000).nullable().optional(),
    occurredOn: z.string().max(32).nullable().optional(),
  })
  .strict();

const artifactIds = z.array(nonEmptyIdSchema).max(2000).optional();
export const memoryRevokeEntryInputSchema = z
  .object({
    disableArtifactIds: artifactIds,
    id: nonEmptyIdSchema.optional(),
    keyword: z.string().trim().min(1).max(256).optional(),
    turnId: nonEmptyIdSchema.optional(),
    sessionId: nonEmptyIdSchema.optional(),
    reason: z.string().max(500).optional(),
    actor: z.enum(['user', 'agent']).optional(),
  })
  .strict()
  .refine(
    (v) => Boolean(v.id || v.keyword || v.turnId || v.sessionId),
    { error: () => t('errors.ipc.requiredMemorySelector') },
  );

const overrideKey = z.object({ projectId: nonEmptyIdSchema, entryId: nonEmptyIdSchema }).strict();
export const governanceSchemas = {
  previewMaintenance: z.object({ projectId: nonEmptyIdSchema.nullable().optional() }).strict(),
  applyMaintenanceBatch: z.object({ projectId: nonEmptyIdSchema.nullable().optional(),
    clusterIds: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(2000) }).strict(),
  undoMaintenanceBatch: z.object({ receiptId: nonEmptyIdSchema, projectId: nonEmptyIdSchema.nullable() }).strict(),
  listProjectOverrides: z.object({ projectId: nonEmptyIdSchema }).strict(),
  setProjectOverride: overrideKey.extend({ mode: z.enum(['disabled', 'override']), expectedVersion: nonEmptyIdSchema.nullable(),
    summary: z.string().trim().min(1).max(4000).optional(), body: z.string().trim().min(1).max(32000).optional() }).strict(),
  clearProjectOverride: overrideKey.extend({ expectedVersion: nonEmptyIdSchema }),
  previewRevokeMemory: memoryRevokeEntryInputSchema,
  listRestoreLinkedArtifacts: memoryIdInputSchema,
};

export const memoryRestoreEntryInputSchema = z
  .object({
    enableArtifactIds: artifactIds,
    id: nonEmptyIdSchema,
    force: z.boolean().optional(),
    actor: z.enum(['user', 'agent']).optional(),
  })
  .strict();

export const memoryListJournalInputSchema = z
  .object({
    projectId: nonEmptyIdSchema.nullable().optional(),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .strict()
  .optional();

export const memoryDistillTurnInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    turnId: nonEmptyIdSchema.nullable().optional(),
  })
  .strict();

export const memoryClassifyImportInputSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            key: z.string().trim().min(1).max(128),
            title: z.string().max(240),
            summary: z.string().max(600),
          })
          .strict(),
      )
      .max(80),
  })
  .strict();

export const memoryListHandoffsInputSchema = z
  .object({
    projectId: nonEmptyIdSchema.nullable().optional(),
    state: z.union([handoffStateSchema, z.literal('all')]).optional(),
  })
  .strict()
  .optional();

export const memoryCreateHandoffInputSchema = z
  .object({
    projectId: nonEmptyIdSchema.nullable().optional(),
    title: z.string().trim().min(1, { error: () => t('errors.ipc.requiredHandoffTitle') }).max(200),
    completedSummary: z.string().trim().min(1, { error: () => t('errors.ipc.requiredHandoffSummary') }).max(8_000),
    commitBaseline: z.string().max(256).nullable().optional(),
    nextSteps: z.array(z.string().max(1_000)).max(32).optional(),
    verifiedPitfalls: z.array(z.string().max(1_000)).max(32).optional(),
    touchedFiles: z.array(z.string().max(512)).max(64).optional(),
    blockers: z.array(z.string().max(1_000)).max(32).optional(),
    sourceSessionId: nonEmptyIdSchema.nullable().optional(),
    sourceTurnId: nonEmptyIdSchema.nullable().optional(),
  })
  .strict();

export const memoryClaimHandoffInputSchema = z
  .object({
    id: nonEmptyIdSchema,
    targetSessionId: nonEmptyIdSchema,
  })
  .strict();

// ---------------------------------------------------------------- Commands / M6-2

export const sessionCompactInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    focus: z.string().trim().max(1_000).nullable().optional(),
  })
  .strict();

export const commandOptionalWorkspaceInputSchema = z
  .object({
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict()
  .optional();

export const commandReadContentInputSchema = z
  .object({
    commandId: nonEmptyIdSchema,
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

export const commandSaveInputSchema = z
  .object({
    command: z.string().trim().min(1, { error: () => t('errors.ipc.requiredCommandName') }).max(64),
    previousCommand: z.string().trim().min(1).max(64).optional(),
    title: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().min(1, { error: () => t('errors.ipc.requiredCommandDescription') }).max(240),
    argumentHint: z.string().trim().max(120).nullable().optional(),
    body: z.string().trim().min(1, { error: () => t('errors.ipc.requiredCommandBody') }).max(128_000),
    scope: z.enum(['project', 'global']),
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

export const commandDeleteInputSchema = z
  .object({
    command: z.string().trim().min(1, { error: () => t('errors.ipc.requiredCommandName') }).max(64),
    scope: z.enum(['project', 'global']),
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

export const commandUpdateConfigInputSchema = z
  .object({
    disabledCommandIds: z.array(nonEmptyIdSchema).max(512).optional(),
    autoDiscoverExternal: z
      .object({
        projectClaudeCommands: z.boolean(),
      })
      .strict()
      .optional(),
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

export const commandResolveInputSchema = z
  .object({
    text: z.string().max(TEXT_MAX),
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

const mcpWorkspaceRootSchema = boundedPathSchema.nullable().optional();
const mcpServerActionShape = { id: nonEmptyIdSchema, workspaceRoot: mcpWorkspaceRootSchema };

export const mcpOverviewInputSchema = z.object({ workspaceRoot: mcpWorkspaceRootSchema }).strict().optional();
export const mcpConfigInputSchema = z.object({
  json: z.string().min(1).max(262_144),
  name: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/).optional(),
  replace: z.boolean().optional(),
  secureSecrets: z.boolean().optional(),
  workspaceRoot: mcpWorkspaceRootSchema,
}).strict();
export const mcpServerActionInputSchema = z.object(mcpServerActionShape).strict();
export const mcpSetEnabledInputSchema = z.object({ ...mcpServerActionShape, enabled: z.boolean() }).strict();
export const mcpSetTrustInputSchema = z.object({
  workspaceRoot: boundedPathSchema,
  path: boundedPathSchema,
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  trusted: z.boolean(),
}).strict();

// ---------------------------------------------------------------- Hooks / M6-3

const hookEventSchema = z.enum(HOOK_EVENTS);
const hookKindSchema = z.enum(['command', 'prompt']);
const hookErrorPolicySchema = z.enum(['fail-closed', 'fail-open']).optional();
const hookScopeSchema = z.enum(['global', 'project']);

export const hookOptionalWorkspaceInputSchema = z
  .object({
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict()
  .optional();

export const hookSaveInputSchema = z
  .object({
    id: nonEmptyIdSchema.optional(),
    name: z.string().trim().min(1, { error: () => t('errors.ipc.requiredHookName') }).max(80),
    description: z.string().trim().max(240).optional(),
    event: hookEventSchema,
    kind: hookKindSchema,
    matcher: z.string().trim().max(200).nullable().optional(),
    command: z.string().trim().max(8_000).nullable().optional(),
    prompt: z.string().trim().max(8_000).nullable().optional(),
    timeoutMs: z.number().int().min(500).max(60_000).optional(),
    onError: hookErrorPolicySchema,
    enabled: z.boolean().optional(),
    scope: hookScopeSchema,
    workspaceRoot: boundedPathSchema.nullable().optional(),
    templateId: nonEmptyIdSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (v) =>
      (v.kind === 'command' && Boolean(v.command && v.command.trim().length > 0)) ||
      (v.kind === 'prompt' && Boolean(v.prompt && v.prompt.trim().length > 0)),
    { error: () => t('errors.ipc.requiredHookAction') },
  );

export const hookDeleteInputSchema = z
  .object({
    id: nonEmptyIdSchema,
    scope: hookScopeSchema,
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

export const hookUpdateConfigInputSchema = z
  .object({
    disabledHookIds: z.array(nonEmptyIdSchema).max(512).optional(),
    autoDiscoverExternal: z
      .object({
        projectClaudeHooks: z.boolean().optional(),
      })
      .strict()
      .optional(),
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

export const hookSetTrustInputSchema = z
  .object({
    filePath: z.string().trim().min(1, { error: () => t('errors.ipc.requiredFilePath') }).max(1024),
    sha256: z.string().trim().regex(/^[0-9a-f]{64}$/i, { error: () => t('errors.ipc.sha256') }),
    trusted: z.boolean(),
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

export const hookTestInputSchema = z
  .object({
    hookId: nonEmptyIdSchema.optional(),
    draft: z
      .object({
        name: z.string().trim().min(1, { error: () => t('errors.ipc.requiredHookName') }).max(80),
        event: hookEventSchema,
        kind: hookKindSchema,
        matcher: z.string().trim().max(200).nullable().optional(),
        command: z.string().trim().max(8_000).nullable().optional(),
        prompt: z.string().trim().max(8_000).nullable().optional(),
        timeoutMs: z.number().int().min(500).max(60_000).optional(),
        onError: hookErrorPolicySchema,
      })
      .strict()
      .optional(),
    sampleToolName: z.string().trim().max(128).nullable().optional(),
    sampleArgs: z.unknown().refine(fitsSmallIpcJson, { error: ipcJsonLimitMessage }).pipe(z.record(z.string().max(128), z.unknown())).nullable().optional(),
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict()
  .refine((v) => Boolean(v.hookId || v.draft), { error: () => t('errors.ipc.requiredHookTestInput') });

export const hookClearLogsInputSchema = z
  .object({
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict()
  .optional();

export const getUsageStatsOverviewInputSchema = z
  .object({
    rangeDays: z.union([z.literal(7), z.literal(30)]).optional(),
  })
  .strict()
  .optional();

// ------------------------------------------------------ 模型用量分析（批 6 A2）
export { usageMonthlyBudgetSchema, usageRetentionDaysSchema } from './app-settings-schema.js';

/** 用量分析统一筛选器：时间范围必填（默认 30 天），其余维度可空。 */
export const UsageQueryFilterSchema = z
  .object({
    range: z.enum(['today', '7d', '30d', '90d', 'all']).default('30d'),
    projectId: nonEmptyIdSchema.nullable().optional(),
    providerId: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredId') })
      .max(ID_MAX, { error: () => t('errors.ipc.idLength', { limit: ID_MAX }) })
      .nullable()
      .optional(),
    modelId: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredId') })
      .max(256, { error: () => t('errors.ipc.idLength', { limit: 256 }) })
      .nullable()
      .optional(),
  })
  .strict();

const usagePageFields = {
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).max(1_000_000).optional(),
};

export const usageQueryOverviewInputSchema = UsageQueryFilterSchema.optional();
export const usageQueryRequestsInputSchema = UsageQueryFilterSchema.extend(usagePageFields)
  .strict()
  .optional();
export const usageQuerySessionsInputSchema = UsageQueryFilterSchema.extend(usagePageFields)
  .strict()
  .optional();
export const usageContextHealthInputSchema = UsageQueryFilterSchema.optional();
export const usageExportCsvInputSchema = UsageQueryFilterSchema.optional();
export const usageClearDataInputSchema = z.object({}).strict().optional();
export const usagePruneRetentionInputSchema = z
  .object({
    retentionDays: usageRetentionDaysSchema.optional(),
  })
  .strict()
  .optional();

const quotaWindowQueryFields = {
  providerId: providerConfigIdSchema.nullable().optional(),
  modelId: z
    .string()
    .trim()
    .min(1, { error: () => t('errors.ipc.requiredId') })
    .max(256, { error: () => t('errors.ipc.idLength', { limit: 256 }) })
    .nullable()
    .optional(),
};
export const quotaGetSnapshotInputSchema = z.object(quotaWindowQueryFields).strict().optional();
export const quotaRefreshInputSchema = z.object(quotaWindowQueryFields).strict().optional();
export const LocalQuotaRuleSchema = localQuotaRuleSchema;
export const quotaSaveLocalRulesInputSchema = z
  .object({
    rules: z.array(LocalQuotaRuleSchema).max(64),
  })
  .strict();

export const revealProjectFolderInputSchema = z
  .object({
    projectId: nonEmptyIdSchema,
  })
  .strict();

export const newSessionDraftSaveInputSchema = z
  .object({
    text: z.string().max(TEXT_MAX, { error: () => t('errors.ipc.newSessionDraftLength', { limit: TEXT_MAX }) }),
  })
  .strict();

export const dataDirMigrationInputSchema = z
  .object({
    targetDir: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredTargetPath') })
      .max(1024, { error: () => t('errors.ipc.targetPathLength') })
      .refine((v) => !v.includes('\0'), { error: () => t('errors.ipc.pathNull') }),
    newSessionDraft: z
      .string()
      .max(TEXT_MAX, { error: () => t('errors.ipc.newSessionDraftLength', { limit: TEXT_MAX }) })
      .optional(),
  })
  .strict();

export const relaunchAppInputSchema = z
  .object({
    continueActiveRuns: z.boolean().optional(),
  })
  .strict()
  .optional();

// ---------------------------------------------------------------- Plan 18: 官方可选插件 / 表情媒体 / 行内媒体 / 个人定时任务 v1

const SAFE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const pluginOfficialIdInputSchema = z
  .object({
    pluginId: z.string().trim().regex(SAFE_PLUGIN_ID_RE, { error: () => t('errors.ipc.officialPluginId') }),
  })
  .strict();

export const pluginOfficialUninstallInputSchema = z
  .object({
    pluginId: z.string().trim().regex(SAFE_PLUGIN_ID_RE, { error: () => t('errors.ipc.officialPluginId') }),
    removeData: z.boolean().optional(),
  })
  .strict();

export const pluginResolveStickerMediaInputSchema = z
  .object({
    pluginId: z.string().trim().regex(SAFE_PLUGIN_ID_RE, { error: () => t('errors.ipc.pluginId') }),
    stickerId: z
      .string()
      .trim()
      .min(1, { error: () => t('errors.ipc.requiredStickerId') })
      .max(256)
      .refine((v) => !v.includes('\0') && !v.includes('..'), { error: () => t('errors.ipc.invalidStickerId') }),
  })
  .strict();

export const workbenchResolveInlineMediaInputSchema = z
  .object({
    sessionId: nonEmptyIdSchema,
    path: boundedPathSchema,
  })
  .strict();

export const personalScheduleSpecSchema = z
  .object({
    kind: z.enum(['interval', 'daily', 'weekly', 'cron']),
    intervalMinutes: z.number().int().min(1).max(10_080).optional(),
    timeOfDay: z
      .string()
      .trim()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, { error: () => t('errors.ipc.clockFormat') })
      .optional(),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
    cronExpr: z.string().trim().min(5).max(120).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.kind === 'interval' && typeof val.intervalMinutes !== 'number') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['intervalMinutes'],
        message: t('errors.ipc.scheduleInterval'),
      });
    }
    if ((val.kind === 'daily' || val.kind === 'weekly') && !val.timeOfDay) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['timeOfDay'],
        message: t('errors.ipc.scheduleTime'),
      });
    }
    if (val.kind === 'weekly' && (!val.daysOfWeek || val.daysOfWeek.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['daysOfWeek'],
        message: t('errors.ipc.scheduleWeekday'),
      });
    }
    if (val.kind === 'cron' && (!val.cronExpr || val.cronExpr.trim().split(/\s+/).length !== 5)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cronExpr'],
        message: t('errors.ipc.scheduleCron'),
      });
    }
  });

export const savePersonalScheduleInputSchema = z
  .object({
    id: nonEmptyIdSchema.optional(),
    name: z.string().trim().min(1, { error: () => t('errors.ipc.requiredScheduleName') }).max(80),
    enabled: z.boolean().optional(),
    projectId: nonEmptyIdSchema.nullable().optional(),
    workspaceRoot: boundedPathSchema.nullable().optional(),
    prompt: z.string().trim().min(1, { error: () => t('errors.ipc.requiredSchedulePrompt') }).max(40_000),
    providerId: nonEmptyIdSchema.nullable().optional(),
    modelId: z.string().trim().min(1).max(128).nullable().optional(),
    permissionMode: permissionModeSchema,
    schedule: personalScheduleSpecSchema,
  })
  .strict();

export const personalScheduleIdInputSchema = z
  .object({
    id: nonEmptyIdSchema,
  })
  .strict();

export const personalScheduleToggleInputSchema = z
  .object({
    id: nonEmptyIdSchema,
    enabled: z.boolean(),
  })
  .strict();

const titlebarHexColorSchema = z
  .string()
  .trim()
  .max(16, { error: () => t('errors.ipc.titleBarColorLength') })
  .regex(/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/, { error: () => t('errors.ipc.titleBarColorFormat') });

export const setTitleBarOverlayInputSchema = z
  .object({
    color: titlebarHexColorSchema.optional(),
    symbolColor: titlebarHexColorSchema.optional(),
  })
  .strict()
  .optional();

const skillIdSchema = z
  .string()
  .trim()
  .min(1, { error: () => t('errors.ipc.requiredSkillId') })
  .max(512, { error: () => t('errors.ipc.skillIdLength') })
  .refine((v) => !v.includes('\0'), { error: () => t('errors.ipc.skillIdNull') });

const skillSlugInputSchema = z
  .string()
  .trim()
  .min(1, { error: () => t('errors.ipc.requiredSkillSlug') })
  .max(128, { error: () => t('errors.ipc.skillSlugLength') })
  .refine((v) => !v.includes('\0'), { error: () => t('errors.ipc.skillSlugNull') });

export const skillOptionalWorkspaceSchema = z
  .object({ workspaceRoot: boundedPathSchema.nullable().optional() })
  .strict()
  .optional();

export const skillReadContentSchema = z
  .object({
    skillId: skillIdSchema,
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

export const skillSaveSchema = z
  .object({
    slug: skillSlugInputSchema.optional(),
    originalSlug: skillSlugInputSchema.optional(),
    name: z.string().trim().min(1, { error: () => t('errors.ipc.requiredSkillName') }).max(120, { error: () => t('errors.ipc.skillNameLength') }),
    description: z.string().trim().min(1, { error: () => t('errors.ipc.requiredSkillDescription') }).max(500, { error: () => t('errors.ipc.skillDescriptionLength') }),
    body: z.string().trim().min(1, { error: () => t('errors.ipc.requiredSkillBody') }).max(256_000, { error: () => t('errors.ipc.skillBodyLength') }),
    scope: z.enum(['project', 'global']),
    workspaceRoot: boundedPathSchema.nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  })
  .strict();

export const skillDeleteSchema = z
  .object({
    slug: skillSlugInputSchema,
    scope: z.enum(['project', 'global']),
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

export const skillMountSchema = z
  .object({
    id: nonEmptyIdSchema,
    dirPath: boundedPathSchema,
    label: z.string().trim().max(120).optional(),
    enabled: z.boolean(),
    indexMode: z.enum(['on-demand', 'exposed']),
    addedAt: z.string().trim().min(1).max(64),
  })
  .strict();

export const skillUpdateConfigSchema = z
  .object({
    disabledSkillIds: z.array(skillIdSchema).max(1024).optional(),
    enabledMountedSkillIds: z.array(skillIdSchema).max(1024).optional(),
    disabledRuleIds: z.array(skillIdSchema).max(1024).optional(),
    autoDiscoverExternal: z
      .object({
        projectAgents: z.boolean(),
        projectClaude: z.boolean(),
        projectCursorRules: z.boolean(),
        globalAgents: z.boolean(),
      })
      .strict()
      .optional(),
    mounts: z.array(skillMountSchema).max(64).optional(),
    workspaceRoot: boundedPathSchema.nullable().optional(),
  })
  .strict();

export const listScopedBackgroundTasksInputSchema = z.object({ sessionId: nonEmptyIdSchema }).strict();
export const getBackgroundTaskTailInputSchema = listScopedBackgroundTasksInputSchema.extend({
  taskId: nonEmptyIdSchema,
  tailLines: z.number().int().min(1).max(200).optional(),
}).strict();
