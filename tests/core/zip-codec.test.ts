import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import {
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
  ZIP_UTF8_FLAG,
  encodeZip,
  extractZipToDir,
  parseZip,
} from '../../src/core/zip-codec.js';
import {
  compressToArchive,
  extractArchive,
  listArchiveEntries,
} from '../../src/core/tools/workbench-archive.js';

test('zip-codec：支持 STORE/DEFLATE、UTF-8 中文路径与确定性打包', () => {
  const entries = [
    { name: '目录/测试文本.txt', data: Buffer.from('你好，九十里路！', 'utf8'), method: ZIP_METHOD_DEFLATE as 8 },
    { name: 'a/plain.txt', data: Buffer.from('plain text', 'utf8'), method: ZIP_METHOD_STORE as 0 },
  ];
  const zip1 = encodeZip(entries, { deterministic: true });
  const zip2 = encodeZip([...entries].reverse(), { deterministic: true });
  assert.equal(Buffer.compare(zip1, zip2), 0, 'deterministic 模式应产出完全一致的字节流');

  // 检查本地头 UTF-8 标志位 0x0800
  assert.equal(zip1.readUInt16LE(6) & ZIP_UTF8_FLAG, ZIP_UTF8_FLAG);

  const parsed = parseZip(zip1);
  assert.deepEqual(
    parsed.map((e) => e.name),
    ['a/plain.txt', '目录/测试文本.txt'],
  );
  assert.equal(parsed[0]!.method, ZIP_METHOD_STORE);
  assert.equal(parsed[1]!.method, ZIP_METHOD_DEFLATE);
  assert.equal(parsed[0]!.extractBytes().toString('utf8'), 'plain text');
  assert.equal(parsed[1]!.extractBytes().toString('utf8'), '你好，九十里路！');
});

test('zip-codec：拦截 Zip-Slip（.. / 绝对路径 / 盘符 / NUL）', () => {
  for (const badName of ['../evil.txt', 'a/../../evil.txt', '/etc/passwd', 'C:\\Windows\\win.ini', 'a\0b.txt']) {
    // 绕过 encodeZip 校验，直接构造含恶意路径的原始 ZIP
    const nameBuf = Buffer.from(badName, 'utf8');
    const data = Buffer.from('x');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(1, 18);
    lh.writeUInt32LE(1, 22);
    lh.writeUInt16LE(nameBuf.length, 26);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt32LE(1, 20);
    ch.writeUInt32LE(1, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(0, 42);

    const cdOffset = lh.length + nameBuf.length + data.length;
    const cdSize = ch.length + nameBuf.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    const rawZip = Buffer.concat([lh, nameBuf, data, ch, nameBuf, eocd]);
    assert.throws(() => parseZip(rawZip), /已拦截|NUL|绝对路径|穿越/);
  }
});

test('zip-codec：CRC-32 篡改校验与 Zip Bomb 压缩比/伪造头部拦截', () => {
  const validZip = encodeZip([{ name: 'hello.txt', data: Buffer.from('hello world!'.repeat(20)) }]);
  const tampered = Buffer.from(validZip);
  // 篡改本地文件头中的 CRC-32（偏移 14）与中央目录中的 CRC-32
  const entries = parseZip(tampered);
  assert.equal(entries.length, 1);
  // 篡改压缩数据区末尾的一个字节触发 CRC 或 inflate 错误
  tampered[30 + 'hello.txt'.length] ^= 0xff;
  const tamperedEntries = parseZip(tampered);
  assert.throws(() => tamperedEntries[0]!.extractBytes(), /CRC-32|DEFLATE/);

  // 压缩比超限（> 100 且 uncompressed > 1MiB）
  const bigZeros = Buffer.alloc(2 * 1024 * 1024, 0);
  const bombZip = encodeZip([{ name: 'bomb.bin', data: bigZeros, method: ZIP_METHOD_DEFLATE }]);
  assert.throws(() => parseZip(bombZip), /压缩比异常|Zip Bomb/);

  // 伪造头部声明 uncompressedBytes=5，但实际解压会超出 5 字节（由 inflateRawSync maxOutputLength 拦截）
  const legit = encodeZip([{ name: 'a.txt', data: Buffer.from('1234567890abcdef'.repeat(4)), method: ZIP_METHOD_DEFLATE }]);
  const forged = Buffer.from(legit);
  // 修改本地头和中央目录的 uncompressedSize 为 5
  forged.writeUInt32LE(5, 22);
  const cdPos = forged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  forged.writeUInt32LE(5, cdPos + 24);
  const forgedEntries = parseZip(forged);
  assert.throws(() => forgedEntries[0]!.extractBytes(), /DEFLATE|超出/);
});

test('workbench-archive：列表、解压冲突自动后缀与压缩目录跳过受保护路径', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-archive-'));
  try {
    const srcDir = path.join(tmp, 'proj');
    fs.mkdirSync(path.join(srcDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, '.git', 'config'), 'secret', 'utf8');
    fs.writeFileSync(path.join(srcDir, '.env'), 'API_KEY=123', 'utf8');
    fs.writeFileSync(path.join(srcDir, 'readme.md'), '# hello', 'utf8');

    const validateTarget = (targetPath: string) => {
      const lower = targetPath.toLowerCase();
      if (lower.includes(`${path.sep}.git`) || lower.endsWith(`${path.sep}.env`)) {
        throw new Error('protected');
      }
    };

    const compressed = compressToArchive({ sourcePath: srcDir, validateTarget });
    assert.equal(path.basename(compressed.archivePath), 'proj.zip');

    const listed = listArchiveEntries({ archivePath: compressed.archivePath, validateTarget });
    assert.ok(listed.entries.some((e) => e.name === 'proj/readme.md'));
    assert.ok(!listed.entries.some((e) => e.name.includes('.git') || e.name.includes('.env')));

    // 首次解压到 subfolder（因 proj/ 已存在且非空，应自动落到 proj-2）
    const ext1 = extractArchive({
      archivePath: compressed.archivePath,
      mode: 'subfolder',
      validateTarget,
    });
    assert.equal(path.basename(ext1.outputDir), 'proj-2');
    assert.equal(
      fs.readFileSync(path.join(ext1.outputDir, 'proj', 'readme.md'), 'utf8'),
      '# hello',
    );

    // 再次调用 extractZipToDir 验证直接解压
    const directOut = path.join(tmp, 'direct');
    const rawRes = extractZipToDir(fs.readFileSync(compressed.archivePath), directOut);
    assert.equal(rawRes.extractedFiles, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
