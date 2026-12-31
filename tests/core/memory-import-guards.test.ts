import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { IMPORT_MAX_BYTES, readGuardedImportFile } from '../../src/shared/memory/import-parser.js';
import { createIsolatedTestContext } from './test-helpers.js';

/**
 * 导入读取的三道闸门（R-07）。
 *
 * 测的是**主进程真正调用的那个函数**（`readGuardedImportFile`），
 * 不是在测试里复刻一份逻辑——复刻品改坏了主进程也照样绿。
 */

const deps = {
  statSync: (target: string) => fs.statSync(target),
  readFileSync: (target: string) => fs.readFileSync(target),
};

const read = (file: string) => readGuardedImportFile(file, path.basename(file), deps);

test('扩展名白名单：只放 .txt / .md / .json（大小写不敏感）', () => {
  const ctx = createIsolatedTestContext('jsll-import-ext-');
  try {
    for (const name of ['a.txt', 'b.md', 'c.json', 'UPPER.TXT']) {
      const file = path.join(ctx.dataDir, name);
      fs.writeFileSync(file, '内容', 'utf8');
      assert.equal(read(file).fileName, name);
    }
    // 其余一律拒：不给二进制与压缩包「也许能解析」的机会。
    for (const name of ['a.zip', 'b.png', 'c.exe', 'noext']) {
      const file = path.join(ctx.dataDir, name);
      fs.writeFileSync(file, 'x', 'utf8');
      assert.throws(() => read(file), /不支持的文件类型/, `${name} 必须被拒`);
    }
  } finally {
    ctx.cleanup();
  }
});

test('2 MiB 上限：超一个字节就拒', () => {
  const ctx = createIsolatedTestContext('jsll-import-size-');
  try {
    const ok = path.join(ctx.dataDir, 'ok.txt');
    fs.writeFileSync(ok, 'x'.repeat(IMPORT_MAX_BYTES), 'utf8');
    assert.equal(read(ok).content.length, IMPORT_MAX_BYTES);

    const tooBig = path.join(ctx.dataDir, 'big.txt');
    fs.writeFileSync(tooBig, 'x'.repeat(IMPORT_MAX_BYTES + 1), 'utf8');
    assert.throws(() => read(tooBig), /文件太大/);
  } finally {
    ctx.cleanup();
  }
});

test('UTF-8 校验：非法字节序列被拒，不把乱码灌进记忆', () => {
  const ctx = createIsolatedTestContext('jsll-import-utf8-');
  try {
    const good = path.join(ctx.dataDir, 'good.txt');
    fs.writeFileSync(good, '中文内容正常', 'utf8');
    assert.equal(read(good).content, '中文内容正常');

    const bad = path.join(ctx.dataDir, 'bad.txt');
    // 0xFF 0xFE 不是合法 UTF-8 起始序列。
    fs.writeFileSync(bad, Buffer.from([0xff, 0xfe, 0x41]));
    assert.throws(() => read(bad), /不是 UTF-8 文本/);
  } finally {
    ctx.cleanup();
  }
});

test('目录不是文件：明确拒绝', () => {
  const ctx = createIsolatedTestContext('jsll-import-dir-');
  try {
    const dir = path.join(ctx.dataDir, 'dir.txt');
    fs.mkdirSync(dir);
    assert.throws(() => read(dir), /这不是一个文件/);
  } finally {
    ctx.cleanup();
  }
});

test('闸门先于读取：不存在的文件不会先报「不是 UTF-8」', () => {
  const ctx = createIsolatedTestContext('jsll-import-missing-');
  try {
    // 扩展名合法但文件不存在：抛的是 stat 的错，不是编码错。
    assert.throws(
      () => read(path.join(ctx.dataDir, 'missing.txt')),
      (err: unknown) => err instanceof Error && !/UTF-8/.test(err.message),
    );
  } finally {
    ctx.cleanup();
  }
});
