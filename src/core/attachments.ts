import crypto from 'node:crypto';
import path from 'node:path';
import type { MessageAttachment } from '../shared/contracts.js';
import { CoreError, validationError } from './errors.js';
import type { ProviderContentPart } from './ports.js';
import {
  computeContentSha256,
  evaluateAttachmentPath,
  safeReadFileWithHandle,
  type PathPolicyConfig,
} from './security/index.js';
import { isBinaryBuffer } from './tools/diff.js';
import { detectPdf, detectVideoContainer, extractPdfText, type VideoContainer } from './pdf-text.js';

/**
 * 输入台附件：只引用原路径，不复制文件。
 *
 * 安全口径：
 * - 附件在**建立时**（用户点击/拖拽/粘贴）就完成路径校验与读取，因为此时还没有轮次，
 *   无法走轮次绑定的审批链；因此受保护路径与 Vault 一律硬拒绝，不给"先附着再审批"的口子。
 * - 跨工作区文件允许（用户显式选的文件就是他自己的授权），但绝对路径会原样写进消息附件，
 *   事后可在时间线核对。
 * - 发送时**重新**读盘并校验哈希：文件被移动/修改即拒绝发送并提示重选，
 *   避免"附着时是 A，发出去时变成 B"的静默漂移。
 */

/** 图片单文件上限：base64 会膨胀约 1/3，10 MiB 已是单条消息的合理上限。 */
export const ATTACHMENT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** 文本/代码单文件上限：与 read_file 的默认读取上限对齐。 */
export const ATTACHMENT_MAX_TEXT_BYTES = 2 * 1024 * 1024;
/** PDF 上限：要全量读进内存做流解压，20 MiB 已足够覆盖绝大多数文档。 */
export const ATTACHMENT_MAX_PDF_BYTES = 20 * 1024 * 1024;
/** 视频只登记元数据（读 16 字节头），上限给宽；不读内容就不怕大文件。 */
export const ATTACHMENT_MAX_VIDEO_BYTES = 512 * 1024 * 1024;
/** 单条消息最多附件数。 */
export const ATTACHMENT_MAX_COUNT = 8;
/** 单条消息附件总字节上限。 */
export const ATTACHMENT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
/** 文本附件拼进模型上下文的字符上限；超出即截断并标注。 */
export const ATTACHMENT_TEXT_INLINE_MAX_CHARS = 60_000;
/** 回放用文本预览长度（只是缓存，不是内容真源）。 */
export const ATTACHMENT_PREVIEW_CHARS = 4000;

export const ATTACHMENT_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

export type AttachmentImageMime = (typeof ATTACHMENT_IMAGE_MIME_TYPES)[number];

/** 按魔数判定图片类型；不认扩展名（扩展名可随意改，魔数不会）。 */
export function detectImageMime(buffer: Buffer): AttachmentImageMime | null {
  if (buffer.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return 'image/png';
    }
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    buffer.length >= 6 &&
    (buffer.toString('ascii', 0, 6) === 'GIF87a' || buffer.toString('ascii', 0, 6) === 'GIF89a')
  ) {
    return 'image/gif';
  }
  return null;
}

export function formatAttachmentSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface AttachmentServiceOptions {
  policy?: PathPolicyConfig;
  clock?: { nowIso(): string };
}

export interface ResolveAttachmentInput {
  sessionWorkspaceRoot: string;
  rawPath: string;
  /** 渲染端声明的类型；核心仍会按内容复核（图片必须魔数匹配，文本必须非二进制）。 */
  declaredKind?: 'image' | 'text' | 'pdf' | 'video';
  /** 期望哈希：提供时校验不一致即报 ATTACHMENT_CHANGED。 */
  expectedSha256?: string | null;
  /** 附件建立时间；缺省由调用方传入（核心不依赖系统时钟做逻辑判断）。 */
  now?: string;
}

export interface ResolvedAttachment {
  attachment: MessageAttachment;
  buffer: Buffer;
  /** PDF 提取出的完整文本（其它类型为 null）；避免发送时重复解析。 */
  extractedText?: string | null;
}

function newAttachmentId(): string {
  return `att_${crypto.randomUUID().replace(/-/g, '')}`;
}

function attachmentMissing(filePath: string): CoreError {
  return new CoreError(
    'ATTACHMENT_MISSING',
    `附件原文件已不存在或不可读：${path.basename(filePath)}（可能被移动或删除），请移除后重新选择`,
    { recoverable: true, detail: filePath },
  );
}

function attachmentChanged(filePath: string): CoreError {
  return new CoreError(
    'ATTACHMENT_CHANGED',
    `附件原文件内容已变化：${path.basename(filePath)}（哈希不一致），请移除后重新选择`,
    { recoverable: true, detail: filePath },
  );
}

/**
 * 校验并读取一个附件。
 * 路径守卫（Vault/受保护/危险语法）在这里硬拒绝；跨工作区放行但会记绝对路径。
 */
export async function resolveAttachment(
  input: ResolveAttachmentInput,
  options: AttachmentServiceOptions = {},
): Promise<ResolvedAttachment> {
  const rawPath = input.rawPath?.trim() ?? '';
  if (!rawPath) {
    throw validationError('附件路径不能为空');
  }

  const evaluation = evaluateAttachmentPath(rawPath, input.sessionWorkspaceRoot, options.policy);
  if (!evaluation.ok) {
    throw validationError(
      `附件路径不可用（${evaluation.reason ?? '未知原因'}）：${path.basename(rawPath)}`,
    );
  }
  if (!evaluation.exists || !evaluation.canonicalRealPath) {
    throw attachmentMissing(rawPath);
  }
  if (evaluation.isVaultPath) {
    throw validationError(
      `附件不允许来自受保护 Vault 路径：${path.basename(rawPath)}`,
    );
  }
  if (evaluation.isProtectedPath) {
    throw validationError(
      `附件不允许读取受保护路径（${evaluation.protectedReason ?? '受保护文件'}）：${path.basename(rawPath)}`,
    );
  }

  // 附件类型和大小来自同一个经过路径守卫验证的句柄。
  const prefix = await safeReadFileWithHandle(evaluation, 16).catch(() => null);
  if (!prefix) {
    throw attachmentMissing(rawPath);
  }
  const { buffer: head, sizeBytes } = prefix;
  const imageMime = detectImageMime(head);
  const isPdf = !imageMime && detectPdf(head);
  const videoContainer: VideoContainer | null =
    !imageMime && !isPdf ? detectVideoContainer(head) : null;
  const kind: 'image' | 'text' | 'pdf' | 'video' = imageMime
    ? 'image'
    : isPdf
      ? 'pdf'
      : videoContainer
        ? 'video'
        : 'text';

  if ((input.declaredKind === 'image' || evaluation.requiresImage) && kind !== 'image') {
    throw validationError(
      `文件内容不是受支持的图片格式（仅 png / jpeg / webp / gif）：${path.basename(rawPath)}`,
    );
  }

  const limit =
    kind === 'image'
      ? ATTACHMENT_MAX_IMAGE_BYTES
      : kind === 'pdf'
        ? ATTACHMENT_MAX_PDF_BYTES
        : kind === 'video'
          ? ATTACHMENT_MAX_VIDEO_BYTES
          : ATTACHMENT_MAX_TEXT_BYTES;
  if (sizeBytes > limit) {
    const label =
      kind === 'image' ? '图片' : kind === 'pdf' ? 'PDF' : kind === 'video' ? '视频' : '文本';
    throw validationError(
      `${label}附件超过 ${formatAttachmentSize(limit)} 上限：${path.basename(rawPath)}（${formatAttachmentSize(sizeBytes)}）`,
      'ATTACHMENT_TOO_LARGE',
    );
  }

  // 视频只留头部：内容不参与任何推断，不把几百 MB 读进内存。
  let buffer: Buffer;
  if (kind === 'video') {
    buffer = head;
  } else {
    let read;
    try {
      read = await safeReadFileWithHandle(evaluation, limit);
    } catch (err) {
      if (err instanceof CoreError && err.code === 'ATTACHMENT_MISSING') {
        throw err;
      }
      throw attachmentMissing(rawPath);
    }
    if (read.truncated || read.sizeBytes !== sizeBytes || !read.buffer.subarray(0, head.length).equals(head)) {
      throw attachmentChanged(rawPath);
    }
    buffer = read.buffer;
  }

  let previewText: string | null = null;
  let readNote: string | null = null;
  let extractedText: string | null = null;

  if (kind === 'text') {
    if (isBinaryBuffer(buffer)) {
      throw validationError(
        `文件看起来是二进制内容，当前只支持图片、文本/代码、PDF 与视频附件：${path.basename(rawPath)}`,
        'ATTACHMENT_UNSUPPORTED_BINARY',
      );
    }
    previewText = buffer.toString('utf8').slice(0, ATTACHMENT_PREVIEW_CHARS);
  } else if (kind === 'pdf') {
    const extracted = extractPdfText(buffer);
    if (extracted.ok) {
      extractedText = extracted.text;
      previewText = extracted.text.slice(0, ATTACHMENT_PREVIEW_CHARS);
    } else {
      readNote = extracted.reason;
    }
  } else if (kind === 'video') {
    readNote =
      '视频附件只登记文件信息（文件名、大小、容器格式），内容没有被读取——' +
      '当前链路不支持视频理解，请不要根据文件名推测内容。';
  }

  const sha256 = computeContentSha256(buffer);
  if (input.expectedSha256 && input.expectedSha256 !== sha256) {
    throw attachmentChanged(rawPath);
  }

  return {
    buffer,
    extractedText,
    attachment: {
      id: newAttachmentId(),
      kind,
      path: readCanonicalPath(evaluation),
      name: path.basename(readCanonicalPath(evaluation)),
      sha256,
      sizeBytes,
      mimeType: imageMime ?? (isPdf ? 'application/pdf' : videoContainer ? `video/${videoContainer}` : null),
      previewText,
      previewDataUrl: null,
      readNote,
      createdAt: input.now ?? new Date().toISOString(),
    },
  };
}

/** 路径守卫给的是规范化后的真实路径；单独抽出来避免重复非空断言。 */
function readCanonicalPath(evaluation: { canonicalRealPath: string | null }): string {
  return evaluation.canonicalRealPath!;
}

/** 单条消息的附件总量闸门：数量与总字节都在这里拦。 */
export function assertAttachmentBudget(attachments: readonly MessageAttachment[]): void {
  if (attachments.length > ATTACHMENT_MAX_COUNT) {
    throw validationError(
      `单条消息最多 ${ATTACHMENT_MAX_COUNT} 个附件，当前 ${attachments.length} 个`,
    );
  }
  const total = attachments.reduce((sum, item) => sum + item.sizeBytes, 0);
  if (total > ATTACHMENT_MAX_TOTAL_BYTES) {
    throw validationError(
      `单条消息附件总量超过 ${formatAttachmentSize(ATTACHMENT_MAX_TOTAL_BYTES)} 上限（当前 ${formatAttachmentSize(total)}）`,
    );
  }
}

/**
 * PDF / 视频这类「文档附件」的上下文块。
 *
 * 与 buildAttachmentTextBlock 的区别：带着类型与可读性说明，
 * 让模型一眼看到「这是 PDF 提取的文字」或「这个视频的内容我没读到」，
 * 避免它把文件名当内容、或把不可读当成空文件。
 */
export function buildDocumentTextBlock(
  attachment: MessageAttachment,
  docType: 'pdf' | 'video',
  body: string | null,
): string {
  if (!body) {
    return `<attachment type="${docType}" name="${attachment.name}" size="${attachment.sizeBytes}" readable="false">
${attachment.readNote ?? '内容不可读。'}
</attachment>`;
  }
  const truncated = body.length > ATTACHMENT_TEXT_INLINE_MAX_CHARS;
  const text = truncated
    ? `${body.slice(0, ATTACHMENT_TEXT_INLINE_MAX_CHARS)}
…（内容过长已截断，原始文件共 ${formatAttachmentSize(attachment.sizeBytes)}）`
    : body;
  return `<attachment type="${docType}" name="${attachment.name}" size="${attachment.sizeBytes}" readable="true" truncated="${truncated}">
${text}
</attachment>`;
}

/** 文本附件在模型上下文里的分隔块：文件名 + 内容，超长截断并标注。 */
export function buildAttachmentTextBlock(
  attachment: MessageAttachment,
  content: string,
): string {
  const truncated = content.length > ATTACHMENT_TEXT_INLINE_MAX_CHARS;
  const body = truncated
    ? `${content.slice(0, ATTACHMENT_TEXT_INLINE_MAX_CHARS)}\n…（内容过长已截断，原始文件共 ${formatAttachmentSize(attachment.sizeBytes)}）`
    : content;
  return `<attachment name="${attachment.name}" size="${attachment.sizeBytes}" truncated="${truncated}">\n${body}\n</attachment>`;
}

/**
 * 把用户输入与附件拼成模型侧 content parts。
 * 图片在前（模型先看到图再读文字更稳），文本附件在后；纯文本输入退化为单条 text part。
 */
export function buildUserContentParts(
  text: string,
  resolved: readonly ResolvedAttachment[],
): ProviderContentPart[] {
  const parts: ProviderContentPart[] = [];
  const trimmed = text.trim();
  if (trimmed) {
    parts.push({ type: 'text', text });
  }

  for (const item of resolved) {
    if (item.attachment.kind === 'image' && item.attachment.mimeType) {
      parts.push({
        type: 'image',
        mimeType: item.attachment.mimeType,
        dataBase64: item.buffer.toString('base64'),
      });
    }
  }

  for (const item of resolved) {
    const att = item.attachment;
    if (att.kind === 'text') {
      parts.push({
        type: 'text',
        text: buildAttachmentTextBlock(att, item.buffer.toString('utf8')),
      });
    } else if (att.kind === 'pdf') {
      // 提取失败时给 null：块里会写「内容不可读」，不伪装成空文档。
      parts.push({
        type: 'text',
        text: buildDocumentTextBlock(att, 'pdf', item.extractedText ?? null),
      });
    } else if (att.kind === 'video') {
      parts.push({
        type: 'text',
        text: buildDocumentTextBlock(att, 'video', null),
      });
    }
  }

  if (parts.length === 0) {
    parts.push({ type: 'text', text: '' });
  }
  return parts;
}

/** content parts 是否包含图片：用于「模型不支持图片」的发送前闸门。 */
export function contentPartsHaveImage(content: string | ProviderContentPart[]): boolean {
  return Array.isArray(content) && content.some((part) => part.type === 'image');
}
