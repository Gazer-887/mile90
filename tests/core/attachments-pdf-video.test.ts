import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, test } from 'vitest';
import { buildUserContentParts, resolveAttachment } from '../../src/core/attachments.js';
import { detectPdf, detectVideoContainer, extractPdfText } from '../../src/core/pdf-text.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

/** 构造一个最小的 FlateDecode PDF：头部 + 一个内容流 + EOF。 */
function makePdfWithFlateText(text: string): Buffer {
  const stream = Buffer.from(`BT /F1 12 Tf (${text}) Tj ET`, 'latin1');
  const compressed = zlib.deflateSync(stream);
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n', 'latin1'),
    Buffer.from(`1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
    compressed,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
}

/** 未压缩内容流的 PDF：解压失败时按原文回退的路径。 */
function makePdfWithRawText(text: string): Buffer {
  const body = `BT (${text}) Tj ET`;
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n', 'latin1'),
    Buffer.from(`1 0 obj\n<< /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n`, 'latin1'),
    Buffer.from('%%EOF\n', 'latin1'),
  ]);
}

const MP4_HEAD = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.alloc(16),
]);

const MOV_HEAD = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x14]),
  Buffer.from('ftypqt  ', 'ascii'),
  Buffer.alloc(16),
]);

const WEBM_HEAD = Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
  Buffer.from('webm', 'latin1'),
  Buffer.alloc(16),
]);

test('detectPdf / detectVideoContainer：按魔数识别，不看扩展名', () => {
  assert.equal(detectPdf(Buffer.from('%PDF-1.7\n...', 'latin1')), true);
  assert.equal(detectPdf(Buffer.from('pdf-1.7', 'latin1')), false);

  assert.equal(detectVideoContainer(MP4_HEAD), 'mp4');
  assert.equal(detectVideoContainer(MOV_HEAD), 'mov');
  assert.equal(detectVideoContainer(WEBM_HEAD), 'webm');
  assert.equal(
    detectVideoContainer(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI ')])),
    'avi',
  );
  assert.equal(detectVideoContainer(Buffer.from('%PDF-1.4')), null);
  assert.equal(detectVideoContainer(Buffer.from('plain text file')), null);
});

test('extractPdfText：解压内容流后抠出文本；未压缩流按原文回退', () => {
  const flate = extractPdfText(makePdfWithFlateText('Hello PDF world'));
  assert.equal(flate.ok, true);
  assert.match(flate.text, /Hello PDF world/);

  const raw = extractPdfText(makePdfWithRawText('Raw stream text'));
  assert.equal(raw.ok, true);
  assert.match(raw.text, /Raw stream text/);
});

test('extractPdfText：没有文字流时如实报不可读，不返回空成功', () => {
  const empty = extractPdfText(Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1'));
  assert.equal(empty.ok, false);
  assert.ok(empty.reason && empty.reason.length > 0);

  // 只有非文本操作符（画线）的 PDF 也算没有文字。
  const graphicOnly = Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< >>\nstream\n', 'latin1'),
    Buffer.from('0 0 m 10 10 l S', 'latin1'),
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]);
  const graphicResult = extractPdfText(graphicOnly);
  assert.equal(graphicResult.ok, false);
});

test('resolveAttachment：PDF 提取文字进上下文与预览，失败时标「内容不可读」', async () => {
  const ctx = createIsolatedTestContext('jsll-attach-pdf-');
  const clock = new MutableClock();
  try {
    const readablePath = path.join(ctx.workspaceDir, 'report.pdf');
    fs.writeFileSync(readablePath, makePdfWithFlateText('Quarterly numbers'));
    const readable = await resolveAttachment(
      { sessionWorkspaceRoot: ctx.workspaceDir, rawPath: readablePath, now: clock.nowIso() },
      { clock },
    );
    assert.equal(readable.attachment.kind, 'pdf');
    assert.equal(readable.attachment.mimeType, 'application/pdf');
    assert.match(readable.extractedText ?? '', /Quarterly numbers/);
    assert.match(readable.attachment.previewText ?? '', /Quarterly numbers/);
    assert.equal(readable.attachment.readNote, null);

    const parts = buildUserContentParts('看看这份文档', [readable]);
    const pdfPart = parts.find((part) => part.type === 'text' && part.text.includes('type="pdf"'));
    assert.ok(pdfPart, 'PDF 必须作为带 type="pdf" 的文本块进上下文');
    assert.match(pdfPart && pdfPart.type === 'text' ? pdfPart.text : '', /readable="true"/);

    const brokenPath = path.join(ctx.workspaceDir, 'scan.pdf');
    fs.writeFileSync(brokenPath, Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1'));
    const broken = await resolveAttachment(
      { sessionWorkspaceRoot: ctx.workspaceDir, rawPath: brokenPath, now: clock.nowIso() },
      { clock },
    );
    assert.equal(broken.attachment.kind, 'pdf');
    assert.equal(broken.extractedText, null);
    assert.ok(broken.attachment.readNote, '提取失败必须有可读性备注');

    const brokenParts = buildUserContentParts('', [broken]);
    const brokenBlock = brokenParts.find(
      (part) => part.type === 'text' && part.text.includes('readable="false"'),
    );
    assert.ok(brokenBlock, '不可读 PDF 必须显式标 readable="false"');
  } finally {
    ctx.cleanup();
  }
});

test('resolveAttachment：视频只读文件头，内容不入上下文但要如实说明', async () => {
  const ctx = createIsolatedTestContext('jsll-attach-video-');
  const clock = new MutableClock();
  try {
    const videoPath = path.join(ctx.workspaceDir, 'clip.mp4');
    // 头部合法 + 大量尾部数据：模拟真实视频大小。
    fs.writeFileSync(videoPath, Buffer.concat([MP4_HEAD, Buffer.alloc(1024 * 1024)]));
    const video = await resolveAttachment(
      { sessionWorkspaceRoot: ctx.workspaceDir, rawPath: videoPath, now: clock.nowIso() },
      { clock },
    );
    assert.equal(video.attachment.kind, 'video');
    assert.equal(video.attachment.mimeType, 'video/mp4');
    assert.equal(video.buffer.length, 16, '视频只保留 16 字节头，不读全量');
    assert.equal(video.attachment.sizeBytes, MP4_HEAD.length + 1024 * 1024);
    assert.match(video.attachment.readNote ?? '', /内容没有被读取/);
    assert.equal(video.attachment.previewText, null);

    const parts = buildUserContentParts('看看这个视频', [video]);
    const videoBlock = parts.find(
      (part) => part.type === 'text' && part.text.includes('type="video"'),
    );
    assert.ok(videoBlock, '视频必须作为 type="video" 的说明块进上下文');
    assert.match(videoBlock && videoBlock.type === 'text' ? videoBlock.text : '', /readable="false"/);
  } finally {
    ctx.cleanup();
  }
});

test('resolveAttachment：扩展名与内容不一致时以内容为准（.mp4 实为文本）', async () => {
  const ctx = createIsolatedTestContext('jsll-attach-mismatch-');
  const clock = new MutableClock();
  try {
    const disguised = path.join(ctx.workspaceDir, 'fake.mp4');
    fs.writeFileSync(disguised, '这其实是文本内容\n', 'utf8');
    const resolved = await resolveAttachment(
      { sessionWorkspaceRoot: ctx.workspaceDir, rawPath: disguised, now: clock.nowIso() },
      { clock },
    );
    assert.equal(resolved.attachment.kind, 'text');
    assert.match(resolved.attachment.previewText ?? '', /这其实是文本内容/);
  } finally {
    ctx.cleanup();
  }
});