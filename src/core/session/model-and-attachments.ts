import path from 'node:path';
import type {
  AttachmentInput, InspectAttachmentInput, InspectAttachmentResult, PolishAction,
  PolishTextInput, PolishTextResult, ProviderConfigPublic, ProviderKeyStatus,
  SaveProviderConfigInput, Session, SetProviderKeyInput,
} from '../../shared/contracts.js';
import { unwrapAllComposerChips } from '../../shared/composer-chips.js';
import { resolveAttachment, type ResolvedAttachment } from '../attachments.js';
import { isCoreError, notFound, validationError } from '../errors.js';
import type { WorkbenchPort } from '../ports.js';
import type { SessionRuntimeState } from './session-state.js';
import { newId } from './session-state.js';

/**
 * 润色提示词：三种动作对应三种交付目标。
 * 统一要求「只回结果正文」——模型加解释会把结果污染成无法直接替换的段落。
 */
const POLISH_PROMPTS: Record<
  PolishAction,
  { system: string; instruction: string }
> = {
  proofread: {
    system:
      '你是中文技术写作校对员。只修正错别字、语法、标点与明显的事实性笔误，不改变原意、语气与结构。只输出修正后的全文，不要解释、不要加引号、不要写「修改说明」。',
    instruction: '请校对下面的内容，只输出修正后的全文：',
  },
  rewrite: {
    system:
      '你是中文技术写作编辑。在不改变事实与意图的前提下优化表达：去掉冗余、理顺语序、统一术语。保持原文语言（中文/英文）与 Markdown 结构。只输出改写后的全文，不要解释。',
    instruction: '请优化下面的表达，只输出改写后的全文：',
  },
  prompt: {
    system:
      '你是提示词工程师。把用户的口语化需求整理成结构化提示词，包含四段：背景、目标、约束、验收标准。保留用户给出的全部具体信息，不虚构事实。只输出整理后的提示词正文，不要解释。',
    instruction: '请把下面的需求整理成结构化提示词：',
  },
};

export async function listProviderConfigs(state: SessionRuntimeState): Promise<ProviderConfigPublic[]> {
  const configs = state.storage.listProviderConfigs();
  const result: ProviderConfigPublic[] = [];
  for (const cfg of configs) {
    const hasApiKey = await state.credentialPort.hasKey(cfg.id);
    result.push({ ...cfg, hasApiKey });
  }
  return result;
}

export async function saveProviderConfig(state: SessionRuntimeState, input: SaveProviderConfigInput): Promise<ProviderConfigPublic> {
  const saved = state.storage.saveProviderConfig(input);
  const hasApiKey = await state.credentialPort.hasKey(saved.id);
  return { ...saved, hasApiKey };
}

export async function deleteProviderConfig(state: SessionRuntimeState, providerId: string): Promise<{ deleted: boolean }> {
  const id = providerId.trim();
  if (!id) {
    throw validationError('providerId 不能为空');
  }
  const deleted = state.storage.deleteProviderConfig(id);
  try {
    await state.credentialPort.deleteKey(id);
  } catch (err) {
    if (!(isCoreError(err) && err.code === 'UNSUPPORTED')) {
      throw err;
    }
  }
  if (state.onProviderConfigDeleted) {
    await state.onProviderConfigDeleted(id);
  }
  return { deleted };
}

export async function hasProviderKey(state: SessionRuntimeState, providerId: string): Promise<ProviderKeyStatus> {
  const hasKey = await state.credentialPort.hasKey(providerId);
  return { providerId, hasKey };
}

export async function setProviderKey(state: SessionRuntimeState, input: SetProviderKeyInput): Promise<ProviderKeyStatus> {
  if (!input.providerId.trim() || !input.apiKey.trim()) {
    throw validationError('providerId 与 apiKey 不能为空');
  }
  await state.credentialPort.setKey(input.providerId.trim(), input.apiKey);
  const hasKey = await state.credentialPort.hasKey(input.providerId.trim());
  return { providerId: input.providerId.trim(), hasKey };
}

export async function deleteProviderKey(state: SessionRuntimeState, providerId: string): Promise<ProviderKeyStatus> {
  const id = providerId.trim();
  if (!id) {
    throw validationError('providerId 不能为空');
  }
  await state.credentialPort.deleteKey(id);
  const hasKey = await state.credentialPort.hasKey(id);
  return { providerId: id, hasKey };
}

export function getWorkbenchPort(state: SessionRuntimeState): WorkbenchPort {
  return state.workbenchPort;
}

/**
 * 附件校验：重新 stat/读文件，以磁盘真实值回填哈希与大小（不信任渲染端）。
 *
 * U-07：草稿态（新会话页，sessionId 为 null）按传入的 workspaceRoot 走同一套
 * 路径守卫与内容校验。守卫的实际口径是**拒绝 Vault / 受保护路径 / 凭证形态文件名**，
 * 不做工作区收窄（附件本就允许引用跨工作区文件，用户显式选择即授权）。
 * 有会话时一律以会话自身工作区为准，不采信渲染端传值。
 * 发送首条消息时 resolveAttachments 会再按真实会话工作区复核，失败整轮拒绝——
 * 本方法只是预检，不替代发送闸门。
 */
export async function inspectAttachment(state: SessionRuntimeState, input: InspectAttachmentInput): Promise<InspectAttachmentResult> {
  let workspaceRoot = input.workspaceRoot;
  if (input.sessionId) {
    const session = state.storage.getSession(input.sessionId);
    if (!session) {
      throw notFound('Session', input.sessionId);
    }
    workspaceRoot = session.workspaceRoot;
  } else if (!workspaceRoot.trim()) {
    throw validationError('草稿态附件必须提供工作区路径');
  }
  try {
    const resolved = await resolveAttachment(
      {
        sessionWorkspaceRoot: workspaceRoot,
        rawPath: input.path,
        now: state.clock.nowIso(),
      },
      { policy: state.attachmentPolicy },
    );
    // 图片顺手回传原始字节：渲染层沙箱下读不到本地文件，
    // 而这里已经读过一遍，附带一份 dataURL 就能出缩略图预览（U-07 规格 4）。
    // 只回传「预览用」的合理大小：超过 4 MiB 的图片不生成缩略图（base64 会膨胀 1/3，
    // 过大会把 IPC 和界面拖慢），附件本身照常可用，只是没有预览。
    const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
    const imageDataUrl =
      resolved.attachment.kind === 'image' && resolved.buffer.length > 0
        && resolved.buffer.length <= PREVIEW_MAX_BYTES
        ? `data:${resolved.attachment.mimeType ?? 'image/png'};base64,${resolved.buffer.toString('base64')}`
        : null;
    return {
      state: 'ok',
      attachment: resolved.attachment,
      message: null,
      imageDataUrl,
    };
  } catch (err) {
    const code = isCoreError(err) ? err.code : null;
    if (code === 'ATTACHMENT_MISSING') {
      return { state: 'missing', attachment: null, message: (err as Error).message };
    }
    if (code === 'ATTACHMENT_CHANGED') {
      return { state: 'changed', attachment: null, message: (err as Error).message };
    }
    const detail = isCoreError(err) ? err.detail : null;
    if (detail === 'ATTACHMENT_TOO_LARGE' || detail === 'ATTACHMENT_UNSUPPORTED_BINARY') {
      const fallbackPath = path.isAbsolute(input.path) ? input.path : path.resolve(workspaceRoot, input.path);
      return {
        state: 'rejected',
        attachment: null,
        message: (err as Error).message,
        fallbackReason: detail === 'ATTACHMENT_TOO_LARGE' ? 'too_large' : 'unsupported_binary',
        fallbackPath,
      };
    }
    return {
      state: 'rejected',
      attachment: null,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 发送前的统一附件解析：与 inspectAttachment 同一条校验链，失败即整轮拒绝。 */
export async function resolveAttachments(
  state: SessionRuntimeState,
  workspaceRoot: string,
  inputs: readonly AttachmentInput[],
): Promise<ResolvedAttachment[]> {
  const out: ResolvedAttachment[] = [];
  for (const item of inputs) {
    const resolved = await resolveAttachment(
      {
        sessionWorkspaceRoot: workspaceRoot,
        rawPath: item.path,
        declaredKind: item.kind,
        expectedSha256: item.sha256 ?? null,
        now: state.clock.nowIso(),
      },
      { policy: state.attachmentPolicy },
    );
    out.push(resolved);
  }
  return out;
}

export function resolveSessionModel(
  state: SessionRuntimeState,
  session: Session,
  overrideProviderId?: string | null,
  overrideModelId?: string | null,
  fallbackConfigured = false,
): { providerId: string; modelId: string } {
  const remembered = state.lastModelBySession.get(session.id);
  const needLatest = !overrideProviderId && !session.providerId && !remembered;
  const latestTurnWithModel = needLatest
    ? [...state.storage.listTurns(session.id)]
        .reverse()
        .find((t) => Boolean(t.providerId) && Boolean(t.modelId) && t.providerId !== 'default')
    : null;

  let providerId = (
    overrideProviderId ??
    session.providerId ??
    remembered?.providerId ??
    latestTurnWithModel?.providerId ??
    ''
  ).trim();
  let modelId = (
    overrideModelId ??
    session.modelId ??
    remembered?.modelId ??
    latestTurnWithModel?.modelId ??
    ''
  ).trim();

  if (fallbackConfigured && (!providerId || providerId === 'default')) {
    const configured = state.storage.listProviderConfigs();
    const firstValid = configured.find((p) => p.id.trim().length > 0);
    if (firstValid) {
      providerId = firstValid.id.trim();
      if (!modelId || modelId === 'default') {
        modelId = firstValid.defaultModelId.trim();
      }
    }
  }
  if (fallbackConfigured && providerId && (!modelId || modelId === 'default')) {
    const matched = state.storage.getProviderConfig(providerId);
    if (matched?.defaultModelId?.trim()) {
      modelId = matched.defaultModelId.trim();
    }
  }

  return {
    providerId: providerId || 'default',
    modelId: modelId || 'default',
  };
}

/** 取消在途润色请求（UX-17）：直接中止底层网络请求，不继续消耗 Token。 */
export function cancelPolish(state: SessionRuntimeState, requestId: string): { canceled: boolean } {
  const id = requestId.trim();
  if (!id) {
    return { canceled: false };
  }
  const controller = state.activePolishControllers.get(id);
  if (!controller) {
    return { canceled: false };
  }
  state.activePolishControllers.delete(id);
  if (!controller.signal.aborted) {
    controller.abort();
  }
  return { canceled: true };
}

function resolveStandaloneModel(
  state: SessionRuntimeState,
  overrideProviderId?: string | null,
  overrideModelId?: string | null,
): { providerId: string; modelId: string } {
  let providerId = (overrideProviderId ?? '').trim();
  let modelId = (overrideModelId ?? '').trim();

  if (!providerId || providerId === 'default') {
    const configured = state.storage.listProviderConfigs();
    const firstValid = configured.find((p) => p.id.trim().length > 0);
    if (firstValid) {
      providerId = firstValid.id.trim();
      if (!modelId || modelId === 'default') {
        modelId = firstValid.defaultModelId.trim();
      }
    }
  }
  if (providerId && (!modelId || modelId === 'default')) {
    const matched = state.storage.getProviderConfig(providerId);
    if (matched?.defaultModelId?.trim()) {
      modelId = matched.defaultModelId.trim();
    }
  }
  return {
    providerId: providerId || 'default',
    modelId: modelId || 'default',
  };
}

/**
 * 润色：复用当前模型做一次非流式补全，不写会话历史、不动草稿。
 * 支持新建会话页无 sessionId（UX-08）、真实辅助用量入账（UX-16）、真中断取消与截断提示（UX-17）。
 */
export async function polishText(state: SessionRuntimeState, input: PolishTextInput): Promise<PolishTextResult> {
  const normalizedSessionId = input.sessionId?.trim() || null;
  const session = normalizedSessionId ? state.storage.getSession(normalizedSessionId) : null;
  if (normalizedSessionId && !session) {
    throw notFound('Session', normalizedSessionId);
  }
  const text = unwrapAllComposerChips(input.text).trim();
  if (!text) {
    throw validationError('润色内容不能为空');
  }
  const { providerId, modelId } = session
    ? resolveSessionModel(state, session, input.providerId, input.modelId, true)
    : resolveStandaloneModel(state, input.providerId, input.modelId);

  if (!state.providerPort.completeOnceDetailed && !state.providerPort.completeOnce) {
    return {
      text: '',
      ok: false,
      message: '当前宿主未提供单次补全能力（completeOnce），无法润色；原文保持不变。',
      providerId,
      modelId,
    };
  }

  const requestId = input.requestId?.trim() || newId('polish');
  const previous = state.activePolishControllers.get(requestId);
  if (previous && !previous.signal.aborted) {
    previous.abort();
  }
  const controller = new AbortController();
  state.activePolishControllers.set(requestId, controller);

  const promptSpec = POLISH_PROMPTS[input.action];
  const requestPayload = {
    providerId,
    modelId,
    system: promptSpec.system,
    prompt: `${promptSpec.instruction}\n\n---\n${text}`,
    maxOutputTokens: 4000,
    timeoutMs: 60_000,
    signal: controller.signal,
    operation: 'polish' as const,
    sessionId: normalizedSessionId,
  };

  try {
    let rawText = '';
    let truncated = false;
    if (state.providerPort.completeOnceDetailed) {
      const detailed = await state.providerPort.completeOnceDetailed(requestPayload);
      rawText = detailed.text;
      truncated = detailed.truncated;
      if (detailed.usage) {
        state.service.recordAuxiliaryUsage({
          callId: `call_polish_${requestId}`,
          sessionId: normalizedSessionId,
          turnId: null,
          role: 'auxiliary',
          providerId,
          modelId,
          status: 'completed',
          inputTokens: detailed.usage.inputTokens,
          outputTokens: detailed.usage.outputTokens,
          cacheReadTokens: detailed.usage.cacheReadTokens,
          cacheWriteTokens: detailed.usage.cacheWriteTokens,
          reasoningTokens: detailed.usage.reasoningTokens,
          totalTokens: detailed.usage.totalTokens,
          cacheInclusion: detailed.usage.cacheInclusion,
          outputDurationMs: null,
          totalDurationMs: detailed.usage.totalDurationMs,
          contextInputTokens: null,
          contextWindowTokens: null,
          createdAt: state.clock.nowIso(),
        });
      }
    } else {
      rawText = await state.providerPort.completeOnce!(requestPayload);
    }

    if (controller.signal.aborted) {
      return {
        text: '',
        ok: false,
        message: '已取消润色',
        providerId,
        modelId,
        canceled: true,
      };
    }

    const cleaned = rawText.trim();
    if (!cleaned) {
      return {
        text: '',
        ok: false,
        message: '模型返回了空结果，原文保持不变。',
        providerId,
        modelId,
      };
    }
    return {
      text: cleaned,
      ok: true,
      message: null,
      providerId,
      modelId,
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (err) {
    if (controller.signal.aborted) {
      return {
        text: '',
        ok: false,
        message: '已取消润色',
        providerId,
        modelId,
        canceled: true,
      };
    }
    return {
      text: '',
      ok: false,
      message: `润色失败：${err instanceof Error ? err.message : String(err)}`,
      providerId,
      modelId,
    };
  } finally {
    if (state.activePolishControllers.get(requestId) === controller) {
      state.activePolishControllers.delete(requestId);
    }
  }
}
