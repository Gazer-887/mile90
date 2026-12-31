import { t } from '@shared/i18n/index.js';
import type {
  AttachmentInput,
  InspectAttachmentResult,
  PolishAction,
  PolishTextResult,
  TodoItem,
  VoiceEngineStatus,
} from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';

/**
 * 输入台与宿主之间的窄接口：所有可选能力都做存在性判断，
 * 宿主没提供时给出明确原因而不是静默失败。
 */

/**
 * 附件预检（U-07）：有会话时按会话工作区，草稿态（新会话页）按传入工作区。
 * 两者都走主进程同一条路径守卫；发送时的 resolveAttachments 仍是最终闸门。
 */
export async function inspectAttachment(input: {
  sessionId: string | null;
  workspaceRoot: string;
  path: string;
}): Promise<InspectAttachmentResult> {
  const bridge = getBridgeOrNull();
  if (!bridge?.inspectAttachment) {
    return {
      state: 'rejected',
      attachment: null,
      message: t('workbench.composerHostAttachmentCheckUnavailable'),
    };
  }
  try {
    return await bridge.inspectAttachment(input);
  } catch (err) {
    return {
      state: 'rejected',
      attachment: null,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pickAttachmentFiles(): Promise<{
  supported: boolean;
  canceled: boolean;
  paths: string[];
  mediaUrls?: Record<string, string>;
  error: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.pickAttachmentFiles) {
    return {
      supported: false,
      canceled: false,
      paths: [],
      error: t('workbench.composerHostFilePickerUnavailable'),
    };
  }
  try {
    const res = await bridge.pickAttachmentFiles({ title: t('workbench.composerHostPickAttachment') });
    return {
      supported: true,
      canceled: res.canceled,
      paths: res.paths,
      mediaUrls: res.mediaUrls,
      error: res.error ?? null,
    };
  } catch (err) {
    return {
      supported: true,
      canceled: false,
      paths: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function savePastedImage(
  dataUrl: string,
  suggestedName?: string,
): Promise<{ path: string | null; error: string | null }> {
  const bridge = getBridgeOrNull();
  if (!bridge?.savePastedImage) {
    return { path: null, error: t('workbench.composerHostPasteImageUnavailable') };
  }
  try {
    const res = await bridge.savePastedImage({ dataUrl, suggestedName });
    return { path: res.path ?? null, error: res.error ?? null };
  } catch (err) {
    return { path: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 拖拽文件的真实路径：只走 preload 的 webUtils，拿不到就返回 null。 */
export function resolveDroppedFilePath(file: File): string | null {
  const bridge = getBridgeOrNull();
  if (!bridge?.getPathForFile) {
    return null;
  }
  try {
    return bridge.getPathForFile(file);
  } catch {
    return null;
  }
}

export async function polishText(input: {
  sessionId?: string | null;
  text: string;
  action: PolishAction;
  providerId?: string;
  modelId?: string;
  requestId?: string;
}): Promise<PolishTextResult> {
  const bridge = getBridgeOrNull();
  if (!bridge?.polishText) {
    return {
      text: '',
      ok: false,
      message: t('workbench.composerHostPolishUnavailable'),
      providerId: null,
      modelId: null,
    };
  }
  try {
    return await bridge.polishText(input);
  } catch (err) {
    return {
      text: '',
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      providerId: null,
      modelId: null,
    };
  }
}

export async function cancelPolish(requestId: string): Promise<{ canceled: boolean }> {
  const bridge = getBridgeOrNull();
  if (!bridge?.cancelPolish || !requestId.trim()) {
    return { canceled: false };
  }
  try {
    return await bridge.cancelPolish({ requestId });
  } catch {
    return { canceled: false };
  }
}

export async function listSessionTodos(sessionId: string): Promise<TodoItem[]> {
  const bridge = getBridgeOrNull();
  if (!bridge?.listTodos) {
    return [];
  }
  try {
    return await bridge.listTodos({ sessionId });
  } catch {
    return [];
  }
}

export async function fetchVoiceEngineStatus(): Promise<VoiceEngineStatus> {
  const bridge = getBridgeOrNull();
  if (!bridge?.getVoiceEngineStatus) {
    return {
      installed: false,
      engineId: null,
      engineLabel: null,
      message: t('workbench.composerHostVoiceStatusUnavailable'),
    };
  }
  try {
    return await bridge.getVoiceEngineStatus();
  } catch (err) {
    return {
      installed: false,
      engineId: null,
      engineLabel: null,
      message: t('workbench.composerHostVoiceStatusFailed', { detail: err instanceof Error ? err.message : String(err) }),
    };
  }
}

/** 生成图片缩略图 data URL：只用于界面预览，不是内容真源。 */
export async function makeImageThumbnail(source: File | string, maxEdge = 112): Promise<string | null> {
  if (typeof document === 'undefined') return null;
  let bitmap: ImageBitmap | null = null;
  try {
    if (typeof source === 'string') {
      if (!/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(source)) return null;
      const image = new Image();
      image.src = source;
      await image.decode();
      return drawThumbnail(image, image.naturalWidth, image.naturalHeight, maxEdge);
    }
    bitmap = await createImageBitmap(source);
    return drawThumbnail(bitmap, bitmap.width, bitmap.height, maxEdge);
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

function drawThumbnail(source: CanvasImageSource, sourceWidth: number, sourceHeight: number, maxEdge: number) {
  if (!sourceWidth || !sourceHeight) return null;
  const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sourceWidth * scale));
  canvas.height = Math.max(1, Math.round(sourceHeight * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

export async function makeVideoThumbnail(source: File | string, signal: AbortSignal): Promise<string | null> {
  if (typeof document === 'undefined' || signal.aborted) return null;
  const video = document.createElement('video');
  const objectUrl = typeof source === 'string' ? null : URL.createObjectURL(source);
  try {
    return await new Promise((resolve) => {
      const timer = window.setTimeout(() => finish(null), 5000);
      const onAbort = () => finish(null);
      function finish(frame: string | null) {
        window.clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        video.onloadeddata = null;
        video.onerror = null;
        resolve(frame);
      }
      signal.addEventListener('abort', onAbort, { once: true });
      video.preload = 'auto';
      video.muted = true;
      if (typeof source === 'string' && source.startsWith('jiushililu-media://')) video.crossOrigin = 'anonymous';
      video.onloadeddata = () => {
        try {
          finish(drawThumbnail(video, video.videoWidth, video.videoHeight, 112));
        } catch {
          finish(null);
        }
      };
      video.onerror = onAbort;
      video.src = typeof source === 'string' ? source : objectUrl!;
    });
  } finally {
    video.removeAttribute('src');
    video.load();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error(t('workbench.composerHostReadImageFailed')));
    reader.readAsDataURL(file);
  });
}

export function toSendAttachments(
  attachments: readonly {
    state: string;
    attachment: { id: string; path: string; kind: 'image' | 'text'; name: string; sha256: string } | null;
  }[],
): AttachmentInput[] {
  return attachments
    .filter((item) => item.state === 'ok' && item.attachment)
    .map((item) => ({
      id: item.attachment!.id,
      path: item.attachment!.path,
      kind: item.attachment!.kind,
      name: item.attachment!.name,
      sha256: item.attachment!.sha256,
    }));
}
