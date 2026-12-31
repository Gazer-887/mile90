import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { CoreError } from '../core/errors.js';
import { t } from '../shared/i18n/index.js';
import type { WorkbenchLayoutCommand, WorkbenchLayoutSnapshot } from '../shared/workbench-window.js';

const MAX_MEDIA_TOKENS = 512;
const MAX_INLINE_MEDIA_BYTES = 50 * 1024 * 1024;

export type PathPolicyGuard = (absPath: string, authorizedRoot?: string) => boolean;

export interface WorkbenchMediaServerOptions {
  pathPolicyGuard?: PathPolicyGuard;
}

interface MediaTokenEntry {
  canonicalPath: string;
  authorizedRoot: string;
  fileName: string;
  dev: bigint;
  ino: bigint;
}

interface HtmlRootEntry {
  token: string;
  rootReal: string;
  normRootKey: string;
  entryFileReal: string;
  normEntryFileKey: string;
  tabId: string | null;
  pageId: string | null;
  sessionId: string | null;
  mode: 'static' | 'interactive';
}

const MEDIA_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.pdf': 'application/pdf',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const STATIC_MIME_MAP: Record<string, string> = {
  ...MEDIA_MIME_MAP,
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

const INLINE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

const BLOCKED_STATIC_SEGMENTS = new Set([
  '.git',
  '.env',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.npmrc',
  '.netrc',
  '.pypirc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

function normalizePathKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function guessMediaMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MEDIA_MIME_MAP[ext] ?? 'application/octet-stream';
}

function guessStaticMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return STATIC_MIME_MAP[ext] ?? 'application/octet-stream';
}

function isPathInsideRoot(rootReal: string, targetReal: string): boolean {
  const normRoot = normalizePathKey(rootReal);
  const normTarget = normalizePathKey(targetReal);
  if (normTarget === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normTarget.startsWith(prefix);
}

function isBlockedStaticSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (BLOCKED_STATIC_SEGMENTS.has(lower)) return true;
  if (lower.startsWith('.env.')) return true;
  return false;
}

function isAllowedStaticAssetPath(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  const segments = rel.split(path.sep).filter(Boolean);
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (isBlockedStaticSegment(seg)) return false;
  }
  const ext = path.extname(targetReal).toLowerCase();
  return Object.hasOwn(STATIC_MIME_MAP, ext);
}

function sanitizeDisplayFileName(rawName: string): string {
  const base = path.basename(rawName.trim()).replace(/[\r\n\0"/\\<>|:*?]/g, '_');
  return base || 'file';
}

function encodeRfc5987ValueChars(str: string): string {
  return encodeURIComponent(str).replace(
    /['()*!]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function hasValidImageMagic(ext: string, header: Buffer): boolean {
  switch (ext) {
    case '.png':
      return (
        header.length >= 8 &&
        header[0] === 0x89 &&
        header[1] === 0x50 &&
        header[2] === 0x4e &&
        header[3] === 0x47 &&
        header[4] === 0x0d &&
        header[5] === 0x0a &&
        header[6] === 0x1a &&
        header[7] === 0x0a
      );
    case '.jpg':
    case '.jpeg':
      return (
        header.length >= 3 &&
        header[0] === 0xff &&
        header[1] === 0xd8 &&
        header[2] === 0xff
      );
    case '.gif': {
      if (header.length < 6) return false;
      const sig = header.subarray(0, 6).toString('ascii');
      return sig === 'GIF87a' || sig === 'GIF89a';
    }
    case '.webp': {
      if (header.length < 12) return false;
      return (
        header.subarray(0, 4).toString('ascii') === 'RIFF' &&
        header.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }
    default:
      return false;
  }
}

function parseByteRange(
  rangeHeader: string,
  totalSize: number,
): { start: number; end: number } | 'invalid' {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return 'invalid';
  const startRaw = match[1] ?? '';
  const endRaw = match[2] ?? '';
  if (!startRaw && !endRaw) return 'invalid';
  if (totalSize === 0) return 'invalid';

  if (!startRaw) {
    const suffix = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }

  const start = Number.parseInt(startRaw, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) return 'invalid';
  if (!endRaw) {
    return { start, end: totalSize - 1 };
  }
  const end = Number.parseInt(endRaw, 10);
  if (!Number.isFinite(end) || end < start) return 'invalid';
  return { start, end: Math.min(end, totalSize - 1) };
}

function extractHtmlTitle(filePath: string): string {
  const fallback = path.basename(filePath);
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(16 * 1024);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, bytesRead).toString('utf8');
      const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head);
      const raw = m?.[1]?.replace(/\s+/g, ' ').trim();
      return raw || fallback;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return fallback;
  }
}

export class WorkbenchMediaServer {
  private readonly tokenToEntry = new Map<string, MediaTokenEntry>();
  private readonly pathToToken = new Map<string, string>();
  private readonly rootsByToken = new Map<string, HtmlRootEntry>();
  private pathPolicyGuard: PathPolicyGuard | undefined;
  private httpServer: http.Server | null = null;
  private httpPort: number | null = null;
  private serverStartPromise: Promise<number> | null = null;

  constructor(options: WorkbenchMediaServerOptions = {}) {
    this.pathPolicyGuard = options.pathPolicyGuard;
  }

  setPathPolicyGuard(guard: PathPolicyGuard | undefined): void {
    this.pathPolicyGuard = guard;
  }

  private deleteMediaToken(token: string): boolean {
    const entry = this.tokenToEntry.get(token);
    if (!entry) return false;
    this.tokenToEntry.delete(token);
    const key = normalizePathKey(entry.canonicalPath);
    if (this.pathToToken.get(key) === token) {
      this.pathToToken.delete(key);
    }
    return true;
  }

  registerMediaFile(
    canonicalPath: string,
    options?: { fileName?: string; authorizedRoot?: string },
  ): string {
    const realPath = fs.realpathSync(canonicalPath);
    const authorizedRoot = options?.authorizedRoot
      ? fs.realpathSync(options.authorizedRoot)
      : path.dirname(realPath);
    if (this.pathPolicyGuard && !this.pathPolicyGuard(realPath, authorizedRoot)) {
      throw new Error(t('errors.mediaPathDenied'));
    }
    const stat = fs.statSync(realPath, { bigint: true });
    if (!stat.isFile()) {
      throw new Error(t('errors.mediaNotFile'));
    }

    const pathKey = normalizePathKey(realPath);
    const fileName = sanitizeDisplayFileName(options?.fileName ?? path.basename(realPath));
    const existingToken = this.pathToToken.get(pathKey);
    if (existingToken) {
      const existingEntry = this.tokenToEntry.get(existingToken);
      if (
        existingEntry &&
        existingEntry.dev === stat.dev &&
        existingEntry.ino === stat.ino &&
        normalizePathKey(existingEntry.authorizedRoot) === normalizePathKey(authorizedRoot)
      ) {
        // 刷新 LRU 顺序
        this.tokenToEntry.delete(existingToken);
        this.tokenToEntry.set(existingToken, {
          ...existingEntry,
          fileName: options?.fileName ? fileName : existingEntry.fileName,
        });
        return `jiushililu-media://file/${existingToken}`;
      }
      this.deleteMediaToken(existingToken);
    }

    while (this.tokenToEntry.size >= MAX_MEDIA_TOKENS) {
      const oldest = this.tokenToEntry.keys().next().value as string | undefined;
      if (!oldest) break;
      this.deleteMediaToken(oldest);
    }

    const token = crypto.randomBytes(16).toString('hex');
    this.tokenToEntry.set(token, {
      canonicalPath: realPath,
      authorizedRoot,
      fileName,
      dev: stat.dev,
      ino: stat.ino,
    });
    this.pathToToken.set(pathKey, token);
    return `jiushililu-media://file/${token}`;
  }

  /**
   * 为正文内联表情包与工作区生成图片提供受控注册入口：
   * 校验扩展名 + 文件魔数（PNG/JPG/WEBP/GIF）+ realpath + 路径策略守卫。
   */
  registerInlineMediaFile(
    filePath: string,
    options?: { fileName?: string; authorizedRoot?: string },
  ): string {
    const ext = path.extname(filePath).toLowerCase();
    if (!INLINE_IMAGE_EXTENSIONS.has(ext)) {
      throw new Error(ext ? t('errors.inlineMediaUnsupportedExtension', { extension: ext }) : t('errors.inlineMediaMissingExtension'));
    }
    const realPath = fs.realpathSync(filePath);
    const authorizedRoot = options?.authorizedRoot
      ? fs.realpathSync(options.authorizedRoot)
      : path.dirname(realPath);
    if (this.pathPolicyGuard && !this.pathPolicyGuard(realPath, authorizedRoot)) {
      // IPC 会继续抛出 CoreError，保持原有错误码，也让拦截判断与消息语言无关。
      throw new CoreError('INTERNAL_ERROR', t('errors.inlineMediaPathDenied'));
    }

    const fd = fs.openSync(realPath, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw new Error(t('errors.inlineMediaNotFile'));
      }
      if (stat.size <= 0 || stat.size > MAX_INLINE_MEDIA_BYTES) {
        throw new Error(t('errors.inlineMediaSizeInvalid', { size: stat.size }));
      }
      const header = Buffer.alloc(16);
      const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
      if (!hasValidImageMagic(ext, header.subarray(0, bytesRead))) {
        throw new Error(t('errors.inlineMediaSignatureMismatch'));
      }
    } finally {
      fs.closeSync(fd);
    }

    return this.registerMediaFile(realPath, { ...options, authorizedRoot });
  }

  registerStickerFile(
    filePath: string,
    options?: { fileName?: string; authorizedRoot?: string },
  ): string {
    return this.registerInlineMediaFile(filePath, options);
  }

  revokeMediaToken(tokenOrUrl: string): boolean {
    const trimmed = tokenOrUrl.trim();
    if (!trimmed) return false;
    let token = trimmed;
    if (trimmed.startsWith('jiushililu-media://')) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.hostname !== 'file') return false;
        token = parsed.pathname.replace(/^\/+/, '');
      } catch {
        return false;
      }
    }
    return this.deleteMediaToken(token);
  }

  async handleMediaRequest(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(request.url);
    } catch {
      return new Response('Not Found', { status: 404 });
    }
    if (parsedUrl.hostname !== 'file') {
      return new Response('Not Found', { status: 404 });
    }

    const token = parsedUrl.pathname.replace(/^\/+/, '');
    const entry = this.tokenToEntry.get(token);
    if (!entry) {
      return new Response('Not Found', { status: 404 });
    }

    if (this.pathPolicyGuard && !this.pathPolicyGuard(entry.canonicalPath, entry.authorizedRoot)) {
      this.deleteMediaToken(token);
      return new Response('Forbidden', { status: 403 });
    }

    let fh: fs.promises.FileHandle;
    try {
      fh = await fs.promises.open(entry.canonicalPath, 'r');
    } catch {
      return new Response('Not Found', { status: 404 });
    }

    let streamOwnedByResponse = false;
    try {
      const fstat = await fh.stat({ bigint: true });
      if (!fstat.isFile()) {
        this.deleteMediaToken(token);
        return new Response('Not Found', { status: 404 });
      }
      let currentReal: string;
      let currentStat: fs.BigIntStats;
      try {
        currentReal = await fs.promises.realpath(entry.canonicalPath);
        currentStat = await fs.promises.stat(currentReal, { bigint: true });
      } catch {
        this.deleteMediaToken(token);
        return new Response('Not Found', { status: 404 });
      }
      if (
        normalizePathKey(currentReal) !== normalizePathKey(entry.canonicalPath) ||
        fstat.dev !== entry.dev ||
        fstat.ino !== entry.ino ||
        fstat.dev !== currentStat.dev ||
        fstat.ino !== currentStat.ino ||
        (this.pathPolicyGuard && !this.pathPolicyGuard(currentReal, entry.authorizedRoot))
      ) {
        this.deleteMediaToken(token);
        return new Response('Forbidden', { status: 403 });
      }

      const totalSize = Number(fstat.size);
      const mimeType = guessMediaMimeType(entry.canonicalPath);
      const requestedName = parsedUrl.searchParams.get('name');
      const displayName = sanitizeDisplayFileName(requestedName || entry.fileName);
      const encodedName = encodeRfc5987ValueChars(displayName);
      const baseHeaders: Record<string, string> = {
        'Content-Type': mimeType,
        'Content-Disposition': `inline; filename*=UTF-8''${encodedName}`,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        ...(mimeType === 'image/svg+xml'
          ? { 'Content-Security-Policy': SVG_CONTENT_SECURITY_POLICY }
          : {}),
      };

      const rangeHeader = request.headers.get('range');
      let start = 0;
      let end = Math.max(0, totalSize - 1);
      let status = 200;

      if (rangeHeader !== null) {
        const parsedRange = parseByteRange(rangeHeader, totalSize);
        if (parsedRange === 'invalid') {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: {
              ...baseHeaders,
              'Content-Range': `bytes */${totalSize}`,
            },
          });
        }
        start = parsedRange.start;
        end = parsedRange.end;
        status = 206;
        baseHeaders['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
      }

      const contentLength = totalSize === 0 ? 0 : end - start + 1;
      baseHeaders['Content-Length'] = String(contentLength);

      if (method === 'HEAD') {
        return new Response(null, { status, headers: baseHeaders });
      }
      if (contentLength === 0) {
        return new Response(new Uint8Array(0), { status, headers: baseHeaders });
      }

      const stream = fh.createReadStream({ start, end });
      streamOwnedByResponse = true;
      const abortHandler = () => {
        stream.destroy();
      };
      request.signal?.addEventListener('abort', abortHandler, { once: true });
      stream.once('close', () => {
        request.signal?.removeEventListener('abort', abortHandler);
      });

      const body = Readable.toWeb(stream) as unknown as ConstructorParameters<typeof Response>[0];
      return new Response(body, { status, headers: baseHeaders });
    } finally {
      if (!streamOwnedByResponse) {
        await fh.close().catch(() => {});
      }
    }
  }

  async serveHtmlFile(input: {
    rootDir: string;
    filePath: string;
    tabId?: string;
    pageId?: string;
    sessionId?: string;
    mode?: 'static' | 'interactive';
  }): Promise<{ url: string; title: string; token: string }> {
    const rootReal = fs.realpathSync(input.rootDir);
    const fileReal = fs.realpathSync(input.filePath);
    if (!isPathInsideRoot(rootReal, fileReal)) {
      throw new Error(t('errors.htmlOutsideWorkspace'));
    }
    if (this.pathPolicyGuard && !this.pathPolicyGuard(fileReal, rootReal)) {
      throw new Error(t('errors.htmlPathDenied'));
    }
    const ext = path.extname(fileReal).toLowerCase();
    if (ext !== '.html' && ext !== '.htm') {
      throw new Error(t('errors.htmlUnsupportedExtension'));
    }
    if (!isAllowedStaticAssetPath(rootReal, fileReal)) {
      throw new Error(t('errors.htmlStaticPathDenied'));
    }
    const stat = fs.statSync(fileReal);
    if (!stat.isFile()) {
      throw new Error(t('errors.htmlNotFile'));
    }

    // S22：禁止跨页签按工作区根复用令牌；同一页签重开新页面时先撤销该页签旧令牌
    const tabId = typeof input.tabId === 'string' && input.tabId.trim() ? input.tabId.trim() : null;
    const pageId =
      typeof input.pageId === 'string' && input.pageId.trim() ? input.pageId.trim() : null;
    const sessionId =
      typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null;
    if (tabId) {
      this.revokeHtmlTokensForTab(tabId);
    }

    const normRootKey = normalizePathKey(rootReal);
    const token = crypto.randomBytes(16).toString('hex');
    const rootEntry: HtmlRootEntry = {
      token,
      rootReal,
      normRootKey,
      entryFileReal: fileReal,
      normEntryFileKey: normalizePathKey(fileReal),
      tabId,
      pageId,
      sessionId,
      mode: input.mode === 'static' ? 'static' : 'interactive',
    };
    this.rootsByToken.set(token, rootEntry);
    while (this.rootsByToken.size > 64) {
      const oldestKey = this.rootsByToken.keys().next().value;
      if (oldestKey === undefined) break;
      this.rootsByToken.delete(oldestKey);
    }

    const port = await this.ensureHttpServer();
    const rel = path.relative(rootReal, fileReal).split(path.sep).map(encodeURIComponent).join('/');
    return {
      url: `http://127.0.0.1:${port}/${token}/${rel}`,
      title: extractHtmlTitle(fileReal),
      token,
    };
  }

  private extractHtmlToken(tokenOrUrl: string): string | null {
    const trimmed = tokenOrUrl.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      try {
        const parsed = new URL(trimmed);
        const seg = parsed.pathname.split('/').filter(Boolean)[0];
        return seg ?? null;
      } catch {
        return null;
      }
    }
    return trimmed;
  }

  isLocalHtmlPreviewUrl(url: string | null | undefined): boolean {
    if (this.httpPort === null || typeof url !== 'string' || !url.trim()) {
      return false;
    }
    try {
      const parsed = new URL(url.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      if (parsed.port !== String(this.httpPort)) {
        return false;
      }
      const host = parsed.hostname.toLowerCase();
      return (
        host === '127.0.0.1' ||
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host === '[::1]' ||
        host === '::1' ||
        host === '0.0.0.0' ||
        /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
        host.startsWith('[::ffff:127.')
      );
    } catch {
      return false;
    }
  }

  canBindHtmlTokenToTab(
    tokenOrUrl: string,
    tabId: string | null,
    sessionId: string | null,
  ): boolean {
    const token = this.extractHtmlToken(tokenOrUrl);
    if (!token) return false;
    const entry = this.rootsByToken.get(token);
    if (!entry) return false;

    const cleanSessionId =
      typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    const cleanTabId =
      typeof tabId === 'string' && tabId.trim() ? tabId.trim() : null;

    if (!cleanSessionId) {
      return false;
    }
    if (entry.sessionId !== null && cleanSessionId !== entry.sessionId) {
      return false;
    }
    if (entry.tabId !== null && cleanTabId !== entry.tabId) {
      return false;
    }
    return true;
  }

  canBindHtmlTokenToPage(
    tokenOrUrl: string,
    pageId: string | null,
    context?: { tabId?: string | null; sessionId?: string | null },
  ): boolean {
    const token = this.extractHtmlToken(tokenOrUrl);
    if (!token) return false;
    const entry = this.rootsByToken.get(token);
    if (!entry) return false;

    const cleanSessionId =
      typeof context?.sessionId === 'string' && context.sessionId.trim()
        ? context.sessionId.trim()
        : null;
    const cleanTabId =
      typeof context?.tabId === 'string' && context.tabId.trim()
        ? context.tabId.trim()
        : null;
    const cleanPageId =
      typeof pageId === 'string' && pageId.trim() ? pageId.trim() : null;

    if (!cleanSessionId) {
      return false;
    }
    if (entry.sessionId !== null && cleanSessionId !== entry.sessionId) {
      return false;
    }
    if (entry.tabId !== null && cleanTabId !== entry.tabId) {
      return false;
    }
    if (entry.pageId !== null && cleanPageId !== entry.pageId) {
      return false;
    }
    return true;
  }

  /** 将已签发 HTML 预览令牌补填绑定到工作台浏览器页签（签发归属固定，禁止跨会话或跨页签覆写，S22）。 */
  bindHtmlTokenToTab(tokenOrUrl: string, tabId: string, sessionId?: string | null): boolean {
    const cleanTabId = typeof tabId === 'string' ? tabId.trim() : '';
    if (!cleanTabId) return false;
    const token = this.extractHtmlToken(tokenOrUrl);
    if (!token) return false;
    const entry = this.rootsByToken.get(token);
    if (!entry) return false;

    const cleanSessionId =
      typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    if (entry.sessionId !== null && cleanSessionId !== entry.sessionId) {
      return false;
    }
    if (entry.tabId !== null && entry.tabId !== cleanTabId) {
      return false;
    }

    for (const [otherToken, other] of this.rootsByToken.entries()) {
      if (otherToken !== token && other.tabId === cleanTabId) {
        this.rootsByToken.delete(otherToken);
      }
    }
    if (entry.tabId === null) {
      entry.tabId = cleanTabId;
    }
    if (entry.sessionId === null && cleanSessionId !== null) {
      entry.sessionId = cleanSessionId;
    }
    return true;
  }

  /**
   * 将已签发 HTML 预览令牌绑定到真实 BrowserService 页面 ID，
   * 绑定前校验签发会话与工作台页签归属，并禁止其他页面重新绑定抢占撤权归属（S22）。
   */
  bindHtmlTokenToPage(
    tokenOrUrl: string,
    pageId: string,
    context?: { tabId?: string | null; sessionId?: string | null },
  ): boolean {
    const cleanPageId = typeof pageId === 'string' ? pageId.trim() : '';
    if (!cleanPageId) return false;
    const token = this.extractHtmlToken(tokenOrUrl);
    if (!token) return false;
    const entry = this.rootsByToken.get(token);
    if (!entry) return false;

    const cleanSessionId =
      typeof context?.sessionId === 'string' && context.sessionId.trim()
        ? context.sessionId.trim()
        : null;
    const cleanTabId =
      typeof context?.tabId === 'string' && context.tabId.trim()
        ? context.tabId.trim()
        : null;

    if (entry.sessionId !== null && cleanSessionId !== entry.sessionId) {
      return false;
    }
    if (entry.tabId !== null && cleanTabId !== entry.tabId) {
      return false;
    }
    if (entry.pageId !== null && entry.pageId !== cleanPageId) {
      return false;
    }

    entry.pageId = cleanPageId;
    return true;
  }

  revokeHtmlToken(tokenOrUrl: string): boolean {
    const token = this.extractHtmlToken(tokenOrUrl);
    if (!token) return false;
    return this.rootsByToken.delete(token);
  }

  revokeHtmlTokensForRoot(rootDir: string): number {
    let normKey: string;
    try {
      normKey = normalizePathKey(fs.realpathSync(rootDir));
    } catch {
      normKey = normalizePathKey(path.resolve(rootDir));
    }
    let revoked = 0;
    for (const [token, entry] of this.rootsByToken.entries()) {
      if (entry.normRootKey === normKey) {
        this.rootsByToken.delete(token);
        revoked += 1;
      }
    }
    return revoked;
  }

  revokeHtmlTokensForTab(tabId: string): number {
    if (!tabId) return 0;
    let revoked = 0;
    for (const [token, entry] of this.rootsByToken.entries()) {
      if (entry.tabId === tabId) {
        this.rootsByToken.delete(token);
        revoked += 1;
      }
    }
    return revoked;
  }

  revokeHtmlTokensForPage(pageId: string): number {
    const cleanPageId = typeof pageId === 'string' ? pageId.trim() : '';
    if (!cleanPageId) return 0;
    let revoked = 0;
    for (const [token, entry] of this.rootsByToken.entries()) {
      if (entry.pageId === cleanPageId) {
        this.rootsByToken.delete(token);
        revoked += 1;
      }
    }
    return revoked;
  }

  revokeHtmlTokensForSession(sessionId: string): number {
    if (!sessionId) return 0;
    let revoked = 0;
    for (const [token, entry] of this.rootsByToken.entries()) {
      if (entry.sessionId === sessionId) {
        this.rootsByToken.delete(token);
        revoked += 1;
      }
    }
    return revoked;
  }

  private async ensureHttpServer(): Promise<number> {
    if (this.httpPort !== null && this.httpServer) {
      return this.httpPort;
    }
    if (this.serverStartPromise) {
      return this.serverStartPromise;
    }

    this.serverStartPromise = new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handleStaticHttpRequest(req, res);
      });
      server.once('error', (err) => {
        this.serverStartPromise = null;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          this.serverStartPromise = null;
          reject(new Error(t('errors.mediaPortUnavailable')));
          return;
        }
        this.httpServer = server;
        this.httpPort = addr.port;
        resolve(addr.port);
      });
    });

    return this.serverStartPromise;
  }

  private handleStaticHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('Method Not Allowed');
      return;
    }

    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
    if (this.httpPort !== null && hostHeader !== `127.0.0.1:${this.httpPort}`) {
      res.writeHead(403, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('Forbidden');
      return;
    }

    const rawPath = (req.url ?? '/').split('?')[0]?.split('#')[0] ?? '/';
    const pathname = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;

    const rawSegments = pathname.split('/').filter((s) => s.length > 0);
    if (rawSegments.length < 2) {
      res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not Found');
      return;
    }

    const rootToken = rawSegments[0]!;
    const rootEntry = this.rootsByToken.get(rootToken);
    if (!rootEntry) {
      res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not Found');
      return;
    }
    const rootReal = rootEntry.rootReal;

    const relSegments: string[] = [];
    for (const rawSeg of rawSegments.slice(1)) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawSeg);
      } catch {
        res.writeHead(400, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end('Bad Request');
        return;
      }
      if (
        !decoded ||
        decoded === '.' ||
        decoded === '..' ||
        decoded.includes('\0') ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        /^[A-Za-z]:/.test(decoded)
      ) {
        res.writeHead(403, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end('Forbidden');
        return;
      }
      if (isBlockedStaticSegment(decoded)) {
        res.writeHead(403, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end('Forbidden');
        return;
      }
      relSegments.push(decoded);
    }

    const candidate = path.resolve(rootReal, ...relSegments);
    let targetReal: string;
    try {
      targetReal = fs.realpathSync(candidate);
    } catch {
      res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not Found');
      return;
    }

    if (!isPathInsideRoot(rootReal, targetReal)) {
      res.writeHead(403, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('Forbidden');
      return;
    }

    let preStat: fs.BigIntStats;
    try {
      preStat = fs.statSync(targetReal, { bigint: true });
      if (preStat.isDirectory()) {
        const indexPath = path.join(targetReal, 'index.html');
        const indexReal = fs.realpathSync(indexPath);
        if (
          !isPathInsideRoot(rootReal, indexReal) ||
          normalizePathKey(indexReal) !== rootEntry.normEntryFileKey
        ) {
          res.writeHead(403, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          res.end('Forbidden');
          return;
        }
        targetReal = indexReal;
        preStat = fs.statSync(targetReal, { bigint: true });
      }
    } catch {
      res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not Found');
      return;
    }

    // S22（Q5）：HTML 文档严格限定为本令牌登记的 entryFile；非 HTML 配套静态资源限工作区根白名单
    const isAllowedHtmlOrAsset = (resolvedPath: string): boolean => {
      if (!isPathInsideRoot(rootReal, resolvedPath)) return false;
      if (!isAllowedStaticAssetPath(rootReal, resolvedPath)) return false;
      const ext = path.extname(resolvedPath).toLowerCase();
      if (
        (ext === '.html' || ext === '.htm') &&
        normalizePathKey(resolvedPath) !== rootEntry.normEntryFileKey
      ) {
        return false;
      }
      if (this.pathPolicyGuard && !this.pathPolicyGuard(resolvedPath, rootReal)) {
        return false;
      }
      return true;
    };

    if (!isAllowedHtmlOrAsset(targetReal)) {
      res.writeHead(403, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('Forbidden');
      return;
    }

    let fd: number;
    try {
      fd = fs.openSync(targetReal, 'r');
    } catch {
      res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not Found');
      return;
    }

    let streamOwned = false;
    try {
      const fstat = fs.fstatSync(fd, { bigint: true });
      if (!fstat.isFile()) {
        res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end('Not Found');
        return;
      }
      // S24：句柄打开后在安全 try/catch 内复查真实路径与 (dev, ino) 文件身份；消失或掉包时安全关闭并撤权
      let realAfterOpen: string;
      let postStat: fs.BigIntStats;
      try {
        realAfterOpen = fs.realpathSync(targetReal);
        postStat = fs.statSync(realAfterOpen, { bigint: true });
      } catch {
        this.rootsByToken.delete(rootToken);
        res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end('Not Found');
        return;
      }

      if (
        normalizePathKey(realAfterOpen) !== normalizePathKey(targetReal) ||
        fstat.dev !== preStat.dev ||
        fstat.ino !== preStat.ino ||
        fstat.dev !== postStat.dev ||
        fstat.ino !== postStat.ino ||
        !isAllowedHtmlOrAsset(realAfterOpen)
      ) {
        this.rootsByToken.delete(rootToken);
        res.writeHead(403, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end('Forbidden');
        return;
      }

      const staticMimeType = guessStaticMimeType(realAfterOpen);
      const htmlStaticCsp =
        rootEntry.mode === 'static' && staticMimeType.startsWith('text/html')
          ? "default-src 'self' data: blob: 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'"
          : null;
      res.writeHead(200, {
        'Content-Type': staticMimeType,
        'Content-Length': String(fstat.size),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(staticMimeType === 'image/svg+xml'
          ? { 'Content-Security-Policy': SVG_CONTENT_SECURITY_POLICY }
          : htmlStaticCsp
            ? { 'Content-Security-Policy': htmlStaticCsp }
            : {}),
      });

      if (method === 'HEAD') {
        res.end();
        return;
      }

      const stream = fs.createReadStream(realAfterOpen, { fd, autoClose: true });
      streamOwned = true;
      req.once('close', () => {
        stream.destroy();
      });
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(500);
        }
        res.end();
      });
      stream.pipe(res);
    } catch {
      this.rootsByToken.delete(rootToken);
      if (!res.headersSent) {
        res.writeHead(500, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      }
      res.end('Internal Server Error');
    } finally {
      if (!streamOwned) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  async dispose(): Promise<void> {
    this.tokenToEntry.clear();
    this.pathToToken.clear();
    this.rootsByToken.clear();

    const server = this.httpServer;
    this.httpServer = null;
    this.httpPort = null;
    this.serverStartPromise = null;

    if (!server) return;
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
}

export function dispatchWorkbenchLayoutWithMediaBinding(params: {
  command: WorkbenchLayoutCommand;
  getSnapshot: () => WorkbenchLayoutSnapshot;
  dispatch: (command: WorkbenchLayoutCommand) => WorkbenchLayoutSnapshot;
  mediaServer: WorkbenchMediaServer;
  closePane?: (tabId: string) => void;
}): WorkbenchLayoutSnapshot {
  const { command, getSnapshot, dispatch, mediaServer, closePane } = params;
  const previous = getSnapshot();
  let effectiveCommand = command;
  let pendingHtmlBindUrl: string | null = null;
  let pendingHtmlBindSessionId: string | null = null;

  if (
    command.type === 'add-tab' &&
    command.input.kind === 'browser' &&
    typeof command.input.initialUrl === 'string' &&
    mediaServer.isLocalHtmlPreviewUrl(command.input.initialUrl)
  ) {
    const trimmedUrl = command.input.initialUrl.trim();
    const explicitSessionId =
      typeof command.input.sessionId === 'string' && command.input.sessionId.trim()
        ? command.input.sessionId.trim()
        : null;
    const candidateSessionId = explicitSessionId ?? previous.main.sessionId;
    const targetTabId =
      command.input.reuse === 'kind'
        ? (previous.main.tabs.find(
            (t) =>
              t.kind === 'browser' &&
              t.pane === command.input.pane &&
              t.sessionId === candidateSessionId,
          )?.id ?? null)
        : command.input.replaceTabId
          ? (previous.main.tabs.find((t) => t.id === command.input.replaceTabId)?.id ?? null)
          : null;

    if (!mediaServer.canBindHtmlTokenToTab(trimmedUrl, targetTabId, candidateSessionId)) {
      throw new Error(t('errors.htmlOwnerMismatch'));
    }
    effectiveCommand = {
      ...command,
      input: {
        ...command.input,
        sessionId: candidateSessionId,
      },
    };
    pendingHtmlBindUrl = trimmedUrl;
    pendingHtmlBindSessionId = candidateSessionId;
  }

  const next = dispatch(effectiveCommand);

  if (pendingHtmlBindUrl && pendingHtmlBindSessionId) {
    const matchedTab = next.main.tabs.find(
      (t) =>
        t.kind === 'browser' &&
        t.initialUrl === pendingHtmlBindUrl &&
        t.sessionId === pendingHtmlBindSessionId,
    );
    if (
      !matchedTab ||
      !mediaServer.bindHtmlTokenToTab(
        pendingHtmlBindUrl,
        matchedTab.id,
        pendingHtmlBindSessionId,
      )
    ) {
      throw new Error(t('errors.htmlTabBindingFailed'));
    }
  }

  // S22：将缺失归属的新开浏览器页签绑定到其所属会话，签发归属固定，切主会话绝不覆写既有令牌归属
  for (const tab of next.main.tabs) {
    if (
      tab.kind === 'browser' &&
      tab.initialUrl &&
      mediaServer.isLocalHtmlPreviewUrl(tab.initialUrl)
    ) {
      const ownerSessionId = tab.sessionId ?? next.main.sessionId;
      if (ownerSessionId) {
        mediaServer.bindHtmlTokenToTab(tab.initialUrl, tab.id, ownerSessionId);
      }
    }
  }
  for (const tab of previous.main.tabs) {
    if (
      tab.kind === 'browser' &&
      !next.main.tabs.some((item) => item.id === tab.id && item.kind === 'browser')
    ) {
      mediaServer.revokeHtmlTokensForTab(tab.id);
      const ownerSessionId = tab.sessionId ?? previous.main.sessionId;
      if (
        ownerSessionId &&
        !next.main.tabs.some(
          (item) =>
            item.kind === 'browser' &&
            (item.sessionId ?? next.main.sessionId) === ownerSessionId,
        )
      ) {
        mediaServer.revokeHtmlTokensForSession(ownerSessionId);
      }
      closePane?.(tab.id);
    }
  }
  return next;
}
