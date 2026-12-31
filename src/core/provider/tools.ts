import { spillToolOutput, TOOL_SPILL_THRESHOLD } from '../tools/tool-output-spill.js';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod/v4';
import type { CoreErrorCode, JsonObject } from '../../shared/contracts.js';
import { CoreError, isCoreError, validationError } from '../errors.js';
import { getToolSchemas, type ToolSchemaDefinition } from '../tools/schemas.js';
import {
  redactSecrets,
  sanitizeOutboundText,
  sanitizeOutboundValue,
  sanitizeProviderError,
  shouldPreserveWorkspacePaths,
} from './config.js';
import {
  DEEPSEEK_DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  type DeepSeekToolEvent,
  type DeepSeekToolName,
  type ToolExecutorFn,
  type ToolExecutorInput,
} from './types.js';

/**
 * 解析本轮工具清单。
 *
 * `sessionId` 必须透传到 `getSchemas`：团队工具按成员角色裁剪（协调员全量 / 复核员只读…），
 * 宿主共享的是同一个执行器实例，只有 sessionId 能说清「这份清单给谁」。
 * 不透传的后果不是报错，而是**静默降级**：成员永远拿不到团队工具、只读角色也剥不掉写工具。
 */
function resolveOutboundSanitizeOptions(
  toolName: string,
  workspaceRoot: string | null | undefined,
  knownSecrets: readonly (string | null | undefined)[],
) {
  // memory / inspect_app 保留工作区标识，仍按原规则对主目录脱敏。
  return {
    workspaceRoot: toolName === 'memory' || toolName === 'inspect_app' ? undefined : workspaceRoot,
    knownSecrets,
    preserveWorkspacePaths: shouldPreserveWorkspacePaths(toolName),
  };
}

export function resolveToolDefinitions(
  input?: ToolExecutorInput,
  sessionId?: string | null,
): readonly ToolSchemaDefinition[] {
  const definitions = input && typeof input === 'object' && typeof input.getSchemas === 'function'
    ? input.getSchemas(
        sessionId === undefined
          ? { includeUnsupported: true }
          : { includeUnsupported: true, sessionId },
      )
    : getToolSchemas({ includeUnsupported: true });
  return [...definitions].sort((a, b) => {
    if (a.name === b.name) return 0;
    return a.name < b.name ? -1 : 1;
  });
}

interface JsonSchemaNode {
  type?: string;
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  description?: string;
  items?: JsonSchemaNode;
  enum?: unknown[];
}

export function jsonSchemaToZodSchema(node: JsonSchemaNode): z.ZodTypeAny {
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    if (node.enum.every((entry) => typeof entry === 'string')) {
      return z.enum(node.enum as [string, ...string[]]);
    }
    return z.union(
      node.enum.map((entry) =>
        z.literal(entry as string | number | boolean | null),
      ) as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]],
    );
  }

  switch (node.type) {
    case 'string': {
      let schema = z.string();
      if (typeof node.minLength === 'number') schema = schema.min(node.minLength);
      if (typeof node.maxLength === 'number') schema = schema.max(node.maxLength);
      return schema;
    }
    case 'integer': {
      let schema = z.number().int();
      if (typeof node.minimum === 'number') schema = schema.min(node.minimum);
      if (typeof node.maximum === 'number') schema = schema.max(node.maximum);
      return schema;
    }
    case 'number': {
      let schema = z.number();
      if (typeof node.minimum === 'number') schema = schema.min(node.minimum);
      if (typeof node.maximum === 'number') schema = schema.max(node.maximum);
      return schema;
    }
    case 'boolean':
      return z.boolean();
    case 'array':
      return z.array(node.items ? jsonSchemaToZodSchema(node.items) : z.unknown());
    case 'object':
      return objectNodeToZodSchema(node);
    default:
      return z.unknown();
  }
}

function objectNodeToZodSchema(node: JsonSchemaNode): z.ZodTypeAny {
  const properties = node.properties ?? {};
  const required = new Set(node.required ?? []);
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, propertyNode] of Object.entries(properties)) {
    const fieldSchema = jsonSchemaToZodSchema(propertyNode);
    shape[key] = required.has(key) ? fieldSchema : fieldSchema.optional();
  }
  return node.additionalProperties === false ? z.strictObject(shape) : z.object(shape);
}

export function parametersToZodSchema(parameters: JsonObject): z.ZodTypeAny {
  return objectNodeToZodSchema(parameters as JsonSchemaNode);
}

function schemaFor(definitions: readonly ToolSchemaDefinition[], name: string): z.ZodTypeAny {
  const definition = definitions.find((d) => d.name === name);
  if (!definition) {
    throw validationError(`执行端未声明工具 schema：${name}`);
  }
  return parametersToZodSchema(definition.parameters);
}

const CATALOG = getToolSchemas({ includeUnsupported: true });

export const readFileArgsSchema = schemaFor(CATALOG, 'read_file');
export const writeFileArgsSchema = schemaFor(CATALOG, 'write_file');
export const editFileArgsSchema = schemaFor(CATALOG, 'edit_file');
export const searchCodeArgsSchema = schemaFor(CATALOG, 'search_code');
export const listDirArgsSchema = schemaFor(CATALOG, 'list_dir');
export const findFilesArgsSchema = schemaFor(CATALOG, 'find_files');
export const fileHistoryArgsSchema = schemaFor(CATALOG, 'file_history');
export const runCommandArgsSchema = schemaFor(CATALOG, 'run_command');

export const DEEPSEEK_TOOL_SCHEMAS = {
  read_file: readFileArgsSchema,
  write_file: writeFileArgsSchema,
  edit_file: editFileArgsSchema,
  search_code: searchCodeArgsSchema,
  list_dir: listDirArgsSchema,
  find_files: findFilesArgsSchema,
  file_history: fileHistoryArgsSchema,
  run_command: runCommandArgsSchema,
} as const;

const CORE_ERROR_CODES = new Set<CoreErrorCode>([
  'UNSUPPORTED',
  'NOT_FOUND',
  'VALIDATION_ERROR',
  'STORAGE_ISOLATION_VIOLATION',
  'LEASE_CONFLICT',
  'APPROVAL_DENIED',
  'APPROVAL_MISMATCH',
  'PROVIDER_ERROR',
  'ABORTED',
  'ATTACHMENT_MISSING',
  'ATTACHMENT_CHANGED',
  'FILE_CHANGED_EXTERNALLY',
  'HOST_MISCONFIG',
  'INTERNAL_ERROR',
]);

function isCoreErrorCode(code: string): code is CoreErrorCode {
  return CORE_ERROR_CODES.has(code as CoreErrorCode);
}

export function isFatalToolErrorCode(code: string): boolean {
  return code === 'APPROVAL_DENIED' || code === 'APPROVAL_MISMATCH' || code === 'ABORTED';
}

/**
 * 判断工具返回值是否为命令进程的非零退出或超时结果（而非 CoreError 系统错误）。
 * 这类结果应保留真实的 exitCode / stdout / stderr 原样返回给模型，不能降级成 INTERNAL_ERROR 抛错。
 */
export function isCommandExitResult(rec: Record<string, unknown>): boolean {
  const hasExitStatus = typeof rec.exitCode === 'number' || rec.timedOut === true;
  if (!hasExitStatus) {
    return false;
  }
  if (typeof rec.code === 'string' && isCoreErrorCode(rec.code)) {
    return false;
  }
  return true;
}

export function normalizeToolExecutor(input: ToolExecutorInput): ToolExecutorFn {
  if (typeof input === 'function') {
    return input;
  }
  return (name, args, context) => input.executeTool(name, args, context);
}

export function boundToolOutput(
  output: unknown,
  maxChars: number = DEEPSEEK_DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  knownSecrets: readonly (string | null | undefined)[] = [],
  spill?: { storageDir: string; sessionId: string; workspaceRoot: string; toolName?: string },
): unknown {
  const limit = Math.max(256, Math.floor(maxChars));
  const trySpill = (safe: string, original?: unknown) => {
    if (!spill || safe.length <= TOOL_SPILL_THRESHOLD) return null;
    const record = typeof original === 'object' && original !== null ? original as Record<string, unknown> : null;
    const sanitizeOpts = {
      workspaceRoot: spill.workspaceRoot,
      knownSecrets,
      preserveWorkspacePaths: shouldPreserveWorkspacePaths(spill.toolName),
    };
    const outbound = (text: string) => sanitizeOutboundText(text, sanitizeOpts);
    const errorMetadata = record?.ok === false ? {
      ok: false,
      ...(typeof record.exitCode === 'number' ? { exitCode: record.exitCode } : {}),
      ...(record.timedOut === true ? { timedOut: true } : {}),
      ...(typeof record.code === 'string' && isCoreErrorCode(record.code) ? { code: record.code } : {}),
      ...(typeof record.message === 'string' ? { message: outbound(record.message).slice(0, 500) } : {}),
    } : {};
    try {
      const { content, ...fileMetadata } = record ?? {};
      if (spill.toolName === 'read_file' && typeof content === 'string') {
        // 保留正文行边界，read_tool_output 才能按行找回文件后段。
        const text = [outbound(JSON.stringify(fileMetadata, null, 2)), '[content]', outbound(content)].join('\n');
        return { ...spillToolOutput(spill.storageDir, spill.sessionId, text), ...errorMetadata };
      }
      const { stdout, stderr, ...metadata } = record ?? {};
      const text = typeof stdout === 'string' || typeof stderr === 'string'
        ? [
            outbound(JSON.stringify(metadata, null, 2)),
            ...(typeof stdout === 'string' ? ['[stdout]', outbound(stdout)] : []),
            ...(typeof stderr === 'string' ? ['[stderr]', outbound(stderr)] : []),
          ].join('\n')
        : outbound(original === undefined ? safe : JSON.stringify(original, null, 2));
      return { ...spillToolOutput(spill.storageDir, spill.sessionId, text), ...errorMetadata };
    } catch {
      const limitOnFailure = Math.min(limit, TOOL_SPILL_THRESHOLD);
      return { ...errorMetadata, truncated: true, originalChars: safe.length, maxChars: limitOnFailure,
        content: outbound(safe).slice(0, limitOnFailure), notice: '工具输出无法外置，已保留截断预览。' };
    }
  };

  if (typeof output === 'string') {
    const safe = redactSecrets(output, knownSecrets);
    const spilled = trySpill(safe);
    if (spilled) return spilled;
    if (safe.length <= limit) {
      return safe;
    }
    return {
      truncated: true,
      originalChars: safe.length,
      maxChars: limit,
      content: safe.slice(0, limit),
      notice: `工具输出已截断（原长度 ${safe.length} 字符，上限 ${limit} 字符）`,
    };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(output);
  } catch {
    const fallback = redactSecrets(String(output), knownSecrets);
    return fallback.length <= limit
      ? fallback
      : {
          truncated: true,
          originalChars: fallback.length,
          maxChars: limit,
          content: fallback.slice(0, limit),
          notice: `工具输出已截断（原长度 ${fallback.length} 字符，上限 ${limit} 字符）`,
        };
  }

  if (serialized === undefined) {
    return null;
  }

  const redactedSerialized = redactSecrets(serialized, knownSecrets);
  const spilled = trySpill(redactedSerialized, output);
  if (spilled) return spilled;
  if (redactedSerialized.length <= limit) {
    try {
      return JSON.parse(redactedSerialized) as unknown;
    } catch {
      return redactedSerialized;
    }
  }

  return {
    truncated: true,
    originalChars: redactedSerialized.length,
    maxChars: limit,
    preview: redactedSerialized.slice(0, limit),
    notice: `工具输出已截断（原长度 ${redactedSerialized.length} 字符，上限 ${limit} 字符）`,
  };
}

export interface ToolLoopExecutionState {
  currentStepIndex: number;
  fatalToolError: CoreError | null;
  recordedToolCallIds: Set<string>;
  toolAbortController: AbortController;
}

export interface BuildToolSetOptions {
  executor: ToolExecutorFn;
  definitions: readonly ToolSchemaDefinition[];
  /** 每步循环头部按需刷新工具定义（例如同轮建队后下一步立刻暴露团队工具）。 */
  refreshDefinitions?: () => readonly ToolSchemaDefinition[];
  sessionId: string;
  turnId: string;
  turnCallId: string;
  workspaceRoot: string;
  turnSignal: AbortSignal;
  state: ToolLoopExecutionState;
  maxOutputChars: number;
  spillDir?: string;
  knownSecrets: readonly (string | null | undefined)[];
  onToolEvent?: (event: DeepSeekToolEvent) => void | Promise<void>;
}

export interface BuiltToolSet {
  tools: ToolSet;
  exposedNames: ReadonlySet<DeepSeekToolName>;
  unavailableNames: ReadonlySet<string>;
  declaredNames: ReadonlySet<string>;
}

function createBoundedTool(params: {
  name: DeepSeekToolName;
  description: string;
  schema: z.ZodTypeAny;
  options: BuildToolSetOptions;
}) {
  const { name, description, schema, options } = params;

  return tool({
    description,
    inputSchema: schema,
    execute: async (rawInput, execOptions) => {
      if (options.state.fatalToolError !== null) {
        throw options.state.fatalToolError;
      }

      const toolCallId =
        typeof execOptions?.toolCallId === 'string' && execOptions.toolCallId.length > 0
          ? execOptions.toolCallId
          : `${options.turnCallId}_tool_${name}`;
      const baseSignal = execOptions?.abortSignal ?? options.turnSignal;
      const signal = AbortSignal.any([baseSignal, options.state.toolAbortController.signal]);
      const stepIndex = options.state.currentStepIndex;
      options.state.recordedToolCallIds.add(toolCallId);

      const parsed = schema.safeParse(rawInput);
      const safeRawInput =
        typeof rawInput === 'object' && rawInput !== null
          ? (rawInput as Record<string, unknown>)
          : {};

      if (!parsed.success) {
        const errMsg = `工具 ${name} 参数校验失败：${parsed.error.message}`;
        await options.onToolEvent?.({
          type: 'tool-call',
          sessionId: options.sessionId,
          turnId: options.turnId,
          callId: options.turnCallId,
          stepIndex,
          toolCallId,
          toolName: name,
          input: safeRawInput,
        });
        await options.onToolEvent?.({
          type: 'tool-result',
          sessionId: options.sessionId,
          turnId: options.turnId,
          callId: options.turnCallId,
          stepIndex,
          toolCallId,
          toolName: name,
          input: safeRawInput,
          output: { ok: false, code: 'VALIDATION_ERROR', message: errMsg },
          isError: true,
          errorCode: 'VALIDATION_ERROR',
          durationMs: 0,
        });
        throw validationError(errMsg);
      }

      const validatedArgs = parsed.data as Record<string, unknown>;

      await options.onToolEvent?.({
        type: 'tool-call',
        sessionId: options.sessionId,
        turnId: options.turnId,
        callId: options.turnCallId,
        stepIndex,
        toolCallId,
        toolName: name,
        input: validatedArgs,
      });

      const startedAtMs = performance.now();
      let rawResult: unknown;
      try {
        rawResult = await options.executor(name, validatedArgs, {
          sessionId: options.sessionId,
          turnId: options.turnId,
          callId: toolCallId,
          signal,
        });
      } catch (err) {
        const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));

        if (isCoreError(err)) {
          const safeErr = sanitizeProviderError(err, options.knownSecrets);
          await options.onToolEvent?.({
            type: 'tool-result',
            sessionId: options.sessionId,
            turnId: options.turnId,
            callId: options.turnCallId,
            stepIndex,
            toolCallId,
            toolName: name,
            input: validatedArgs,
            output: {
              ok: false,
              code: safeErr.code,
              message: safeErr.message,
            },
            isError: true,
            errorCode: safeErr.code,
            durationMs,
          });

          if (isFatalToolErrorCode(safeErr.code)) {
            options.state.fatalToolError = safeErr;
            options.state.toolAbortController.abort(safeErr);
            throw safeErr;
          }
          throw new CoreError(
            safeErr.code,
            sanitizeOutboundText(safeErr.message, {
              workspaceRoot: options.workspaceRoot,
              knownSecrets: options.knownSecrets,
            }),
            {
              recoverable: safeErr.recoverable,
              detail: safeErr.detail
                ? sanitizeOutboundText(safeErr.detail, {
                    workspaceRoot: options.workspaceRoot,
                    knownSecrets: options.knownSecrets,
                  })
                : null,
            },
          );
        }

        const safeErr = sanitizeProviderError(err, options.knownSecrets, `工具 ${name} 执行失败`);
        await options.onToolEvent?.({
          type: 'tool-result',
          sessionId: options.sessionId,
          turnId: options.turnId,
          callId: options.turnCallId,
          stepIndex,
          toolCallId,
          toolName: name,
          input: validatedArgs,
          output: {
            ok: false,
            code: safeErr.code,
            message: safeErr.message,
          },
          isError: true,
          errorCode: safeErr.code,
          durationMs,
        });
        throw new CoreError(
          safeErr.code,
          sanitizeOutboundText(safeErr.message, {
            workspaceRoot: options.workspaceRoot,
            knownSecrets: options.knownSecrets,
          }),
          { recoverable: safeErr.recoverable },
        );
      }

      const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
      const bounded = boundToolOutput(
        rawResult,
        options.maxOutputChars,
        options.knownSecrets,
        options.spillDir && name !== 'read_tool_output'
          ? { storageDir: options.spillDir, sessionId: options.sessionId, workspaceRoot: options.workspaceRoot, toolName: name }
          : undefined,
      );

      if (
        typeof bounded === 'object' &&
        bounded !== null &&
        (bounded as Record<string, unknown>).ok === false
      ) {
        const errRec = bounded as Record<string, unknown>;
        if (isCommandExitResult(errRec)) {
          await options.onToolEvent?.({
            type: 'tool-result',
            sessionId: options.sessionId,
            turnId: options.turnId,
            callId: options.turnCallId,
            stepIndex,
            toolCallId,
            toolName: name,
            input: validatedArgs,
            output: bounded,
            isError: true,
            errorCode: null,
            durationMs,
          });
          return sanitizeOutboundValue(
            bounded,
            resolveOutboundSanitizeOptions(name, options.workspaceRoot, options.knownSecrets),
          );
        }
        const rawCode = typeof errRec.code === 'string' ? errRec.code : 'INTERNAL_ERROR';
        const code = isCoreErrorCode(rawCode) ? rawCode : 'INTERNAL_ERROR';
        const msg =
          typeof errRec.message === 'string' && errRec.message.trim().length > 0
            ? redactSecrets(errRec.message, options.knownSecrets)
            : `工具 ${name} 执行失败`;

        await options.onToolEvent?.({
          type: 'tool-result',
          sessionId: options.sessionId,
          turnId: options.turnId,
          callId: options.turnCallId,
          stepIndex,
          toolCallId,
          toolName: name,
          input: validatedArgs,
          output: bounded,
          isError: true,
          errorCode: code,
          durationMs,
        });

        const outboundMsg = sanitizeOutboundText(msg, {
          workspaceRoot: options.workspaceRoot,
          knownSecrets: options.knownSecrets,
        });
        const resultErr = new CoreError(code, `[${code}] ${outboundMsg}`, { recoverable: true });
        if (isFatalToolErrorCode(code)) {
          options.state.fatalToolError = resultErr;
          options.state.toolAbortController.abort(resultErr);
        }
        throw resultErr;
      }

      await options.onToolEvent?.({
        type: 'tool-result',
        sessionId: options.sessionId,
        turnId: options.turnId,
        callId: options.turnCallId,
        stepIndex,
        toolCallId,
        toolName: name,
        input: validatedArgs,
        output: bounded,
        isError: false,
        errorCode: null,
        durationMs,
      });

      return sanitizeOutboundValue(
        bounded,
        resolveOutboundSanitizeOptions(name, options.workspaceRoot, options.knownSecrets),
      );
    },
  });
}

export function buildDeepSeekToolSet(options: BuildToolSetOptions): BuiltToolSet {
  const tools: ToolSet = {};
  const exposedNames = new Set<DeepSeekToolName>();
  const unavailableNames = new Set<string>();
  const declaredNames = new Set<string>();

  for (const definition of options.definitions) {
    declaredNames.add(definition.name);
    if (!definition.supported) {
      unavailableNames.add(definition.name);
      continue;
    }
    const name = definition.name as DeepSeekToolName;
    tools[name] = createBoundedTool({
      name,
      description: definition.description,
      schema: parametersToZodSchema(definition.parameters),
      options,
    });
    exposedNames.add(name);
  }

  return { tools, exposedNames, unavailableNames, declaredNames };
}

export interface BoundedToolExecutionResult {
  isError: boolean;
  errorCode: CoreErrorCode | null;
  output: unknown;
}

export async function executeBoundedToolCall(params: {
  toolCallId: string;
  toolName: string;
  rawInput: unknown;
  options: BuildToolSetOptions;
}): Promise<BoundedToolExecutionResult> {
  const { toolCallId, toolName, rawInput, options } = params;
  if (options.state.fatalToolError !== null) {
    throw options.state.fatalToolError;
  }

  const stepIndex = options.state.currentStepIndex;
  const safeRawInput =
    typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};

  const definition = options.definitions.find((d) => d.name === toolName);
  if (!definition || !definition.supported) {
    /**
     * 未知 / 未开放工具名 = **非致命**（P1，e2e #343/#346 真机实锤）。
     *
     * 为什么改：模型会把 GenUI 围栏名 `dsh-ui` 当工具调用（提示词反复教它输出 dsh-ui
     * 围栏，这个混淆是可预期的），原先这里设 fatalToolError + abort，**整轮直接 failed**，
     * 前面已经做完的工作全部作废——任何成员都会踩。正确的语义是：这是模型的一次可纠正
     * 误用，把「没有这个工具 + 该怎么做」回给它，让它继续跑。
     *
     * 真致命码（APPROVAL_DENIED / APPROVAL_MISMATCH / ABORTED）保持致命，不受此改动影响
     * ——那是安全与生命周期语义，不是模型笔误。
     */
    const message = sanitizeOutboundText(
      definition && !definition.supported
        ? `工具 ${toolName} 在当前版本不可用（执行端声明 supported=false，未开放给模型）。` +
            '请改用已有工具完成同一目的；若你想输出界面，请直接在回答正文里使用 ```dsh-ui 围栏。'
        : `没有名为 ${toolName} 的工具。若你想输出界面，请直接在回答正文里使用 \`\`\`dsh-ui 围栏；` +
            '若要操作文件或执行命令，请使用 write_file / edit_file / read_file / run_command 等已有工具。',
      { workspaceRoot: options.workspaceRoot, knownSecrets: options.knownSecrets },
    );
    options.state.recordedToolCallIds.add(toolCallId);
    await options.onToolEvent?.({
      type: 'tool-call',
      sessionId: options.sessionId,
      turnId: options.turnId,
      callId: options.turnCallId,
      stepIndex,
      toolCallId,
      toolName,
      input: safeRawInput,
    });
    await options.onToolEvent?.({
      type: 'tool-result',
      sessionId: options.sessionId,
      turnId: options.turnId,
      callId: options.turnCallId,
      stepIndex,
      toolCallId,
      toolName,
      input: safeRawInput,
      output: { ok: false, code: 'UNSUPPORTED', message },
      isError: true,
      errorCode: 'UNSUPPORTED',
      durationMs: 0,
    });
    // 不设 fatalToolError、不 abort：模型看见可行动指引后能自我纠正继续本轮。
    return {
      isError: true,
      errorCode: 'UNSUPPORTED',
      output: { ok: false, code: 'UNSUPPORTED', message },
    };
  }

  const schema = toolName.startsWith('mcp_')
    ? z.record(z.string(), z.unknown())
    : parametersToZodSchema(definition.parameters);
  options.state.recordedToolCallIds.add(toolCallId);

  const parsed = schema.safeParse(rawInput);
  if (!parsed.success) {
    const errMsg = sanitizeOutboundText(
      `工具 ${toolName} 参数校验失败：${parsed.error.message}`,
      { workspaceRoot: options.workspaceRoot, knownSecrets: options.knownSecrets },
    );
    await options.onToolEvent?.({
      type: 'tool-call',
      sessionId: options.sessionId,
      turnId: options.turnId,
      callId: options.turnCallId,
      stepIndex,
      toolCallId,
      toolName,
      input: safeRawInput,
    });
    const output = { ok: false, code: 'VALIDATION_ERROR', message: errMsg };
    await options.onToolEvent?.({
      type: 'tool-result',
      sessionId: options.sessionId,
      turnId: options.turnId,
      callId: options.turnCallId,
      stepIndex,
      toolCallId,
      toolName,
      input: safeRawInput,
      output,
      isError: true,
      errorCode: 'VALIDATION_ERROR',
      durationMs: 0,
    });
    return {
      isError: true,
      errorCode: 'VALIDATION_ERROR',
      output,
    };
  }

  const validatedArgs = parsed.data as Record<string, unknown>;
  const signal = AbortSignal.any([
    options.turnSignal,
    options.state.toolAbortController.signal,
  ]);

  await options.onToolEvent?.({
    type: 'tool-call',
    sessionId: options.sessionId,
    turnId: options.turnId,
    callId: options.turnCallId,
    stepIndex,
    toolCallId,
    toolName,
    input: validatedArgs,
  });

  const startedAtMs = performance.now();
  let rawResult: unknown;
  try {
    rawResult = await options.executor(toolName as DeepSeekToolName, validatedArgs, {
      sessionId: options.sessionId,
      turnId: options.turnId,
      callId: toolCallId,
      signal,
    });
  } catch (err) {
    const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
    const safeErr = sanitizeProviderError(
      err,
      options.knownSecrets,
      `工具 ${toolName} 执行失败`,
      '工具调用',
    );
    const sanitizedMsg = sanitizeOutboundText(safeErr.message, {
      workspaceRoot: options.workspaceRoot,
      knownSecrets: options.knownSecrets,
    });
    const output = {
      ok: false,
      code: safeErr.code,
      message: sanitizedMsg,
    };
    await options.onToolEvent?.({
      type: 'tool-result',
      sessionId: options.sessionId,
      turnId: options.turnId,
      callId: options.turnCallId,
      stepIndex,
      toolCallId,
      toolName,
      input: validatedArgs,
      output,
      isError: true,
      errorCode: safeErr.code,
      durationMs,
    });

    if (isFatalToolErrorCode(safeErr.code)) {
      const fatalErr = new CoreError(safeErr.code, sanitizedMsg, {
        recoverable: safeErr.recoverable,
        detail: safeErr.detail,
      });
      options.state.fatalToolError = fatalErr;
      options.state.toolAbortController.abort(fatalErr);
      throw fatalErr;
    }

    return {
      isError: true,
      errorCode: safeErr.code,
      output,
    };
  }

  const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
  const bounded = boundToolOutput(
    rawResult,
    options.maxOutputChars,
    options.knownSecrets,
    options.spillDir && toolName !== 'read_tool_output'
      ? { storageDir: options.spillDir, sessionId: options.sessionId, workspaceRoot: options.workspaceRoot, toolName }
      : undefined,
  );

  if (
    typeof bounded === 'object' &&
    bounded !== null &&
    (bounded as Record<string, unknown>).ok === false
  ) {
    const errRec = bounded as Record<string, unknown>;
    if (isCommandExitResult(errRec)) {
      await options.onToolEvent?.({
        type: 'tool-result',
        sessionId: options.sessionId,
        turnId: options.turnId,
        callId: options.turnCallId,
        stepIndex,
        toolCallId,
        toolName,
        input: validatedArgs,
        output: bounded,
        isError: true,
        errorCode: null,
        durationMs,
      });
      return {
        isError: true,
        errorCode: null,
        output: sanitizeOutboundValue(
          bounded,
          resolveOutboundSanitizeOptions(toolName, options.workspaceRoot, options.knownSecrets),
        ),
      };
    }
    const rawCode = typeof errRec.code === 'string' ? errRec.code : 'INTERNAL_ERROR';
    const code = isCoreErrorCode(rawCode) ? rawCode : 'INTERNAL_ERROR';
    const msg =
      typeof errRec.message === 'string' && errRec.message.trim().length > 0
        ? redactSecrets(errRec.message, options.knownSecrets)
        : `工具 ${toolName} 执行失败`;

    await options.onToolEvent?.({
      type: 'tool-result',
      sessionId: options.sessionId,
      turnId: options.turnId,
      callId: options.turnCallId,
      stepIndex,
      toolCallId,
      toolName,
      input: validatedArgs,
      output: bounded,
      isError: true,
      errorCode: code,
      durationMs,
    });

    const outboundMsg = sanitizeOutboundText(msg, {
      workspaceRoot: options.workspaceRoot,
      knownSecrets: options.knownSecrets,
    });
    if (isFatalToolErrorCode(code)) {
      const resultErr = new CoreError(code, `[${code}] ${outboundMsg}`, {
        recoverable: true,
      });
      options.state.fatalToolError = resultErr;
      options.state.toolAbortController.abort(resultErr);
      throw resultErr;
    }

    return {
      isError: true,
      errorCode: code,
      output: { ok: false, code, message: outboundMsg },
    };
  }

  await options.onToolEvent?.({
    type: 'tool-result',
    sessionId: options.sessionId,
    turnId: options.turnId,
    callId: options.turnCallId,
    stepIndex,
    toolCallId,
    toolName,
    input: validatedArgs,
    output: bounded,
    isError: false,
    errorCode: null,
    durationMs,
  });

  return {
    isError: false,
    errorCode: null,
    output: sanitizeOutboundValue(
      bounded,
      resolveOutboundSanitizeOptions(toolName, options.workspaceRoot, options.knownSecrets),
    ),
  };
}
