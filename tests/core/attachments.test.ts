import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test, vi } from 'vitest';
import {
  ATTACHMENT_MAX_TEXT_BYTES,
  buildAttachmentTextBlock,
  buildUserContentParts,
  detectImageMime,
  formatAttachmentSize,
  resolveAttachment,
  assertAttachmentBudget,
} from '../../src/core/attachments.js';
import { isCoreError } from '../../src/core/errors.js';
import * as attachmentSecurity from '../../src/core/security/index.js';
import type { MessageAttachment } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';
import { SessionService, createCoreRendererBridge } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';

const { disposeWin32HandleWorker, evaluatePath } = attachmentSecurity;

afterAll(() => {
  disposeWin32HandleWorker();
});

/** 最小合法 PNG：8 字节魔数 + IHDR 头，足够魔数判定与读取。 */
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89,
]);

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 ', 'ascii'),
  Buffer.alloc(10),
]);

test('detectImageMime 按魔数识别 png/jpeg/webp/gif，未知内容返回 null', () => {
  assert.equal(detectImageMime(PNG_BYTES), 'image/png');
  assert.equal(detectImageMime(JPEG_BYTES), 'image/jpeg');
  assert.equal(detectImageMime(GIF_BYTES), 'image/gif');
  assert.equal(detectImageMime(WEBP_BYTES), 'image/webp');
  assert.equal(detectImageMime(Buffer.from('hello world', 'utf8')), null);
  // 扩展名伪装成 .png 但内容不是图片：按内容判定，不当图片
  assert.equal(detectImageMime(Buffer.from('not really a png', 'utf8')), null);
});

test('resolveAttachment：图片按内容识别、记录真实哈希与大小，文本带预览', async () => {
  const ctx = createIsolatedTestContext('jsll-attach-ok-');
  const clock = new MutableClock();
  try {
    const imgPath = path.join(ctx.workspaceDir, 'shot.png');
    fs.writeFileSync(imgPath, PNG_BYTES);
    const txtPath = path.join(ctx.workspaceDir, 'notes.md');
    fs.writeFileSync(txtPath, '# 标题\n\n正文内容\n', 'utf8');

    const img = await resolveAttachment(
      { sessionWorkspaceRoot: ctx.workspaceDir, rawPath: imgPath, now: clock.nowIso() },
      { clock },
    );
    assert.equal(img.attachment.kind, 'image');
    assert.equal(img.attachment.mimeType, 'image/png');
    assert.equal(img.attachment.sizeBytes, PNG_BYTES.length);
    assert.equal(img.attachment.sha256.length, 64);
    assert.equal(img.attachment.name, 'shot.png');
    assert.equal(img.attachment.previewText, null);
    assert.equal(img.buffer.length, PNG_BYTES.length);

    const txt = await resolveAttachment(
      { sessionWorkspaceRoot: ctx.workspaceDir, rawPath: txtPath, now: clock.nowIso() },
      { clock },
    );
    assert.equal(txt.attachment.kind, 'text');
    assert.equal(txt.attachment.mimeType, null);
    assert.equal(txt.attachment.previewText, '# 标题\n\n正文内容\n');
  } finally {
    ctx.cleanup();
  }
});

test('resolveAttachment：文件不存在报 ATTACHMENT_MISSING，内容变化报 ATTACHMENT_CHANGED', async () => {
  const ctx = createIsolatedTestContext('jsll-attach-drift-');
  try {
    const missing = path.join(ctx.workspaceDir, 'gone.txt');
    await assert.rejects(
      () => resolveAttachment({ sessionWorkspaceRoot: ctx.workspaceDir, rawPath: missing }),
      (err) => isCoreError(err) && err.code === 'ATTACHMENT_MISSING',
    );

    const filePath = path.join(ctx.workspaceDir, 'a.txt');
    fs.writeFileSync(filePath, 'first', 'utf8');
    const first = await resolveAttachment({
      sessionWorkspaceRoot: ctx.workspaceDir,
      rawPath: filePath,
    });
    // 附着之后文件被改写：发送时用旧哈希校验必须拒绝，避免内容静默漂移。
    fs.writeFileSync(filePath, 'second', 'utf8');
    await assert.rejects(
      () =>
        resolveAttachment({
          sessionWorkspaceRoot: ctx.workspaceDir,
          rawPath: filePath,
          expectedSha256: first.attachment.sha256,
        }),
      (err) => isCoreError(err) && err.code === 'ATTACHMENT_CHANGED',
    );
  } finally {
    ctx.cleanup();
  }
});

test('resolveAttachment：二进制文件、超限文本与伪装图片都被拒绝', async () => {
  const ctx = createIsolatedTestContext('jsll-attach-reject-');
  try {
    const binPath = path.join(ctx.workspaceDir, 'blob.dat');
    fs.writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00, 0xff, 0xfe]));
    await assert.rejects(
      () => resolveAttachment({ sessionWorkspaceRoot: ctx.workspaceDir, rawPath: binPath }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );

    const fakePng = path.join(ctx.workspaceDir, 'fake.png');
    fs.writeFileSync(fakePng, 'I am plain text, not a png', 'utf8');
    await assert.rejects(
      () =>
        resolveAttachment({
          sessionWorkspaceRoot: ctx.workspaceDir,
          rawPath: fakePng,
          declaredKind: 'image',
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );

    const bigText = path.join(ctx.workspaceDir, 'big.txt');
    fs.writeFileSync(bigText, Buffer.alloc(ATTACHMENT_MAX_TEXT_BYTES + 1024, 0x61));
    await assert.rejects(
      () => resolveAttachment({ sessionWorkspaceRoot: ctx.workspaceDir, rawPath: bigText }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
  } finally {
    ctx.cleanup();
  }
});

test('resolveAttachment：受保护路径（.env）硬拒绝，不进附件列表', async () => {
  const ctx = createIsolatedTestContext('jsll-attach-protected-');
  try {
    const envPath = path.join(ctx.workspaceDir, '.env');
    fs.writeFileSync(envPath, 'SECRET=1\n', 'utf8');
    await assert.rejects(
      () => resolveAttachment({ sessionWorkspaceRoot: ctx.workspaceDir, rawPath: envPath }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
  } finally {
    ctx.cleanup();
  }
});

test('resolveAttachment：应用自生成的多媒体可作附件，其他 storageDir 子目录仍拒', async () => {
  const ctx = createIsolatedTestContext('jsll-attach-roots-');
  try {
    // 模拟 storageDir 下的两个应用自生成目录 + 一个不该放行的目录
    const storageDir = path.join(ctx.dataDir, 'storage');
    const capturesDir = path.join(storageDir, 'browser', 'captures');
    const pastedDir = path.join(storageDir, 'pasted-images');
    const dbDir = path.join(storageDir, 'db');
    for (const dir of [capturesDir, pastedDir, dbDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const shot = path.join(capturesDir, 'browser-selection-1.png');
    const pasted = path.join(pastedDir, 'pasted-1.png');
    const dbFile = path.join(dbDir, 'sessions.db');
    const settingsFile = path.join(ctx.dataDir, 'settings.json');
    const vaultFile = path.join(pastedDir, 'private.png');
    const outsideFile = path.join(ctx.dataDir, 'outside.png');
    const nonMedia = path.join(pastedDir, 'notes.txt');
    for (const file of [shot, pasted, dbFile, settingsFile, vaultFile, outsideFile]) {
      fs.writeFileSync(file, PNG_BYTES);
    }
    fs.writeFileSync(nonMedia, '普通测试文本');
    const policy = {
      storageDir,
      attachmentRoots: ['browser/captures', 'pasted-images'],
      appProtectedRoots: [ctx.dataDir],
      vaultPaths: [vaultFile],
      protectUserSsh: false,
      protectUserCredentialDirs: false,
    };

    // 浏览器截图与粘贴图片：放行（这正是「截图发给模型」此前被整轮拒掉的路径）
    for (const file of [shot, pasted]) {
      const resolved = await resolveAttachment(
        { sessionWorkspaceRoot: ctx.workspaceDir, rawPath: file },
        { policy },
      );
      assert.equal(resolved.attachment.kind, 'image');
      assert.equal(resolved.attachment.mimeType, 'image/png');
      assert.deepEqual(resolved.buffer, PNG_BYTES);
      assert.equal(evaluatePath(file, ctx.workspaceDir, policy).isProtectedPath, true);
    }

    for (const file of [nonMedia, dbFile, settingsFile, vaultFile, outsideFile]) {
      await assert.rejects(
        () => resolveAttachment(
          { sessionWorkspaceRoot: ctx.workspaceDir, rawPath: file },
          { policy: { ...policy, attachmentRoots: [...policy.attachmentRoots, '../outside.png'] } },
        ),
        (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
      );
    }

    // 未配置 attachmentRoots 时，截图同样被拒（旧行为不变）
    await assert.rejects(
      () =>
        resolveAttachment(
          { sessionWorkspaceRoot: ctx.workspaceDir, rawPath: shot },
          { policy: { storageDir } },
        ),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
  } finally {
    ctx.cleanup();
  }
});

test('专用媒体目录只放行图片内容，受保护配置仍在读句柄之前拒绝', async () => {
  const ctx = createIsolatedTestContext('jsll-media-only-');
  const storageDir = path.join(ctx.dataDir, 'storage');
  const media = path.join(storageDir, 'pasted-images');
  const png = path.join(media, 'pasted.png');
  const text = path.join(media, 'other.txt');
  const configPath = path.join(ctx.dataDir, 'settings.json');
  fs.mkdirSync(media, { recursive: true });
  fs.writeFileSync(png, PNG_BYTES);
  fs.writeFileSync(text, '测试文本');
  fs.writeFileSync(configPath, '{}');
  const policy = { storageDir, configPath, appProtectedRoots: [ctx.dataDir], attachmentRoots: ['pasted-images'] };
  // 仅替换原生句柄工作进程，保留实际附件入口与真实路径判定。
  const read = vi.spyOn(attachmentSecurity, 'safeReadFileWithHandle').mockImplementation(async (evaluation, maxBytes) => {
    const canonicalRealPath = evaluation.canonicalRealPath!;
    const bytes = fs.readFileSync(canonicalRealPath);
    const buffer = bytes.subarray(0, maxBytes);
    return {
      canonicalRealPath, buffer, sizeBytes: bytes.length, truncated: buffer.length < bytes.length,
      sha256: attachmentSecurity.computeContentSha256(buffer),
    };
  });
  const inspect = (rawPath: string) => resolveAttachment({ sessionWorkspaceRoot: ctx.workspaceDir, rawPath }, { policy });
  try {
    const allowed = await inspect(png);
    assert.equal(allowed.attachment.kind, 'image');
    assert.deepEqual(allowed.buffer, PNG_BYTES);
    await assert.rejects(inspect(text), /文件内容不是受支持的图片格式/);
    const readsBeforeConfig = read.mock.calls.length;
    assert.ok(readsBeforeConfig > 0);
    await assert.rejects(inspect(configPath), /不允许读取受保护路径/);
    assert.equal(read.mock.calls.length, readsBeforeConfig);
  } finally {
    read.mockRestore();
    ctx.cleanup();
  }
});

test('assertAttachmentBudget：数量与总量上限', () => {  const mk = (sizeBytes: number): MessageAttachment => ({
    id: 'x',
    kind: 'text',
    path: 'p',
    name: 'n',
    sha256: 'a'.repeat(64),
    sizeBytes,
    mimeType: null,
    createdAt: '2026-11-17T00:00:00.000Z',
  });
  assert.throws(() => assertAttachmentBudget(Array.from({ length: 9 }, () => mk(1))));
  assert.throws(() => assertAttachmentBudget([mk(20 * 1024 * 1024), mk(20 * 1024 * 1024)]));
  assert.doesNotThrow(() => assertAttachmentBudget([mk(1), mk(2)]));
});

test('buildUserContentParts：图片在前、文本附件在后，纯文本退化为单条 text part', () => {
  const image: MessageAttachment = {
    id: 'a1',
    kind: 'image',
    path: '/w/a.png',
    name: 'a.png',
    sha256: 'b'.repeat(64),
    sizeBytes: 3,
    mimeType: 'image/png',
    createdAt: '2026-11-17T00:00:00.000Z',
  };
  const text: MessageAttachment = {
    id: 'a2',
    kind: 'text',
    path: '/w/b.ts',
    name: 'b.ts',
    sha256: 'c'.repeat(64),
    sizeBytes: 4,
    mimeType: null,
    createdAt: '2026-11-17T00:00:00.000Z',
  };

  const parts = buildUserContentParts('看图', [
    { attachment: text, buffer: Buffer.from('code', 'utf8') },
    { attachment: image, buffer: Buffer.from([1, 2, 3]) },
  ]);
  assert.equal(parts.length, 3);
  assert.deepEqual(parts[0], { type: 'text', text: '看图' });
  assert.equal(parts[1]!.type, 'image');
  assert.equal(parts[2]!.type, 'text');
  assert.match((parts[2] as { text: string }).text, /<attachment name="b\.ts"/);

  const plain = buildUserContentParts('只有文字', []);
  assert.deepEqual(plain, [{ type: 'text', text: '只有文字' }]);
});

test('buildAttachmentTextBlock：超长内容截断并标注', () => {
  const att: MessageAttachment = {
    id: 'x',
    kind: 'text',
    path: '/w/x.txt',
    name: 'x.txt',
    sha256: 'd'.repeat(64),
    sizeBytes: 70_000,
    mimeType: null,
    createdAt: '2026-11-17T00:00:00.000Z',
  };
  const block = buildAttachmentTextBlock(att, 'a'.repeat(70_000));
  assert.match(block, /truncated="true"/);
  assert.match(block, /内容过长已截断/);
  assert.ok(block.length < 70_000);

  const small = buildAttachmentTextBlock({ ...att, sizeBytes: 5 }, 'hello');
  assert.match(small, /truncated="false"/);
  assert.match(small, /hello/);
});

test('formatAttachmentSize 使用 B/KB/MB 三档', () => {
  assert.equal(formatAttachmentSize(512), '512 B');
  assert.equal(formatAttachmentSize(2048), '2.0 KB');
  assert.equal(formatAttachmentSize(3 * 1024 * 1024), '3.0 MB');
});

test('inspectAttachment：超限或二进制合法文件返回纯文本路径降级信息，受保护路径绝不返回', async () => {
  const ctx = createIsolatedTestContext('jsll-attach-fallback-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({
      storage,
      providerPort: {
        name: 'noop',
        async *streamTurn() {
          yield { type: 'finish', finishReason: 'stop' };
        },
        async completeOnce() {
          return '';
        },
      },
      clock,
    });
    const bridge = createCoreRendererBridge(service);

    const bigText = path.join(ctx.workspaceDir, 'big log.txt');
    fs.writeFileSync(bigText, Buffer.alloc(ATTACHMENT_MAX_TEXT_BYTES + 256, 0x61));
    const bigRes = await bridge.inspectAttachment({
      sessionId: null,
      workspaceRoot: ctx.workspaceDir,
      path: bigText,
    });
    assert.equal(bigRes.state, 'rejected');
    assert.equal(bigRes.fallbackReason, 'too_large');
    assert.equal(bigRes.fallbackPath, bigText);

    const binFile = path.join(ctx.workspaceDir, 'archive.bin');
    fs.writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]));
    const binRes = await bridge.inspectAttachment({
      sessionId: null,
      workspaceRoot: ctx.workspaceDir,
      path: binFile,
    });
    assert.equal(binRes.state, 'rejected');
    assert.equal(binRes.fallbackReason, 'unsupported_binary');
    assert.equal(binRes.fallbackPath, binFile);

    const envFile = path.join(ctx.workspaceDir, '.env');
    fs.writeFileSync(envFile, 'TOKEN=secret\n', 'utf8');
    const envRes = await bridge.inspectAttachment({
      sessionId: null,
      workspaceRoot: ctx.workspaceDir,
      path: envFile,
    });
    assert.equal(envRes.state, 'rejected');
    assert.equal(envRes.fallbackReason, undefined);
    assert.equal(envRes.fallbackPath, undefined);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
