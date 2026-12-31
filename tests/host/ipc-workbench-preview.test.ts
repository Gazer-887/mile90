import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { test, vi } from 'vitest';
import { encodeZip, parseZip, ZIP_METHOD_DEFLATE, ZIP_METHOD_STORE } from '../../src/core/zip-codec.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import type { DesktopHostActions } from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import { WorkbenchMediaServer } from '../../src/main/workbench-media-server.js';
import type { WorkbenchArchiveCompressResult, WorkbenchArchiveExtractResult, WorkbenchArchiveListResult, WorkbenchFileContent, WorkbenchMediaPreview, WorkbenchOfficePreviewResult, WorkbenchServeHtmlResult, WorkbenchSqlitePreviewInput, WorkbenchSqlitePreviewResult } from '../../src/shared/contracts.js';
import { createCoordinatorSession, createIpcTestHarness, sqliteModule } from './ipc-test-harness.js';

test('工作台媒体预览返回规范路径并按后缀区分九类预览', async () => {
  const mediaUrl = 'jiushililu-media://file/isolated-preview';
  const registerMediaFile = vi.fn((_path: string, _root?: string) => mediaUrl);
  const h = createIpcTestHarness({ workbench: { registerMediaFile } });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const workspace = path.resolve(h.runtime.layout.baseDataDir, '..', '媒体项目');
    const folder = path.join(workspace, '素材');
    fs.mkdirSync(folder, { recursive: true });
    const session = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      title: '隔离媒体分类', workspaceRoot: workspace,
    });
    assert.ok(session.ok, JSON.stringify(session));
    const canonicalRoot = fs.realpathSync.native(workspace);
    const bytes = Buffer.from([0, 1, 255, 127]);
    // 此入口只做后缀分类，合成字节用于同时核对内联数据和文件大小。
    const fixtures = [
      ['像素.PNG', 'image', 'image/png', 'inline'],
      ['片段.m4v', 'video', 'video/mp4', 'inline'],
      ['录音.wav', 'audio', 'audio/wav', 'stream'],
      ['资料.pdf', 'pdf', 'application/pdf', 'stream'],
      ['字体.woff2', 'font', 'font/woff2', 'stream'],
      ['表格.xlsx', 'office', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'metadata'],
      ['样本.sqlite3', 'sqlite', 'application/vnd.sqlite3', 'metadata'],
      ['归档.jar', 'archive', 'application/java-archive', 'metadata'],
      ['原始数据.bin', 'binary', 'application/octet-stream', 'metadata'],
    ] as const;
    const expectedCalls: Array<[string, string]> = [];
    for (const [name, kind, mimeType, delivery] of fixtures) {
      const file = path.join(folder, name);
      fs.writeFileSync(file, bytes, { flag: 'wx' });
      const canonicalFile = fs.realpathSync.native(file);
      const receipt: IpcEnvelope<WorkbenchMediaPreview> = await h.invoke(IPC_CHANNELS.WORKBENCH_READ_MEDIA_PREVIEW, {
        sessionId: session.data.id, targetPath: `  素材/${name}  `,
      });
      assert.ok(receipt.ok, JSON.stringify(receipt));
      assert.equal(receipt.data.path, canonicalFile, '预览须返回文件的规范路径');
      assert.deepEqual(receipt.data, {
        path: canonicalFile,
        kind,
        mimeType,
        sizeBytes: bytes.length,
        dataUrl: delivery === 'inline' ? `data:${mimeType};base64,AAH/fw==` : null,
        mediaUrl: delivery === 'metadata' ? null : mediaUrl,
      }, `${name} 的媒体分类与交付方式应匹配`);
      if (delivery !== 'metadata') expectedCalls.push([canonicalFile, canonicalRoot]);
    }
    assert.deepEqual(registerMediaFile.mock.calls, expectedCalls, '只登记可流式预览的文件及其工作区根');
    assert.deepEqual(h.runtime.storage.listFileChanges(session.data.id), []);
  } finally {
    h.cleanup();
  }
});

test('工作台媒体预览使用命中的额外授权根，拒绝时不登记媒体地址', async () => {
  const mediaUrl = 'jiushililu-media://file/isolated-extra-preview';
  const registerMediaFile = vi.fn((_path: string, _root?: string) => mediaUrl);
  const h = createIpcTestHarness({ workbench: { registerMediaFile } });
  try {
    const session = await createCoordinatorSession(h, '隔离媒体授权');
    const workspace = h.runtime.layout.defaultWorkspaceDir;
    const extra = path.resolve(h.runtime.layout.baseDataDir, '..', '额外媒体');
    const other = `${extra}-未授权`;
    const nested = path.join(extra, '素材');
    const file = path.join(nested, '录音.WAV');
    const outside = path.join(other, '越界.wav');
    const protectedFile = path.join(extra, '.env.preview.png');
    const directory = path.join(workspace, '目录.png');
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(other);
    fs.mkdirSync(directory);
    const bytes = Buffer.from([0, 1, 255, 127]);
    for (const fixture of [file, outside, protectedFile]) fs.writeFileSync(fixture, bytes, { flag: 'wx' });

    const preview = (targetPath: string) => h.invoke<WorkbenchMediaPreview>(IPC_CHANNELS.WORKBENCH_READ_MEDIA_PREVIEW, {
      sessionId: session.id, targetPath,
    });
    const expectDenied = async (targetPath: string, code: string, message: RegExp) => {
      const before = registerMediaFile.mock.calls.length;
      const receipt = await preview(targetPath);
      assert.ok(!receipt.ok, `应拒绝 ${message.source}`);
      assert.equal(receipt.error.code, code);
      assert.match(receipt.error.message, message);
      assert.equal(registerMediaFile.mock.calls.length, before, '拒绝时不能登记媒体地址');
    };
    await expectDenied(file, 'VALIDATION_ERROR', /禁止跨出当前会话工作区/);
    const allowed = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [extra] });
    assert.ok(allowed.ok, JSON.stringify(allowed));
    const canonicalFile = fs.realpathSync.native(file);
    assert.deepEqual(await preview(file), {
      ok: true,
      data: { path: canonicalFile, kind: 'audio', mimeType: 'audio/wav', sizeBytes: bytes.length, dataUrl: null, mediaUrl },
    });
    assert.deepEqual(registerMediaFile.mock.calls, [[canonicalFile, fs.realpathSync.native(extra)]], '额外文件须绑定命中的授权根');
    await expectDenied(outside, 'VALIDATION_ERROR', /禁止跨出当前会话工作区/);
    await expectDenied(protectedFile, 'VALIDATION_ERROR', /受保护路径/);
    await expectDenied(directory, 'VALIDATION_ERROR', /目标路径不是文件/);
    await expectDenied('缺失媒体.png', 'NOT_FOUND', /未找到 Path/);

    const revoked = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [] });
    assert.ok(revoked.ok, JSON.stringify(revoked));
    await expectDenied(file, 'VALIDATION_ERROR', /禁止跨出当前会话工作区/);
    for (const fixture of [file, outside, protectedFile]) assert.deepEqual(fs.readFileSync(fixture), bytes);
    assert.deepEqual(h.runtime.storage.listFileChanges(session.id), []);
  } finally {
    h.cleanup();
  }
});

test.each([true, false])('工作台媒体预览按宿主能力限制图片内联（流式能力：%s）', async (withStreaming) => {
  const mediaUrl = 'jiushililu-media://file/isolated-large-preview';
  const registerMediaFile = vi.fn((_path: string, _root?: string) => mediaUrl);
  const h = createIpcTestHarness({ workbench: withStreaming ? { registerMediaFile } : undefined });
  try {
    const session = await createCoordinatorSession(h, '隔离预览大小上限');
    const workspace = fs.realpathSync.native(h.runtime.layout.defaultWorkspaceDir);
    const file = path.join(workspace, '较大图片.png');
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 0x5a);
    fs.writeFileSync(file, bytes, { flag: 'wx' });
    const preview = () => h.invoke<WorkbenchMediaPreview>(IPC_CHANNELS.WORKBENCH_READ_MEDIA_PREVIEW, {
      sessionId: session.id, targetPath: file,
    });
    const receipt = await preview();
    assert.ok(receipt.ok, JSON.stringify(receipt));
    assert.equal(receipt.data.sizeBytes, bytes.length);
    assert.equal(receipt.data.mediaUrl, withStreaming ? mediaUrl : null);
    if (withStreaming) {
      assert.ok(receipt.data.dataUrl === null, '有流式能力时超过两 MiB 的图片不内联');
      assert.deepEqual(registerMediaFile.mock.calls, [[file, workspace]]);
    } else {
      const prefix = 'data:image/png;base64,';
      const dataUrl = receipt.data.dataUrl;
      assert.ok(typeof dataUrl === 'string' && dataUrl.startsWith(prefix), '无流式能力时保留图片内联回退');
      assert.ok(Buffer.from(dataUrl.slice(prefix.length), 'base64').equals(bytes), '内联字节与原文件一致');
      const overLimit = 25 * 1024 * 1024 + 1;
      fs.truncateSync(file, overLimit);
      const oversized = await preview();
      assert.ok(oversized.ok);
      const { dataUrl: oversizedDataUrl, ...metadata } = oversized.data;
      assert.ok(oversizedDataUrl === null, '超过回退上限时不内联图片');
      assert.deepEqual(metadata, { path: file, kind: 'image', mimeType: 'image/png', sizeBytes: overLimit, mediaUrl: null });
      assert.equal(registerMediaFile.mock.calls.length, 0);
    }
  } finally {
    h.cleanup();
  }
});


function createSqlitePreviewFixture(filePath: string): void {
  const db = new sqliteModule.DatabaseSync(filePath);
  try {
    db.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, api_token TEXT, payload BLOB);
      CREATE VIEW ordered_items AS SELECT id, label, api_token, payload FROM items ORDER BY id;
    `);
    const insert = db.prepare('INSERT INTO items (id, label, api_token, payload) VALUES (?, ?, ?, ?)');
    insert.run(1, '第一行', 'synthetic-sqlite-value-a', Buffer.from([1, 2]));
    insert.run(2, '第二行', null, null);
    insert.run(3, '第三行', 'synthetic-sqlite-value-c', Buffer.from([3]));
  } finally {
    db.close();
  }
}

function observeSqliteOpens() {
  const DatabaseSync = sqliteModule.DatabaseSync;
  return vi.spyOn(sqliteModule, 'DatabaseSync').mockImplementation(function (...args) {
    return new DatabaseSync(...args);
  });
}

test('工作台 SQLite 预览只读打开普通工作区样本并分页脱敏', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const session = await createCoordinatorSession(h, '隔离 SQLite 分页');
    const folder = path.join(h.runtime.layout.defaultWorkspaceDir, '样本');
    const file = path.join(folder, '明细.sqlite3');
    fs.mkdirSync(folder);
    createSqlitePreviewFixture(file);
    const canonicalFile = fs.realpathSync.native(file);
    const before = fs.readFileSync(file);
    const beforeNames = fs.readdirSync(folder).sort();
    assert.ok(before.includes(Buffer.from('synthetic-sqlite-value-a')));
    assert.ok(before.includes(Buffer.from('synthetic-sqlite-value-c')));
    assert.deepEqual(beforeNames, ['明细.sqlite3']);

    const input = { sessionId: session.id, targetPath: '  样本/明细.sqlite3  ', table: 'ordered_items', limit: 2 };
    const opens = observeSqliteOpens();
    try {
      const ordinaryRead = await h.invoke(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, {
        sessionId: session.id, path: canonicalFile,
      });
      assert.ok(!ordinaryRead.ok, '普通工作区 SQLite 在原文读取通道仍受保护');
      assert.equal(ordinaryRead.error.code, 'APPROVAL_DENIED');
      assert.match(ordinaryRead.error.message, /工作台敏感路径/);
      assert.equal(opens.mock.calls.length, 0);

      const first = await h.invoke<WorkbenchSqlitePreviewResult>(IPC_CHANNELS.WORKBENCH_PREVIEW_SQLITE, { ...input, offset: 0 });
      assert.ok(first.ok, `普通工作区 SQLite 应允许只读预览：${JSON.stringify(first)}`);
      const next = await h.invoke<WorkbenchSqlitePreviewResult>(IPC_CHANNELS.WORKBENCH_PREVIEW_SQLITE, { ...input, offset: 2 });
      assert.ok(next.ok, JSON.stringify(next));
      assert.deepEqual(opens.mock.calls, [[canonicalFile, { readOnly: true }], [canonicalFile, { readOnly: true }]], '真实 SQLite 预览必须以只读模式打开规范路径');
      assert.deepEqual(first.data.tables.map(({ name, type }) => ({ name, type })), [
        { name: 'items', type: 'table' },
        { name: 'ordered_items', type: 'view' },
      ]);
      for (const page of [first.data, next.data]) {
        assert.equal(page.path, canonicalFile);
        assert.equal(page.selectedTable, 'ordered_items');
        assert.equal(page.limit, 2);
        assert.match(page.readOnlyNotice, /只读预览/);
        assert.deepEqual(page.redactedColumns, ['api_token'], '敏感列应在分页回执中标为脱敏');
      }
      assert.deepEqual([first.data.offset, first.data.hasMore, next.data.offset, next.data.hasMore], [0, true, 2, false], 'IPC 须转发分页参数并标记末页');
      assert.deepEqual(first.data.rows, [
        { id: 1, label: '第一行', api_token: '•••（已脱敏）', payload: '<BLOB 2 bytes>' },
        { id: 2, label: '第二行', api_token: null, payload: null },
      ]);
      assert.deepEqual(next.data.rows, [
        { id: 3, label: '第三行', api_token: '•••（已脱敏）', payload: '<BLOB 1 bytes>' },
      ]);
      assert.ok(!JSON.stringify([first, next]).includes('synthetic-sqlite-value-'));
    } finally {
      opens.mockRestore();
    }
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(folder).sort(), beforeNames);
    assert.deepEqual(h.runtime.storage.listFileChanges(session.id), []);
  } finally {
    h.cleanup();
  }
});

test('工作台 SQLite 预览在打开前拒绝受保护路径与无效分页', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const session = await createCoordinatorSession(h, '隔离 SQLite 拒绝回执');
    const workspace = h.runtime.layout.defaultWorkspaceDir;
    const storageDir = fs.realpathSync.native(h.runtime.layout.storageDir);
    const control = path.join(workspace, '可读对照.sqlite');
    createSqlitePreviewFixture(control);
    const bytes = fs.readFileSync(control);
    const gitDir = path.join(workspace, '.git');
    fs.mkdirSync(gitDir);
    const protectedFixtures = [
      [path.join(storageDir, '私有预览夹具.sqlite'), /受保护路径.*应用私有存储目录/],
      [path.join(workspace, '.env.preview.sqlite'), /受保护路径.*环境变量文件/],
      [path.join(gitDir, '预览夹具.sqlite'), /受保护路径.*\.git/],
    ] as const;
    for (const [file] of protectedFixtures) {
      fs.copyFileSync(control, file, fs.constants.COPYFILE_EXCL);
      assert.deepEqual(fs.readFileSync(file), bytes);
    }
    const root = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [storageDir] });
    assert.equal(root.ok, false);
    assert.deepEqual(h.runtime.getSettings().extraRoots, []);

    const opens = observeSqliteOpens();
    try {
      const preview = (input: Omit<WorkbenchSqlitePreviewInput, 'sessionId'>) => h.invoke<WorkbenchSqlitePreviewResult>(IPC_CHANNELS.WORKBENCH_PREVIEW_SQLITE, {
        ...input, sessionId: session.id,
      });
      const ok = await preview({ targetPath: control, limit: 1 });
      assert.ok(ok.ok, JSON.stringify(ok));
      assert.equal(ok.data.rows[0]?.label, '第一行');
      assert.deepEqual(opens.mock.calls, [[fs.realpathSync.native(control), { readOnly: true }]]);
      const expectDenied = async (input: Omit<WorkbenchSqlitePreviewInput, 'sessionId'>, code: string, reason: RegExp) => {
        const denied = await preview(input);
        assert.ok(!denied.ok, `应拒绝 ${reason.source}`);
        assert.equal(denied.error.code, code);
        assert.match(denied.error.message, reason);
        assert.equal(opens.mock.calls.length, 1, '拒绝请求不得打开任何 SQLite 文件');
      };
      for (const [targetPath, reason] of protectedFixtures) {
        await expectDenied({ targetPath }, 'VALIDATION_ERROR', reason);
      }
      await expectDenied({ targetPath: '缺失.sqlite' }, 'NOT_FOUND', /未找到 Path/);
      await expectDenied({ targetPath: control, limit: 0 }, 'VALIDATION_ERROR', /参数校验失败.*limit/);
      await expectDenied({ targetPath: control, offset: -1 }, 'VALIDATION_ERROR', /参数校验失败.*offset/);
      assert.ok((await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { sensitivePaths: [control] })).ok);
      await expectDenied({ targetPath: control }, 'VALIDATION_ERROR', /受保护路径/);
    } finally {
      opens.mockRestore();
    }
    for (const [file] of protectedFixtures) assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(fs.readFileSync(control), bytes);
    assert.deepEqual(h.runtime.storage.listFileChanges(session.id), []);
  } finally {
    h.cleanup();
  }
});

function createOfficePreviewDocx(): Buffer {
  return encodeZip([{
    name: 'word/document.xml',
    data: Buffer.from(
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body><w:p><w:r><w:t>隔离摘录 &amp; 只读</w:t></w:r></w:p></w:body></w:document>',
      'utf8',
    ),
  }]);
}

test('工作台 Office 预览返回规范路径和只读解析结果', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const workspace = path.resolve(h.runtime.layout.baseDataDir, '..', 'Office 项目');
    const folder = path.join(workspace, '文档');
    fs.mkdirSync(folder, { recursive: true });
    const session = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      title: '隔离 Office 只读解析', workspaceRoot: workspace,
    });
    assert.ok(session.ok, JSON.stringify(session));
    const file = path.join(folder, '验收 样本.DOCX');
    const legacyFile = path.join(folder, '旧版.doc');
    const docx = createOfficePreviewDocx();
    const legacyHeader = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);
    fs.writeFileSync(file, docx, { flag: 'wx' });
    fs.writeFileSync(legacyFile, legacyHeader, { flag: 'wx' });
    const beforeNames = fs.readdirSync(folder).sort();
    const preview = (targetPath: string) => h.invoke<WorkbenchOfficePreviewResult>(IPC_CHANNELS.WORKBENCH_PREVIEW_OFFICE, {
      sessionId: session.data.id, targetPath,
    });

    const receipt = await preview('  文档/验收 样本.DOCX  ');
    assert.ok(receipt.ok, JSON.stringify(receipt));
    assert.equal(receipt.data.path, fs.realpathSync.native(file), 'Office 预览须返回规范路径');
    assert.match(receipt.data.readOnlyNotice, /只读预览/, 'Office 回执须标明只读');
    assert.deepEqual([receipt.data.format, receipt.data.sizeBytes, receipt.data.truncated], ['docx', docx.length, false]);
    assert.deepEqual(receipt.data.docx?.blocks, [
      { kind: 'paragraph', text: '隔离摘录 & 只读' },
    ], 'Office 回执须包含实际解析的正文');

    const legacy = await preview(legacyFile);
    assert.ok(legacy.ok, JSON.stringify(legacy));
    const { readOnlyNotice, ...metadata } = legacy.data;
    assert.match(readOnlyNotice, /用系统默认程序打开此旧版 Office 文件/);
    assert.deepEqual(metadata, {
      path: fs.realpathSync.native(legacyFile), format: 'legacy', sizeBytes: legacyHeader.length, truncated: false,
    });
    assert.deepEqual(fs.readFileSync(file), docx);
    assert.deepEqual(fs.readFileSync(legacyFile), legacyHeader);
    assert.deepEqual(fs.readdirSync(folder).sort(), beforeNames);
    assert.deepEqual(h.runtime.storage.listFileChanges(session.data.id), []);
  } finally {
    h.cleanup();
  }
});

test('工作台 Office 预览区分路径拒绝和文档解析失败', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const session = await createCoordinatorSession(h, '隔离 Office 拒绝回执');
    const workspace = h.runtime.layout.defaultWorkspaceDir;
    const storageDir = fs.realpathSync.native(h.runtime.layout.storageDir);
    const control = path.join(workspace, '可读对照.docx');
    const protectedFile = path.join(storageDir, '私有文档夹具.docx');
    const sensitiveFile = path.join(workspace, '.env.preview.docx');
    const outside = path.resolve(h.runtime.layout.baseDataDir, '..', '外部夹具.docx');
    const unsupported = path.join(workspace, '未支持的容器.txt');
    const corrupt = path.join(workspace, '损坏文档.docx');
    const directory = path.join(workspace, '同名目录.docx');
    const docx = createOfficePreviewDocx();
    const corruptBytes = Buffer.from('invalid container', 'utf8');
    const unchanged = [control, protectedFile, sensitiveFile, outside, unsupported];
    for (const file of unchanged) fs.writeFileSync(file, docx, { flag: 'wx' });
    fs.writeFileSync(corrupt, corruptBytes, { flag: 'wx' });
    fs.mkdirSync(directory);
    const settings = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [storageDir] });
    assert.equal(settings.ok, false);
    assert.deepEqual(h.runtime.getSettings().extraRoots, []);

    const preview = (targetPath: string) => h.invoke<WorkbenchOfficePreviewResult>(IPC_CHANNELS.WORKBENCH_PREVIEW_OFFICE, {
      sessionId: session.id, targetPath,
    });
    const reads = vi.spyOn(fs, 'readFileSync');
    const wasRead = (file: string) => reads.mock.calls.some(([target]) => target === fs.realpathSync.native(file));
    try {
      const ok = await preview(control);
      assert.ok(ok.ok, JSON.stringify(ok));
      assert.equal(ok.data.docx?.blocks[0]?.text, '隔离摘录 & 只读');
      assert.ok(wasRead(control), '应观测到可用文档的真实文件读取');
      const expectDenied = async (file: string, code: string, reason: RegExp) => {
        const denied = await preview(file);
        assert.ok(!denied.ok, `应拒绝 ${reason.source}`);
        assert.equal(denied.error.code, code);
        assert.match(denied.error.message, reason);
      };
      await expectDenied(protectedFile, 'VALIDATION_ERROR', /受保护路径.*应用私有存储目录/);
      await expectDenied(sensitiveFile, 'VALIDATION_ERROR', /受保护路径.*环境变量文件/);
      await expectDenied(outside, 'VALIDATION_ERROR', /禁止跨出当前会话工作区/);
      await expectDenied('缺失文档.docx', 'NOT_FOUND', /未找到 Path/);
      await expectDenied(directory, 'VALIDATION_ERROR', /目标路径不是文件/);
      await expectDenied(unsupported, 'VALIDATION_ERROR', /不支持的 Office 文档格式/);
      for (const file of [protectedFile, sensitiveFile, outside, directory, unsupported]) {
        assert.equal(wasRead(file), false, '拒绝的目标不能读取文件内容');
      }
      await expectDenied(corrupt, 'VALIDATION_ERROR', /无效的 ZIP 归档/);
      assert.ok(wasRead(corrupt), '损坏容器须由真实解析器读取并返回错误');
    } finally {
      reads.mockRestore();
    }
    for (const file of unchanged) assert.deepEqual(fs.readFileSync(file), docx);
    assert.deepEqual(fs.readFileSync(corrupt), corruptBytes);
    assert.deepEqual(h.runtime.storage.listFileChanges(session.id), []);
  } finally {
    h.cleanup();
  }
});

test('工作台归档目录按规范路径返回完整的条目元数据', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const workspace = path.resolve(h.runtime.layout.baseDataDir, '..', '归档项目');
    const folder = path.join(workspace, '打包');
    fs.mkdirSync(folder, { recursive: true });
    const session = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      title: '隔离归档元数据', workspaceRoot: workspace,
    });
    assert.ok(session.ok, JSON.stringify(session));

    const modifiedAt = new Date('2026-01-09T12:30:08.000Z');
    const text = Buffer.from('归档说明', 'utf8');
    const payload = Buffer.from('archive preview fixture '.repeat(32), 'utf8');
    const payloadCompressedBytes = deflateRawSync(payload).length;
    assert.ok(payloadCompressedBytes < payload.length);
    const zip = encodeZip([
      { name: '素材', isDirectory: true, modifiedAt },
      { name: '素材/说明.txt', data: text, method: ZIP_METHOD_STORE, modifiedAt },
      { name: '素材/压缩正文.txt', data: payload, method: ZIP_METHOD_DEFLATE, modifiedAt },
    ]);
    const file = path.join(folder, '验收 样本.ZIP');
    fs.writeFileSync(file, zip, { flag: 'wx' });
    const canonicalFile = fs.realpathSync.native(file);
    const folderBefore = fs.readdirSync(folder).sort();
    const workspaceBefore = fs.readdirSync(workspace).sort();
    assert.deepEqual(folderBefore, ['验收 样本.ZIP']);
    const opens = vi.spyOn(fs, 'openSync');
    try {
      const listed = await h.invoke<WorkbenchArchiveListResult>(IPC_CHANNELS.WORKBENCH_LIST_ARCHIVE, {
        sessionId: session.data.id, targetPath: '  打包/验收 样本.ZIP  ',
      });
      assert.ok(listed.ok, JSON.stringify(listed));
      assert.equal(listed.data.path, canonicalFile, '归档列表须返回规范路径');
      assert.deepEqual(opens.mock.calls.filter(([target]) => target === canonicalFile), [[canonicalFile, 'r']], '归档列表须只读打开规范路径');
      assert.deepEqual(listed.data, {
        path: canonicalFile,
        sizeBytes: zip.length,
        totalEntries: 3,
        totalCompressedBytes: text.length + payloadCompressedBytes,
        totalUncompressedBytes: text.length + payload.length,
        truncated: false,
        entries: [
          { name: '素材/', isDirectory: true, compressedBytes: 0, uncompressedBytes: 0, modifiedAt: modifiedAt.toISOString() },
          { name: '素材/说明.txt', isDirectory: false, compressedBytes: text.length, uncompressedBytes: text.length, modifiedAt: modifiedAt.toISOString() },
          { name: '素材/压缩正文.txt', isDirectory: false, compressedBytes: payloadCompressedBytes, uncompressedBytes: payload.length, modifiedAt: modifiedAt.toISOString() },
        ],
      }, '归档条目的名称、类型、大小和时间须与夹具一致');
    } finally {
      opens.mockRestore();
    }
    assert.deepEqual(fs.readFileSync(file), zip);
    assert.deepEqual(fs.readdirSync(folder).sort(), folderBefore);
    assert.deepEqual(fs.readdirSync(workspace).sort(), workspaceBefore);
    assert.deepEqual(h.runtime.storage.listFileChanges(session.data.id), []);
  } finally {
    h.cleanup();
  }
});

test('工作台归档目录截断条目时保留完整汇总', async () => {
  const h = createIpcTestHarness();
  try {
    const session = await createCoordinatorSession(h, '隔离归档条目上限');
    const workspace = h.runtime.layout.defaultWorkspaceDir;
    const entries = Array.from({ length: 500 }, (_, i) => ({ name: `entry-${String(i).padStart(3, '0')}.txt` }));
    const tail = Buffer.from('超出显示上限的条目', 'utf8');
    const exactPath = path.join(workspace, '恰好上限.zip');
    const overflowPath = path.join(workspace, '超出上限.zip');
    fs.writeFileSync(exactPath, encodeZip(entries, { deterministic: true }), { flag: 'wx' });
    const overflowZip = encodeZip([...entries, { name: 'zz-tail.txt', data: tail, method: ZIP_METHOD_STORE }], { deterministic: true });
    fs.writeFileSync(overflowPath, overflowZip, { flag: 'wx' });
    const beforeNames = fs.readdirSync(workspace).sort();
    const list = (targetPath: string) => h.invoke<WorkbenchArchiveListResult>(IPC_CHANNELS.WORKBENCH_LIST_ARCHIVE, {
      sessionId: session.id, targetPath,
    });
    const exact = await list(exactPath);
    assert.ok(exact.ok, JSON.stringify(exact));
    assert.deepEqual([exact.data.totalEntries, exact.data.entries.length, exact.data.truncated], [500, 500, false], '恰好达到上限时不应标记截断');
    const overflow = await list(overflowPath);
    assert.ok(overflow.ok, JSON.stringify(overflow));
    assert.deepEqual([overflow.data.totalEntries, overflow.data.entries.length, overflow.data.truncated], [501, 500, true], '超出上限只返回前五百条并标记截断');
    assert.equal(overflow.data.entries.at(-1)?.name, 'entry-499.txt');
    assert.deepEqual([overflow.data.totalCompressedBytes, overflow.data.totalUncompressedBytes], [tail.length, tail.length], '未显示的条目仍须计入完整大小汇总');
    assert.deepEqual(fs.readFileSync(overflowPath), overflowZip);
    assert.deepEqual(fs.readdirSync(workspace).sort(), beforeNames);
    assert.deepEqual(h.runtime.storage.listFileChanges(session.id), []);
  } finally {
    h.cleanup();
  }
});

test('工作台归档目录区分路径拒绝和容器解析失败', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const session = await createCoordinatorSession(h, '隔离归档拒绝回执');
    const workspace = h.runtime.layout.defaultWorkspaceDir;
    const storageDir = fs.realpathSync.native(h.runtime.layout.storageDir);
    const control = path.join(workspace, '可读归档.zip');
    const protectedFile = path.join(storageDir, '私有归档夹具.zip');
    const outside = path.resolve(h.runtime.layout.baseDataDir, '..', '外部归档夹具.zip');
    const corrupt = path.join(workspace, '损坏归档.zip');
    const directory = path.join(workspace, '目录.zip');
    const zip = encodeZip([{ name: '说明.txt', data: Buffer.from('隔离归档', 'utf8') }]);
    const corruptBytes = Buffer.from('bad container', 'utf8');
    for (const file of [control, protectedFile, outside]) fs.writeFileSync(file, zip, { flag: 'wx' });
    fs.writeFileSync(corrupt, corruptBytes, { flag: 'wx' });
    fs.mkdirSync(directory);
    const beforeNames = fs.readdirSync(workspace).sort();
    const settings = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [storageDir] });
    assert.equal(settings.ok, false);
    assert.deepEqual(h.runtime.getSettings().extraRoots, []);

    const list = (targetPath: string) => h.invoke<WorkbenchArchiveListResult>(IPC_CHANNELS.WORKBENCH_LIST_ARCHIVE, {
      sessionId: session.id, targetPath,
    });
    const opens = vi.spyOn(fs, 'openSync');
    const wasOpened = (file: string) => opens.mock.calls.some(([target]) => target === fs.realpathSync.native(file));
    try {
      const listed = await list(control);
      assert.ok(listed.ok, JSON.stringify(listed));
      assert.deepEqual(listed.data.entries.map(entry => entry.name), ['说明.txt']);
      assert.ok(wasOpened(control), '可读对照须校准真实文件打开观察器');
      const expectDenied = async (file: string, code: string, reason: RegExp) => {
        const denied = await list(file);
        assert.ok(!denied.ok, `应拒绝 ${reason.source}`);
        assert.equal(denied.error.code, code);
        assert.match(denied.error.message, reason);
      };
      await expectDenied(protectedFile, 'VALIDATION_ERROR', /受保护路径.*应用私有存储目录/);
      await expectDenied(outside, 'VALIDATION_ERROR', /禁止跨出当前会话工作区/);
      assert.equal(wasOpened(protectedFile), false, '受保护的归档不能被打开');
      assert.equal(wasOpened(outside), false, '越界归档不能被打开');
      await expectDenied('缺失归档.zip', 'NOT_FOUND', /未找到 Path/);
      await expectDenied(directory, 'VALIDATION_ERROR', /目标归档路径不是文件/);
      await expectDenied(corrupt, 'VALIDATION_ERROR', /无效的 ZIP 归档/);
      assert.ok(wasOpened(corrupt), '损坏容器须实际打开后返回解析错误');
    } finally {
      opens.mockRestore();
    }
    for (const file of [control, protectedFile, outside]) assert.deepEqual(fs.readFileSync(file), zip);
    assert.deepEqual(fs.readFileSync(corrupt), corruptBytes);
    assert.deepEqual(fs.readdirSync(workspace).sort(), beforeNames);
    assert.deepEqual(h.runtime.storage.listFileChanges(session.id), []);
  } finally {
    h.cleanup();
  }
});

test.each([
  { scenario: '原地', mode: 'here', occupiesPreferredDir: false },
  { scenario: '同名子目录', mode: 'subfolder', occupiesPreferredDir: false },
  { scenario: '同名子目录已占用', mode: 'subfolder', occupiesPreferredDir: true },
] as const)('工作台归档解压按模式落盘并返回实际目标（$scenario）', async ({ mode, occupiesPreferredDir }) => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const workspace = path.resolve(h.runtime.layout.baseDataDir, '..', '解压项目');
    const folder = path.join(workspace, '归档');
    fs.mkdirSync(folder, { recursive: true });
    const session = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      title: '隔离解压目录与回执', workspaceRoot: workspace,
    });
    assert.ok(session.ok, JSON.stringify(session));
    const archive = path.join(folder, '验收 样本.ZIP');
    const readme = Buffer.from('归档根级内容', 'utf8');
    const nested = Buffer.from([0, 127, 128, 255]);
    const zip = encodeZip([
      { name: '读我.txt', data: readme, method: ZIP_METHOD_STORE },
      { name: '素材', isDirectory: true },
      { name: '素材/字节.bin', data: nested, method: ZIP_METHOD_DEFLATE },
    ]);
    fs.writeFileSync(archive, zip, { flag: 'wx' });
    const canonicalArchive = fs.realpathSync.native(archive);
    const archiveDir = path.dirname(canonicalArchive);
    const preferredDir = path.join(archiveDir, '验收 样本');
    const fallbackDir = path.join(archiveDir, '验收 样本-2');
    if (occupiesPreferredDir) {
      fs.mkdirSync(preferredDir);
      fs.writeFileSync(path.join(preferredDir, '保留.txt'), '既有目录内容', { flag: 'wx' });
    }
    const subfolder = occupiesPreferredDir ? fallbackDir : preferredDir;
    const expectedDir = mode === 'here' ? archiveDir : subfolder;
    const readmePath = path.join(expectedDir, '读我.txt');
    const nestedPath = path.join(expectedDir, '素材', '字节.bin');
    assert.equal(fs.existsSync(readmePath), false);
    assert.equal(fs.existsSync(path.dirname(nestedPath)), false);
    const extract = () => h.invoke<WorkbenchArchiveExtractResult>(IPC_CHANNELS.WORKBENCH_EXTRACT_ARCHIVE, {
      sessionId: session.data.id, targetPath: '  归档/验收 样本.ZIP  ', mode,
    });

    const receipt = await extract();
    assert.ok(receipt.ok, JSON.stringify(receipt));
    assert.equal(receipt.data.archivePath, canonicalArchive, '解压回执须返回源归档的规范路径');
    assert.deepEqual(receipt.data, {
      archivePath: canonicalArchive, outputDir: expectedDir, extractedFiles: 2, extractedDirs: 1,
    }, '解压回执须匹配实际目标与提取数量');
    assert.deepEqual(fs.readFileSync(readmePath), readme);
    assert.deepEqual(fs.readFileSync(nestedPath), nested);
    assert.deepEqual(fs.readdirSync(path.dirname(nestedPath)), ['字节.bin']);
    if (mode === 'subfolder') {
      const siblingNames = [path.basename(archive), path.basename(expectedDir)];
      if (occupiesPreferredDir) {
        siblingNames.push(path.basename(preferredDir));
        assert.deepEqual(fs.readdirSync(preferredDir), ['保留.txt']);
        assert.equal(fs.readFileSync(path.join(preferredDir, '保留.txt'), 'utf8'), '既有目录内容');
      }
      assert.deepEqual(fs.readdirSync(archiveDir).sort(), siblingNames.sort());
    } else {
      const editedReadme = Buffer.from('用户编辑后的内容', 'utf8');
      fs.writeFileSync(readmePath, editedReadme);
      const beforeRetry = fs.readdirSync(archiveDir).sort();
      const conflict = await extract();
      assert.ok(!conflict.ok, '原地重复解压不得覆盖已存在文件');
      assert.equal(conflict.error.code, 'VALIDATION_ERROR');
      assert.match(conflict.error.message, /已存在同名文件.*拒绝覆盖/, '重复解压须返回同名冲突原因');
      assert.deepEqual(fs.readdirSync(archiveDir).sort(), beforeRetry);
      assert.deepEqual(fs.readFileSync(readmePath), editedReadme, '原地重试须保留已有文件的编辑内容');
      assert.deepEqual(fs.readFileSync(nestedPath), nested);
    }
    assert.deepEqual(fs.readFileSync(archive), zip);
  } finally {
    h.cleanup();
  }
});

test('工作台归档解压整包拒绝受保护条目目标', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const session = await createCoordinatorSession(h, '隔离解压受保护目标');
    const folder = path.join(h.runtime.layout.defaultWorkspaceDir, '解压保护夹具');
    fs.mkdirSync(folder);
    const archive = path.join(folder, '归档.zip');
    const protectedTarget = path.join(folder, '.env.preview');
    const original = Buffer.from('必须保留的合成夹具', 'utf8');
    const zip = encodeZip([
      { name: '说明.txt', data: Buffer.from('普通归档条目', 'utf8') },
      { name: '.env.preview', data: Buffer.from('归档内的合成占位', 'utf8') },
    ]);
    fs.writeFileSync(archive, zip, { flag: 'wx' });
    fs.writeFileSync(protectedTarget, original, { flag: 'wx' });
    const input = { sessionId: session.id, targetPath: archive };
    const listed = await h.invoke<WorkbenchArchiveListResult>(IPC_CHANNELS.WORKBENCH_LIST_ARCHIVE, input);
    assert.ok(listed.ok, JSON.stringify(listed));
    assert.deepEqual(listed.data.entries.map(entry => entry.name), ['说明.txt', '.env.preview']);
    const beforeNames = fs.readdirSync(folder).sort();
    for (const mode of ['here', 'subfolder'] as const) {
      const denied = await h.invoke(IPC_CHANNELS.WORKBENCH_EXTRACT_ARCHIVE, { ...input, mode });
      assert.ok(!denied.ok, '包含受保护落点的归档不得解压成功');
      assert.equal(denied.error.code, 'VALIDATION_ERROR');
      assert.match(denied.error.message, /受保护路径.*环境变量文件/, '受保护输出须返回对应的保护原因');
      assert.deepEqual(fs.readdirSync(folder).sort(), beforeNames, '整包拒绝后目录和普通条目均未创建');
      assert.deepEqual(fs.readFileSync(protectedTarget), original);
      assert.deepEqual(fs.readFileSync(archive), zip);
    }
  } finally {
    h.cleanup();
  }
});

test('工作台归档解压拒绝向可列目录的只读额外目录写入', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const session = await createCoordinatorSession(h, '隔离解压只读目标');
    const workspace = h.runtime.layout.defaultWorkspaceDir;
    const extra = path.resolve(h.runtime.layout.baseDataDir, '..', '额外只读归档');
    fs.mkdirSync(extra);
    const archive = path.join(extra, '归档.zip');
    const zip = encodeZip([{ name: '说明.txt', data: Buffer.from('可读归档的合成内容', 'utf8') }]);
    fs.writeFileSync(archive, zip, { flag: 'wx' });
    const canonicalExtra = fs.realpathSync.native(extra);
    const settings = await h.invoke<{ extraRoots: string[] }>(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [canonicalExtra] });
    assert.ok(settings.ok, JSON.stringify(settings));
    assert.deepEqual(settings.data.extraRoots, [canonicalExtra]);
    const input = { sessionId: session.id, targetPath: archive };
    const listed = await h.invoke<WorkbenchArchiveListResult>(IPC_CHANNELS.WORKBENCH_LIST_ARCHIVE, input);
    assert.ok(listed.ok, JSON.stringify(listed));
    assert.deepEqual(listed.data.entries.map(entry => entry.name), ['说明.txt']);
    const beforeNames = fs.readdirSync(extra).sort();
    const workspaceBefore = fs.readdirSync(workspace).sort();
    for (const mode of ['here', 'subfolder'] as const) {
      const denied = await h.invoke(IPC_CHANNELS.WORKBENCH_EXTRACT_ARCHIVE, { ...input, mode });
      assert.ok(!denied.ok, '额外可读目录不得成为解压写入目标');
      assert.equal(denied.error.code, 'VALIDATION_ERROR');
      assert.match(denied.error.message, /可读范围.*写入只允许当前会话工作区/, '只读目标须返回明确的写入限制');
      assert.deepEqual(fs.readdirSync(extra).sort(), beforeNames);
      assert.deepEqual(fs.readdirSync(workspace).sort(), workspaceBefore);
      assert.deepEqual(fs.readFileSync(archive), zip);
    }
  } finally {
    h.cleanup();
  }
});

test('工作台归档压缩按规范路径创建 ZIP 并保留同名归档', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const workspace = path.resolve(h.runtime.layout.baseDataDir, '..', '压缩项目');
    const folder = path.join(workspace, '资料');
    fs.mkdirSync(folder, { recursive: true });
    const session = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      title: '隔离文件压缩', workspaceRoot: workspace,
    });
    assert.ok(session.ok, JSON.stringify(session));
    const source = path.join(folder, '说明 草稿.txt');
    const original = Buffer.from('压缩前的第一版正文', 'utf8');
    const updated = Buffer.from('压缩前的第二版正文', 'utf8');
    fs.writeFileSync(source, original, { flag: 'wx' });
    const canonicalSource = fs.realpathSync.native(source);
    const compress = () => h.invoke<WorkbenchArchiveCompressResult>(IPC_CHANNELS.WORKBENCH_COMPRESS_ARCHIVE, {
      sessionId: session.data.id, targetPath: '  资料/说明 草稿.txt  ',
    });
    const verifyArchive = (receipt: WorkbenchArchiveCompressResult, expectedPath: string, expected: Buffer) => {
      assert.equal(receipt.sourcePath, canonicalSource, '压缩回执须返回源文件的规范路径');
      assert.equal(receipt.archivePath, expectedPath, '压缩回执须返回实际 ZIP 路径');
      const bytes = fs.readFileSync(expectedPath);
      assert.equal(receipt.sizeBytes, bytes.length, '压缩回执大小须等于实际 ZIP 字节数');
      const entries = parseZip(bytes);
      assert.equal(receipt.entryCount, entries.length, '压缩回执条目数须等于实际 ZIP 条目数');
      assert.deepEqual(entries.map(entry => [entry.name, entry.isDirectory]), [['说明 草稿.txt', false]]);
      assert.deepEqual(entries[0]?.extractBytes(), expected);
      return bytes;
    };
    const firstPath = `${canonicalSource}.zip`;
    const secondPath = path.join(path.dirname(canonicalSource), '说明 草稿.txt-2.zip');
    assert.deepEqual(fs.readdirSync(folder), ['说明 草稿.txt']);
    const first = await compress();
    assert.ok(first.ok, JSON.stringify(first));
    const firstBytes = verifyArchive(first.data, firstPath, original);
    assert.deepEqual(fs.readFileSync(source), original);

    fs.writeFileSync(source, updated);
    const second = await compress();
    assert.ok(second.ok, JSON.stringify(second));
    verifyArchive(second.data, secondPath, updated);
    assert.deepEqual(fs.readFileSync(firstPath), firstBytes, '再次压缩须保留第一份归档的原始字节');
    assert.deepEqual(fs.readFileSync(source), updated);
    assert.deepEqual(fs.readdirSync(folder).sort(), ['说明 草稿.txt', '说明 草稿.txt.zip', '说明 草稿.txt-2.zip'].sort());
  } finally {
    h.cleanup();
  }
});

test('工作台归档压缩保留目录结构并跳过受保护文件', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const session = await createCoordinatorSession(h, '隔离目录压缩');
    const source = path.join(h.runtime.layout.defaultWorkspaceDir, '项目资料');
    const nested = path.join(source, '素材');
    const gitDir = path.join(source, '.git');
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(gitDir);
    fs.mkdirSync(path.join(source, '空目录'));
    const visible = path.join(source, '说明.txt');
    const binary = path.join(nested, '字节.bin');
    const protectedFile = path.join(source, '.env.preview');
    const protectedChild = path.join(gitDir, 'config');
    const note = Buffer.from('可以压缩的普通内容', 'utf8');
    const payload = Buffer.from([0, 127, 128, 255]);
    const fixtures = [[visible, note], [binary, payload], [protectedFile, note], [protectedChild, note]] as const;
    for (const [file, bytes] of fixtures) fs.writeFileSync(file, bytes, { flag: 'wx' });
    const expectedArchive = `${fs.realpathSync.native(source)}.zip`;
    const compress = (targetPath: string) => h.invoke<WorkbenchArchiveCompressResult>(IPC_CHANNELS.WORKBENCH_COMPRESS_ARCHIVE, {
      sessionId: session.id, targetPath,
    });
    const reads = vi.spyOn(fs, 'readFileSync');
    const wasRead = (file: string) => reads.mock.calls.some(([target]) => target === fs.realpathSync.native(file));
    try {
      const receipt = await compress('项目资料');
      assert.ok(receipt.ok, JSON.stringify(receipt));
      assert.equal(receipt.data.archivePath, expectedArchive);
      const archive = fs.readFileSync(expectedArchive);
      assert.equal(receipt.data.sizeBytes, archive.length);
      const entries = parseZip(archive);
      assert.equal(receipt.data.entryCount, 5);
      assert.deepEqual(entries.map(entry => entry.name).sort(), [
        '项目资料/', '项目资料/说明.txt', '项目资料/素材/', '项目资料/素材/字节.bin', '项目资料/空目录/',
      ].sort(), '目录 ZIP 须保留普通文件与空目录，排除受保护项');
      assert.ok(entries.find(entry => entry.name === '项目资料/空目录/')?.isDirectory);
      assert.deepEqual(entries.find(entry => entry.name === '项目资料/说明.txt')?.extractBytes(), note);
      assert.deepEqual(entries.find(entry => entry.name === '项目资料/素材/字节.bin')?.extractBytes(), payload);
      assert.ok(wasRead(visible) && wasRead(binary), '须观测到普通文件的真实读取');

      const denied = await compress(protectedFile);
      assert.ok(!denied.ok, '受保护的文件不能直接压缩');
      assert.equal(denied.error.code, 'VALIDATION_ERROR');
      assert.match(denied.error.message, /受保护路径.*环境变量文件/, '须返回受保护源的拒绝原因');
      assert.equal(wasRead(protectedFile), false, '受保护的文件内容不得被读取');
      assert.equal(wasRead(protectedChild), false, '受保护目录中的文件内容不得被读取');
      assert.equal(fs.existsSync(`${protectedFile}.zip`), false);
    } finally {
      reads.mockRestore();
    }
    for (const [file, bytes] of fixtures) assert.deepEqual(fs.readFileSync(file), bytes);
  } finally {
    h.cleanup();
  }
});

test('工作台归档压缩拒绝向可读的额外目录写入 ZIP', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const session = await createCoordinatorSession(h, '隔离压缩只读目标');
    const workspace = h.runtime.layout.defaultWorkspaceDir;
    const extra = path.resolve(h.runtime.layout.baseDataDir, '..', '额外只读资料');
    fs.mkdirSync(extra);
    const file = path.join(extra, '说明.txt');
    const original = '只读目录中的合成内容';
    fs.writeFileSync(file, original, { flag: 'wx' });
    const canonicalExtra = fs.realpathSync.native(extra);
    const settings = await h.invoke<{ extraRoots: string[] }>(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [canonicalExtra] });
    assert.ok(settings.ok, JSON.stringify(settings));
    assert.deepEqual(settings.data.extraRoots, [canonicalExtra]);
    const read = await h.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, {
      sessionId: session.id, path: file,
    });
    assert.ok(read.ok, JSON.stringify(read));
    assert.equal(read.data.content, original);
    const extraBefore = fs.readdirSync(extra).sort();
    const workspaceBefore = fs.readdirSync(workspace).sort();
    const denied = await h.invoke(IPC_CHANNELS.WORKBENCH_COMPRESS_ARCHIVE, { sessionId: session.id, targetPath: file });
    assert.ok(!denied.ok, '可读额外目录不得成为 ZIP 写入目标');
    assert.equal(denied.error.code, 'VALIDATION_ERROR');
    assert.match(denied.error.message, /可读范围.*写入只允许当前会话工作区/, '须返回额外目录的写入限制');
    assert.deepEqual(fs.readdirSync(extra).sort(), extraBefore);
    assert.deepEqual(fs.readdirSync(workspace).sort(), workspaceBefore);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  } finally {
    h.cleanup();
  }
});

test('工作台本地网页预览按规范路径打开页面并分别绑定页签', async () => {
  const server = new WorkbenchMediaServer();
  const serveHtmlForBrowser = vi.fn<NonNullable<DesktopHostActions['serveHtmlForBrowser']>>(
    (input) => server.serveHtmlFile(input),
  );
  const h = createIpcTestHarness({ useRuntimePathPolicy: true, workbench: { serveHtmlForBrowser } });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const workspace = path.resolve(h.runtime.layout.baseDataDir, '..', '网页项目');
    const folder = path.join(workspace, '页面');
    fs.mkdirSync(folder, { recursive: true });
    const firstPath = path.join(folder, '预览 草稿.HTML');
    const nextPath = path.join(folder, '更新.htm');
    const firstHtml = '<!doctype html><title>工作区网页</title><body>第一份合成页面</body>';
    const nextHtml = '<!doctype html><title>更新页面</title><body>第二份合成页面</body>';
    fs.writeFileSync(firstPath, firstHtml, { flag: 'wx' });
    fs.writeFileSync(nextPath, nextHtml, { flag: 'wx' });
    const asset = path.join(workspace, 'theme.css');
    const style = 'body { margin: 0; }';
    fs.writeFileSync(asset, style, { flag: 'wx' });
    const session = await h.invoke<{ id: string }>(IPC_CHANNELS.SESSION_CREATE, {
      title: '隔离工作区网页预览', workspaceRoot: workspace,
    });
    assert.ok(session.ok, JSON.stringify(session));
    const sessionId = session.data.id;
    const rootDir = fs.realpathSync.native(workspace);
    const filePath = fs.realpathSync.native(firstPath);
    const peer = h.addWindow(102).webContents;
    const open = (targetPath: string, tabId: string, event?: Partial<IpcInvokeEventLike>) =>
      h.invoke<WorkbenchServeHtmlResult>(IPC_CHANNELS.WORKBENCH_SERVE_HTML_FOR_BROWSER, { sessionId, targetPath, tabId }, event);
    const readPage = async (url: string, status: number, content?: string) => {
      assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]*\//, '网页预览回执须包含本地服务地址');
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
      const body = await response.text();
      assert.equal(response.status, status, '本地预览地址须反映当前页签的访问状态');
      if (content !== undefined) assert.equal(body, content);
    };

    const [first, other] = await Promise.all([
      open('  页面/预览 草稿.HTML  ', '  preview-main  '),
      open(firstPath, 'preview-peer', { sender: peer, senderFrame: peer.mainFrame }),
    ]);
    assert.ok(first.ok && other.ok, JSON.stringify([first, other]));
    assert.deepEqual(serveHtmlForBrowser.mock.calls, [
      [{ rootDir, filePath, tabId: 'preview-main', sessionId }],
      [{ rootDir, filePath, tabId: 'preview-peer', sessionId }],
    ], '宿主须收到规范工作区根、文件、页签和会话');
    assert.equal(first.data.path, filePath, '网页预览回执须返回规范文件路径');
    assert.equal(first.data.title, '工作区网页', '网页预览回执须使用宿主取得的标题');
    assert.equal(other.data.path, filePath);
    await readPage(first.data.url, 200, firstHtml);
    await readPage(other.data.url, 200, firstHtml);
    assert.notEqual(first.data.url, other.data.url, '不同页签的地址须独立');
    await readPage(new URL('../theme.css', first.data.url).href, 200, style);

    const next = await open('页面/更新.htm', 'preview-main');
    assert.ok(next.ok, JSON.stringify(next));
    assert.equal(next.data.path, fs.realpathSync.native(nextPath));
    assert.equal(next.data.title, '更新页面');
    await readPage(next.data.url, 200, nextHtml);
    await readPage(first.data.url, 404);
    await readPage(other.data.url, 200, firstHtml);
    assert.equal(server.revokeHtmlTokensForSession(sessionId), 2, '剩余两个地址须归属同一会话');
    await readPage(next.data.url, 404);
    await readPage(other.data.url, 404);
  } finally {
    try {
      await server.dispose();
    } finally {
      h.cleanup();
    }
  }
});

test('工作台本地网页预览按现时可读授权收窄宿主根并拦截拒绝请求', async () => {
  const served = { url: 'http://127.0.0.1:43210/preview/示例.htm', title: '隔离额外网页' };
  const serveHtmlForBrowser = vi.fn<NonNullable<DesktopHostActions['serveHtmlForBrowser']>>(async () => served);
  const h = createIpcTestHarness({ useRuntimePathPolicy: true, workbench: { serveHtmlForBrowser } });
  try {
    const session = await createCoordinatorSession(h, '隔离额外网页授权');
    const workspace = h.runtime.layout.defaultWorkspaceDir;
    const extra = path.resolve(h.runtime.layout.baseDataDir, '..', '额外网页');
    const folder = path.join(extra, '嵌套站点');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, '示例.HtM');
    const sensitive = path.join(workspace, '.env.preview.html');
    const text = path.join(workspace, '说明.txt');
    const directory = path.join(workspace, '目录.html');
    const html = '<!doctype html><title>隔离额外网页</title>';
    for (const target of [file, sensitive, text]) fs.writeFileSync(target, html, { flag: 'wx' });
    fs.mkdirSync(directory);
    const canonicalExtra = fs.realpathSync.native(extra);
    const canonicalFile = fs.realpathSync.native(file);
    const channel = IPC_CHANNELS.WORKBENCH_SERVE_HTML_FOR_BROWSER;
    const input = { sessionId: session.id, targetPath: file };
    const settings = await h.invoke<{ extraRoots: string[] }>(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [canonicalExtra] });
    assert.ok(settings.ok, JSON.stringify(settings));
    assert.deepEqual(settings.data.extraRoots, [canonicalExtra]);
    assert.deepEqual(await h.invoke(channel, input), { ok: true, data: { path: canonicalFile, ...served } });
    assert.deepEqual(serveHtmlForBrowser.mock.calls, [[{
      rootDir: path.dirname(canonicalFile), filePath: canonicalFile, tabId: undefined, sessionId: session.id,
    }]], '额外授权网页仅以页面所在目录为宿主根');

    const expectDenied = async (payload: unknown, code: string, reason: RegExp, event?: Partial<IpcInvokeEventLike>) => {
      const denied = await h.invoke(channel, payload, event);
      assert.ok(!denied.ok, `应拒绝 ${reason.source}`);
      assert.equal(denied.error.code, code);
      assert.match(denied.error.message, reason);
      assert.equal(serveHtmlForBrowser.mock.calls.length, 1, '拒绝请求不应提交给静态宿主');
    };
    await expectDenied({ ...input, tabId: ' ' }, 'VALIDATION_ERROR', /标识符不能为空/);
    await expectDenied({ ...input, unexpected: true }, 'VALIDATION_ERROR', /参数校验失败/);
    await expectDenied(input, 'APPROVAL_DENIED', /禁止非主 frame/, { senderFrame: { url: h.mainEvent.sender.getURL() } });
    await expectDenied({ ...input, sessionId: 'missing-html-session' }, 'NOT_FOUND', /未找到 Session/);
    await expectDenied({ ...input, targetPath: '缺失.html' }, 'NOT_FOUND', /未找到 Path/);
    await expectDenied({ ...input, targetPath: directory }, 'VALIDATION_ERROR', /目标路径不是文件/);
    await expectDenied({ ...input, targetPath: text }, 'VALIDATION_ERROR', /仅支持预览/);
    await expectDenied({ ...input, targetPath: sensitive }, 'VALIDATION_ERROR', /受保护路径.*环境变量文件/);

    const revoked = await h.invoke<{ extraRoots: string[] }>(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [] });
    assert.ok(revoked.ok, JSON.stringify(revoked));
    assert.deepEqual(revoked.data.extraRoots, []);
    await expectDenied(input, 'VALIDATION_ERROR', /禁止跨出当前会话工作区/);
    for (const target of [file, sensitive, text]) assert.equal(fs.readFileSync(target, 'utf8'), html);
    assert.deepEqual(h.runtime.storage.listFileChanges(session.id), []);
  } finally {
    h.cleanup();
  }
});

test('工作台本地网页预览等待宿主结算并在失败后重试', async () => {
  const served = { url: 'http://127.0.0.1:43210/preview/index.html', title: '隔离宿主网页' };
  const gate = Promise.withResolvers<typeof served>();
  const serveHtmlForBrowser = vi.fn<NonNullable<DesktopHostActions['serveHtmlForBrowser']>>(async () => served)
    .mockImplementationOnce(() => gate.promise);
  const h = createIpcTestHarness({ useRuntimePathPolicy: true, workbench: { serveHtmlForBrowser } });
  try {
    const session = await createCoordinatorSession(h, '隔离网页预览回执');
    const file = path.join(h.runtime.layout.defaultWorkspaceDir, 'index.html');
    fs.writeFileSync(file, '<!doctype html><title>回执夹具</title>', { flag: 'wx' });
    const open = () => h.invoke<WorkbenchServeHtmlResult>(IPC_CHANNELS.WORKBENCH_SERVE_HTML_FOR_BROWSER, {
      sessionId: session.id, targetPath: file, tabId: 'retry-tab',
    });
    let settled = false;
    const pending = open().then(receipt => { settled = true; return receipt; });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.equal(serveHtmlForBrowser.mock.calls.length, 1, '须先观测到实际的宿主调用');
      assert.equal(settled, false, '静态宿主尚未结算时 IPC 不得返回成功');
    } finally {
      gate.resolve(served);
      await pending;
    }
    const expected = { ok: true, data: { path: fs.realpathSync.native(file), ...served } };
    assert.deepEqual(await pending, expected);
    serveHtmlForBrowser.mockRejectedValueOnce(new Error('隔离静态宿主启动失败'));
    const failed = await open();
    assert.ok(!failed.ok, '宿主启动失败须返回错误回执');
    assert.equal(failed.error.code, 'INTERNAL_ERROR');
    assert.equal(failed.error.message, '隔离静态宿主启动失败');
    assert.deepEqual(await open(), expected);
    assert.equal(serveHtmlForBrowser.mock.calls.length, 3);
  } finally {
    h.cleanup();
  }
});

test('工作台本地网页预览在宿主能力缺失时返回不支持', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  try {
    const session = await createCoordinatorSession(h, '隔离网页预览能力缺失');
    const file = path.join(h.runtime.layout.defaultWorkspaceDir, 'index.html');
    fs.writeFileSync(file, '<!doctype html><title>本地夹具</title>', { flag: 'wx' });
    const result = await h.invoke(IPC_CHANNELS.WORKBENCH_SERVE_HTML_FOR_BROWSER, { sessionId: session.id, targetPath: file });
    assert.ok(!result.ok, '缺少静态服务能力时须拒绝');
    assert.equal(result.error.code, 'UNSUPPORTED', '宿主缺少网页预览能力时须报告不支持');
    assert.match(result.error.message, /当前桌面应用未提供该能力/);
  } finally {
    h.cleanup();
  }
});
