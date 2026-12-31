import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { encodeZip } from '../../src/core/zip-codec.js';
import { previewOfficeDocument } from '../../src/core/tools/office-preview.js';
import { previewSqliteDatabase } from '../../src/core/tools/sqlite-preview.js';
import { isWorkspaceSqlitePreviewAllowed } from '../../src/core/security/path-guard.js';

const req = createRequire(import.meta.url);

test('office-preview：解析 docx / xlsx / pptx 与 legacy 提示', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-office-'));
  try {
    // 1. docx
    const docxPath = path.join(tmp, 'sample.docx');
    const docxZip = encodeZip([
      {
        name: 'word/document.xml',
        data: Buffer.from(
          `<?xml version="1.0" encoding="UTF-8"?>
          <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <w:body>
              <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 总览</w:t></w:r></w:p>
              <w:p><w:r><w:t>正文内容 &amp; 说明</w:t></w:r></w:p>
              <w:tbl><w:tr><w:tc><w:p><w:r><w:t>列A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>列B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
            </w:body>
          </w:document>`,
          'utf8',
        ),
      },
    ]);
    fs.writeFileSync(docxPath, docxZip);
    const docxRes = previewOfficeDocument(docxPath);
    assert.equal(docxRes.format, 'docx');
    assert.equal(docxRes.readOnlyNotice, '只读预览');
    assert.deepEqual(docxRes.docx?.blocks, [
      { kind: 'heading', level: 1, text: '第一章 总览' },
      { kind: 'paragraph', text: '正文内容 & 说明' },
      { kind: 'table', rows: [['列A', '列B']] },
    ]);

    // 2. xlsx
    const xlsxPath = path.join(tmp, 'sample.xlsx');
    const xlsxZip = encodeZip([
      {
        name: 'xl/workbook.xml',
        data: Buffer.from(
          `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="销售表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
          'utf8',
        ),
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: Buffer.from(
          `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
          'utf8',
        ),
      },
      {
        name: 'xl/sharedStrings.xml',
        data: Buffer.from(`<sst><si><t>产品</t></si><si><t>销量</t></si></sst>`, 'utf8'),
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: Buffer.from(
          `<worksheet><sheetData>
            <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
            <row r="2"><c r="A2" t="inlineStr"><is><t>苹果</t></is></c><c r="B2"><v>42</v></c><c r="C2" t="b"><v>1</v></c></row>
          </sheetData></worksheet>`,
          'utf8',
        ),
      },
    ]);
    fs.writeFileSync(xlsxPath, xlsxZip);
    const xlsxRes = previewOfficeDocument(xlsxPath);
    assert.equal(xlsxRes.format, 'xlsx');
    assert.equal(xlsxRes.xlsx?.sheets[0]?.name, '销售表');
    assert.deepEqual(xlsxRes.xlsx?.sheets[0]?.rows, [
      ['产品', '销量'],
      ['苹果', '42', 'TRUE'],
    ]);

    // 3. pptx
    const pptxPath = path.join(tmp, 'sample.pptx');
    const pptxZip = encodeZip([
      {
        name: 'ppt/slides/slide2.xml',
        data: Buffer.from(
          `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
          </p:sld>`,
          'utf8',
        ),
      },
      {
        name: 'ppt/slides/slide1.xml',
        data: Buffer.from(
          `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <p:cSld><p:spTree>
              <p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>封面标题</a:t></a:r></a:p></p:txBody></p:sp>
              <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>副标题内容</a:t></a:r></a:p></p:txBody></p:sp>
            </p:spTree></p:cSld>
          </p:sld>`,
          'utf8',
        ),
      },
    ]);
    fs.writeFileSync(pptxPath, pptxZip);
    const pptxRes = previewOfficeDocument(pptxPath);
    assert.equal(pptxRes.format, 'pptx');
    assert.deepEqual(pptxRes.pptx?.slides, [
      { index: 1, title: '封面标题', paragraphs: ['副标题内容'] },
      { index: 2, title: '第二页', paragraphs: [] },
    ]);

    // 4. legacy
    const legacyPath = path.join(tmp, 'old.doc');
    fs.writeFileSync(legacyPath, Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
    const legacyRes = previewOfficeDocument(legacyPath);
    assert.equal(legacyRes.format, 'legacy');
    assert.match(legacyRes.readOnlyNotice, /用系统默认程序打开此旧版 Office 文件/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sqlite-preview：只读分页浏览、敏感列脱敏、BLOB 与超长文本截断及白名单防注入', () => {
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...args: unknown[]): void }; close(): void } };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-sqlite-'));
  try {
    const dbPath = path.join(tmp, 'test.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, password_hash TEXT, api_token TEXT, avatar BLOB, bio TEXT);
      CREATE VIEW user_names AS SELECT id, name FROM users;
    `);
    const insert = db.prepare('INSERT INTO users (name, password_hash, api_token, avatar, bio) VALUES (?, ?, ?, ?, ?)');
    insert.run('alice', 'hash123', null, Buffer.from([1, 2, 3, 4]), 'a'.repeat(600));
    insert.run('bob', 'hash456', 'tok_secret', Buffer.from([9, 8]), 'short');
    db.close();

    const res = previewSqliteDatabase({ filePath: dbPath, table: 'users', limit: 1, offset: 0 });
    assert.equal(res.readOnlyNotice, '只读预览 · 所有写操作已禁用（含敏感字段脱敏）');
    assert.equal(res.totalRows, 2);
    assert.equal(res.rows.length, 1);
    assert.deepEqual(res.redactedColumns, ['password_hash', 'api_token']);
    assert.equal(res.rows[0]!.name, 'alice');
    assert.equal(res.rows[0]!.password_hash, '•••（已脱敏）');
    assert.equal(res.rows[0]!.api_token, null);
    assert.equal(res.rows[0]!.avatar, '<BLOB 4 bytes>');
    assert.equal((res.rows[0]!.bio as string).length, 500);

    // 注入 / 不存在的表名必须拒绝
    assert.throws(
      () => previewSqliteDatabase({ filePath: dbPath, table: 'users; DROP TABLE users;--' }),
      /不存在/,
    );

    // 工作区 SQLite 只读预览分级白名单：允许普通工作区 .sqlite/.db，严拒内部 storageDir/dbPath/vault/.git/-wal
    const storageDir = path.join(tmp, 'app-data');
    const vaultDir = path.join(tmp, 'vault');
    const policy = {
      storageDir,
      dbPath: path.join(storageDir, 'storage', 'jiushililu.db'),
      vaultPaths: [vaultDir],
    };
    assert.equal(isWorkspaceSqlitePreviewAllowed(path.join(tmp, 'workspace', 'app.sqlite'), policy), true);
    assert.equal(isWorkspaceSqlitePreviewAllowed(path.join(tmp, 'workspace', 'local.db'), policy), true);
    assert.equal(isWorkspaceSqlitePreviewAllowed(path.join(storageDir, 'storage', 'jiushililu.db'), policy), false);
    assert.equal(isWorkspaceSqlitePreviewAllowed(path.join(storageDir, 'nested.sqlite'), policy), false);
    assert.equal(isWorkspaceSqlitePreviewAllowed(path.join(vaultDir, 'secret.db'), policy), false);
    assert.equal(isWorkspaceSqlitePreviewAllowed(path.join(tmp, 'workspace', '.git', 'index.db'), policy), false);
    assert.equal(isWorkspaceSqlitePreviewAllowed(path.join(tmp, 'workspace', '.env.sqlite'), policy), false);
    assert.equal(isWorkspaceSqlitePreviewAllowed(path.join(tmp, 'workspace', 'app.sqlite-wal'), policy), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sqlite-preview：UTF-8 / UTF-16le / UTF-16be 下均原样保留普通文本开头的 U+FEFF 字符', () => {
  const { DatabaseSync } = req('node:sqlite') as {
    DatabaseSync: new (p: string) => {
      exec(s: string): void;
      prepare(s: string): { run(...args: unknown[]): void };
      close(): void;
    };
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-sqlite-bom-'));
  try {
    for (const encoding of ['UTF-8', 'UTF-16le', 'UTF-16be'] as const) {
      const dbPath = path.join(tmp, `bom-${encoding.toLowerCase()}.sqlite`);
      const db = new DatabaseSync(dbPath);
      db.exec(`PRAGMA encoding = '${encoding}'; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);`);
      db.prepare('INSERT INTO notes (body) VALUES (?)').run('\uFEFFabc');
      db.close();

      const res = previewSqliteDatabase({ filePath: dbPath, table: 'notes', limit: 10, offset: 0 });
      assert.equal(res.rows[0]?.body, '\uFEFFabc', `Encoding ${encoding} must preserve leading U+FEFF`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
